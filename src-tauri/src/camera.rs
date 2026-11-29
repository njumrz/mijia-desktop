//! Scoped MISS media, recording and verified camera operations. No arbitrary endpoints.
//! CS2/MISS framing derived from Xiaomi Camera Viewer/go2rtc (MIT); see notices.
pub mod auxiliary;
pub(crate) mod cloud_live;
pub mod cloud_media;
pub(crate) mod cloud_mp4;
mod connect;
pub mod doorbell_cloud;
pub mod events;
pub mod media_control;
mod mp4;
pub mod power;
pub mod profiles;
pub mod queue;
mod rdt;
mod record_cache;
mod record_writer;
mod relay;
mod relay_list;
mod relay_table;
pub mod saved_media;
mod shared_live;
pub mod startup;
mod transport;
mod session;
mod tutk25;
mod legacy;
#[cfg(windows)]
mod lan;
#[cfg(windows)]
mod network_health;
mod ts;
use crate::{
    cloud::Cloud,
    error::{AppError, CameraDiagnostic, CameraStage, Result},
    models::{Device, Home},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20::cipher::{KeyIvInit, StreamCipher};
use ring::{agreement, rand::SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    net::Ipv4Addr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::sync_channel,
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const SESSION_READ_BATCH: usize = 12;
const LIVE_FRAME_TIMEOUT: Duration = Duration::from_secs(25);

pub fn category_supported(device: &Device) -> bool {
    matches!(
        device
            .spec_type
            .as_deref()
            .and_then(|s| s.split(':').nth(3)),
        Some("camera" | "video-doorbell" | "doorbell")
    ) || device.model.contains(".camera.")
        || device.model.contains(".cateye.")
}
fn err(kind: &str, message: &str) -> AppError {
    let retryable = !matches!(
        kind,
        "videoUnsupported"
            | "videoProtocolUnsupported"
            | "videoNegotiationInvalid"
            | "videoLegacyUnsupported"
            | "videoLegacyCredentials"
            | "videoCodecUnsupported"
            | "videoLensChannelUnsupported"
            | "videoAuthRejected"
            | "videoTutkRemoteUnavailable"
            | "videoTutkDiscoveryMismatch"
    );
    AppError::new(kind, message, retryable)
}

pub(crate) fn at_stage(mut error: AppError, stage: CameraStage) -> AppError {
    if error.camera_diagnostic.is_some()
        || matches!(error.kind.as_str(), "authExpired" | "staleContext" | "permissionDenied" | "forbidden" | "offline")
    {
        return error;
    }
    let summary = match stage {
        CameraStage::Spec => "摄像机描述读取失败",
        CameraStage::Power => "摄像机休眠状态读取失败",
        CameraStage::Wake => "摄像机媒体唤醒失败",
        CameraStage::HomeInventory => "家庭摄像机目录读取失败",
        CameraStage::SharedInventory => "共享摄像机目录读取失败",
        CameraStage::Negotiation => "小米视频协商失败",
        CameraStage::LegacyCredentials => "旧版摄像机鉴权信息读取失败",
        CameraStage::Transport => "摄像机视频传输连接失败",
        CameraStage::MediaPacket => "摄像机视频包格式无效",
        CameraStage::CloudStart => "云直播请求失败",
        CameraStage::CloudReceipt => "云直播开流响应异常",
        CameraStage::CloudPlaylist => "云直播列表读取失败",
        CameraStage::CloudSegment => "云直播分片读取失败",
    };
    let business_code = error.cloud_business_code.filter(|code| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(code));
    error.message = if let Some(code) = business_code {
        format!("{summary}（代码 {code}）。")
    } else {
        format!("{summary}。")
    };
    if matches!(error.kind.as_str(), "protocol" | "videoProtocol" | "videoMediaPacketInvalid") {
        error.retryable = false;
    }
    error.camera_diagnostic = Some(CameraDiagnostic { battery_wake: None, stage, business_code, protocol_id: None, initial_vendor: None, tutk_version: None, legacy_mode: None, network: None });
    error
}

fn invalid_negotiation() -> AppError {
    at_stage(err("videoNegotiationInvalid", "小米服务返回的视频连接信息无效。"), CameraStage::Negotiation)
}

fn oversized_media_packet() -> AppError {
    let mut error = at_stage(err("videoMediaPacketTooLarge", ""), CameraStage::MediaPacket);
    error.message = "摄像机视频包超过传输限制。".into();
    error.retryable = false;
    error
}

// The carrier has already framed the message. A live viewer can skip a
// bounded number of invalid packets. Never introduce a silent recording gap.
#[derive(Default)]
struct MediaGaps(u8);
impl MediaGaps {
    fn admit(&mut self, packet: Result<Option<(u8, Vec<u8>)>>, playback: bool, recording: bool)
        -> Result<Option<(u8, Vec<u8>)>> {
        let error = match packet {
            Ok(Some((2, data))) if data.len() > transport::MEDIA_LIMIT => oversized_media_packet(),
            Err(e) => media_packet_error(e),
            other => return other,
        };
        if error.kind != "videoMediaPacketTooLarge" || playback || recording || self.0 >= 2 {
            return Err(error);
        }
        self.0 += 1;
        Ok(None)
    }
}

fn media_packet_error(mut error: AppError) -> AppError {
    if matches!(error.kind.as_str(), "protocol" | "videoProtocol") {
        error.kind = "videoMediaPacketInvalid".into();
        return at_stage(error, CameraStage::MediaPacket);
    }
    error
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Protocol {
    Tutk = 1,
    Cs2 = 4,
}

fn protocol(response: &serde_json::Value) -> Result<Protocol> {
    match response.pointer("/vendor/vendor").and_then(|value| value.as_u64()) {
        Some(1) => Ok(Protocol::Tutk),
        Some(4) => Ok(Protocol::Cs2),
        Some(protocol @ 1..=255) => {
            let mut error = err("videoProtocolUnsupported", &format!("视频传输协议尚未接入（协议 {protocol}）。"));
            error.camera_diagnostic = Some(CameraDiagnostic { battery_wake: None,
                stage: CameraStage::Negotiation,
                initial_vendor: None,
                business_code: None,
                protocol_id: Some(protocol as u8),
                tutk_version: None,
                legacy_mode: None,
                network: None,
            });
            Err(error)
        }
        _ => Err(invalid_negotiation()),
    }
}

fn live_negotiation_error(error: AppError) -> AppError {
    let mut error = error;
    error.kind = match error.kind.as_str() {
        "network" => "videoCloudNetwork",
        "cloud" if error.retryable => "videoCloudService",
        "cloud" => "videoCloudRejected",
        "protocol" => return invalid_negotiation(),
        _ => return error,
    }.into();
    at_stage(error, CameraStage::Negotiation)
}

fn unrecognized_video_codec(codec: u32) -> bool {
    // The MISS media header uses distinct video and audio codec ranges.
    (1..1024).contains(&codec) && !matches!(codec, 4 | 5)
}

fn video_codec_unsupported() -> AppError {
    err("videoCodecUnsupported", "此镜头的视频编码暂不支持。")
}
#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionPreference {
    #[default]
    Auto,
    Direct,
    Relay,
}

pub struct Config {
    protocol: Protocol,
    tutk_remote: Option<crate::error::CameraTutkRemote>,
    read_only: bool,
    initial_vendor: Option<u8>,
    model: String,
    firmware: Option<String>,
    quality: u8,
    host: Option<Ipv4Addr>,
    uid: Option<Zeroizing<String>>,
    servers: Vec<Ipv4Addr>,
    auth: LiveAuth,
    startup: Option<startup::Startup>,
    pub(crate) connection_preference: ConnectionPreference,
    privacy: Option<(Arc<power::PrivacyGate>, u64)>,
    opening_stop: Option<Arc<AtomicBool>>,
    share_scope: Option<shared_live::Scope>,
    cloud_live: Option<Box<cloud_live::Request>>,
    prior: Option<CameraDiagnostic>,
}
struct MissAuth {
    key: Zeroizing<[u8; 32]>,
    public: String,
    sign: Zeroizing<String>,
}

enum LiveAuth {
    Miss(MissAuth),
    Legacy(legacy::Auth),
}

fn battery_wake_method(model: &str) -> Option<&'static str> {
    if model == "madv.cateye.mi3iot" {
        // Original plugin 1008668-v11: Config dispatch 10715 -> 11255,
        // statusHelper.wakeup.wifiMethod.name. This model wakes its host,
        // while its Wi-Fi controller already reports the inventory online.
        Some("wakeup_host")
    } else if model.contains(".cateye.") {
        Some("wakeup")
    } else {
        None
    }
}
fn battery_wake_request(model: &str) -> Option<serde_json::Value> {
    let method = battery_wake_method(model)?;
    if model == "madv.cateye.mi3iot" {
        // The plugin's arg is {params:{video:"1"}}. The original Android
        // RnPluginHostApiProviderImpl.o00Ooo0o writes that whole arg into the
        // RPC params field, and includes the exact model. See the retained
        // doorbell-live-provider-call REA evidence and doorbell-live-fix.md.
        Some(json!({"id":1,"method":method,"model":model,"params":{"params":{"video":"1"}}}))
    } else {
        Some(json!({"id":1,"method":method,"params":{"video":"1"}}))
    }
}
impl Config {
    fn miss(&self) -> Result<&MissAuth> {
        match &self.auth {
            LiveAuth::Miss(credentials) => Ok(credentials),
            LiveAuth::Legacy(_) => Err(invalid_negotiation()),
        }
    }

    fn legacy(&self) -> Option<&legacy::Auth> {
        match &self.auth {
            LiveAuth::Legacy(credentials) => Some(credentials),
            LiveAuth::Miss(_) => None,
        }
    }

    pub(crate) fn uses_cloud_live(&self) -> bool {
        self.cloud_live.is_some()
    }

    pub(crate) fn uses_legacy(&self) -> bool {
        self.legacy().is_some()
    }

    pub(crate) fn legacy_scope_current(
        &self, cloud: &Cloud, home: &Home, device: &Device, panel: &crate::models::DevicePanel,
    ) -> bool {
        !self.uses_legacy() || legacy::eligible(cloud, home, device, panel)
    }

    pub(crate) fn select_connection(&mut self, preference: ConnectionPreference) -> Result<()> {
        if preference != ConnectionPreference::Auto && self.protocol != Protocol::Cs2 {
            return Err(err("videoTransportUnavailable", "此摄像机不支持手动切换连接方式。"));
        }
        self.connection_preference = preference;
        Ok(())
    }

    pub(crate) fn share_live(&mut self, cloud: Arc<Cloud>, home: &str, device: &Device) {
        self.share_scope = Some(shared_live::Scope::new(cloud, home, device));
    }
    pub(crate) fn cancellable(&mut self, stop: Arc<AtomicBool>) {
        self.opening_stop = Some(stop);
    }
    pub(crate) fn monitor_startup(&mut self, startup: startup::Startup) {
        self.startup = Some(startup);
    }
    pub fn select_quality(&mut self, quality: &str) -> Result<()> {
        if self.legacy().is_some() && legacy::profile(&self.model, self.firmware.as_deref()).is_none() {
            return Ok(());
        }
        self.quality = media_control::quality_value_for(&self.model, self.firmware.as_deref(), quality)?;
        Ok(())
    }
}
pub(crate) async fn resolve_camera_host(cloud: &Cloud, home: &Home, device: &Device) -> Result<Option<Ipv4Addr>> {
    if device.is_individually_shared() || home.is_shared_devices() {
        shared_camera_host(cloud, device).await
    } else {
        Ok(inventory_hosts(cloud, home).await?.get(&device.did).copied())
    }
}

pub(crate) async fn open_live(
    cloud: &Cloud,
    home: &Home,
    device: &Device,
    panel: &crate::models::DevicePanel,
    host: Option<Ipv4Addr>,
    reading: &power::Reading,
    intent: power::PlaybackIntent,
    gate: Arc<power::PrivacyGate>,
    revision: u64,
    current: impl Fn() -> bool,
) -> Result<Config> {
    use power::PrivacyState;
    let started = Instant::now();
    let check = || {
        if !current() {
            return Err(AppError::stale());
        }
        gate.check(revision)
    };
    check()?;
    // A whole-wall open may be manual, but it never carries a single-device wake.
    let can_wake = intent.manual && intent.single_wake && reading.privacy == PrivacyState::Allowed
        && owns_battery_camera(cloud, home, device, panel);
    if let Some(request) = can_wake.then(|| battery_wake_request(&device.model)).flatten() {
        cloud.request(&format!("/home/rpc/{}", device.control_did()), request).await
            .map_err(|e| at_stage(e, CameraStage::Wake))?;
        check()?;
    }

    let mut result = negotiate_with_host(cloud, device, host, &check).await;
    check()?;
    let legacy_offer = result.as_ref().err().is_some_and(|error| {
        legacy::can_offer(error, cloud, home, device, panel)
    });
    if let Err(error) = &mut result {
        let code = error.cloud_business_code;
        if !legacy_offer && error.kind == "videoCloudRejected" && reading.privacy == PrivacyState::Allowed
            && owns_battery_camera(cloud, home, device, panel)
            && code.and_then(|code| profiles::wake_property(panel, code)).is_some()
        {
            // An automatic open can offer manual retry but must never wake a camera.
            // videoCloudRejected is excluded from automatic stream retries.
            if !intent.single_wake {
                error.retryable = true;
            } else if let Some(code) = code {
                let mut prior = error.camera_diagnostic.clone();
                let mark = |prior:&mut Option<CameraDiagnostic>,stage| if let Some(d) = prior.as_mut() { d.battery_wake = Some(stage); };
                mark(&mut prior,"profile");
                // The gate belongs to one signed-in device. Other viewers may join
                // the boot wait, but must not repeat a write with an unknown result.
                let mut wake = gate.1.lock().await;
                check()?;
                let mut ready = false;
                if let Some(attempt) = wake.as_ref() {
                    if attempt.home==home.id && attempt.revision==revision && attempt.model==device.model &&
                        (attempt.when.elapsed() < Duration::from_secs(9) || attempt.when >= started) {
                        ready = attempt.acknowledged;
                        mark(&mut prior,if ready { "acknowledged" } else { "submitted" });
                    } else { *wake = None; }
                }
                if wake.is_none() {
                    let mut submitted = false;
                    ready = wake_battery_camera(cloud, device, panel, code, started, &check, || {
                        submitted = true;
                        *wake = Some(power::WakeAttempt { home:home.id.clone(), model:device.model.clone(), revision,
                            when:Instant::now(), acknowledged:false });
                    }).await.map_err(|mut failure| {
                        if submitted { mark(&mut prior,"submitted"); }
                        failure.camera_prior_diagnostic = prior.clone();
                        failure
                    })?;
                    if let Some(attempt)=wake.as_mut() {
                        attempt.acknowledged=ready;
                        attempt.when=Instant::now();
                    }
                }
                let sent = wake.as_ref().map(|attempt|attempt.when);
                drop(wake);
                if ready {
                    let elapsed = sent.map(|t|t.elapsed()).unwrap_or_default();
                    let delay = Duration::from_secs(5).saturating_sub(elapsed);
                    let deadline = tokio::time::Instant::now() + delay;
                    while tokio::time::Instant::now() < deadline {
                        check()?;
                        tokio::time::sleep_until(deadline.min(tokio::time::Instant::now()+Duration::from_millis(100))).await;
                    }
                    check()?;
                    if let Some(d) = prior.as_mut() { d.battery_wake=Some("renegotiated"); }
                    result = negotiate_with_host(cloud, device, host, &check).await;
                    match &mut result {
                        Err(failure) => failure.camera_prior_diagnostic = prior,
                        Ok(config) => config.prior = prior,
                    }
                } else {
                    error.camera_diagnostic = prior;
                }
            }
        }
    }
    check()?;
    let result = match result {
        Err(error) if legacy_offer => {
            let result = Box::pin(legacy::negotiate(cloud, device, host)).await;
            check()?;
            result.map(|mut config| {
                config.prior = error.camera_diagnostic.clone();
                config
            }).map_err(|mut failure| {
                failure.camera_prior_diagnostic = error.camera_diagnostic;
                failure
            })
        }
        result => result,
    };
    result.map(|mut config| {
        config.privacy = Some((gate, revision));
        if config.prior.is_none() {
            config.prior = reading.prior.as_ref().and_then(|prior| prior.camera_diagnostic.clone());
        }
        config
    }).map_err(|mut error| {
        if error.camera_prior_diagnostic.is_none() {
            error.camera_prior_diagnostic = reading.prior.as_ref().and_then(|prior| prior.camera_diagnostic.clone());
        }
        error
    })
}

fn owns_battery_camera(cloud: &Cloud, home: &Home, device: &Device, panel: &crate::models::DevicePanel) -> bool {
    let owner = &cloud.credentials.user_id;
    !owner.is_empty() && !home.shared && !home.virtual_shared && home.owner_id == *owner
        && device.owner_id.as_ref().is_none_or(|id| id == owner)
        && device.online && device.unsupported_reason.is_none() && !device.shared_read_only && !device.is_individually_shared()
        && device.split_route.is_none() && device.control_service_id.is_none()
        && device.spec_type.as_ref().is_none_or(|spec| Some(spec) == panel.spec_type.as_ref())
        && panel.route_did.is_none() && panel.did == device.did && panel.model == device.model
}

async fn wake_battery_camera(
    cloud: &Cloud,
    device: &Device,
    panel: &crate::models::DevicePanel,
    code: i64,
    started: Instant,
    check: impl Fn() -> Result<()>,
    on_submit:impl FnOnce(),
) -> Result<bool> {
    // Reserve the boot delay and another negotiation within the 18 s opening budget.
    if started.elapsed() >= Duration::from_secs(9) || device.model != panel.model
        || device.did != panel.did || device.is_individually_shared()
        || device.shared_read_only || device.control_did() != device.did
        || panel.control_did() != device.control_did()
    {
        return Ok(false);
    }
    let Some(property) = profiles::wake_property(panel, code) else { return Ok(false) };
    check()?;
    let rows = cloud.read_panel_property(panel, property.siid, property.piid).await
        .map_err(|e| at_stage(e, CameraStage::Wake))?;
    let value = power::read_value(panel, property, &rows).map_err(|mut error| {
        error.camera_diagnostic = None;
        at_stage(error, CameraStage::Wake)
    })?;
    if !value.as_u64().is_some_and(|value| value <= 2)
        || !property.value_list.as_ref().is_some_and(|values| values.iter().any(|entry| &entry.value == value))
    {
        return Err(at_stage(AppError::new("cameraWakeValue", "媒体唤醒属性值无效。", false), CameraStage::Wake));
    }
    check()?;
    if started.elapsed() >= Duration::from_secs(9) {
        return Ok(false);
    }
    on_submit();
    let code = Box::pin(cloud.write_panel_property(panel, property.siid, property.piid, value.clone())).await
        .map_err(|e| at_stage(e, CameraStage::Wake))?;
    if code != 0 {
        let mut error = AppError::device(code);
        error.cloud_business_code = Some(code);
        return Err(at_stage(error, CameraStage::Wake));
    }
    check()?;
    Ok(true)
}

pub(crate) async fn shared_camera_host(cloud: &Cloud, device: &Device) -> Result<Option<Ipv4Addr>> {
    cloud.shared_camera_host_for(device).await.map_err(|error| at_stage(error, CameraStage::SharedInventory))
}

pub(crate) async fn inventory_hosts(
    cloud: &Cloud,
    home: &Home,
) -> Result<std::collections::BTreeMap<String, Ipv4Addr>> {
    if home.is_shared_devices() {
        return cloud.shared_camera_hosts().await.map_err(|error| at_stage(error, CameraStage::SharedInventory));
    }
    read_home_camera_hosts(cloud, home).await.map_err(|error| at_stage(error, CameraStage::HomeInventory))
}

async fn read_home_camera_hosts(cloud: &Cloud, home: &Home) -> Result<std::collections::BTreeMap<String, Ipv4Addr>> {
    // Resolve the endpoint exclusively from this authenticated home inventory.
    let mut cursor = String::new();
    let mut hosts = std::collections::BTreeMap::new();
    let mut cursors = std::collections::HashSet::new();
    for _ in 0..100 {
        let mut query = json!({"home_owner":home.owner_id.parse::<u64>().map_err(|_|AppError::protocol())?,"home_id":home.id.parse::<u64>().map_err(|_|AppError::protocol())?,"limit":200,"get_split_device":true,"support_smart_home":true});
        if !cursor.is_empty() {
            query["start_did"] = json!(cursor);
        }
        let page = cloud.request("/v2/home/home_device_list", query).await?;
        let (rows, more) = crate::models::optional_page(&page, "device_info", 200)?;
        for row in rows {
            if let Some(ip) = row["localip"]
                .as_str()
                .and_then(|s| s.parse::<Ipv4Addr>().ok())
                .filter(|ip| ip.is_private() && !ip.is_broadcast())
            {
                hosts.insert(crate::models::id(&row["did"]), ip);
            }
        }
        if !more {
            return Ok(hosts);
        }
        let next = crate::models::id(&page["max_did"]);
        if next.is_empty() || next.len() > 256 || !cursors.insert(next.clone()) {
            return Err(AppError::protocol());
        }
        cursor = next;
    }
    Err(AppError::protocol())
}
async fn negotiate_with_host(
    cloud: &Cloud,
    device: &Device,
    host: Option<Ipv4Addr>,
    check: &impl Fn() -> Result<()>,
) -> Result<Config> {
    let first = match negotiate_offer(cloud, device, host, Offer::Standard).await {
        Ok(config) => return Ok(config),
        Err(error) => error,
    };
    // Only an explicit incompatible carrier on a verified v3 permits a
    // narrower capability offer. Never repeat a wake, auth or stream action.
    let initial_vendor = first.camera_diagnostic.as_ref().and_then(|d| d.protocol_id);
    if first.kind != "videoProtocolUnsupported"
        || !matches!(initial_vendor, Some(3 | 6))
        || device.model != "mijia.camera.v3"
        || profiles::firmware_eligibility(&device.model, device.firmware_version.as_deref()) != Some(true)
    {
        return Err(first);
    }
    check()?;
    // A new X25519 pair is required. Do not reuse any data from the first
    // response, even if both replies contain the same connection fields.
    let result = negotiate_offer(cloud, device, host, Offer::Compatible).await;
    check()?;
    match result {
        Ok(mut config) => {
            config.initial_vendor = initial_vendor;
            Ok(config)
        }
        Err(mut error) => {
            if let Some(diagnostic) = &mut error.camera_diagnostic {
                diagnostic.initial_vendor = initial_vendor;
            }
            Err(error)
        }
    }
}

#[derive(Clone, Copy)]
enum Offer {
    Standard,
    Compatible,
    RemoteCs2,
}

async fn negotiate_offer(
    cloud: &Cloud,
    device: &Device,
    host: Option<Ipv4Addr>,
    capabilities: Offer,
) -> Result<Config> {
    if !category_supported(device) {
        return Err(err("videoUnsupported", "此设备没有已接入的实时视频协议。"));
    }
    if !device.online {
        return Err(err("offline", "摄像机离线。"));
    }
    let (private, public) = camera_keypair()?;
    let mut offer = json!({"app_pubkey":public,"did":device.did,"support_vendors":"TUTK_CS2_MTP"});
    // MISS encodes the TUTK opt-out as a string. Only the second,
    // off-LAN offer excludes the already attempted TUTK transport.
    match capabilities {
        Offer::Standard => {}
        Offer::Compatible => {
            offer["support_vendors"] = json!("TUTK_CS2");
            offer["obsolete_tutk"] = json!("0");
        }
        Offer::RemoteCs2 => {
            offer["support_vendors"] = json!("CS2");
            offer["obsolete_tutk"] = json!("1");
        }
    }
    let response = cloud
        .request("/v2/device/miss_get_vendor", offer)
        .await
        .map_err(live_negotiation_error)?;
    let protocol = protocol(&response)?;
    let invalid_offer = || {
        let mut error = invalid_negotiation();
        if let Some(diagnostic) = &mut error.camera_diagnostic {
            diagnostic.protocol_id = Some(protocol as u8);
        }
        error
    };
    let shared = camera_shared_key(private, &response["public_key"]).ok_or_else(invalid_offer)?;
    let sign = response["sign"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 4096)
        .ok_or_else(invalid_offer)?;
    let uid = response["vendor"]["vendor_params"]["p2p_id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 64)
        .map(|s| Zeroizing::new(s.to_owned()));
    if protocol == Protocol::Tutk && !uid.as_deref().is_some_and(|value| tutk25::valid_uid(value)) {
        return Err(invalid_offer());
    }
    if host.is_none() && uid.is_none() {
        return Err(err(
            "videoTransportUnavailable",
            "小米云未返回可用的视频连接信息。",
        ));
    }
    let servers = if protocol == Protocol::Cs2 {
        response["vendor"]["vendor_params"]["init_string"]
            .as_str().map(relay_list::servers).unwrap_or_default()
    } else {
        Vec::new()
    };
    Ok(Config {
        protocol,
        read_only: device.shared_read_only,
        tutk_remote: (protocol == Protocol::Tutk).then(|| tutk25::remote_eligibility(
            &cloud.credentials.region, &device.model, device.firmware_version.as_deref(),
            uid.as_deref().map_or("", String::as_str),
        )),
        initial_vendor: None,
        model: device.model.clone(),
        firmware: device.firmware_version.clone(),
        quality: 0,
        host,
        uid,
        servers,
        auth: LiveAuth::Miss(MissAuth {
            key: shared,
            public,
            sign: Zeroizing::new(sign.to_owned()),
        }),
        startup: None,
        connection_preference: ConnectionPreference::Auto,
        privacy: None,
        opening_stop: None,
        share_scope: None,
        cloud_live: None,
        prior: None,
    })
}
fn camera_keypair() -> Result<(agreement::EphemeralPrivateKey, String)> {
    let private = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &SystemRandom::new())
        .map_err(|_| invalid_negotiation())?;
    let public = private.compute_public_key().map_err(|_| invalid_negotiation())?;
    let public = public.as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    Ok((private, public))
}

fn camera_shared_key(private: agreement::EphemeralPrivateKey, public: &serde_json::Value) -> Option<Zeroizing<[u8; 32]>> {
    let raw = public.as_str().filter(|value| value.len() == 64 && value.is_ascii())?;
    let mut peer = [0; 32];
    for (index, byte) in peer.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&raw[index * 2..index * 2 + 2], 16).ok()?;
    }
    agreement::agree_ephemeral(
        private,
        &agreement::UnparsedPublicKey::new(&agreement::X25519, peer),
        |secret| {
            let key = salsa20::hsalsa::<salsa20::cipher::consts::U10>(secret.into(), &[0u8; 16].into());
            Zeroizing::new(<[u8; 32]>::from(key))
        },
    ).ok()
}

fn authenticate(
    connection: &mut session::Connection,
    config: &Config,
    stop: &AtomicBool,
    budget: Duration,
) -> Result<()> {
    if stop.load(Ordering::Acquire) {
        return Err(AppError::stale());
    }
    let miss = config.miss()?;
    let auth =
        json!({"public_key":miss.public,"sign":&*miss.sign,"uuid":"","support_encrypt":0})
            .to_string();
    let mut command = 0x100u32.to_be_bytes().to_vec();
    command.extend_from_slice(auth.as_bytes());
    connection.command(&command)?;
    let deadline = Instant::now() + budget;
    loop {
        if stop.load(Ordering::Acquire) {
            return Err(AppError::stale());
        }
        if Instant::now() > deadline {
            return Err(err("videoAuthTimeout", "摄像机未完成视频鉴权。"));
        }
        if let Some((0, data)) = connection.next()? {
            if config.protocol == Protocol::Tutk && !data.starts_with(&0x101u32.to_be_bytes()) {
                continue;
            }
            if data.len() >= 4
                && serde_json::from_slice::<serde_json::Value>(&data[4..])
                    .ok()
                    .is_some_and(|v| v["result"] == "success")
            {
                break;
            }
            return Err(err("videoAuthRejected", "摄像机拒绝了本次视频会话。"));
        }
    }
    Ok(())
}
fn crypt(data: &[u8], key: &[u8; 32], nonce: &[u8]) -> Result<Vec<u8>> {
    if nonce.len() != 8 {
        return Err(AppError::protocol());
    }
    let mut iv = [0u8; 12];
    iv[4..].copy_from_slice(nonce);
    let mut output = data.to_vec();
    chacha20::ChaCha20::new(key.into(), (&iv).into()).apply_keystream(&mut output);
    Ok(output)
}
fn encoded(cmd: u32, body: &str, key: &[u8; 32]) -> Result<Vec<u8>> {
    let mut plain = cmd.to_be_bytes().to_vec();
    plain.extend_from_slice(body.as_bytes());
    encoded_payload(&plain, key)
}

fn encoded_payload(plain: &[u8], key: &[u8; 32]) -> Result<Vec<u8>> {
    let nonce = rand::random::<[u8; 8]>();
    let mut out = 0x1001u32.to_be_bytes().to_vec();
    out.extend_from_slice(&nonce);
    out.extend(crypt(plain, key, &nonce)?);
    Ok(out)
}
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    controls: Option<media_control::LiveControls>,
    transport: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_vendor: Option<u8>,
    network_packets: u64,
    reassembly_drops: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reassembly_reordered: Option<u64>,
    queue_drops: u64,
    first_packet_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol_id: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tutk_version: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lan_status: Option<connect::LanStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    candidates_count: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    same_subnet: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_start_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_control_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_video_packet_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_keyframe_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_eligibility: Option<crate::error::CameraTutkRemote>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relay_status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video_session_ready: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_offer: Option<cloud_live::RemoteOffer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    legacy_mode: Option<crate::error::CameraLegacyMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloud_read: Option<cloud_live::CloudRead>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_quality: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receive_bytes_per_second: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens_id: Option<u8>,
    pub media_generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyframe: Option<bool>,
    pub stream_revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub talk_revision: Option<u64>,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AppError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) prior: Option<CameraDiagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) evidence: Option<MediaEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<saved_media::SavedMedia>,
}
impl Event {
    pub(crate) fn state(state: &'static str) -> Self {
        Self {
            live_quality: None,
            receive_bytes_per_second: None,
            lens_id: None,
            media_generation: 0,
            keyframe: None,
            stream_revision: 0,
            talk_revision: None,
            state,
            data: None,
            codec: None,
            error: None,
            prior: None,
            evidence: None,
            sample_rate: None,
            timestamp: None,
            file: None,
        }
    }
}
struct LensStream {
    mux: ts::Mux,
    format: mp4::Parameters,
    last_frame: Instant,
    needs_keyframe: bool,
    revision_pending: bool,
    revision: u64,
    unavailable_since: Option<Instant>,
    codec_unsupported: bool,
    bad_preview_frames: u8,
    quality: Option<u8>,
    quality_keyframes: u8,
}
impl LensStream {
    fn new() -> Self {
        Self {
            mux: ts::Mux::default(),
            format: mp4::Parameters::default(),
            last_frame: Instant::now(),
            needs_keyframe: true,
            revision_pending: false,
            revision: 0,
            unavailable_since: None,
            codec_unsupported: false,
            bad_preview_frames: 0,
            quality: None,
            quality_keyframes: 0,
        }
    }
    fn reset(&mut self) {
        let revision = self.revision.wrapping_add(1);
        *self = Self::new();
        self.revision = revision;
    }
    fn mark_unavailable(&mut self, now: Instant) -> bool {
        if self.unavailable_since.is_some() {
            return false;
        }
        self.unavailable_since = Some(now);
        self.needs_keyframe = true;
        self.revision_pending = true;
        self.quality_keyframes = 0;
        true
    }
    fn ready_for_preview(&self, codec: u32, keyframe: bool, playback: bool) -> bool {
        // A random-access picture can arrive before its parameter sets.
        !self.needs_keyframe || keyframe && (playback || codec != 5 || self.format.has_hevc_parameters())
    }

    fn recover_preview(&mut self, error: &AppError, playback: bool, recording: bool) -> bool {
        if !matches!(error.kind.as_str(), "videoFrameMalformed" | "videoFrameTooLarge")
            || (!recording && (playback || self.bad_preview_frames >= 2)) {
            return false;
        }
        // This frame has already reached the recorder. A preview mux error
        // must not end an otherwise healthy original-media recording.
        if recording { self.last_frame = Instant::now(); }
        self.bad_preview_frames = self.bad_preview_frames.saturating_add(1);
        self.needs_keyframe = true;
        self.revision_pending = true;
        self.quality_keyframes = 0;
        true
    }
    fn received_frame(&mut self, now: Instant) {
        self.bad_preview_frames = 0;
        self.last_frame = now;
        self.unavailable_since = None;
        self.codec_unsupported = false;
    }
}
#[test]
fn raw_media_limits_are_independent_of_preview_and_cannot_silently_truncate_recordings() {
    let mut gaps = MediaGaps::default();
    let oversized = || Ok(Some((2, vec![0; transport::MEDIA_LIMIT + 1])));
    assert!(gaps.admit(oversized(), false, false).unwrap().is_none());
    assert!(gaps.admit(Ok(None), false, false).unwrap().is_none());
    assert!(gaps.admit(Err(oversized_media_packet()), false, false).unwrap().is_none());
    assert_eq!(gaps.admit(oversized(), false, false).unwrap_err().kind, "videoMediaPacketTooLarge");
    for (playback, recording) in [(true, false), (false, true)] {
        let error = MediaGaps::default().admit(oversized(), playback, recording).unwrap_err();
        assert_eq!(error.kind, "videoMediaPacketTooLarge");
        assert!(!error.retryable);
    }
    assert_eq!(MediaGaps::default().admit(Err(AppError::protocol()), false, false).unwrap_err().kind,
        "videoMediaPacketInvalid");
    let rdt = Ok(Some((1, vec![0; transport::MEDIA_LIMIT + 1])));
    assert!(gaps.admit(rdt, false, false).unwrap().is_some());
}

#[test]
fn malformed_live_frames_wait_for_a_keyframe_with_a_bounded_budget() {
    let mut stream = LensStream::new();
    let error = err("videoFrameMalformed", "");
    assert!(!stream.recover_preview(&error, true, false));
    assert!(!stream.recover_preview(&video_codec_unsupported(), false, false));
    assert!(stream.recover_preview(&error, false, false));
    assert!(!stream.ready_for_preview(4,false,false));
    assert!(stream.ready_for_preview(4,true,false));
    assert!(stream.recover_preview(&error, false, false));
    assert!(!stream.recover_preview(&error, false, false));
    stream.received_frame(Instant::now());
    assert!(stream.recover_preview(&error, false, false));
}

/// A camera can have only one stream reader across the app's two windows.
/// A claim spans negotiation, streaming and the worker's final transport cleanup.
#[derive(Default)]
pub(crate) struct Connections {
    active: Mutex<std::collections::HashMap<String, ActiveConnection>>,
    privacy: Mutex<std::collections::HashMap<(String, String, String), Arc<power::PrivacyGate>>>,
}

struct ActiveConnection {
    owner: String,
    live: Option<std::sync::Weak<shared_live::Stream>>,
}

pub(crate) struct ConnectionClaim {
    connections: Arc<Connections>,
    did: String,
    cloud: Arc<Cloud>,
}

impl Connections {
    pub(crate) fn privacy(&self, cloud: &Cloud, device: &Device) -> Result<Arc<power::PrivacyGate>> {
        let key = (cloud.credentials.region.clone(), cloud.credentials.user_id.clone(), device.control_did().to_owned());
        let mut gates = self.privacy.lock().map_err(|_| AppError::stale())?;
        Ok(gates.entry(key).or_default().clone())
    }

    pub(crate) fn claim(
        self: &Arc<Self>,
        did: &str,
        owner: &str,
        cloud: Arc<Cloud>,
    ) -> Result<ConnectionClaim> {
        let mut active = self.active.lock().map_err(|_| AppError::stale())?;
        if active.contains_key(did) {
            return Err(AppError::new("cameraInUse", "摄像机正在另一个窗口播放。", false));
        }
        active.insert(did.to_owned(), ActiveConnection { owner: owner.into(), live: None });
        Ok(ConnectionClaim { connections: self.clone(), did: did.into(), cloud })
    }

    #[cfg(feature = "desktop")]
    pub(crate) fn owner(&self, did: &str) -> Option<String> {
        self.active.lock().ok()?.get(did).map(|entry| entry.owner.clone())
    }
}

impl ConnectionClaim {
    fn publish(&self, shared: &Arc<shared_live::Stream>) {
        if let Ok(mut active) = self.connections.active.lock() {
            if let Some(entry) = active.get_mut(&self.did) {
                entry.live = Some(Arc::downgrade(shared));
            }
        }
    }
}

impl Drop for ConnectionClaim {
    fn drop(&mut self) {
        if let Ok(mut active) = self.connections.active.lock() {
            active.remove(&self.did);
        }
    }
}

struct Session {
    id: String,
    home: String,
    generation: u64,
    did: String,
    stop: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    poll: Arc<AtomicU64>,
    started: Instant,
    rx: queue::Receiver,
    commands: std::sync::mpsc::SyncSender<media_control::Request>,
    terminal: Arc<Mutex<Option<Event>>>,
    terminal_delivered: AtomicBool,
    origin: Option<Arc<Cloud>>,
    live_viewer: Option<shared_live::Viewer>,
    shared_notice: bool,
    owner_notice: Option<Event>,
}
impl Session {
    fn release(&mut self) -> bool {
        if let Some(viewer) = &mut self.live_viewer { return viewer.release(); }
        self.stop.store(true, Ordering::Release);
        true
    }
}
#[cfg(feature = "desktop")]
#[derive(Clone, Copy)]
pub(crate) enum MiniHandoff<'a> {
    Open(&'a str),
    ReopenDetail(&'a str),
    Close,
}

#[derive(Default)]
pub struct Sessions(
    Mutex<Option<Session>>,
    AtomicU64,
    Mutex<Vec<Arc<AtomicBool>>>,
    Mutex<Option<Opening>>,
);
struct Opening {
    home: String,
    generation: u64,
    did: String,
    request: String,
    stop: std::sync::Weak<AtomicBool>,
}
fn check_viewer_poll(elapsed_ms: u64, last_poll_ms: u64) -> Result<()> {
    if elapsed_ms.saturating_sub(last_poll_ms) > 10000 {
        return Err(err(
            "videoReadTimeout",
            "视频画面读取暂时中断，请重新连接。",
        ));
    }
    Ok(())
}
fn check_viewer_activity(elapsed_ms: u64, poll: &AtomicU64, background: bool, resumed: bool) -> Result<()> {
    if background { return Ok(()); }
    if resumed { poll.fetch_max(elapsed_ms, Ordering::AcqRel); }
    check_viewer_poll(elapsed_ms, poll.load(Ordering::Acquire))
}
impl Sessions {
    pub(crate) fn reserve_opening(&self, home: &str, generation: u64, did: &str, id: Option<String>) -> Result<Arc<AtomicBool>> {
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if uuid::Uuid::parse_str(&id).is_err() { return Err(AppError::stale()); }
        let stop = Arc::new(AtomicBool::new(false));
        let mut opening = self.3.lock().map_err(|_| AppError::stale())?;
        if let Some(old) = opening.take().and_then(|attempt| attempt.stop.upgrade()) {
            old.store(true, Ordering::Release);
        }
        *opening = Some(Opening { home:home.into(), generation, did:did.into(), request:id, stop:Arc::downgrade(&stop) });
        Ok(stop)
    }

    pub(crate) fn finish_opening(&self, stop: &Arc<AtomicBool>) {
        if let Ok(mut opening) = self.3.lock() {
            if opening.as_ref().is_some_and(|attempt| attempt.stop.ptr_eq(&Arc::downgrade(stop))) {
                *opening = None;
            }
        }
    }
    pub(crate) fn cancel_opening(&self, key: Option<(&str, u64, &str, &str)>) -> bool {
        let Ok(mut opening) = self.3.lock() else { return false };
        let matches = opening.as_ref().is_some_and(|entry| {
            key.is_none_or(|(home, generation, did, id)| {
                entry.home == home && entry.generation == generation && entry.did == did && entry.request == id
            })
        });
        if matches {
            if let Some(stop) = opening.take().and_then(|attempt| attempt.stop.upgrade()) {
                stop.store(true, Ordering::Release);
                return true;
            }
        }
        false
    }

    pub(crate) fn subscribe_live(&self, connections: &Connections, cloud: Arc<Cloud>, home: &str,
        generation: u64, device: &Device, ticket: u64) -> Result<Option<String>> {
        let stream = {
            let active = connections.active.lock().map_err(|_| AppError::stale())?;
            active.get(&device.did).and_then(|entry| entry.live.as_ref()).and_then(std::sync::Weak::upgrade)
        };
        let Some(stream) = stream else { return Ok(None) };
        if !stream.scope.matches(&shared_live::Scope::new(cloud.clone(), home, device)) {
            return Ok(None);
        }
        let mut slot = self.0.lock().map_err(|_| AppError::stale())?;
        if !self.current(ticket) || slot.is_some() { return Err(AppError::stale()); }
        let Ok(subscription) = stream.add() else { return Ok(None) };
        let id = uuid::Uuid::new_v4().to_string();
        *slot = Some(Session {
            id: id.clone(), home: home.into(), generation, did: device.did.clone(),
            stop: stream.stop.clone(), done: stream.done.clone(), poll: stream.poll.clone(),
            started: stream.started, rx: subscription.queue, commands: sync_channel(1).0,
            terminal: subscription.terminal, terminal_delivered: AtomicBool::new(false),
            origin: Some(cloud), live_viewer: Some(subscription.viewer), shared_notice: true, owner_notice: None,
        });
        Ok(Some(id))
    }

    fn retiring(&self, done: Arc<AtomicBool>) {
        if let Ok(mut pending) = self.2.lock() {
            pending.retain(|d| !d.load(Ordering::Acquire));
            if !done.load(Ordering::Acquire) && !pending.iter().any(|d| Arc::ptr_eq(d, &done)) {
                pending.push(done);
            }
        }
    }
    pub(crate) fn pending_stops(&self) -> Vec<Arc<AtomicBool>> {
        self.2
            .lock()
            .map(|mut pending| {
                pending.retain(|d| !d.load(Ordering::Acquire));
                pending.clone()
            })
            .unwrap_or_default()
    }
    #[cfg(test)]
    pub(crate) fn hold_fixture_worker(&self) -> Arc<AtomicBool> {
        let done = self.0.lock().unwrap().as_ref().unwrap().done.clone();
        done.store(false, Ordering::Release);
        done
    }
    #[cfg(test)]
    pub(crate) fn fixture(
        home: &str,
        generation: u64,
        did: &str,
        id: &str,
    ) -> (Self, queue::Sender, Arc<AtomicBool>) {
        let sessions = Self::default();
        let (tx, rx) = queue::channel();
        let stop = Arc::new(AtomicBool::new(false));
        *sessions.0.lock().unwrap() = Some(Session {
            id: id.into(),
            home: home.into(),
            generation,
            did: did.into(),
            stop: stop.clone(),
            done: Arc::new(AtomicBool::new(true)),
            poll: Arc::new(AtomicU64::new(0)),
            started: Instant::now(),
            rx,
            commands: sync_channel(1).0,
            terminal: Arc::new(Mutex::new(None)),
            terminal_delivered: AtomicBool::new(false),
            origin: None,
            live_viewer: None,
            shared_notice: false, owner_notice: None,
        });
        (sessions, tx, stop)
    }
    pub async fn command(
        &self,
        home: &str,
        generation: u64,
        did: &str,
        id: &str,
        operation: media_control::Operation,
        recording: Option<media_control::RecordSettings>,
    ) -> Result<media_control::Reply> {
        let sender = self
            .0
            .lock()
            .map_err(|_| AppError::stale())?
            .as_ref()
            .filter(|s| {
                s.id == id
                    && s.home == home
                    && s.generation == generation
                    && s.did == did
                    && !s.stop.load(Ordering::Acquire)
                    && !s.done.load(Ordering::Acquire)
            })
            .filter(|s| !s.live_viewer.as_ref().is_some_and(shared_live::Viewer::is_mirror))
            .map(|s| s.commands.clone())
            .ok_or_else(AppError::stale)?;
        let (reply, result) = tokio::sync::oneshot::channel();
        sender
            .try_send(media_control::Request {
                operation,
                recording,
                reply,
            })
            .map_err(|_| err("cameraBusy", "摄像机会话正在处理其他请求。"))?;
        tokio::time::timeout(Duration::from_secs(30), result)
            .await
            .map_err(|_| err("cameraOperationTimeout", "摄像机操作等待超时。"))?
            .map_err(|_| err("cameraSessionClosed", "摄像机会话已关闭。"))?
    }
    pub fn owns(&self, home: &str, generation: u64, did: &str, id: &str) -> Result<()> {
        self.0
            .lock()
            .map_err(|_| AppError::stale())?
            .as_ref()
            .filter(|s| {
                s.id == id
                    && s.home == home
                    && s.generation == generation
                    && s.did == did
                    && !s.stop.load(Ordering::Acquire)
                    && !s.done.load(Ordering::Acquire)
            })
            .map(|_| ())
            .ok_or_else(AppError::stale)
    }
    /// Always acquire detail, then mini. Never transfer a monitor's control channel.
    #[cfg(feature = "desktop")]
    pub(crate) fn transfer_live(&self, mini: &Self, connections: &Connections,
        handoff: MiniHandoff<'_>, mini_id: &str, label: &str) -> Result<bool> {
        let mut detail = self.0.lock().map_err(|_| AppError::stale())?;
        let mut popup = mini.0.lock().map_err(|_| AppError::stale())?;
        let detail = detail.as_mut().ok_or_else(AppError::stale)?;
        let popup = popup.as_mut().ok_or_else(AppError::stale)?;
        if popup.id != mini_id || detail.home != popup.home || detail.did != popup.did
            || matches!(handoff, MiniHandoff::Open(id) | MiniHandoff::ReopenDetail(id) if detail.id != id)
            || detail.stop.load(Ordering::Acquire) || detail.done.load(Ordering::Acquire)
            || popup.stop.load(Ordering::Acquire) || popup.done.load(Ordering::Acquire) {
            return Err(AppError::stale());
        }
        let (from, to, owner) = if matches!(handoff, MiniHandoff::Open(_)) { (detail, popup, label) } else { (popup, detail, "main") };
        let a = from.live_viewer.as_ref().ok_or_else(AppError::stale)?;
        let b = to.live_viewer.as_ref().ok_or_else(AppError::stale)?;
        let stream = a.stream().clone();
        if !Arc::ptr_eq(&stream, b.stream()) { return Err(AppError::stale()); }
        // The monitor may own the stream, or detail may have already regained it.
        if a.is_mirror() && matches!(handoff, MiniHandoff::ReopenDetail(_)) { return Ok(false); }
        if !b.is_mirror() { return Err(AppError::stale()); }
        if a.is_mirror() { return Ok(false); }
        let mut active = connections.active.lock().map_err(|_| AppError::stale())?;
        let entry = active.get_mut(&from.did).filter(|e| e.live.as_ref().and_then(|s|s.upgrade())
            .is_some_and(|live| Arc::ptr_eq(&live, &stream))).ok_or_else(AppError::stale)?;
        let _delivery = stream.delivery.lock().map_err(|_| AppError::stale())?;
        if stream.protected.load(Ordering::Acquire) && !matches!(handoff, MiniHandoff::Close) {
            return Err(AppError::stale());
        }
        let notice = a.owner_notice()?;
        from.rx.handoff(&to.rx)?;
        std::mem::swap(&mut from.rx, &mut to.rx);
        std::mem::swap(&mut from.commands, &mut to.commands);
        std::mem::swap(&mut from.terminal, &mut to.terminal);
        std::mem::swap(&mut from.live_viewer, &mut to.live_viewer);
        from.owner_notice = None;
        from.shared_notice = true;
        to.shared_notice = false;
        to.owner_notice = Some(notice);
        entry.owner = owner.into();
        Ok(true)
    }

    pub fn stop_all(&self) {
        self.begin();
    }
    #[cfg(feature = "desktop")]
    pub(crate) fn adopt(
        &self,
        source: &Self,
        home: &str,
        generation: u64,
        did: &str,
        id: &str,
        cloud: &Arc<Cloud>,
    ) -> Result<()> {
        let mut target = self.0.lock().map_err(|_| AppError::stale())?;
        let mut preview = source.0.lock().map_err(|_| AppError::stale())?;
        if target.is_some() || !preview.as_ref().is_some_and(|session| {
            session.id == id && session.home == home && session.generation == generation
                && session.did == did && !session.stop.load(Ordering::Acquire)
                && !session.done.load(Ordering::Acquire)
                && session.origin.as_ref().is_some_and(|origin| Arc::ptr_eq(origin, cloud))
        }) {
            return Err(AppError::stale());
        }
        // The card may already have consumed the role notice. Its new detail
        // must also stay read-only until it acquires the live command channel.
        if let Some(session) = preview.as_mut() {
            session.shared_notice = session.live_viewer.as_ref().is_some_and(shared_live::Viewer::is_mirror);
        }
        *target = preview.take();
        Ok(())
    }
    pub fn stop_all_request(&self) -> Option<Arc<AtomicBool>> {
        let mut slot = self.0.lock().ok()?;
        self.1.fetch_add(1, Ordering::AcqRel);
        let mut session = slot.take()?;
        if !session.release() { return None; }
        self.retiring(session.done.clone());
        Some(session.done.clone())
    }
    pub(crate) fn current(&self, ticket: u64) -> bool {
        ticket != 0 && self.1.load(Ordering::Acquire) == ticket
    }
    pub fn begin(&self) -> u64 {
        if let Ok(mut slot) = self.0.lock() {
            let ticket = self.1.fetch_add(1, Ordering::AcqRel) + 1;
            if let Some(mut old) = slot.take() {
                if old.release() { self.retiring(old.done.clone()); }
            }
            return ticket;
        }
        0
    }
    pub fn start(
        &self,
        home: String,
        generation: u64,
        did: String,
        config: Config,
    ) -> Result<String> {
        let ticket = self.begin();
        self.start_reserved(home, generation, did, config, ticket, None)
    }
    pub(crate) fn start_reserved(
        &self,
        home: String,
        generation: u64,
        did: String,
        mut config: Config,
        ticket: u64,
        claim: Option<ConnectionClaim>,
    ) -> Result<String> {
        let mut slot = self.0.lock().map_err(|_| AppError::stale())?;
        if ticket == 0 || self.1.load(Ordering::Acquire) != ticket {
            return Err(AppError::stale());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let stop = config.opening_stop.take().unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
        if stop.load(Ordering::Acquire) {
            return Err(AppError::stale());
        }
        if let Some((gate, revision)) = &config.privacy {
            gate.watch(*revision, &stop)?;
        }
        let poll = Arc::new(AtomicU64::new(0));
        // A background WebView may batch its read timer once per second.
        // Hold a bounded burst of video/audio instead of ending a healthy stream.
        let (tx, rx) = queue::channel();
        let terminal = Arc::new(Mutex::new(None));
        let worker_terminal = terminal.clone();
        let (commands, requests) = sync_channel(16);
        let started = Instant::now();
        let worker_stop = stop.clone();
        let done = Arc::new(AtomicBool::new(false));
        let worker_done = done.clone();
        let worker_poll = poll.clone();
        let origin = claim.as_ref().map(|claim| claim.cloud.clone());
        let (shared, live_viewer) = if let Some((scope, claim)) = config.share_scope.take().zip(claim.as_ref()) {
            let (shared, viewer) = shared_live::Stream::new(scope, stop.clone(), done.clone(), poll.clone(), started);
            claim.publish(&shared);
            (Some(shared), Some(viewer))
        } else { (None, None) };
        std::thread::spawn(move || {
            let mut evidence = None;
            let result = (|| -> Result<()> {
                let legacy_profile = legacy::profile(&config.model, config.firmware.as_deref());
                let tutk = if config.protocol == Protocol::Tutk {
                    match connect::tutk(&config, &worker_stop) {
                        Ok((connection, route)) => Some((session::Connection::Tutk(connection), route)),
                        Err(error) if connect::can_try_alternate(&error)
                            || connect::ipc009_cloud_fallback(&config.model, config.firmware.as_deref(), &error) => {
                            let Some(request) = config.cloud_live.take() else { return Err(error) };
                            config.prior = error.camera_diagnostic;
                            let offer = request.remote_offer(&mut config, &worker_stop)?;
                            if config.protocol == Protocol::Tutk {
                                drop(requests);
                                let diagnostics = evidence.insert(cloud_live::evidence());
                                diagnostics.initial_vendor = config.initial_vendor;
                                diagnostics.remote_offer = offer;
                                return request.play(cloud_live::Viewer {
                                    tx: &tx, stop: &worker_stop, poll: &worker_poll, started, diagnostics,
                                    prior: config.prior.clone(),
                                    shared: shared.as_deref(), startup: config.startup.as_mut(),
                                });
                            }
                            None
                        }
                        Err(error) => return Err(error),
                    }
                } else { None };
                let (mut connection, route, lan_status) = if let Some((mut connection, route)) = tutk {
                    if let Some(startup) = &config.startup {
                        startup.mark(|timing, ms| {
                            timing.connected_ms = Some(ms);
                            timing.route = Some(match route {
                                startup::Route::Local => "local",
                                startup::Route::Punch => "punch",
                                startup::Route::Relay => "relay",
                            });
                        });
                    }
                    evidence = Some(connection.diagnostics(started, tx.drops()));
                    if let Some(auth) = config.legacy() {
                        let started_av = legacy_profile.is_some() && auth.key().is_some()
                            && connection.tutk_version() == Some(18) && route != startup::Route::Relay;
                        if !started_av {
                            if let Some(evidence) = &mut evidence {
                                evidence.video_session_ready = Some(false);
                            }
                            return Err(connection.tutk_probe_complete(&worker_stop));
                        }
                    } else {
                        authenticate(&mut connection, &config, &worker_stop, Duration::from_secs(15))
                            .map_err(|error| connection.tutk_auth_failure(error, &worker_stop))?;
                    }
                    (connection, route, None)
                } else {
                    let (connection, route, status) = connect::cs2(&config, &worker_stop)?;
                    (connection, route, Some(status))
                };
                if let Some(startup) = config.startup.as_mut() {
                    startup.mark(|t, ms| t.authenticated_ms = Some(ms));
                    startup.remember(route);
                    startup.permits.clear();
                }
                if let Some(monitor) = &config.startup {
                    config.quality = if monitor.background.load(Ordering::Acquire) {
                        monitor.lowest_quality
                    } else {
                        monitor.preferred_quality.load(Ordering::Acquire)
                    };
                }
                let legacy = match config.legacy() {
                    Some(auth) => Some((
                        legacy_profile.ok_or_else(invalid_negotiation)?,
                        auth.key().ok_or_else(invalid_negotiation)?,
                    )),
                    None => None,
                };
                let key = match legacy {
                    Some((_, key)) => key,
                    None => &config.miss()?.key,
                };
                let capabilities = media_control::LiveControls::resolve(
                    &config.model, config.firmware.as_deref(), config.read_only, connection.tutk_version(),
                );
                let mut first_keyframe = None;
                let transport_evidence = |connection: &session::Connection, first_keyframe: Option<u64>| {
                    let mut summary = connection.diagnostics(started, tx.drops());
                    summary.initial_vendor = config.initial_vendor;
                    summary.legacy_mode = config.legacy().map(legacy::Auth::mode);
                    summary.controls = Some(capabilities);
                    summary.first_keyframe_ms = first_keyframe;
                    summary.video_session_ready = Some(true);
                    summary.lan_status = lan_status;
                    summary.route = Some(match route {
                        startup::Route::Local => "lan",
                        startup::Route::Relay => "relay",
                        startup::Route::Punch => "punch",
                    });
                    summary
                };
                evidence = Some(transport_evidence(&connection, first_keyframe));
                let authenticated = Event { prior: config.prior.clone(), evidence: evidence.clone(), ..Event::state("authenticated") };
                if let Some(stream) = &shared { stream.authenticated(&authenticated); }
                let _ = tx.try_send(authenticated);
                let lenses = profiles::lenses_for(&config.model, config.firmware.as_deref());
                if worker_stop.load(Ordering::Acquire) { return Err(AppError::stale()); }
                if let Some((profile, _)) = legacy {
                    profile.start(&mut connection, config.quality, &worker_stop)?;
                } else {
                    let mut start_body = profiles::quality_body(lenses, config.quality);
                    // A muted viewer does not receive audio events until it explicitly listens.
                    start_body["enableaudio"] = json!(1);
                    connection.start_video(&start_body, config.quality, key, &worker_stop)?;
                }
                let mut controls = media_control::Control::for_session(
                    requests, config.model.clone(), config.firmware.clone(), capabilities,
                );
                controls.configure_quality(config.quality, config.startup.as_ref().map(|m| m.preferred_quality.clone()));
                let streaming_result = (|| -> Result<()> {
                    tx.try_send(Event::state("waiting-frame"))
                        .map_err(|_| AppError::stale())?;
                    let dual = !lenses.is_empty();
                    let mut streams = std::collections::BTreeMap::new();
                    streams.insert(0u8, LensStream::new());
                    for lens in lenses {
                        streams.entry(lens.id).or_insert_with(LensStream::new);
                    }
                    let mut reported_unmapped_lens = false;
                    let mut seen_mapped_lens = false;
                    let mut was_recording = false;
                    let mut was_talking = false;
                    let mut rate_at = Instant::now();
                    let mut rate_bytes = connection.received_bytes();
                    let mut was_background = false;
                    let mut was_suppressed = false;
                    let mut playback_preview_limited = false;
                    let mut gaps = MediaGaps::default();
                    while !worker_stop.load(Ordering::Acquire) {
                        let background = config.startup.as_ref().is_some_and(|m| m.background.load(Ordering::Acquire))
                            && !shared.as_ref().is_some_and(|stream| stream.has_mirrors());
                        let now = started.elapsed().as_millis() as u64;
                        check_viewer_activity(now, &worker_poll, background, was_background && !background)?;
                        if was_background != background {
                            controls.monitor_visibility_changed();
                            was_background = background;
                        }
                        controls.tick(&mut connection, key)?;
                        if let Some(stream) = &shared {
                            stream.protected.store(controls.is_recording() || controls.is_talking() || controls.playback_active(), Ordering::Release);
                        }
                        if let Some(monitor) = &config.startup {
                            controls.sync_monitor_quality(&mut connection, key, background, monitor.lowest_quality)?;
                        }
                        let suppress_preview = background && !controls.monitor_protected();
                        if was_suppressed != suppress_preview {
                            tx.clear_preview();
                            for stream in streams.values_mut() {
                                stream.needs_keyframe = true;
                                stream.revision_pending = true;
                                stream.quality_keyframes = 0;
                            }
                            was_suppressed = suppress_preview;
                        }
                        let talking = controls.is_talking();
                        if talking != was_talking {
                            was_talking = talking;
                            // A socket pacing failure must not tear down an otherwise healthy stream.
                            let _ = connection.set_talk_active(talking);
                            if !talking {
                                let _ = tx.try_send(Event {
                                    talk_revision: Some(controls.talk_revision()),
                                    ..Event::state("talk-stopped")
                                });
                            }
                        }
                        if rate_at.elapsed() >= Duration::from_secs(1) {
                            let received = connection.received_bytes();
                            let mut event = Event::state("throughput");
                            event.evidence = Some(transport_evidence(&connection, first_keyframe));
                            event.receive_bytes_per_second = Some(
                                ((received.saturating_sub(rate_bytes)) as f64
                                    / rate_at.elapsed().as_secs_f64())
                                .round() as u64,
                            );
                            if !suppress_preview { let _ = tx.try_send(event); }
                            rate_at = Instant::now();
                            rate_bytes = received;
                        }
                        let recording = controls.is_recording();
                        if recording != was_recording {
                            was_recording = recording;
                            let _ = tx.try_send(Event::state(if recording {
                                "recording"
                            } else {
                                "recording-stopped"
                            }));
                        }
                        if controls.take_media_reset() {
                            tx.clear_preview();
                            playback_preview_limited = false;
                            gaps = MediaGaps::default();
                            for stream in streams.values_mut() {
                                stream.reset();
                            }
                        }
                        if !controls.playback_active() {
                            let now = Instant::now();
                            let mut available = false;
                            for (lens_id, stream) in &mut streams {
                                if stream.codec_unsupported {
                                    continue;
                                }
                                if now.duration_since(stream.last_frame) <= LIVE_FRAME_TIMEOUT {
                                    available = true;
                                } else if dual && stream.mark_unavailable(now) {
                                    // Await a clean keyframe on the affected lens without disturbing its sibling.
                                    tx.discard_live_lens(*lens_id);
                                    let mut event = Event::state("lens-unavailable");
                                    event.lens_id = Some(*lens_id);
                                    event.media_generation = controls.stream_revision();
                                    event.stream_revision = stream.revision;
                                    event.error =
                                        Some(err("videoFrameTimeout", "此镜头暂时没有画面。"));
                                    let _ = tx.try_send(event);
                                }
                            }
                            if !available {
                                if reported_unmapped_lens && !seen_mapped_lens {
                                    return Err(err("videoLensChannelUnsupported", "此镜头的视频通道尚未接入。"));
                                }
                                return Err(err(
                                    "videoFrameTimeout",
                                    "已连接摄像机，但未收到可播放的视频帧。",
                                ));
                            }
                        }
                        let before = gaps.0;
                        let packet = gaps.admit(connection.next(), controls.playback_active(), recording)?;
                        if gaps.0 != before {
                            // No trustworthy lens ID is available for an invalid envelope.
                            tx.clear_preview();
                            controls.discard_preroll();
                            for stream in streams.values_mut() {
                                stream.needs_keyframe = true;
                                stream.revision_pending = true;
                                stream.quality_keyframes = 0;
                            }
                        }
                        let Some((channel, data)) = packet else { continue };
                        if worker_stop.load(Ordering::Acquire) {
                            break;
                        }
                        if channel != 2 {
                            if legacy.is_none() {
                                match channel {
                                    0 => controls.receive_command(&data, key, connection.speaker_ready())
                                        .map_err(media_packet_error)?,
                                    1 => controls.rdt_reply(&data, key)?,
                                    _ => {}
                                }
                            }
                            continue;
                        }
                        let (codec, timestamp, flags, payload) = if let Some((profile, key)) = legacy {
                            let Some(packet) = profile.media(&data, key, started)? else { continue };
                            packet
                        } else {
                            if data.len() < 40 {
                                return Err(media_packet_error(AppError::protocol()));
                            }
                            let codec = u32::from_le_bytes(data[4..8].try_into().unwrap());
                            let timestamp = connection.timestamp(u64::from_le_bytes(data[16..24].try_into().unwrap()));
                            let flags = u32::from_le_bytes(data[12..16].try_into().unwrap());
                            (codec, timestamp, flags, crypt(&data[40..], key, &data[32..40])?)
                        };
                        if connection.take_media_discontinuity() && !controls.playback_active() {
                            for stream in streams.values_mut() {
                                stream.needs_keyframe = true;
                                stream.revision_pending = true;
                            }
                        }
                        connection.observe_codec(codec);
                        controls.media(codec, timestamp, flags, &payload, &tx)?;
                        if !controls.media_ready() {
                            continue;
                        }
                        let unsupported = unrecognized_video_codec(codec);
                        if !unsupported && !matches!(codec, 4 | 5) {
                            continue;
                        }
                        let Some(lens_id) = controls.video_lens(flags) else {
                            if !reported_unmapped_lens && !controls.playback_active() {
                                reported_unmapped_lens = true;
                                let _ = tx.try_send(Event::state("lens-channel-unmapped"));
                            }
                            continue;
                        };
                        if !controls.playback_active() {
                            seen_mapped_lens = true;
                        }
                        if unsupported {
                            if !dual || controls.playback_active() {
                                return Err(video_codec_unsupported());
                            }
                            let stream = streams.entry(lens_id).or_insert_with(LensStream::new);
                            if !stream.codec_unsupported {
                                stream.codec_unsupported = true;
                                stream.mark_unavailable(Instant::now());
                                tx.discard_live_lens(lens_id);
                                let mut event = Event::state("lens-unavailable");
                                event.lens_id = Some(lens_id);
                                event.media_generation = controls.stream_revision();
                                event.stream_revision = stream.revision;
                                event.error = Some(video_codec_unsupported());
                                let _ = tx.try_send(event);
                            }
                            if streams.values().all(|stream| stream.codec_unsupported) {
                                return Err(video_codec_unsupported());
                            }
                            continue;
                        }
                        if playback_preview_limited {
                            continue;
                        }
                        let stream = streams.entry(lens_id).or_insert_with(LensStream::new);
                        let quality = controls.current_quality();
                        if stream.quality != quality {
                            stream.quality = quality;
                            stream.needs_keyframe = true;
                            stream.revision_pending = true;
                            stream.quality_keyframes = 0;
                        }
                        if stream.format.observe_change(codec, &payload) {
                            stream.needs_keyframe = true;
                            stream.revision_pending = true;
                            stream.quality_keyframes = 0;
                        }
                        if suppress_preview {
                            gaps = MediaGaps::default();
                            stream.received_frame(Instant::now());
                            continue;
                        }
                        let keyframe = mp4::has_keyframe(codec, &payload);
                        if keyframe {
                            first_keyframe.get_or_insert_with(|| started.elapsed().as_millis() as u64);
                        }
                        if !stream.ready_for_preview(codec, keyframe, controls.playback_active()) {
                            if controls.is_recording() { stream.last_frame = Instant::now(); }
                            continue;
                        }
                        if keyframe { stream.quality_keyframes = (stream.quality_keyframes + 1).min(2); }
                        let recovery = stream.needs_keyframe;
                        if recovery {
                            if stream.revision_pending {
                                stream.revision = stream.revision.wrapping_add(1);
                            }
                            stream.mux = ts::Mux::default();
                            stream.needs_keyframe = false;
                            stream.revision_pending = false;
                        }
                        stream.mux.set_playback(controls.playback_active());
                        let parameters;
                        let video = if recovery || keyframe {
                            parameters = stream.format.with_parameters(&payload);
                            &parameters
                        } else {
                            &payload
                        };
                        let bytes = match stream.mux.video(codec, timestamp, video, keyframe) {
                            Ok(bytes) => bytes,
                            Err(e) if stream.recover_preview(&e, controls.playback_active(), controls.is_recording()) => {
                                tx.discard_live_lens(lens_id);
                                continue;
                            }
                            Err(e) => return Err(e),
                        };
                        gaps = MediaGaps::default();
                        stream.received_frame(Instant::now());
                        if let Some(startup) = config.startup.as_ref() {
                            startup.mark(|t, ms| {
                                t.first_packet_ms.get_or_insert(ms);
                            });
                        }
                        let event = Event {
                            live_quality: if stream.quality_keyframes >= 2 { controls.measured_quality(background) } else { None },
                            media_generation: controls.stream_revision(),
                            keyframe: Some(keyframe),
                            lens_id: if dual || lens_id != 0 {
                                Some(lens_id)
                            } else {
                                None
                            },
                            stream_revision: stream.revision,
                            codec: Some(if codec == 4 { "h264" } else { "hevc" }),
                            data: Some(STANDARD.encode(bytes)),
                            timestamp: Some(timestamp),
                            ..Event::state("media")
                        };
                        let _delivery = shared.as_ref().map(|s| s.delivery.lock());
                        if !controls.playback_active() {
                            if let Some(stream) = &shared { stream.video(&event); }
                        }
                        match tx.try_send_video(event, controls.playback_active()) {
                            Ok(()) => {}
                            Err(queue::SendError::PlaybackLimited) => {
                                playback_preview_limited = true;
                            }
                            Err(queue::SendError::Full) => {
                                tx.discard_live_lens(lens_id);
                                stream.needs_keyframe = true;
                                stream.revision_pending = true;
                            }
                            Err(queue::SendError::Disconnected) => return Err(AppError::stale()),
                        }
                    }
                    Ok(())
                })();
                // Cleanup also runs when the frontend drops its receiver while
                // this thread is waiting for a frame, or a transport failure
                // ends the read loop. Closing the receiver is not a video stop.
                controls.close(&mut connection, key);
                if legacy.is_some() {
                    legacy::Profile::stop(&mut connection);
                } else {
                    let _ = connection.command(&encoded(0x103, "", key)?);
                }
                connection.finish_stop();
                evidence = Some(transport_evidence(&connection, first_keyframe));
                match controls.finish_recording() {
                    Ok(Some(file)) => {
                        let mut event = Event::state("recorded");
                        event.file = Some(file);
                        let _ = tx.try_send(event);
                    }
                    Err(error) => {
                        let mut event = Event::state("operation-error");
                        event.error = Some(error);
                        let _ = tx.try_send(event);
                    }
                    _ => {}
                }
                streaming_result
            })();
            if let Some(startup) = config.startup.as_mut() {
                startup.permits.clear();
                if result.is_err()
                    && startup
                        .timings
                        .lock()
                        .is_ok_and(|t| t.authenticated_ms.is_none())
                {
                    startup.forget();
                }
            }
            let ended = if let Err(mut error) = result {
                let legacy_mode = config.legacy().map(legacy::Auth::mode);
                if let Some(summary) = &mut evidence {
                    summary.legacy_mode = legacy_mode;
                }
                if let Some(diagnostic) = &mut error.camera_diagnostic {
                    diagnostic.initial_vendor = diagnostic.initial_vendor.or(config.initial_vendor);
                    diagnostic.legacy_mode = legacy_mode;
                }
                if error.camera_prior_diagnostic.is_none() { error.camera_prior_diagnostic = config.prior.clone(); }
                Event {
                    error: Some(error),
                    evidence,
                    ..Event::state("error")
                }
            } else {
                Event::state("stopped")
            };
            // Terminal diagnostics must survive a full media queue. Otherwise
            // backpressure is incorrectly reported as an unexplained disconnect.
            if let Some(stream) = &shared { stream.finish(&ended); }
            if let Ok(mut slot) = worker_terminal.lock() {
                *slot = Some(ended);
            }
            drop(claim);
            worker_done.store(true, Ordering::Release);
        });
        *slot = Some(Session {
            id: id.clone(),
            home,
            generation,
            did,
            stop,
            done,
            poll,
            started,
            rx,
            commands,
            terminal,
            terminal_delivered: AtomicBool::new(false),
            origin,
            live_viewer,
            shared_notice: false, owner_notice: None,
        });
        Ok(id)
    }
    pub fn diagnostics(
        &self,
        home: &str,
        generation: u64,
        did: &str,
        id: &str,
    ) -> Option<queue::Diagnostics> {
        self.0
            .lock()
            .ok()?
            .as_ref()
            .filter(|s| s.home == home && s.generation == generation && s.did == did && s.id == id)?
            .rx
            .diagnostics()
    }
    pub fn read(&self, home: &str, generation: u64, did: &str, id: &str) -> Result<Vec<Event>> {
        let mut slot = self.0.lock().map_err(|_| AppError::stale())?;
        let session = slot
            .as_mut()
            .filter(|s| s.id == id && s.home == home && s.generation == generation && s.did == did)
            .ok_or_else(AppError::stale)?;
        session.poll.store(
            session.started.elapsed().as_millis() as u64,
            Ordering::Release,
        );
        if session.terminal_delivered.load(Ordering::Acquire) {
            return Ok(vec![Event::state("stopped")]);
        }
        if session.stop.load(Ordering::Acquire) { return Ok(vec![Event::state("stopped")]); }
        let mut events = Vec::new();
        if let Some(event) = session.owner_notice.take() { events.push(event); }
        if std::mem::take(&mut session.shared_notice) { events.push(Event::state("shared-live")); }
        let mut disconnected = false;
        for _ in 0..SESSION_READ_BATCH {
            match session.rx.try_recv() {
                Ok(event) => events.push(event),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }
        if let Some(event) = session
            .terminal
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
        {
            session.terminal_delivered.store(true, Ordering::Release);
            events.push(event);
        } else if disconnected
            && !events
                .iter()
                .any(|event| matches!(event.state, "stopped" | "error"))
        {
            events.push(Event::state("stopped"));
        }
        Ok(events)
    }
    pub fn stop(&self, home: &str, generation: u64, did: &str, id: &str) -> Result<()> {
        self.stop_request(home, generation, did, id).map(|_| ())
    }
    pub(crate) fn origin(&self, home: &str, generation: u64, did: &str, id: &str) -> Option<Arc<Cloud>> {
        let slot = self.0.lock().ok()?;
        let session = slot.as_ref().filter(|s| {
            s.id == id && s.home == home && s.generation == generation && s.did == did
        })?;
        session.origin.clone()
    }
    pub fn stop_request(
        &self,
        home: &str,
        generation: u64,
        did: &str,
        id: &str,
    ) -> Result<Option<Arc<AtomicBool>>> {
        let mut slot = self.0.lock().map_err(|_| AppError::stale())?;
        if slot.as_ref().is_some_and(|s| {
            s.id == id && s.home == home && s.generation == generation && s.did == did
        }) {
            if let Some(mut s) = slot.take() {
                if s.release() {
                    self.retiring(s.done.clone());
                    return Ok(Some(s.done.clone()));
                }
            }
        }
        Ok(None)
    }
}
impl Drop for Sessions {
    fn drop(&mut self) {
        self.stop_all();
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiation_separates_valid_cs2_from_unsupported_and_malformed_vendor_responses() {
        assert_eq!(protocol(&json!({"vendor":{"vendor":4}})).unwrap(), Protocol::Cs2);
        assert_eq!(protocol(&json!({"vendor":{"vendor":1}})).unwrap(), Protocol::Tutk);
        for vendor in [3, 6, 27] {
            let error = protocol(&json!({"vendor":{"vendor":vendor}})).unwrap_err();
            assert_eq!(error.kind, "videoProtocolUnsupported");
            assert!(!error.retryable);
            let view = serde_json::to_value(error).unwrap();
            assert_eq!(view["cameraDiagnostic"]["protocolId"], vendor);
        }
        for response in [json!({}), json!({"vendor":{"vendor":"4"}}), json!({"vendor":{"vendor":0}})] {
            let error = protocol(&response).unwrap_err();
            assert_eq!(error.kind, "videoNegotiationInvalid");
            assert!(!error.retryable);
        }
    }

    pub(super) fn fixture_cloud(request: impl Fn(&str, Option<serde_json::Value>) -> Result<serde_json::Value> + Send + Sync + 'static) -> Cloud {
        Cloud::new(crate::auth::Credentials {
            user_id: "1".into(), security: "Zml4dHVyZQ==".into(),
            service_token: "fixture".into(), region: "cn".into(),
            device_id: "fixture".into(), service_id: "mijia".into(), c_user_id: "fixture".into(),
        }).unwrap().with_test_request(request)
    }

    #[tokio::test]
    async fn v3_only_reoffers_after_an_explicit_incompatible_vendor_and_never_replays_actions() {
        let mut device: Device = serde_json::from_value(json!({
            "did":"fixture","model":"mijia.camera.v3","name":"fixture","roomId":"","roomName":"","online":true
        })).unwrap();
        device.firmware_version = Some("3.5.1_0070".into());
        let response = |vendor| json!({
            "vendor":{"vendor":vendor,"vendor_params":{"p2p_id":"FIXTURE-UID"}},
            "public_key":format!("09{}", "00".repeat(31)), "sign":"fixture-signature"
        });
        for (first, second, expected) in [
            (1, 0, Some(Protocol::Tutk)),
            (4, 0, Some(Protocol::Cs2)),
            (3, 4, Some(Protocol::Cs2)),
            (6, 6, None),
            (27, 0, None),
            (0, 0, None),
        ] {
            let count = Arc::new(AtomicU64::new(0));
            let seen = count.clone();
            let cloud = fixture_cloud(move |path, _| {
                assert_eq!(path, "/v2/device/miss_get_vendor");
                Ok(response(match seen.fetch_add(1, Ordering::Relaxed) {
                    0 => first,
                    1 if second != 0 => second,
                    _ => panic!("unexpected extra request"),
                }))
            });
            let result = negotiate_with_host(&cloud, &device, None, &|| Ok(())).await;
            assert_eq!(count.load(Ordering::Relaxed), if second != 0 { 2 } else { 1 });
            assert_eq!(result.as_ref().ok().map(|config| config.protocol), expected);
            if let Err(error) = result {
                assert!(!error.retryable);
                let projected = serde_json::to_value(error).unwrap();
                let diagnostic = &projected["cameraDiagnostic"];
                assert_eq!(diagnostic["initialVendor"], if second != 0 { json!(first) } else { json!(null) });
                if first != 0 { assert_eq!(diagnostic["protocolId"], first); }
                assert!(!projected.to_string().contains("fixture"));
            }
        }
        let cloud = fixture_cloud(move |_, body| {
            assert_eq!(body.unwrap()["support_vendors"], "TUTK_CS2_MTP");
            Ok(response(6))
        });
        let cancelled = negotiate_with_host(&cloud, &device, None, &|| Err(AppError::stale())).await;
        assert_eq!(cancelled.err().unwrap().kind, "staleContext");
        let denied = fixture_cloud(|_, _| Err(AppError::cloud_rejected(-6)));
        let rejection = negotiate_with_host(&denied, &device, None, &|| panic!("reoffered after refusal")).await;
        assert_eq!(rejection.err().unwrap().kind, "videoCloudRejected");
        device.firmware_version = Some("3.5.1_0069".into());
        let result = negotiate_with_host(&cloud, &device, None, &|| Ok(())).await;
        assert_eq!(result.err().unwrap().kind, "videoProtocolUnsupported");
        device.firmware_version = None;
        let result = negotiate_with_host(&cloud, &device, None, &|| Ok(())).await;
        assert_eq!(result.err().unwrap().kind, "videoProtocolUnsupported");
        device.model = "chuangmi.camera.ipc019".into();
        device.firmware_version = Some("4.3.9_0448".into());
        let result = negotiate_with_host(&cloud, &device, None, &|| Ok(())).await;
        assert_eq!(result.err().unwrap().kind, "videoProtocolUnsupported");
    }

    #[tokio::test]
    async fn bw500_requires_explicit_allowed_owned_play_and_exact_rejection() {
        use power::{PlaybackIntent, PrivacyGate, PrivacyState, Reading};
        let mut device: Device = serde_json::from_value(json!({
            "did":"fixture","model":"midr.camera.bw400","name":"fixture","roomId":"","roomName":"","online":true
        })).unwrap();
        let mut home: Home = serde_json::from_value(json!({
            "id":"fixture","name":"test","rooms":[],"ownerId":"1","shared":false
        })).unwrap();
        let mut panel: crate::models::DevicePanel = serde_json::from_value(json!({
            "did":"fixture","model":device.model,
            "specType":"urn:miot-spec-v2:device:camera:0000A01C:midr-bw400:1",
            "services":[{"siid":12,"name":"banya-ipc","description":"","actions":[],"properties":[
                {"siid":12,"piid":1,"name":"camera-night-shot","description":"","format":"uint8",
                 "access":["read","notify","write"],"value":0,"code":0,
                 "valueList":[{"value":0,"description":"Off"},{"value":1,"description":"IR"},{"value":2,"description":"WhiteLight"}]}
            ]}]
        })).unwrap();
        let requests = Arc::new(AtomicU64::new(0));
        let observed = requests.clone();
        let cloud = fixture_cloud(move |path, body| {
            let n = observed.fetch_add(1, Ordering::Relaxed);
            match (n, path) {
                (0, "/v2/device/miss_get_vendor") => Err(AppError::cloud_rejected(-3)),
                (1, "/miotspec/prop/get") | (2, "/miotspec/prop/set") => {
                    let data = body.unwrap();
                    let param = &data["params"][0];
                    assert_eq!((param["siid"].as_u64(), param["piid"].as_u64()), (Some(12), Some(1)));
                    if n == 2 { assert_eq!(param["value"], 1); }
                    Ok(json!([{"did":"fixture","siid":12,"piid":1,"value":1,"code":0}]))
                }
                (3, "/v2/device/miss_get_vendor") => Ok(json!({
                    "vendor":{"vendor":4,"vendor_params":{"p2p_id":"FIXTURE-UID"}},
                    "public_key":format!("09{}", "00".repeat(31)), "sign":"fixture-signature"
                })),
                _ => panic!("unexpected wake request"),
            }
        });
        for (privacy, single_wake, code) in [
            (PrivacyState::Allowed, false, -3), (PrivacyState::Unknown, true, -3),
            (PrivacyState::Allowed, true, -5), (PrivacyState::Allowed, true, -6)
        ] {
            let denied = fixture_cloud(move |path, _| {
                assert_eq!(path, "/v2/device/miss_get_vendor");
                Err(AppError::cloud_rejected(code))
            });
            let reading = Reading { privacy, prior: None, snapshot: power::snapshot(&panel, false, true) };
            let gate = Arc::new(PrivacyGate::default());
            let error = open_live(&denied, &home, &device, &panel, None, &reading, PlaybackIntent { manual:true, single_wake },
                gate.clone(), gate.revision().unwrap(), || true).await.err().unwrap();
            assert_eq!(error.retryable, !single_wake);
            assert_eq!(error.cloud_business_code, Some(code));
        }
        home.shared = true;
        assert!(!owns_battery_camera(&cloud, &home, &device, &panel));
        home.shared = false;
        device.owner_id = Some("other".into());
        assert!(!owns_battery_camera(&cloud, &home, &device, &panel));
        device.owner_id = None;
        assert!(!wake_battery_camera(&cloud, &device, &panel, -3,
            Instant::now() - Duration::from_secs(10), || Ok(()), || panic!()).await.unwrap());
        let duplicate = panel.services[0].properties[0].clone();
        panel.services[0].properties.push(duplicate);
        assert!(profiles::wake_property(&panel, -3).is_none());
        panel.services[0].properties.pop();
        let reading = Reading { privacy: PrivacyState::Allowed, prior: None, snapshot: power::snapshot(&panel, false, true) };
        let gate = Arc::new(PrivacyGate::default());
        let config = open_live(&cloud, &home, &device, &panel, None, &reading, PlaybackIntent { manual: true, single_wake:true },
            gate.clone(), gate.revision().unwrap(), || true).await.unwrap();
        assert_eq!(config.protocol, Protocol::Cs2);
        assert_eq!(config.prior.as_ref().and_then(|p| p.battery_wake), Some("renegotiated"));
        assert_eq!(requests.load(Ordering::Relaxed), 4);
        let again=fixture_cloud(|path,_|{
            assert_eq!(path,"/v2/device/miss_get_vendor");
            Err(AppError::cloud_rejected(-3))
        });
        let intent=PlaybackIntent{manual:false,single_wake:true};
        let revision=gate.revision().unwrap();
        let failure=open_live(&again,&home,&device,&panel,None,&reading,intent,gate.clone(),revision,||true).await.err().unwrap();
        assert_eq!(failure.camera_prior_diagnostic.unwrap().battery_wake,Some("renegotiated"));
        let cancelled=open_live(&cloud,&home,&device,&panel,None,&reading,intent,gate,revision,||false).await.err().unwrap();
        assert_eq!(cancelled.kind,"staleContext");
    }

    #[tokio::test]
    async fn ipc019_negotiation_preserves_lan_and_gates_remote_and_diagnostics() {
        let mut device: Device = serde_json::from_value(json!({
            "did":"fixture","model":"chuangmi.camera.ipc019","name":"fixture","roomId":"","roomName":"","online":true
        })).unwrap();
        let cloud = fixture_cloud(|_, body| {
            assert_eq!(body.unwrap()["support_vendors"], "TUTK_CS2_MTP");
            Ok(json!({"vendor":{"vendor":1,"vendor_params":{"p2p_id":"FIXTURE-UID"}},
                "public_key":format!("09{}", "00".repeat(31)), "sign":"fixture-signature"}))
        });
        for (fw, allowed) in [(None,false),(Some("3.5.5_0398"),false),(Some("3.5.5_0399"),true),(Some("4.3.9_0448"),true)] {
            device.firmware_version = fw.map(String::from);
            for host in [Some(Ipv4Addr::LOCALHOST), None] {
                let config = negotiate_with_host(&cloud, &device, host, &|| Ok(())).await.unwrap();
                assert_eq!(config.protocol, Protocol::Tutk);
                assert_eq!(config.host, host);
                use crate::error::CameraTutkRemote::{Eligible, Firmware};
                assert_eq!(config.tutk_remote, Some(if allowed { Eligible } else { Firmware }));
            }
        }
        let malformed = fixture_cloud(|_, _| Ok(json!({"vendor":{"vendor":1},"public_key":"secret"})));
        let error = negotiate_with_host(&malformed, &device, None, &|| Ok(())).await.err().unwrap();
        assert_eq!(error.kind, "videoNegotiationInvalid");
        assert!(!error.retryable);
        assert_eq!(error.camera_diagnostic.as_ref().unwrap().protocol_id, Some(1));
        assert!(!serde_json::to_string(&error).unwrap().contains("secret"));
    }

    #[tokio::test]
    async fn bw300_wakes_once_with_its_fresh_and_verified_enum_value_only() {
        let mut device: Device = serde_json::from_value(json!({
            "did":"fixture-device","model":"midr.camera.bw300","name":"fixture","roomId":"","roomName":"","online":true
        })).unwrap();
        let panel: crate::models::DevicePanel = serde_json::from_value(json!({
            "did":"fixture-device","model":"midr.camera.bw300",
            "services":[{"siid":12,"name":"banya-ipc","description":"","actions":[],"properties":[
                {"siid":12,"piid":1,"name":"night-shot","description":"","format":"uint8","access":["read","write"],
                 "valueList":[{"value":0,"description":"Off"},{"value":2,"description":"WhiteLight"}]}
            ]}]
        })).unwrap();
        let writes = Arc::new(AtomicU64::new(0));
        let observed = writes.clone();
        let cloud = fixture_cloud(move |path, data| {
            let params = &data.unwrap()["params"];
            match path {
                "/miotspec/prop/get" => assert_eq!(params[0]["piid"], 1),
                "/miotspec/prop/set" => {
                    assert_eq!(params[0]["value"], 2);
                    observed.fetch_add(1, Ordering::Relaxed);
                }
                _ => panic!("unexpected test request"),
            }
            Ok(json!([{"did":"fixture-device","siid":12,"piid":1,"code":0,"value":2}]))
        });
        assert!(wake_battery_camera(&cloud, &device, &panel, -3, Instant::now(), || Ok(()), || {}).await.unwrap());
        assert_eq!(writes.load(Ordering::Relaxed), 1);
        let checks = std::cell::Cell::new(0);
        assert!(wake_battery_camera(&cloud, &device, &panel, -3, Instant::now(), || {
            if checks.replace(checks.get()+1)==0 { Ok(()) } else { Err(AppError::stale()) }
        }, || panic!()).await.is_err());
        let invalid = fixture_cloud(|path, _| {
            assert_eq!(path, "/miotspec/prop/get");
            Ok(json!([{"did":"fixture-device","siid":12,"piid":1,"code":0,"value":99}]))
        });
        assert!(wake_battery_camera(&invalid, &device, &panel, -3, Instant::now(), || Ok(()), || {}).await.is_err());
        device.model = "midr.camera.bw400g".into();
        assert!(!wake_battery_camera(&cloud, &device, &panel, -3, Instant::now(), || Ok(()), || {}).await.unwrap());
        assert_eq!(writes.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn cloud_rejections_keep_the_numeric_code_at_each_camera_boundary() {
        let home = Home {
            id: "10".into(), owner_id: "1".into(), virtual_shared: false, ..Home::shared_devices()
        };
        let device: Device = serde_json::from_value(json!({"did":"fixture-did","model":"chuangmi.camera.ipc019","name":"fixture",
           "roomId":"fixture","roomName":"fixture","online":true})).unwrap();
        let spec = serde_json::from_str(include_str!("fixtures/compatibility/camera--chuangmi.camera.019e04.json")).unwrap();
        let panel = crate::spec::parse_panel(&device, &spec).unwrap();
        let cloud = fixture_cloud(|path, body| {
            match path {
                "/v2/home/home_device_list" => assert_eq!(body.unwrap()["home_id"], 10),
                "/v2/home/device_list_page" => assert!(body.unwrap()["dids"].is_array()),
                "/miotspec/prop/get" => assert!(body.unwrap()["params"].is_array()),
                "/v2/device/miss_get_vendor" => assert_eq!(body.unwrap()["support_vendors"], "TUTK_CS2_MTP"),
                _ => panic!("unexpected fixture endpoint"),
            }
            let mut error = AppError::cloud_rejected(-6);
            error.message = "fixture-secret: token, IP, uid, sign and key".into();
            Err(error)
        });
        let errors = [
            ("spec", at_stage(AppError::cloud_rejected(-6), CameraStage::Spec)),
            ("homeInventory", inventory_hosts(&cloud, &home).await.unwrap_err()),
            ("sharedInventory", shared_camera_host(&cloud, &device).await.unwrap_err()),
            ("power", power::read(&cloud, &panel, true, true).await.unwrap_err()),
            ("negotiation", negotiate_with_host(&cloud, &device, None, &|| Ok(())).await.err().unwrap()),
        ];
        for (stage, error) in errors {
            assert!(!error.retryable);
            let serialized = serde_json::to_string(&error).unwrap();
            assert!(!serialized.contains("fixture-secret"));
            let view: serde_json::Value = serde_json::from_str(&serialized).unwrap();
            assert_eq!(view["cameraDiagnostic"]["stage"], stage);
            assert_eq!(view["cameraDiagnostic"]["businessCode"], -6);
        }
        let auth = at_stage(AppError::auth(), CameraStage::Power);
        assert_eq!(auth.kind, "authExpired");
        assert!(auth.camera_diagnostic.is_none());
    }

    #[tokio::test]
    async fn malformed_inventory_and_media_are_distinguishable() {
        let home = Home {
            id: "10".into(), owner_id: "1".into(), virtual_shared: false, ..Home::shared_devices()
        };
        let cloud = fixture_cloud(|path, _| {
            assert_eq!(path, "/v2/home/home_device_list");
            Ok(json!({"device_info":"fixture-invalid"}))
        });
        let inventory = inventory_hosts(&cloud, &home).await.unwrap_err();
        let packet = media_packet_error(AppError::protocol());
        assert!(!inventory.retryable && !packet.retryable);
        assert_eq!(serde_json::to_value(inventory).unwrap()["cameraDiagnostic"]["stage"], "homeInventory");
        assert_eq!(serde_json::to_value(packet).unwrap()["cameraDiagnostic"]["stage"], "mediaPacket");
    }

    #[test]
    fn errors_stay_scoped_and_do_not_forward_negotiation_data() {
        let error = live_negotiation_error(AppError::new("network", "secret test marker", true));
        assert_eq!(error.kind, "videoCloudNetwork");
        assert!(error.retryable);
        assert!(!serde_json::to_string(&error).unwrap().contains("secret test marker"));
        for kind in ["videoUnsupported", "videoAuthRejected", "videoCodecUnsupported"] {
            assert!(!err(kind, "fixture").retryable);
        }
        assert!(unrecognized_video_codec(6));
        for codec in [0, 4, 5, 1024, 1026, 1027, 1032, 1033] {
            assert!(!unrecognized_video_codec(codec), "{codec}");
        }
        let mut stream = LensStream::new();
        let now = Instant::now();
        stream.received_frame(now);
        stream.mark_unavailable(now);
        stream.codec_unsupported = true;
        assert!(!video_codec_unsupported().retryable);
        stream.received_frame(now);
        assert!(!stream.codec_unsupported);
    }

    #[test]
    fn hevc_live_start_waits_for_all_parameters_and_a_keyframe() {
        let mut stream = LensStream::new();
        let keyframe = [0, 0, 1, 0x26, 1, 0x80];
        assert!(mp4::has_keyframe(5, &keyframe));
        assert!(!stream.ready_for_preview(5, true, false));
        assert!(stream.ready_for_preview(5, true, true));
        assert!(stream.ready_for_preview(4, true, false));
        stream.format.observe(5, &[0, 0, 1, 0x40, 1, 0x80, 0, 0, 1, 0x42, 1, 0x80]);
        assert!(!stream.ready_for_preview(5, true, false));
        stream.format.observe(5, &[0, 0, 1, 0x44, 1, 0x80]);
        assert!(!stream.ready_for_preview(5, false, false));
        assert!(stream.ready_for_preview(5, true, false));
        assert!(stream.format.with_parameters(&keyframe).ends_with(&keyframe));
        stream.reset();
        assert!(!stream.ready_for_preview(5, true, false));
    }

    #[test]
    fn a_missing_first_lens_can_rejoin_without_resetting_the_playing_lens() {
        let mut lost = LensStream::new();
        let mut healthy = LensStream::new();
        let now = Instant::now();
        let dropped = now + LIVE_FRAME_TIMEOUT;
        healthy.received_frame(dropped);
        healthy.needs_keyframe = false;
        healthy.revision = 4;
        assert!(lost.mark_unavailable(dropped));
        assert!(lost.needs_keyframe && lost.revision_pending);
        assert!(!lost.mark_unavailable(dropped + Duration::from_secs(1)));
        lost.received_frame(dropped + Duration::from_secs(1));
        assert!(lost.unavailable_since.is_none());
        assert!(!healthy.needs_keyframe && healthy.unavailable_since.is_none());
        assert_eq!((healthy.revision, healthy.last_frame), (4, dropped));
    }

    #[test]
    fn hidden_monitor_is_independent_of_renderer_reads_and_rearms_on_wake() {
        let last_poll = AtomicU64::new(50);
        assert!(check_viewer_activity(60_000, &last_poll, true, false).is_ok());
        assert_eq!(last_poll.load(Ordering::Acquire), 50);
        assert!(check_viewer_activity(60_000, &last_poll, false, true).is_ok());
        assert!(check_viewer_activity(70_000, &last_poll, false, false).is_ok());
        assert_eq!(check_viewer_activity(70_001, &last_poll, false, false).unwrap_err().kind, "videoReadTimeout");
    }
    #[test]
    fn short_viewer_pause_buffers_frames_without_dropping_the_connection() {
        let (sessions, tx, _) = Sessions::fixture("h", 1, "a", "s");
        for _ in 0..40 {
            tx.try_send(Event::state("media")).unwrap();
        }
        assert_eq!(sessions.read("h", 1, "a", "s").unwrap().len(), SESSION_READ_BATCH);
    }
    #[test]
    fn full_preview_queue_keeps_a_terminal_transport_failure() {
        let (sessions, tx, _) = Sessions::fixture("h", 1, "a", "s");
        for _ in 0..64 {
            tx.try_send(Event::state("media")).unwrap();
        }
        assert!(tx.try_send(Event::state("media")).is_err());
        let mut event = Event::state("error");
        event.error = Some(err("videoDisconnected", "stream ended"));
        *sessions
            .0
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .terminal
            .lock()
            .unwrap() = Some(event);
        let first = sessions.read("h", 1, "a", "s").unwrap();
        assert_eq!(
            first.last().unwrap().error.as_ref().unwrap().kind,
            "videoDisconnected"
        );
        let next = sessions.read("h", 1, "a", "s").unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].state, "stopped");
    }
    #[test]
    fn stalled_viewer_poll_has_a_distinct_retryable_reason() {
        assert!(check_viewer_poll(10000, 0).is_ok());
        let error = check_viewer_poll(10001, 0).unwrap_err();
        assert_eq!(error.kind, "videoReadTimeout");
        assert!(error.retryable);
        assert!(check_viewer_poll(u64::MAX, u64::MAX - 5).is_ok());
    }
    #[cfg(feature="desktop")]
    #[test]
    fn mini_handoff_keeps_decoder_prefix_and_returns_control_only_to_the_live_detail() {
        let cloud = Arc::new(fixture_cloud(|_,_| panic!("offline")));
        let d:Device=serde_json::from_value(json!({"did":"d","model":"fixture.camera","name":"fixture","roomId":"","roomName":"","online":true})).unwrap();
        let connections=Arc::new(Connections::default());
        let claim=connections.claim("d","main",cloud.clone()).unwrap();
        let (stream,owner)=shared_live::Stream::new(shared_live::Scope::new(cloud.clone(),"h",&d),
            Arc::default(),Arc::default(),Arc::default(),Instant::now());
        claim.publish(&stream);
        stream.authenticated(&Event::state("authenticated"));
        let detail=Sessions::default();
        let mini=Sessions::default();
        let (tx,rx)=queue::channel();
        let (commands,_worker)=sync_channel(1);
        *detail.0.lock().unwrap()=Some(Session{
            id:"origin".into(), home:"h".into(),generation:2,did:"d".into(),stop:stream.stop.clone(),
            done:stream.done.clone(),poll:stream.poll.clone(),started:stream.started,
            rx,commands,terminal:Arc::default(),terminal_delivered:false.into(),origin:Some(cloud.clone()),
            live_viewer:Some(owner),shared_notice:false,owner_notice:None,
        });
        assert!(mini.subscribe_live(&connections,cloud.clone(),"other",2,&d,mini.begin()).unwrap().is_none());
        let subscribe=|s:&Sessions,g|s.subscribe_live(&connections,cloud.clone(),"h",g,&d,s.begin()).unwrap().unwrap();
        let id=subscribe(&mini,2);
        use super::MiniHandoff::{Open, ReopenDetail};
        let label="camera-mini-fixture";
        assert!(detail.transfer_live(&mini,&connections,Open("stale"),&id,label).is_err());
        stream.protected.store(true,Ordering::Release);
        assert!(detail.transfer_live(&mini,&connections,Open("origin"),&id,label).is_err());
        stream.protected.store(false,Ordering::Release);
        stream.video(&Event{keyframe:Some(true),timestamp:Some(203),..Event::state("media")});
        tx.try_send(Event::state("audio")).unwrap();
        tx.try_send(Event{timestamp:Some(100),..Event::state("media")}).unwrap();
        assert!(detail.transfer_live(&mini,&connections,Open("origin"),&id,label).unwrap());
        assert_eq!(connections.owner("d").as_deref(),Some(label));
        let events=mini.read("h",2,"d",&id).unwrap();
        assert_eq!(events.first().unwrap().state,"live-owner");
        assert_eq!(events.last().unwrap().timestamp,Some(203));
        assert!(detail.read("h",2,"d","origin").unwrap().iter().all(|e|e.state!="audio"));
        detail.stop_all();
        assert!(!stream.stop.load(Ordering::Acquire));
        let card=Sessions::default();
        let next=subscribe(&card,9);
        assert_eq!(card.read("h",9,"d",&next).unwrap()[0].state,"shared-live");
        detail.adopt(&card,"h",9,"d",&next,&cloud).unwrap();
        assert_eq!(detail.read("h",9,"d",&next).unwrap()[0].state,"shared-live");
        assert!(detail.transfer_live(&mini,&connections,Open(&next),&id,label).is_err());
        assert!(detail.transfer_live(&mini,&connections,ReopenDetail("origin"),&id,label).is_err());
        assert!(detail.transfer_live(&mini,&connections,ReopenDetail(&next),"other",label).is_err());
        stream.protected.store(true,Ordering::Release);
        assert!(detail.transfer_live(&mini,&connections,ReopenDetail(&next),&id,label).is_err());
        assert_eq!(connections.owner("d").as_deref(),Some(label));
        stream.protected.store(false,Ordering::Release);
        assert!(detail.transfer_live(&mini,&connections,ReopenDetail(&next),&id,label).unwrap());
        assert!(!detail.transfer_live(&mini,&connections,ReopenDetail(&next),&id,label).unwrap());
        mini.stop_all();
        let mirror1=Sessions::default();
        let mirror2=Sessions::default();
        let a=subscribe(&mirror1,9);
        let b=subscribe(&mirror2,9);
        assert!(!mirror1.transfer_live(&mirror2,&connections,ReopenDetail(&a),&b,label).unwrap());
        mirror1.stop_all();
        mirror2.stop_all();
        assert_eq!(connections.owner("d").as_deref(),Some("main"));
        assert!(!stream.stop.load(Ordering::Acquire));
        assert_eq!(detail.read("h",9,"d",&next).unwrap()[0].state,"live-owner");
        detail.stop_all();
        assert!(stream.stop.load(Ordering::Acquire));
    }

    #[test]
    fn stopped_detail_worker_remains_visible_across_begin_and_repeated_stop() {
        let (sessions, _, _) = Sessions::fixture("h", 1, "a", "old");
        let done = sessions.hold_fixture_worker();
        sessions.stop_request("h", 1, "a", "old").unwrap();
        sessions.begin();
        sessions.stop_all_request();
        assert!(sessions
            .pending_stops()
            .iter()
            .any(|d| Arc::ptr_eq(d, &done)));
        done.store(true, Ordering::Release);
        assert!(sessions.pending_stops().is_empty());
    }
    #[tokio::test]
    async fn wall_and_revoked_doorbells_never_wake_the_video_host() {
        use power::{PlaybackIntent, PrivacyGate, PrivacyState, Reading};
        let device: Device = serde_json::from_value(json!({
            "did":"fixture","model":"madv.cateye.mi3iot","name":"fixture","roomId":"","roomName":"","online":true
        })).unwrap();
        let panel: crate::models::DevicePanel = serde_json::from_value(json!({
            "did":"fixture","model":device.model,"services":[]
        })).unwrap();
        for (single_wake, shared) in [(false,false),(true,true),(true,false)] {
            let home: Home = serde_json::from_value(json!({
                "id":"fixture","name":"test","rooms":[],"ownerId":"1","shared":shared
            })).unwrap();
            let count = Arc::new(AtomicU64::new(0));
            let sent = count.clone();
            let cloud = fixture_cloud(move |path, _| {
                if path.starts_with("/home/rpc/") {
                    sent.fetch_add(1,Ordering::Relaxed);
                    return Ok(json!({}));
                }
                Err(AppError::cloud_rejected(-5))
            });
            let reading = Reading { privacy: PrivacyState::Allowed, prior: None, snapshot: power::snapshot(&panel, false, true) };
            let gate = Arc::new(PrivacyGate::default());
            let _ = open_live(&cloud,&home,&device,&panel,None,&reading,
                PlaybackIntent{manual:true,single_wake},gate.clone(),gate.revision().unwrap(),||true).await;
            assert_eq!(count.load(Ordering::Relaxed),u64::from(single_wake && !shared));
        }
    }
    #[test]
    fn doorbell_three_wakes_the_video_host_not_only_the_wifi_controller() {
        assert_eq!(
            battery_wake_method("madv.cateye.mi3iot"),
            Some("wakeup_host")
        );
        assert_eq!(battery_wake_method("madv.cateye.miowlv2"), Some("wakeup"));
        assert_eq!(battery_wake_method("chuangmi.camera.81ac1"), None);
        assert_eq!(
            battery_wake_request("madv.cateye.mi3iot").unwrap(),
            json!({
                "id":1,"method":"wakeup_host","model":"madv.cateye.mi3iot",
                "params":{"params":{"video":"1"}}
            })
        );
        assert!(battery_wake_request("chuangmi.camera.81ac1").is_none());
    }
    #[test]
    fn superseded_start_ticket_cannot_register_a_stream() {
        let sessions = Sessions::default();
        let first = sessions.begin();
        let second = sessions.begin();
        assert!(second > first);
        let config = Config {
            protocol: Protocol::Cs2,
            tutk_remote: None,
            read_only: false,
            initial_vendor: None,
            model: "fixture.camera".into(),
            firmware: None,
            quality: 0,
            host: None,
            uid: None,
            servers: vec![],
            auth: LiveAuth::Miss(MissAuth {
                key: Zeroizing::new([0u8; 32]),
                public: String::new(),
                sign: Zeroizing::new(String::new()),
            }),
            startup: None,
            connection_preference: ConnectionPreference::Auto,
            privacy: None,
            opening_stop: None,
            share_scope: None,
            cloud_live: None,
            prior: None,
        };
        assert!(sessions
            .start_reserved("h".into(), 1, "d".into(), config, first, None)
            .is_err());
    }
    #[test]
    fn cancelling_an_opening_only_retires_the_matching_view_intent() {
        let sessions = Sessions::default();
        let id = uuid::Uuid::new_v4().to_string();
        let opening = sessions.reserve_opening("home", 2, "camera", Some(id.clone())).unwrap();
        assert!(!sessions.cancel_opening(Some(("home", 1, "camera", &id))));
        assert!(!opening.load(Ordering::Acquire));
        assert!(sessions.cancel_opening(Some(("home", 2, "camera", &id))));
        assert!(opening.load(Ordering::Acquire));
        let next_id = uuid::Uuid::new_v4().to_string();
        let next = sessions.reserve_opening("home", 3, "camera", Some(next_id)).unwrap();
        sessions.finish_opening(&opening);
        assert!(!sessions.cancel_opening(Some(("home", 2, "camera", &id))));
        assert!(!next.load(Ordering::Acquire));
    }

    #[test]
    fn terminal_disconnect_and_context_isolation() {
        let sessions = Sessions::default();
        let (tx, rx) = queue::channel();
        drop(tx);
        let stop = Arc::new(AtomicBool::new(false));
        *sessions.0.lock().unwrap() = Some(Session {
            commands: sync_channel(1).0,
            terminal: Arc::new(Mutex::new(None)),
            terminal_delivered: AtomicBool::new(false),
            origin: None,
            live_viewer: None,
            shared_notice: false, owner_notice: None,
            id: "opaque".into(),
            home: "h".into(),
            generation: 2,
            did: "d".into(),
            stop: stop.clone(),
            done: Arc::new(AtomicBool::new(false)),
            poll: Arc::new(AtomicU64::new(0)),
            started: Instant::now(),
            rx,
        });
        assert!(sessions.read("other", 2, "d", "opaque").is_err());
        assert!(sessions.read("h", 1, "d", "opaque").is_err());
        assert_eq!(
            sessions.read("h", 2, "d", "opaque").unwrap()[0].state,
            "stopped"
        );
        sessions.stop("h", 2, "d", "wrong").unwrap();
        assert!(!stop.load(Ordering::Acquire));
        sessions.stop_all();
        assert!(stop.load(Ordering::Acquire));
    }
    #[test]
    fn chacha20_zero_key_nonce_matches_published_vector() {
        let output = crypt(&[0u8; 32], &[0u8; 32], &[0u8; 8]).unwrap();
        assert_eq!(
            output
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
            "76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7"
        );
        assert!(crypt(&[], &[0u8; 32], &[0u8; 7]).is_err());
    }
}
