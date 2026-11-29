use crate::{
    camera::{self, media_control::Operation, Event},
    desktop_widgets::Widgets,
    error::{AppError, Result},
    state::AppState,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::sync::{Notify, OnceCell};

const LIMIT: usize = 4;
const OPEN_TIMEOUT: Duration = Duration::from_secs(25);
const IDLE_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    pub home_id: String,
    pub generation: u64,
    pub did: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gallery_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Opened {
    context: Target,
    model: String,
    lens_ids: Vec<u8>,
    listen: bool,
    qualities: Vec<camera::media_control::Quality>,
    quality: String,
}

struct PreviewSession {
    id: String,
    lens_ids: Vec<u8>,
}

struct Preview {
    owner: String,
    pin: Option<crate::widget_layout::Pin>,
    target: Target,
    state: AppState,
    session: OnceCell<PreviewSession>,
    alive: Arc<AtomicBool>,
    cancel: Notify,
    cleanup: OnceCell<()>,
    last_read: Mutex<Instant>,
}

#[derive(Default)]
struct Registry {
    previews: HashMap<String, Arc<Preview>>,
    opening_details: HashSet<String>,
}

fn registry() -> &'static Mutex<Registry> {
    static PREVIEWS: OnceLock<Mutex<Registry>> = OnceLock::new();
    PREVIEWS.get_or_init(Default::default)
}

pub(crate) struct DetailOpening(String);

pub(crate) fn begin_detail(did: &str) -> Result<DetailOpening> {
    if !registry().lock().unwrap().opening_details.insert(did.into()) {
        return Err(AppError::new("cameraConnecting", "摄像机正在连接。", true));
    }
    Ok(DetailOpening(did.into()))
}

impl Drop for DetailOpening {
    fn drop(&mut self) {
        registry().lock().unwrap().opening_details.remove(&self.0);
    }
}

fn preview_released() -> AppError {
    AppError::new("cameraPreviewReleased", "实时预览已结束。", false)
}

fn find(owner: &str, id: &str) -> Result<Arc<Preview>> {
    registry()
        .lock()
        .unwrap()
        .previews
        .get(id)
        .filter(|p| p.owner == owner && p.alive.load(Ordering::Acquire))
        .cloned()
        .ok_or_else(AppError::stale)
}

async fn validate(app: &AppHandle, preview: &Preview) -> Result<()> {
    let window = app
        .get_webview_window(&preview.owner)
        .ok_or_else(AppError::stale)?;
    if !preview.alive.load(Ordering::Acquire) {
        return Err(AppError::stale());
    }
    if let Some(old) = &preview.pin {
        let widgets = app.state::<Arc<Widgets>>();
        let pin = widgets.pin_for_window(&window, Some(&old.id))?;
        if pin.geometry.size != crate::preferences::CardSize::Large
            || pin.scope != old.scope
            || pin.home_id != old.home_id
            || pin.did != old.did
            || pin.fingerprint != old.fingerprint
        {
            return Err(AppError::stale());
        }
        widgets.check_scope(&pin.scope).await?;
    } else {
        let parent = crate::camera_gallery::camera_state(app, &preview.owner, preview.target.gallery_id.as_deref()).await?;
        let (home, generation) = parent.context_identity().await?;
        if home != preview.target.home_id || generation != preview.target.generation {
            return Err(AppError::stale());
        }
    }
    preview.state.sync_detached_monitor_login().await
}

async fn release(id: &str, preview: &Preview) {
    preview.alive.store(false, Ordering::Release);
    preview.cancel.notify_one();
    preview
        .cleanup
        .get_or_init(|| async {
            crate::camera_decode::close_for_preview(id);
            preview.state.finish_camera_sessions().await;
        })
        .await;
    let mut registry = registry().lock().unwrap();
    if registry.previews
        .get(id)
        .is_some_and(|current| std::ptr::eq(current.as_ref(), preview))
    {
        registry.previews.remove(id);
    }
}

pub(crate) async fn release_camera(home_id: &str, did: &str) {
    release_matching(|p| p.target.home_id == home_id && p.target.did == did).await;
}

pub(crate) async fn release_gallery(gallery_id: &str) {
    release_matching(|p| p.target.gallery_id.as_deref() == Some(gallery_id)).await;
}

async fn release_matching(matches: impl Fn(&Preview) -> bool) {
    let previews: Vec<_> = registry()
        .lock()
        .unwrap()
        .previews
        .iter()
        .filter(|(_, p)| matches(p))
        .map(|(id, p)| (id.clone(), p.clone()))
        .collect();
    for (id, preview) in previews {
        release(&id, &preview).await;
    }
}

pub(crate) async fn feedback_member(app:&AppHandle, owner:&str, id:&str, target:&Target) -> Result<(Arc<crate::cloud::Cloud>,crate::models::Device)> {
    let preview=find(owner,id)?;
    if &preview.target!=target { return Err(AppError::stale()); }
    validate(app,&preview).await?;
    preview.state.device(&target.home_id,target.generation,&target.did).await
}

pub(crate) async fn decoder_admission(
    app: &AppHandle,
    owner: &str,
    id: &str,
    target: &Target,
) -> Result<(usize, usize)> {
    let preview = find(owner, id)?;
    if &preview.target != target {
        return Err(AppError::stale());
    }
    let session = preview.session.get().ok_or_else(AppError::stale)?;
    validate(app, &preview).await?;
    let identity = preview
        .state
        .validate_camera_decoder(&target.home_id, target.generation, &target.did)
        .await?;
    Ok((identity, session.lens_ids.len()))
}

#[tauri::command]
pub(crate) async fn camera_card_preview_open(
    window: WebviewWindow,
    id: String,
    target: Option<Target>,
    widget_id: Option<String>,
    all_lenses: Option<bool>,
    manual: Option<bool>,
) -> Result<Opened> {
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err(AppError::stale());
    }
    let app = window.app_handle();
    let root = app.state::<AppState>();
    let widgets = app.state::<Arc<Widgets>>();
    let (parent, target, pin) = match (window.label(), target, widget_id) {
        ("main", Some(target), None) => {
            let media = crate::camera_gallery::camera_state(app, "main", target.gallery_id.as_deref()).await?;
            let (home, generation) = media.context_identity().await?;
            if home != target.home_id || generation != target.generation {
                return Err(AppError::stale());
            }
            let parent = match media {
                crate::detached_monitor::MediaState::Detached(state) => Some(state),
                crate::detached_monitor::MediaState::Main(_) => None,
            };
            (parent, target, None)
        }
        (owner, None, Some(widget_id)) if owner.starts_with("widget-") => {
            let pin = widgets.pin_for_window(&window, Some(&widget_id))?;
            if pin.geometry.size != crate::preferences::CardSize::Large {
                return Err(AppError::stale());
            }
            widgets.check_scope(&pin.scope).await?;
            let parent = widgets.context(&pin.scope, &pin.home_id).await?;
            let (home_id, generation) = parent.context_identity().await?;
            let target = Target {
                home_id,
                generation,
                did: pin.did.clone(),
                gallery_id: None,
            };
            (Some(parent), target, Some(pin))
        }
        _ => return Err(AppError::stale()),
    };
    let parent = parent.as_deref().unwrap_or(&root);
    let device = parent
        .context_devices()
        .await?
        .into_iter()
        .find(|d| d.did == target.did)
        .filter(crate::monitor::eligible)
        .ok_or_else(AppError::stale)?;
    if pin
        .as_ref()
        .is_some_and(|p| p.fingerprint != crate::widget_layout::device_fingerprint(&device))
    {
        return Err(AppError::stale());
    }
    if !device.online {
        return Err(AppError::new("cameraOffline", "设备离线", true));
    }
    let alive = Arc::new(AtomicBool::new(true));
    let state = parent
        .camera_card_context(window.label().into(), alive.clone())
        .await?;
    let preview = Arc::new(Preview {
        owner: window.label().into(),
        pin,
        target: target.clone(),
        state,
        alive,
        session: OnceCell::new(),
        cleanup: OnceCell::new(),
        cancel: Notify::new(),
        last_read: Mutex::new(Instant::now()),
    });
    validate(app, &preview).await?;
    {
        let mut registry = registry().lock().unwrap();
        // Check and register together with the detail's reservation. The
        // detail has exclusive admission while any old preview is draining.
        if registry.opening_details.contains(&target.did)
            || preview.pin.is_some() && root.current_media_owner(&target.did).as_deref() == Some("main")
        {
            return Err(preview_released());
        }
        let previews = &mut registry.previews;
        if previews.contains_key(&id) {
            return Err(AppError::stale());
        }
        if previews.values().any(|p| p.target.did == target.did) {
            return Err(AppError::new(
                "cameraInUse",
                "摄像机正在其他卡片中播放。",
                true,
            ));
        }
        if previews.len() >= LIMIT {
            return Err(AppError::new(
                "cameraPreviewCapacity",
                "最多同时预览 4 台摄像机。",
                true,
            ));
        }
        previews.insert(id.clone(), preview.clone());
    }
    let admission=root.feedback_admission().await;
    let lenses = camera::profiles::device_lenses(&device);
    let main = lenses
        .iter()
        .find(|lens| lens.ptz)
        .or(lenses.first())
        .map_or(0, |lens| lens.id);
    let mut lens_ids = vec![main];
    // The gallery requests the other verified lens on the same session.
    if preview.pin.is_none() && all_lenses == Some(true) {
        if let Some(other) = lenses.iter().find(|lens| lens.id != main) {
            lens_ids.push(other.id);
        }
    }
    let opening = async {
        let features = preview.state.camera_features(
            target.home_id.clone(), target.generation, target.did.clone(),
        ).await?;
        let quality = features.preferred_quality.clone().unwrap_or_else(|| {
            features.qualities.iter().find(|q| q.id == "sd").map_or("auto", |q| q.id).into()
        });
        let session = preview
            .state
            .start_scoped_camera(
                target.home_id.clone(),
                target.generation,
                target.did.clone(),
                Some(quality.clone()),
                camera::power::PlaybackIntent {
                    manual: manual.unwrap_or(false),
                    single_wake: manual.unwrap_or(false),
                },
                Arc::new(AtomicBool::new(false)),
                camera::ConnectionPreference::Auto,
            )
            .await?;
        preview
            .session
            .set(PreviewSession {
                id: session,
                lens_ids: lens_ids.clone(),
            })
            .map_err(|_| AppError::stale())?;
        validate(app, &preview).await?;
        Ok((features, quality))
    };
    let outcome = tokio::select! {
        biased;
        _ = preview.cancel.notified() => Err(preview_released()),
        result = tokio::time::timeout(OPEN_TIMEOUT, opening) => {
            result.unwrap_or_else(|_| Err(AppError::new("cameraTimeout", "摄像机连接超时。", true)))
        }
    };
    let (features, quality) = match outcome {
        Ok(opened) => opened,
        Err(error) => {
            let ended = !preview.alive.load(Ordering::Acquire);
            if !ended && validate(app, &preview).await.is_ok() {
                if let Ok((cloud, current)) = preview.state.device(&target.home_id, target.generation, &target.did).await {
                    root.preview_failure(admission,&target.home_id, &cloud, &current, &error).await;
                }
            }
            release(&id, &preview).await;
            return Err(if ended { preview_released() } else { error });
        }
    };
    *preview.last_read.lock().unwrap() = Instant::now();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let idle = preview.last_read.lock().unwrap().elapsed() > IDLE_TIMEOUT;
            if idle || validate(&app, &preview).await.is_err() {
                release(&id, &preview).await;
                break;
            }
        }
    });
    Ok(Opened {
        context: target,
        model: device.model,
        lens_ids,
        listen: features.listen,
        qualities: features.qualities,
        quality,
    })
}

#[tauri::command]
pub(crate) async fn camera_card_preview_read(
    window: WebviewWindow,
    id: String,
) -> Result<Vec<Event>> {
    let p = find(window.label(), &id).map_err(|_| preview_released())?;
    let result = async {
        validate(window.app_handle(), &p).await?;
        *p.last_read.lock().unwrap() = Instant::now();
        let t = &p.target;
        let session = p.session.get().ok_or_else(AppError::stale)?;
        let mut events = p.state.read_camera(
            t.home_id.clone(), t.generation, t.did.clone(), session.id.clone(),
        ).await?;
        events.retain(|event| {
            event.state == "audio" || event.lens_id.is_none_or(|id| session.lens_ids.contains(&id))
        });
        Ok(events)
    }.await;
    if !p.alive.load(Ordering::Acquire) {
        return Err(preview_released());
    }
    result
}

#[tauri::command]
pub(crate) async fn camera_card_preview_adopt(window: WebviewWindow, id: String, target: Target) -> Result<String> {
    let preview = find(window.label(), &id)?;
    if window.label() != "main" || preview.pin.is_some() || preview.target != target {
        return Err(AppError::stale());
    }
    let app = window.app_handle();
    validate(app, &preview).await?;
    let session = preview.session.get().ok_or_else(AppError::stale)?;
    let parent = crate::camera_gallery::camera_state(app, window.label(), target.gallery_id.as_deref()).await?;
    parent.adopt_camera_card(&preview.state, &target, &session.id, &preview.alive).await?;
    release(&id, &preview).await;
    Ok(session.id.clone())
}

#[tauri::command]
pub(crate) async fn camera_card_preview_listen(
    window: WebviewWindow,
    id: String,
    enabled: bool,
) -> Result<()> {
    let p = find(window.label(), &id)?;
    validate(window.app_handle(), &p).await?;
    let t = &p.target;
    let session = p.session.get().ok_or_else(AppError::stale)?;
    p.state
        .camera_command(
            t.home_id.clone(),
            t.generation,
            t.did.clone(),
            session.id.clone(),
            Operation::Listen { enabled },
            None,
        )
        .await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn camera_card_preview_quality(
    window: WebviewWindow,
    id: String,
    quality: String,
) -> Result<camera::media_control::Reply> {
    let preview = find(window.label(), &id).map_err(|_| preview_released())?;
    validate(window.app_handle(), &preview).await?;
    let target = &preview.target;
    let session = preview.session.get().ok_or_else(AppError::stale)?;
    preview.state.camera_command(
        target.home_id.clone(), target.generation, target.did.clone(), session.id.clone(),
        Operation::Quality { quality }, None,
    ).await
}

#[tauri::command]
pub(crate) async fn camera_card_preview_close(window: WebviewWindow, id: String) -> Result<()> {
    let preview = registry()
        .lock()
        .unwrap()
        .previews
        .get(&id)
        .filter(|p| p.owner == window.label())
        .cloned();
    if let Some(preview) = preview {
        release(&id, &preview).await;
    }
    Ok(())
}
