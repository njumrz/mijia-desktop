//! One independent live viewer per camera. The main detail stays alive until
//! the new decoder presents its first frame. No transport is opened on handoff.
use crate::{
    app_runtime::Runtime,
    camera::{
        media_control::{Operation, Reply},
        power::PlaybackIntent,
        saved_media::{Kind, SavedMedia},
        Event, MiniHandoff,
    },
    error::{AppError, Result},
    models::Device,
    state::AppState,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering::*},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

const MAX: usize = 4;
const DEFAULT_RATIO: f64 = 16. / 9.;
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Placement {
    display: String,
    x: f64,
    y: f64,
    width: f64,
    pinned: bool,
    ratio: f64,
}
type Preferences = BTreeMap<String, Placement>;
static SAVE: Mutex<()> = Mutex::new(());
fn preferences() -> Option<(std::path::PathBuf, Preferences)> {
    let path = crate::app_settings::directory()
        .ok()?
        .join("camera-mini-windows-v1.json");
    let map = std::fs::metadata(&path)
        .ok()
        .filter(|m| m.len() < 1024 * 1024)
        .and_then(|_| serde_json::from_slice(&std::fs::read(&path).ok()?).ok())
        .unwrap_or_default();
    Some((path, map))
}
fn ratio(r: f64) -> f64 {
    if (0.25..=4.).contains(&r) {
        r
    } else {
        DEFAULT_RATIO
    }
}
fn fit(p: &Placement, w: i32, h: i32, scale: f64) -> (i32, i32, i32, i32) {
    let r = ratio(p.ratio);
    let (min, max) = crate::monitor_window::mini_limits(w, h, scale, r);
    let width = ((p.width * scale).round() as i32).clamp(min, max);
    let height = ((width as f64 / r).round() as i32).max(1);
    (
        ((p.x * scale).round() as i32).clamp(0, (w - width).max(0)),
        ((p.y * scale).round() as i32).clamp(0, (h - height).max(0)),
        width,
        height,
    )
}
fn save(w: &WebviewWindow, v: &View) {
    if w.is_minimized().unwrap_or(true) || w.is_fullscreen().unwrap_or(true) {
        return;
    }
    let (Ok(Some(m)), Ok(pos), Ok(size)) =
        (w.current_monitor(), w.outer_position(), w.inner_size())
    else {
        return;
    };
    let scale = m.scale_factor();
    let origin = m.work_area().position;
    let placement = Placement {
        display: m.name().cloned().unwrap_or_default(),
        x: (pos.x - origin.x) as f64 / scale,
        y: (pos.y - origin.y) as f64 / scale,
        width: size.width as f64 / scale,
        pinned: v.pinned.load(Acquire),
        ratio: *v.ratio.lock().unwrap(),
    };
    let Ok(_lock) = SAVE.lock() else { return };
    if let Some((path, mut map)) = preferences() {
        map.insert(v.key.clone(), placement);
        if let Ok(data) = serde_json::to_vec(&map) {
            let _ = crate::app_settings::atomic_write(&path, &data);
        }
    }
}

struct View {
    label: String,
    key: String,
    epoch: u64,
    home: String,
    generation: u64,
    device: Device,
    source: String,
    state: AppState,
    alive: Arc<AtomicBool>,
    ready: AtomicBool,
    media_progress: AtomicBool,
    ack: Mutex<Option<oneshot::Sender<()>>>,
    session: Mutex<String>,
    lens_id: u8,
    quality: Mutex<String>,
    serial: AsyncMutex<()>,
    pinned: AtomicBool,
    save_pending: AtomicBool,
    closing: AtomicBool,
    ratio: Mutex<f64>,
    recording: AtomicBool,
    listening: AtomicBool,
    talking: AtomicBool,
}
type Views = BTreeMap<String, Arc<View>>;
fn registry() -> &'static Mutex<Views> {
    static ALL: OnceLock<Mutex<Views>> = OnceLock::new();
    ALL.get_or_init(Default::default)
}
pub fn is_mini(label: &str) -> bool {
    label.starts_with("camera-mini-")
}
fn admission<'a>(keys: impl Iterator<Item = &'a str> + ExactSizeIterator, key: &str) -> Result<()> {
    let mut keys = keys;
    let full = keys.len() >= MAX;
    if keys.any(|k| k == key) {
        return Err(unavailable());
    }
    if full {
        return Err(AppError::invalid("最多同时打开 4 个摄像头小窗。"));
    }
    Ok(())
}
fn lookup(label: &str) -> Result<Arc<View>> {
    registry()
        .lock()
        .unwrap()
        .get(label)
        .filter(|v| v.alive.load(Acquire))
        .cloned()
        .ok_or_else(AppError::stale)
}
pub(crate) fn movable(label: &str) -> bool {
    lookup(label).is_ok_and(|view| !view.closing.load(Acquire))
}
impl View {
    fn id(&self) -> String {
        self.session.lock().unwrap().clone()
    }
    async fn validate(&self, id: &str) -> Result<()> {
        if !self.alive.load(Acquire) || id != self.id() {
            return Err(AppError::stale());
        }
        self.state.sync_detached_monitor_login().await
    }
    async fn command(
        &self,
        id: String,
        op: Operation,
        path: Option<std::path::PathBuf>,
    ) -> Result<Reply> {
        self.state
            .camera_command(
                self.home.clone(),
                self.generation,
                self.device.did.clone(),
                id,
                op,
                path,
            )
            .await
    }
}
fn unavailable() -> AppError {
    AppError::invalid("暂时无法打开小窗，请重试。")
}
fn remove(app: &AppHandle, label: &str, destroy: bool) {
    let view = registry().lock().unwrap().remove(label);
    if let Some(v) = view {
        v.alive.store(false, Release);
        v.ack.lock().unwrap().take();
        crate::camera_decode::close_for_window(label);
        v.state.stop_camera_sessions();
        if destroy {
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.destroy();
            }
        }
    }
}
fn views() -> Vec<Arc<View>> {
    registry().lock().unwrap().values().cloned().collect()
}
pub fn account_ended(app: &AppHandle, epoch: u64) {
    for v in views().into_iter().filter(|v| v.epoch == epoch) {
        remove(app, &v.label, true);
    }
}

async fn build(app: &AppHandle, v: &View, p: &Placement) -> Result<()> {
    let monitors = app.available_monitors().map_err(|_| unavailable())?;
    let m = monitors
        .iter()
        .find(|m| m.name() == Some(&p.display))
        .or_else(|| monitors.first())
        .ok_or_else(unavailable)?;
    let work = m.work_area();
    let (x, y, width, height) = fit(
        p,
        work.size.width as i32,
        work.size.height as i32,
        m.scale_factor(),
    );
    let w = WebviewWindowBuilder::new(app, &v.label, WebviewUrl::App("camera-mini.html".into()))
        .title("米家监控")
        .visible(false)
        .decorations(false)
        .resizable(true)
        .maximizable(false)
        .always_on_top(p.pinned)
        .inner_size(
            width as f64 / m.scale_factor(),
            height as f64 / m.scale_factor(),
        )
        .build()
        .map_err(|_| unavailable())?;
    w.set_position(tauri::PhysicalPosition::new(
        work.position.x + x,
        work.position.y + y,
    ))
    .map_err(|_| unavailable())?;
    w.set_size(tauri::PhysicalSize::new(width as u32, height as u32))
        .map_err(|_| unavailable())?;
    crate::monitor_window::constrain(&w, true, Some(ratio(p.ratio)))
        .await
        .map_err(|_| unavailable())?;
    if !v.alive.load(Acquire) {
        let _ = w.destroy();
        return Err(AppError::stale());
    }
    w.show().map_err(|_| unavailable())
}

pub(crate) async fn focus(window: &WebviewWindow, home: &str, did: &str) -> Result<()> {
    let v = lookup(window.label())?;
    v.validate(&v.id()).await?;
    if !v.ready.load(Acquire) || v.closing.load(Acquire) || v.home != home || v.device.did != did {
        return Err(unavailable());
    }
    window.unminimize().map_err(|_| unavailable())?;
    window.set_focus().map_err(|_| unavailable())
}

#[tauri::command]
pub async fn open_camera_mini(
    window: WebviewWindow,
    home_id: String,
    generation: u64,
    did: String,
    session_id: String,
    quality: String,
    lens_id: u8,
    listening: bool,
) -> Result<()> {
    let app = window.app_handle();
    if window.label() != "main" || app.state::<Runtime>().is_exiting() || quality.len() > 32 {
        return Err(AppError::stale());
    }
    let root = app.state::<AppState>();
    root.validate_camera_media_session(&home_id, generation, &did, &session_id)
        .await?;
    let current = root.account_scope().await?;
    let key = format!("{:x}", Sha256::digest(format!("{current}\0{did}")));
    if let Some(v) = views().into_iter().find(|v| v.key == key) {
        let w = app.get_webview_window(&v.label).ok_or_else(unavailable)?;
        return focus(&w, &home_id, &did).await;
    }
    let label = format!("camera-mini-{}", uuid::Uuid::new_v4());
    let alive = Arc::new(AtomicBool::new(true));
    let (state, device, id, epoch, scope) = root
        .mini_subscription(
            &home_id,
            generation,
            &did,
            &session_id,
            label.clone(),
            alive.clone(),
        )
        .await?;
    if scope != current {
        return Err(AppError::stale());
    }
    let (tx, rx) = oneshot::channel();
    let offset = 36. * views().len() as f64;
    let p = preferences()
        .and_then(|(_, map)| map.get(&key).cloned())
        .unwrap_or(Placement {
            display: String::new(),
            x: 48. + offset,
            y: 48. + offset,
            width: 420.,
            ratio: DEFAULT_RATIO,
            pinned: true,
        });
    let v = Arc::new(View {
        label: label.clone(),
        key,
        epoch,
        home: home_id,
        generation,
        device,
        source: session_id,
        state,
        alive,
        ack: Mutex::new(Some(tx)),
        session: Mutex::new(id),
        lens_id,
        quality: Mutex::new(quality),
        serial: AsyncMutex::new(()),
        pinned: p.pinned.into(),
        save_pending: false.into(),
        closing: false.into(),
        ratio: Mutex::new(ratio(p.ratio)),
        listening: listening.into(),
        recording: false.into(),
        talking: false.into(),
        ready: false.into(),
        media_progress: false.into(),
    });
    {
        let mut all = registry().lock().unwrap();
        admission(all.values().map(|v| v.key.as_str()), &v.key)?;
        if app.state::<Runtime>().is_exiting() {
            return Err(unavailable());
        }
        all.insert(label.clone(), v.clone());
    }
    let result = async {
        v.validate(&v.id()).await?;
        build(app, &v, &p).await?;
        // Serialize timeout with the ready transaction. A frame arriving on
        // the deadline must never demote detail and then destroy its new owner.
        let mut rx = rx;
        let started = tokio::time::Instant::now();
        if tokio::time::timeout_at(started + Duration::from_secs(15), &mut rx).await.is_err()
            && v.media_progress.load(Acquire) && v.alive.load(Acquire) && !v.closing.load(Acquire) {
            let _ = tokio::time::timeout_at(started + Duration::from_secs(35), rx).await;
        }
        let mut ack = v.ack.lock().unwrap();
        if !v.ready.load(Acquire) || !v.alive.load(Acquire) {
            ack.take();
            return Err(unavailable());
        }
        Ok(())
    }
    .await;
    if result.is_err() {
        remove(app, &label, true);
    } else if v.device.is_individually_shared() {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            while v.alive.load(Acquire) {
                tokio::time::sleep(Duration::from_secs(60)).await;
                if !v.alive.load(Acquire) {
                    break;
                }
                if handle
                    .state::<AppState>()
                    .check_shared_gallery_member(v.epoch, &v.device)
                    .await
                    .is_err()
                {
                    remove(&handle, &v.label, true);
                    break;
                }
            }
        });
    }
    result
}

#[tauri::command]
pub async fn camera_mini_info(window: WebviewWindow) -> Result<Value> {
    let v = lookup(window.label())?;
    let id = v.id();
    v.validate(&id).await?;
    let d = &v.device;
    let features = v
        .state
        .camera_features(v.home.clone(), v.generation, d.did.clone())
        .await?;
    Ok(
        json!({"homeId":v.home,"generation":v.generation,"sessionId":id,"features":features,"lensId":v.lens_id,"quality":v.quality.lock().unwrap().clone(),
    "device":{"did":d.did,"name":d.name,"model":d.model,"online":true,"sharedReadOnly":d.shared_read_only,"specType":d.spec_type,"roomId":"","roomName":""},
    "pinned":v.pinned.load(Acquire),"ready":v.ready.load(Acquire)}),
    )
}
fn preview_progress(event: &Event, lens: u8) -> bool {
    event.state == "media" && event.lens_id.unwrap_or(0) == lens && event.keyframe == Some(true)
        && event.data.as_ref().is_some_and(|bytes| !bytes.is_empty())
}

#[test]
fn extend_handoff_only_on_a_selected_video_keyframe() {
    let mut event = Event::state("media");
    assert!(!preview_progress(&event,0));
    event.data=Some("fixture".into());
    event.keyframe=Some(true);
    assert!(!preview_progress(&event,1));
    assert!(preview_progress(&event,0));
}

fn recording_ended(error: &AppError) -> bool {
    matches!(
        error.kind.as_str(),
        "recordingCodecChanged" | "recordingLimit" | "recordingBackpressure"
            | "mediaSaveFailed" | "recordingEmpty"
    )
}

#[tauri::command]
pub async fn camera_mini_read(window: WebviewWindow, session_id: String) -> Result<Vec<Event>> {
    let v = lookup(window.label())?;
    v.validate(&session_id).await?;
    let events = v
        .state
        .read_camera(
            v.home.clone(),
            v.generation,
            v.device.did.clone(),
            session_id,
        )
        .await?;
    for event in &events {
        if preview_progress(event, v.lens_id) { v.media_progress.store(true, Release); }
        if matches!(event.state, "error" | "stopped") && event.lens_id.is_none() {
            v.recording.store(false, Release);
            v.talking.store(false, Release);
            v.listening.store(false, Release);
        }
        if event.state == "recording-stopped"
            || event.file.is_some()
            || event.error.as_ref().is_some_and(recording_ended)
        {
            v.recording.store(false, Release);
        }
        if event.state == "talk-stopped" {
            v.talking.store(false, Release);
        }
    }
    Ok(events)
}
#[tauri::command]
pub async fn camera_mini_ready(window: WebviewWindow, session_id: String) -> Result<bool> {
    let v = lookup(window.label())?;
    let _guard = v.serial.lock().await;
    v.validate(&session_id).await?;
    if v.ready.load(Acquire) {
        return Ok(false);
    }
    let root = window.state::<AppState>();
    root.validate_camera_media_session(&v.home, v.generation, &v.device.did, &v.source)
        .await?;
    let mut ack = v.ack.lock().unwrap();
    if ack.as_ref().is_none_or(|tx| tx.is_closed()) {
        return Err(AppError::stale());
    }
    let primary = root.transfer_mini(&v.state, MiniHandoff::Open(&v.source), &session_id)?;
    v.ready.store(true, Release);
    let _ = ack.take().unwrap().send(());
    Ok(primary && v.listening.load(Acquire))
}

/// Only a newly presented detail can retire a mini. A failed or stale handoff
/// leaves its window and decoder alive, including during recording or talk.
#[tauri::command]
pub async fn return_camera_mini(
    window: WebviewWindow,
    gallery_id: Option<String>,
    home_id: String,
    generation: u64,
    did: String,
    session_id: String,
) -> Result<()> {
    let app = window.app_handle();
    if window.label() != "main" || app.state::<Runtime>().is_exiting() {
        return Err(AppError::stale());
    }
    let Some(v) = views()
        .into_iter()
        .find(|v| v.home == home_id && v.device.did == did)
    else {
        return Ok(());
    };
    let _guard = v.serial.lock().await;
    if !v.ready.load(Acquire)
        || v.closing.load(Acquire)
        || v.source == session_id
        || v.recording.load(Acquire)
        || v.talking.load(Acquire)
    {
        return Ok(());
    }
    let id = v.id();
    v.validate(&id).await?;
    let detail =
        crate::camera_gallery::camera_state(app, window.label(), gallery_id.as_deref()).await?;
    detail
        .validate_camera_media_session(&home_id, generation, &did, &session_id)
        .await?;
    let owner = detail.transfer_mini(&v.state, MiniHandoff::ReopenDetail(&session_id), &id)?;
    if let Some(w) = app.get_webview_window(&v.label) {
        save(&w, &v);
    }
    remove(app, &v.label, true);
    // Detail starts muted. Never change a monitor's independent audio.
    if owner && v.listening.load(Acquire) {
        let _ = detail
            .camera_command(
                home_id,
                generation,
                did,
                session_id,
                Operation::Listen { enabled: false },
                None,
            )
            .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn camera_mini_retry(
    window: WebviewWindow,
    session_id: String,
    quality: String,
) -> Result<String> {
    let v = lookup(window.label())?;
    let _guard = v.serial.try_lock().map_err(|_| unavailable())?;
    v.validate(&session_id).await?;
    if !v.ready.load(Acquire)
        || v.closing.load(Acquire)
        || v.recording.load(Acquire)
        || v.talking.load(Acquire)
        || quality.len() > 32
    {
        return Err(AppError::stale());
    }
    crate::camera_decode::close_for_window(&v.label);
    // A decoder failure can leave a healthy live stream in another detail.
    // Give it the command channel before dropping this viewer on retry.
    let _ = window
        .state::<AppState>()
        .transfer_mini(&v.state, MiniHandoff::Close, &session_id);
    let id = Box::pin(v.state.start_camera(
        v.home.clone(),
        v.generation,
        v.device.did.clone(),
        Some(quality.clone()),
        PlaybackIntent {
            manual: true,
            single_wake: true,
        },
        None,
        crate::camera::ConnectionPreference::Auto,
    ))
    .await?;
    *v.session.lock().unwrap() = id.clone();
    *v.quality.lock().unwrap() = quality;
    v.listening.store(false, Release);
    Ok(id)
}
#[tauri::command]
pub async fn camera_mini_action(
    window: WebviewWindow,
    session_id: String,
    operation: crate::monitor::actions::Operation,
) -> Result<Reply> {
    let v = lookup(window.label())?;
    let _guard = v.serial.lock().await;
    v.validate(&session_id).await?;
    if !v.ready.load(Acquire) || v.closing.load(Acquire) {
        return Err(AppError::stale());
    }
    let path = if operation.starts_recording() {
        Some(crate::desktop::camera_save_destination(Kind::Recording).await?)
    } else {
        None
    };
    let op = operation.into_camera();
    let flag = match &op {
        Operation::Talk { enabled } => Some((&v.talking, *enabled)),
        Operation::Listen { enabled } => Some((&v.listening, *enabled)),
        Operation::Record { enabled, .. } => Some((&v.recording, *enabled)),
        _ => None,
    };
    let quality = match &op {
        Operation::Quality { quality } => Some(quality.clone()),
        _ => None,
    };
    let stopping_recording = matches!(op, Operation::Record { enabled: false, .. });
    let reply = v.command(session_id, op, path).await.inspect_err(|error| {
        // A failed finalization has already consumed the recorder. A transport
        // timeout, on the other hand, doesn't establish that recording stopped.
        if stopping_recording && recording_ended(error) {
            v.recording.store(false, Release);
        }
    })?;
    if let Some(q) = quality.filter(|_| reply.state == "confirmed") {
        *v.quality.lock().unwrap() = q;
    }
    if let Some((state, enabled)) = flag {
        state.store(enabled, Release);
    }
    Ok(reply)
}
#[tauri::command]
pub async fn camera_mini_microphone(
    window: WebviewWindow,
    session_id: String,
    packet: String,
) -> Result<()> {
    let v = lookup(window.label())?;
    v.validate(&session_id).await?;
    if !v.talking.load(Acquire) {
        return Err(AppError::stale());
    }
    v.state
        .camera_microphone(
            v.home.clone(),
            v.generation,
            v.device.did.clone(),
            session_id,
            packet,
        )
        .await
}
#[tauri::command]
pub async fn camera_mini_shot(
    window: WebviewWindow,
    session_id: String,
    png: String,
) -> Result<SavedMedia> {
    let v = lookup(window.label())?;
    v.validate(&session_id).await?;
    v.state
        .validate_camera_media_session(&v.home, v.generation, &v.device.did, &session_id)
        .await?;
    let path = crate::desktop::camera_save_destination(Kind::Screenshot).await?;
    v.state
        .camera_screenshot(
            v.home.clone(),
            v.generation,
            v.device.did.clone(),
            session_id,
            png,
            path,
        )
        .await
}

#[tauri::command]
pub async fn camera_mini_window(
    window: WebviewWindow,
    action: String,
    aspect: Option<f64>,
) -> Result<bool> {
    let v = lookup(window.label())?;
    v.validate(&v.id()).await?;
    let error = |_| unavailable();
    match action.as_str() {
        "pin" => {
            let pinned = !v.pinned.load(Acquire);
            window.set_always_on_top(pinned).map_err(error)?;
            v.pinned.store(pinned, Release);
            save(&window, &v);
            Ok(pinned)
        }
        "drag" => window.start_dragging().map(|_| true).map_err(error),
        "close" => window.close().map(|_| true).map_err(error),
        "aspect" => {
            let r = ratio(aspect.ok_or_else(AppError::stale)?);
            *v.ratio.lock().unwrap() = r;
            if !window.is_fullscreen().map_err(error)? {
                crate::monitor_window::constrain(&window, true, Some(r))
                    .await
                    .map_err(|_| unavailable())?;
            }
            Ok(true)
        }
        "fullscreen" => {
            let enter = !window.is_fullscreen().map_err(error)?;
            let r = *v.ratio.lock().unwrap();
            if enter {
                save(&window, &v);
                crate::monitor_window::constrain(&window, false, Some(r))
                    .await
                    .map_err(|_| unavailable())?;
            }
            window.set_fullscreen(enter).map_err(error)?;
            if !enter {
                crate::monitor_window::constrain(&window, true, Some(r))
                    .await
                    .map_err(|_| unavailable())?;
            }
            Ok(enter)
        }
        _ => Err(AppError::stale()),
    }
}
pub async fn decoder(
    label: &str,
    home: &str,
    generation: u64,
    did: &str,
) -> Result<(usize, usize)> {
    let v = lookup(label)?;
    let id = v.id();
    v.validate(&id).await?;
    if v.home != home || v.generation != generation || v.device.did != did {
        return Err(AppError::stale());
    }
    v.state
        .validate_camera_media_session(home, generation, did, &id)
        .await?;
    // Each retry creates a new opaque id. Old decoder leases cannot feed
    // bytes into a replacement session, even in the same WebView.
    let identity = uuid::Uuid::parse_str(&id)
        .map_err(|_| AppError::stale())?
        .as_u128() as usize;
    let slots = crate::camera::media_control::device_features(&v.device)
        .lenses
        .map_or(1, |l| l.len().clamp(1, 2));
    Ok((identity, slots))
}
async fn finish(app: &AppHandle, v: &View) -> Result<()> {
    let _lock = v.serial.lock().await;
    if !v.alive.load(Acquire) {
        return Ok(());
    }
    if let Some(w) = app.get_webview_window(&v.label) {
        save(&w, v);
    }
    let id = v.id();
    if v.ready.load(Acquire)
        && v.state
            .validate_camera_media_session(&v.home, v.generation, &v.device.did, &id)
            .await
            .is_ok()
    {
        if v.talking.load(Acquire) {
            v.command(id.clone(), Operation::Talk { enabled: false }, None)
                .await?;
            v.talking.store(false, Release);
        }
        if v.recording.load(Acquire) {
            let result = v
                .command(
                    id.clone(),
                    Operation::Record {
                        enabled: false,
                        width: None,
                        height: None,
                        lens_id: None,
                        at_timestamp: None,
                        media_generation: None,
                    },
                    None,
                )
                .await;
            v.recording.store(false, Release);
            result?;
        }
        if v.listening.load(Acquire) {
            let _ = v
                .command(id.clone(), Operation::Listen { enabled: false }, None)
                .await;
        }
        // Return control only to a still-attached mirror of this exact stream.
        // If no such detail exists, releasing our viewer leaves other readers intact.
        let root = app.state::<AppState>();
        let _ = root.transfer_mini(&v.state, MiniHandoff::Close, &id);
    }
    remove(app, &v.label, true);
    Ok(())
}
pub(crate) fn moved(window: &WebviewWindow) {
    if let Ok(v) = lookup(window.label()) {
        if v.ready.load(Acquire) && !v.closing.load(Acquire) {
            save(window, &v);
        }
    }
}

pub fn window_event(app: &AppHandle, label: &str, event: &tauri::WindowEvent) {
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let Ok(v) = lookup(label) else { return };
            if v.closing.swap(true, AcqRel) {
                return;
            }
            v.state.cancel_mini_opening();
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if finish(&handle, &v).await.is_err() {
                    v.closing.store(false, Release);
                    let _ = handle.emit_to(
                        v.label.as_str(),
                        "mini-close-error",
                        v.recording.load(Acquire),
                    );
                }
            });
        }
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            let Ok(v) = lookup(label) else { return };
            if crate::touch_window::active(label) || !v.ready.load(Acquire) || v.save_pending.swap(true, AcqRel) {
                return;
            }
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(650)).await;
                v.save_pending.store(false, Release);
                if v.alive.load(Acquire)
                    && !v.closing.load(Acquire)
                    && !crate::touch_window::active(&v.label)
                {
                    if let Some(w) = handle.get_webview_window(&v.label) {
                        save(&w, &v);
                    }
                }
            });
        }
        tauri::WindowEvent::Destroyed => remove(app, label, false),
        _ => {}
    }
}
pub async fn shutdown(app: &AppHandle) {
    let mut tasks = tokio::task::JoinSet::new();
    for v in views() {
        v.closing.store(true, Release);
        v.state.cancel_mini_opening();
        let app = app.clone();
        tasks.spawn(async move {
            let _ = finish(&app, &v).await;
            remove(&app, &v.label, true);
            v.state.finish_camera_sessions().await;
        });
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while tasks.join_next().await.is_some() {}
    })
    .await;
    for v in views() {
        remove(app, &v.label, true);
    }
}
fn allows(cmd: &str) -> bool {
    matches!(
        cmd,
        "camera_mini_info"
            | "camera_mini_ready"
            | "camera_mini_read"
            | "camera_mini_action"
            | "camera_mini_microphone"
            | "camera_mini_shot"
            | "camera_mini_window"
            | "touch_window_move"
            | "camera_mini_retry"
            | "camera_decode_open"
            | "camera_decode_feed"
            | "camera_decode_ack"
            | "camera_decode_viewport"
            | "camera_decode_close"
            | "camera_decode_finish"
    )
}
pub(crate) fn guard(
    handler: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        if is_mini(invoke.message.webview_ref().label()) && !allows(invoke.message.command()) {
            invoke.resolver.reject(AppError::stale());
            return true;
        }
        handler(invoke)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_terminal_recorder_failures_release_the_mini_recording_guard() {
        assert!(recording_ended(&AppError::new("mediaSaveFailed", "", false)));
        assert!(recording_ended(&AppError::new("recordingCodecChanged", "", false)));
        assert!(!recording_ended(&AppError::new("timeout", "", true)));
        assert!(!recording_ended(&AppError::stale()));
    }

    #[test]
    fn mini_admission_limits_distinct_devices_without_a_duplicate_slot() {
        assert!(admission(["a", "b", "c"].into_iter(), "d").is_ok());
        assert!(admission(["a", "b", "c"].into_iter(), "b").is_err());
        assert!(admission(["a", "b", "c", "d"].into_iter(), "e").is_err());
        assert!(lookup("main").is_err());
        assert!(lookup("camera-mini-forged").is_err());
    }
    #[test]
    fn mini_commands_are_narrow() {
        assert!(allows("touch_window_move") && allows("camera_mini_read") && allows("camera_decode_open"));
        for cmd in [
            "open_camera_mini",
            "return_camera_mini",
            "set_property",
            "camera_command",
            "start_camera",
            "monitor_command",
            "app_settings",
            "change_camera_power",
            "camera_mini_read_other",
        ] {
            assert!(!allows(cmd));
        }
    }
    #[test]
    fn placement_roundtrip_clamps_work_area_in_physical_pixels() {
        let p = Placement {
            display: "removed".into(),
            x: 3000.,
            y: -88.,
            width: 420.,
            pinned: false,
            ratio: DEFAULT_RATIO,
        };
        let data = serde_json::to_vec(&p).unwrap();
        let saved: Placement = serde_json::from_slice(&data).unwrap();
        assert_eq!(fit(&saved, 1920, 1040, 1.5), (1290, 0, 630, 354));
        assert!(!saved.pinned);
        assert_eq!(
            fit(
                &Placement {
                    width: 1.,
                    ..p.clone()
                },
                920,
                640,
                1.
            ),
            (600, 0, 320, 180)
        );
        assert_eq!(
            fit(&Placement { ratio: 0.5, ..p }, 800, 600, 1.),
            (500, 0, 300, 600)
        );
    }
}
