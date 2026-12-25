//! Legacy application protocol carried by IOTC. See CAMERA_COMPATIBILITY_AUDIT.md
//! for the verified profiles and the limits of the credential-free probe.
use super::*;
use crate::error::CameraLegacyMode;

pub(super) enum Auth {
    Signed {
        username: Zeroizing<String>,
        key: Zeroizing<[u8; 32]>,
    },
    Password,
}

impl Auth {
    pub(super) fn mode(&self) -> CameraLegacyMode {
        match self {
            Self::Signed { .. } => CameraLegacyMode::Signed,
            Self::Password => CameraLegacyMode::Password,
        }
    }

    pub(super) fn username(&self, profile: Option<Profile>) -> Option<&str> {
        match self {
            Self::Signed { username, .. } if profile.is_some() => Some(username.as_str()),
            _ => None,
        }
    }

    pub(super) fn key(&self) -> Option<&[u8; 32]> {
        match self {
            Self::Signed { key, .. } => Some(key),
            Self::Password => None,
        }
    }
}

pub(super) fn can_offer(
    error: &AppError,
    cloud: &Cloud,
    home: &Home,
    device: &Device,
    panel: &crate::models::DevicePanel,
) -> bool {
    error.kind == "videoCloudRejected"
        && error.cloud_business_code == Some(-6)
        && error.camera_diagnostic.as_ref().is_some_and(|d| {
            matches!(d.stage, CameraStage::Negotiation) && d.initial_vendor.is_none()
        })
        && eligible(cloud, home, device, panel)
}

pub(super) fn eligible(
    cloud: &Cloud,
    home: &Home,
    device: &Device,
    panel: &crate::models::DevicePanel,
) -> bool {
    let owner = &cloud.credentials.user_id;
    device.online
        // A battery/wake model has its own explicit wake and refusal policy.
        && !profiles::has_battery_wake(&device.model)
        && battery_wake_method(&device.model).is_none()
        && device.model.contains(".camera.")
        && !owner.is_empty()
        && !home.shared
        && !home.virtual_shared
        && home.owner_id == *owner
        && device.owner_id.as_ref().is_none_or(|id| id == owner)
        && !device.shared_read_only
        && !device.is_individually_shared()
        && device.split_route.is_none()
        && device.control_service_id.is_none()
        && panel.route_did.is_none()
        && device.did == panel.did
        && device.model == panel.model
        && device
            .spec_type
            .as_ref()
            .is_none_or(|spec| panel.spec_type.as_ref() == Some(spec))
        && panel.unsupported_reason.is_none()
        && device.unsupported_reason.is_none()
}

fn credential_error(mode: CameraLegacyMode) -> AppError {
    let mut error = at_stage(
        err("videoLegacyCredentials", ""),
        CameraStage::LegacyCredentials,
    );
    if let Some(diagnostic) = &mut error.camera_diagnostic {
        diagnostic.legacy_mode = Some(mode);
    }
    error
}

pub(super) async fn negotiate(
    cloud: &Cloud,
    device: &Device,
    host: Option<Ipv4Addr>,
) -> Result<Config> {
    let (private, public) =
        camera_keypair().map_err(|_| credential_error(CameraLegacyMode::Unknown))?;
    let mut response = cloud
        .request(
            "/device/devicepass",
            json!({
                "did": device.did, "toSignAppData": public,
            }),
        )
        .await
        .map_err(|error| {
            let mut error = at_stage(error, CameraStage::LegacyCredentials);
            if let Some(diagnostic) = &mut error.camera_diagnostic {
                diagnostic.legacy_mode = Some(CameraLegacyMode::Unknown);
            }
            error
        })?;
    let uid = response
        .get_mut("p2p_id")
        .and_then(take_string)
        .map(Zeroizing::new);
    let signature_field_ok = response
        .get("signForAppData")
        .is_none_or(|field| field.is_null() || field.is_string());
    let sign = response
        .get_mut("signForAppData")
        .and_then(take_string)
        .map(Zeroizing::new);
    let password = response
        .get_mut("password")
        .and_then(take_string)
        .map(Zeroizing::new);
    let auth = if let Some(sign) = sign.filter(|value| !value.is_empty()) {
        let invalid = || credential_error(CameraLegacyMode::Signed);
        if sign.len() > 190 || !sign.is_ascii() || sign.bytes().any(|byte| byte.is_ascii_control())
        {
            return Err(invalid());
        }
        let key =
            camera_shared_key(private, &response["p2p_dev_public_key"]).ok_or_else(invalid)?;
        let username = Zeroizing::new(
            json!({"public_key": public, "sign": &*sign, "account": "admin"}).to_string(),
        );
        if username.len() >= 257 {
            return Err(invalid());
        }
        Auth::Signed { username, key }
    } else if signature_field_ok
        && password.is_some_and(|value| !value.is_empty() && value.len() <= 256)
    {
        // The older SDK sends this password in its AV hello. Retain only its
        // presence until a peer-authenticated password transport is verified.
        Auth::Password
    } else {
        return Err(credential_error(CameraLegacyMode::Unknown));
    };
    let uid = uid
        .filter(|value| tutk25::valid_uid(value))
        .ok_or_else(|| credential_error(auth.mode()))?;
    Ok(Config {
        protocol: Protocol::Tutk,
        tutk_remote: Some(tutk25::remote_route(&cloud.credentials.region, &uid)),
        read_only: true,
        initial_vendor: None,
        model: device.model.clone(),
        firmware: device.firmware_version.clone(),
        quality: 0,
        host,
        uid: Some(uid),
        servers: Vec::new(),
        auth: LiveAuth::Legacy(auth),
        startup: None,
        connection_preference: super::ConnectionPreference::Auto,
        privacy: None,
        opening_stop: None,
        share_scope: None,
        cloud_live: None,
        prior: None,
    })
}

fn take_string(value: &mut serde_json::Value) -> Option<String> {
    if !value.is_string() {
        return None;
    }
    match value.take() {
        serde_json::Value::String(text) => Some(text),
        _ => unreachable!(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Profile {
    ChuangmiV2,
    Xiaobai,
}

pub(super) fn profile(model: &str, firmware: Option<&str>) -> Option<Profile> {
    match model {
        "chuangmi.camera.v2" if matches!(firmware, Some("3.3.6" | "3.4.5")) => {
            Some(Profile::ChuangmiV2)
        }
        "chuangmi.camera.xiaobai" => Some(Profile::Xiaobai),
        _ => None,
    }
}

impl Profile {
    pub(super) fn start(
        self,
        connection: &mut session::Connection,
        quality: u8,
        stop: &AtomicBool,
    ) -> Result<()> {
        let mut send = |cmd, payload: &[u8]| {
            if stop.load(Ordering::Acquire) {
                return Err(AppError::stale());
            }
            legacy_command(connection, cmd, payload)
        };
        send(0x0300, b"{}")?;
        match self {
            Self::ChuangmiV2 => {
                send(0x01ff, b"{}")?;
                let quality = match quality {
                    1 => 1,
                    2 => 3,
                    _ => 0,
                };
                send(
                    0x0320,
                    json!({"videoquality":quality}).to_string().as_bytes(),
                )
            }
            Self::Xiaobai => {
                let quality = match quality {
                    1 => 4,
                    2 => 2,
                    _ => 0xff,
                };
                send(0x0320, &[0, 0, 0, 0, quality, 0, 0, 0])?;
                send(0x01ff, b"{}")
            }
        }
    }

    pub(super) fn stop(connection: &mut session::Connection) {
        let _ = legacy_command(connection, 0x02ff, b"{}");
    }

    pub(super) fn media(
        self,
        data: &[u8],
        key: &[u8; 32],
        started: Instant,
    ) -> Result<Option<(u32, u64, u32, Vec<u8>)>> {
        let format = data.first().copied();
        let codec = match format {
            Some(0x4e) => 4,
            Some(0x8a) => 1027,
            Some(1) if self == Self::Xiaobai => 1027,
            Some(0x4c..=0x50) => return Err(video_codec_unsupported()),
            _ => return Ok(None),
        };
        if data.len() < 41 {
            return Err(media_packet_error(AppError::protocol()));
        }
        let payload = crypt(&data[40..], key, &data[32..40])?;
        // The old frame header's clock is model-specific. Use the receiver's
        // monotonic clock, as the reference player does for live video.
        Ok(Some((
            codec,
            started.elapsed().as_millis() as u64,
            0,
            payload,
        )))
    }
}

fn legacy_command(connection: &mut session::Connection, cmd: u32, payload: &[u8]) -> Result<()> {
    let mut message = cmd.to_be_bytes().to_vec();
    message.extend_from_slice(payload);
    connection.command(&message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::camera::{
        power::{PlaybackIntent, PrivacyGate, PrivacyState, Reading},
        tests::fixture_cloud,
    };
    use std::sync::Mutex;

    fn fixture(model: &str) -> (Home, Device, crate::models::DevicePanel) {
        let home = Home {
            id: "h".into(),
            owner_id: "1".into(),
            shared: false,
            virtual_shared: false,
            ..Home::shared_devices()
        };
        let device: Device = serde_json::from_value(json!({
            "did":"fixture-target", "model":model, "name":"fixture", "roomId":"",
            "roomName":"", "online":true
        }))
        .unwrap();
        let panel = crate::spec::parse_panel(&device, &json!({
            "type":"urn:miot-spec-v2:device:camera:0000A01C:fixture:1", "services":[]
        })).unwrap();
        (home, device, panel)
    }

    async fn open(
        cloud: &Cloud,
        home: &Home,
        device: &Device,
        panel: &crate::models::DevicePanel,
        current: impl Fn() -> bool,
    ) -> Result<Config> {
        let gate = Arc::new(PrivacyGate::default());
        let reading = Reading {
            privacy: PrivacyState::Allowed,
            prior: None,
            snapshot: power::snapshot(panel, false, true),
        };
        open_live(
            cloud,
            home,
            device,
            panel,
            None,
            &reading,
            PlaybackIntent { manual: true, single_wake:true },
            gate.clone(),
            gate.revision().unwrap(),
            current,
        )
        .await
    }

    #[tokio::test]
    async fn one_explicit_miss_rejection_gets_a_fresh_legacy_offer() {
        for mode in [
            CameraLegacyMode::Signed,
            CameraLegacyMode::Password,
            CameraLegacyMode::Unknown,
        ] {
            let (home, device, panel) = fixture("chuangmi.camera.v3");
            let calls = Arc::new(Mutex::new(Vec::<String>::new()));
            let seen = calls.clone();
            let cloud = fixture_cloud(move |path, body| {
                let body = body.unwrap();
                assert_eq!(body["did"], "fixture-target");
                let mut calls = seen.lock().unwrap();
                match calls.len() {
                    0 => {
                        assert_eq!(path, "/v2/device/miss_get_vendor");
                        calls.push(body["app_pubkey"].as_str().unwrap().to_owned());
                        Err(AppError::cloud_rejected(-6))
                    }
                    1 => {
                        assert_eq!(path, "/device/devicepass");
                        let public = body["toSignAppData"].as_str().unwrap();
                        assert_eq!(public.len(), 64);
                        assert_ne!(public, calls[0]);
                        calls.push(public.into());
                        let uid = "fixture-private-uid";
                        Ok(match mode {
                            CameraLegacyMode::Signed => json!({
                                "p2p_id":uid,"p2p_dev_public_key":format!("09{}", "00".repeat(31)),
                                "signForAppData":"canary-signature",
                            }),
                            CameraLegacyMode::Password => {
                                json!({"p2p_id":uid,"password":"canary-password"})
                            }
                            CameraLegacyMode::Unknown => {
                                json!({"p2p_id":uid,"signForAppData":42,"password":"canary-password"})
                            }
                        })
                    }
                    _ => panic!("unexpected retry"),
                }
            });
            let result = open(&cloud, &home, &device, &panel, || true).await;
            assert_eq!(calls.lock().unwrap().len(), 2);
            match result {
                Ok(config) => {
                    assert_ne!(mode, CameraLegacyMode::Unknown);
                    assert_eq!(config.legacy().unwrap().mode(), mode);
                    assert!(config
                        .legacy()
                        .unwrap()
                        .username(profile(&device.model, None))
                        .is_none());
                    assert_eq!(config.prior.unwrap().business_code, Some(-6));
                }
                Err(error) => {
                    assert_eq!(mode, CameraLegacyMode::Unknown);
                    assert!(!error.retryable);
                    let report = serde_json::to_string(&error).unwrap();
                    assert!(report.contains("legacyCredentials"));
                    assert!(report.contains("-6"));
                    for canary in ["fixture-private-uid", "canary-password", "canary-signature"] {
                        assert!(!report.contains(canary));
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn legacy_offer_never_runs_after_other_errors_or_for_other_owners() {
        let (mut home, mut device, panel) = fixture("chuangmi.camera.v3");
        for error in [
            AppError::auth(),
            AppError::new("permissionDenied", "", false),
            AppError::new("network", "", true),
            AppError::cloud_rejected(-8),
            AppError::new("offline", "", false),
            AppError::cloud_rejected(429),
        ] {
            let cloud = fixture_cloud(move |path, _| {
                assert_eq!(path, "/v2/device/miss_get_vendor");
                Err(error.clone())
            });
            assert!(open(&cloud, &home, &device, &panel, || true).await.is_err());
        }
        let cloud = fixture_cloud(|path, _| {
            assert_eq!(path, "/v2/device/miss_get_vendor");
            Err(AppError::cloud_rejected(-6))
        });
        home.shared = true;
        assert!(open(&cloud, &home, &device, &panel, || true).await.is_err());
        home.shared = false;
        device.owner_id = Some("2".into());
        assert!(open(&cloud, &home, &device, &panel, || true).await.is_err());
        device.owner_id = None;
        let calls = std::cell::Cell::new(0);
        let result = open(&cloud, &home, &device, &panel, || {
            calls.replace(calls.get() + 1) == 0
        })
        .await;
        assert_eq!(result.err().unwrap().kind, "staleContext");
    }

    #[test]
    fn signed_legacy_media_uses_its_own_codec_and_nonce_layout() {
        assert_eq!(profile("chuangmi.camera.v3", None), None);
        assert_eq!(profile("mijia.camera.v3", None), None);
        assert_eq!(profile("chuangmi.camera.v2", Some("4.0.9")), None);
        let fixture = profile("chuangmi.camera.xiaobai", None).unwrap();
        let mut info = [0; 32];
        let nonce = [5; 8];
        let key = [0x7b; 32];
        for (av_codec, internal, media) in [
            (0x4e, 4, &[0, 0, 0, 1, 0x65, 0x88][..]),
            (1, 1027, &[0xd5; 160][..]),
        ] {
            info[0] = av_codec;
            let mut bytes = info.to_vec();
            bytes.extend(nonce);
            bytes.extend(crypt(media, &key, &nonce).unwrap());
            let (codec, _, flags, decoded) = fixture
                .media(&bytes, &key, Instant::now())
                .unwrap()
                .unwrap();
            assert_eq!((codec, flags, decoded.as_slice()), (internal, 0, media));
        }
        assert_eq!(
            fixture
                .media(&[0x4e], &key, Instant::now())
                .unwrap_err()
                .kind,
            "videoMediaPacketInvalid"
        );
    }
}
