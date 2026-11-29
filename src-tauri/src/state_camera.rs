use super::*;
impl AppState {
    /// Decode only bytes obtained by an existing GUI camera context. This does
    /// not open a device, fetch a URL or grant any control permission.
    pub(crate) async fn validate_camera_decoder(&self, home: &str, generation: u64, did: &str) -> Result<usize> {
        let scoped=self.monitor_camera_context(home,generation,did).await?;
        let owner=scoped.as_ref().unwrap_or(self);
        let (cloud,device)=owner.device(home,generation,did).await?;
        if !crate::camera::category_supported(&device){return Err(AppError::invalid("此设备不是摄像机。"));}
        Ok(Arc::as_ptr(&cloud) as usize)
    }
    pub async fn camera_auxiliary(
        &self,
        home_id: String,
        generation: u64,
        did: String,
    ) -> Result<crate::camera::auxiliary::Snapshot> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if !crate::camera::category_supported(&device) {
            return Err(AppError::invalid("此设备不是摄像机。"));
        }
        let schema = self.specs.panel(&device).await?;
        let result = self
            .handle(
                &cloud,
                crate::camera::auxiliary::read(
                    &cloud,
                    &schema,
                    device.shared_read_only,
                    device.online,
                )
                .await,
            )
            .await?;
        self.device(&home_id, generation, &did).await?;
        Ok(result)
    }
    pub async fn change_camera_auxiliary(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        kind: crate::camera::auxiliary::Kind,
        active: bool,
        expected_active: bool,
    ) -> Result<crate::camera::auxiliary::Changed> {
        use crate::camera::auxiliary::{self, Kind, Prepared};
        let _guard = self.camera_power_write.lock().await;
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if !crate::camera::category_supported(&device) {
            return Err(AppError::invalid("此设备不是摄像机。"));
        }
        let schema = self.specs.panel(&device).await?;
        let state = self
            .camera_auxiliary(home_id.clone(), generation, did.clone())
            .await?;
        let control = match kind {
            Kind::Alarm => &state.alarm,
            Kind::Light => &state.light,
        };
        if !control.writable || control.active.is_none() {
            return Err(AppError::new(
                "unavailable",
                control.reason.as_deref().unwrap_or("尚未确认实际状态。"),
                true,
            ));
        }
        if control.active == Some(active) {
            return Ok(auxiliary::Changed {
                report: state,
                confirmed: true,
            });
        }
        if control.active != Some(expected_active) {
            return Err(AppError::new(
                "stateChanged",
                "摄像机功能状态已改变，请重新选择。",
                true,
            ));
        }
        let Prepared::Property { siid, piid, value } = auxiliary::prepare(
            &schema,
            kind,
            active,
            device.shared_read_only,
            device.online,
        )?;
        self.inner
            .lock()
            .await
            .check_control(&home_id, generation, &schema)?;
        let sent = self
            .handle(
                &cloud,
                cloud.write_panel_property(&schema, siid, piid, value).await,
            )
            .await;
        if let Err(error) = sent {
            if !write_error_is_uncertain(&error) {
                return Err(error);
            }
        }
        let mut report = state;
        for delay in crate::state::ui_control::delays(&[350, 800, 1500]) {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            match self
                .camera_auxiliary(home_id.clone(), generation, did.clone())
                .await
            {
                Ok(actual) => {
                    report = actual;
                    let current = match kind {
                        Kind::Alarm => &report.alarm,
                        Kind::Light => &report.light,
                    };
                    if current.active == Some(active) {
                        return Ok(auxiliary::Changed {
                            report,
                            confirmed: true,
                        });
                    }
                }
                Err(error) if matches!(error.kind.as_str(), "authExpired" | "staleContext") => {
                    return Err(error)
                }
                Err(_) => {}
            }
        }
        self.inner
            .lock()
            .await
            .check_control(&home_id, generation, &schema)?;
        Ok(auxiliary::Changed {
            report,
            confirmed: false,
        })
    }
    pub async fn camera_power(
        &self,
        home_id: String,
        generation: u64,
        did: String,
    ) -> Result<crate::camera::power::Snapshot> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if !crate::camera::category_supported(&device) {
            return Err(AppError::invalid("此设备不是摄像机。"));
        }
        let schema = self.specs.panel(&device).await?;
        let gate = self.camera_connections.privacy(&cloud, &device)?;
        let revision = gate.revision()?;
        let reading = self.handle(&cloud, crate::camera::power::inspect(
            &cloud, &schema, device.shared_read_only, device.online,
        ).await).await?;
        self.device(&home_id, generation, &did).await?;
        gate.observe(reading.privacy, revision)?;
        if let Some(error) = reading.prior {
            return Err(error);
        }
        Ok(reading.snapshot)
    }
    pub async fn change_camera_power(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        awake: bool,
        expected_awake: bool,
    ) -> Result<crate::camera::power::Changed> {
        let _guard = self.camera_power_write.lock().await;
        let state = self
            .camera_power(home_id.clone(), generation, did.clone())
            .await?;
        if !state.writable {
            return Err(AppError::new(
                "permissionDenied",
                state
                    .reason
                    .unwrap_or_else(|| "此设备不可控制休眠。".into()),
                false,
            ));
        }
        if state.awake == Some(awake) && !ui_control::dispatch_only() {
            self.monitors
                .power_changed(&home_id, generation, &did, awake)?;
            return Ok(crate::camera::power::Changed {
                report: state,
                confirmed: true,
            });
        }
        if state.awake != Some(expected_awake) && !ui_control::dispatch_only() {
            return Err(AppError::new(
                "stateChanged",
                "摄像机状态已经改变，请重新选择。",
                true,
            ));
        }
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        let schema = self.specs.panel(&device).await?;
        let p = crate::camera::power::binding(&schema)
            .ok_or_else(|| AppError::invalid("未找到摄像机休眠属性。"))?;
        let result = self
            .set_property(
                home_id.clone(),
                generation,
                did.clone(),
                p.siid,
                p.piid,
                Value::Bool(awake),
            )
            .await?;
        let report =
            crate::camera::power::snapshot(&result.panel, device.shared_read_only, device.online);
        if result.verified {
            if !awake {
                let gate = self.camera_connections.privacy(&cloud, &device)?;
                gate.observe(crate::camera::power::PrivacyState::Blocked, gate.revision()?)?;
            }
            self.monitors
                .power_changed(&home_id, generation, &did, awake)?;
        }
        Ok(crate::camera::power::Changed {
            report,
            confirmed: result.verified,
        })
    }
    pub(crate) async fn validate_cloud_media_event(
        &self,
        home: &str,
        generation: u64,
        did: &str,
        date: &str,
        id: &str,
    ) -> Result<()> {
        let (cloud, device) = self.device(home, generation, did).await?;
        self.handle(&cloud, crate::camera::events::record(&cloud, &device, date, id).await).await?;
        self.device(home, generation, did).await?;
        Ok(())
    }
    pub async fn camera_cloud_save(
        &self,
        home: String,
        generation: u64,
        did: String,
        date: String,
        id: String,
        destination: std::path::PathBuf,
    ) -> Result<crate::camera::saved_media::SavedMedia> {
        let (cloud, device) = self.device(&home, generation, &did).await?;
        let segments = self.handle(&cloud, crate::camera::cloud_media::download(&cloud, &device, &date, &id).await).await?;
        self.check_cloud_video_context(&home, generation, &did, &cloud, &device).await?;
        let exports = self.camera_exports.clone();
        tokio::task::spawn_blocking(move || exports.cloud_recording_stream(
            &home, generation, &did, &destination,
            |write| crate::camera::cloud_mp4::join_to(segments, write),
        )).await.map_err(|_| AppError::protocol())?
    }
    pub async fn camera_care_video(
        &self,
        owner: String,
        home_id: String,
        generation: u64,
        did: String,
        date: String,
        event_id: String,
    ) -> Result<crate::camera::cloud_media::Video> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        let manifest = self
            .handle(
                &cloud,
                crate::camera::cloud_media::prepare(&cloud, &device, &date, &event_id).await,
            )
            .await?;
        self.check_cloud_video_context(&home_id, generation, &did, &cloud, &device).await?;
        self.cloud_playbacks.open(owner, home_id, generation, device.control_did().to_owned(), cloud, manifest)
    }
    pub async fn camera_care_video_part(
        &self, owner: &str, home: &str, generation: u64, did: &str, session: &str,
        index: usize, prefetch: bool, sequence: u32,
    ) -> Result<Vec<u8>> {
        let (cloud, device) = self.device(home, generation, did).await?;
        let playback = self.cloud_playbacks.get(session, owner, home, generation, &device, &cloud)?;
        let data = self.handle(&cloud, playback.part(&device, index, prefetch, sequence).await).await?;
        self.check_cloud_video_context(home, generation, did, &cloud, &device).await?;
        self.cloud_playbacks.get(session, owner, home, generation, &device, &cloud)?;
        Ok(data)
    }
    async fn check_cloud_video_context(
        &self, home: &str, generation: u64, did: &str, cloud: &Arc<Cloud>, device: &Device,
    ) -> Result<()> {
        let (current, selected) = self.device(home, generation, did).await?;
        if !Arc::ptr_eq(cloud, &current) || selected.control_did() != device.control_did() {
            return Err(AppError::stale());
        }
        Ok(())
    }
    pub async fn camera_care_thumbnail(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        date: String,
        event_id: String,
    ) -> Result<String> {
        use base64::Engine;
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        let bytes = self
            .handle(
                &cloud,
                crate::camera::cloud_media::thumbnail(&cloud, &device, &date, &event_id).await,
            )
            .await?;
        let (current, selected) = self.device(&home_id, generation, &did).await?;
        if !Arc::ptr_eq(&cloud, &current) || selected.control_did() != device.control_did() {
            return Err(AppError::stale());
        }
        let mime = if bytes.starts_with(&[255, 216, 255]) {
            "image/jpeg"
        } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else {
            return Err(AppError::protocol());
        };
        Ok(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    }
    pub async fn doorbell_cloud(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        date: String,
    ) -> Result<crate::camera::doorbell_cloud::Report> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        crate::camera::doorbell_cloud::validate_device(&device)?;
        // Cloud history remains readable while this battery device is asleep;
        // no live session or wakeup is requested by this path.
        let report = self
            .handle(
                &cloud,
                crate::camera::doorbell_cloud::read_report(&cloud, &device, &date).await,
            )
            .await?;
        let (current, selected) = self.device(&home_id, generation, &did).await?;
        if !Arc::ptr_eq(&cloud, &current)
            || selected.model != device.model
            || selected.control_did() != device.control_did()
        {
            return Err(AppError::stale());
        }
        Ok(report)
    }
    pub(crate) async fn validate_camera_media_session(
        &self,
        home_id: &str,
        generation: u64,
        did: &str,
        session_id: &str,
    ) -> Result<()> {
        self.device(home_id, generation, did).await?;
        self.cameras.owns(home_id, generation, did, session_id)
    }
    pub async fn camera_care(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        date: String,
    ) -> Result<crate::camera::events::CareReport> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if !crate::camera::profiles::care(&device.model) {
            return Err(AppError::invalid("此型号的看家助手云端协议尚未核实。"));
        }
        let report = self
            .handle(
                &cloud,
                crate::camera::events::read_report(&cloud, &device, &date).await,
            )
            .await?;
        self.inner.lock().await.check(&home_id, generation)?;
        Ok(report)
    }
    pub async fn finish_camera_sessions(&self) {
        let _ = self.close_camera_sessions().await;
    }
    pub(crate) async fn close_camera_sessions(&self) -> Result<()> {
        self.cloud_playbacks.clear();
        let mut done = self.monitors.stop_all();
        self.cameras.stop_all_request();
        done.extend(self.cameras.pending_stops());
        if !done.is_empty() {
            for _ in 0..100 {
                if done
                    .iter()
                    .all(|d| d.load(std::sync::atomic::Ordering::Acquire))
                {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        if done
            .iter()
            .any(|d| !d.load(std::sync::atomic::Ordering::Acquire))
        {
            return Err(AppError::new(
                "videoStopping",
                "视频连接尚未完成关闭，请稍后重试。",
                true,
            ));
        }
        Ok(())
    }
    pub async fn camera_features(
        &self,
        home_id: String,
        generation: u64,
        did: String,
    ) -> Result<crate::camera::media_control::Features> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if !crate::camera::category_supported(&device) {
            return Err(AppError::invalid("此设备没有视频能力。"));
        }
        let mut features = crate::camera::media_control::device_features(&device);
        let scope = PreferenceStore::scope(&cloud.credentials.user_id, &cloud.credentials.region);
        let selected_home = home_id.clone();
        features.preferred_quality = tokio::task::spawn_blocking(move || {
            PreferenceStore::new()?.camera_quality(&scope, &selected_home, &device)
        }).await.ok().and_then(Result::ok).flatten();
        let inner = self.inner.lock().await;
        inner.check(&home_id, generation)?;
        if !inner.cloud.as_ref().is_some_and(|current| Arc::ptr_eq(current, &cloud)) {
            return Err(AppError::stale());
        }
        Ok(features)
    }
    pub(super) async fn camera_quality_preferences(scope: String) -> crate::preferences::CameraQualities {
        tokio::task::spawn_blocking(move || PreferenceStore::new()?.camera_qualities(&scope))
            .await.ok().and_then(Result::ok).unwrap_or_default()
    }
    pub(super) async fn remember_camera_quality(&self, cloud: &Cloud, home_id: String, device: Device, quality: String) {
        let _serial = self.local_preferences.lock().await;
        let scope = PreferenceStore::scope(&cloud.credentials.user_id, &cloud.credentials.region);
        let _ = tokio::task::spawn_blocking(move || {
            PreferenceStore::new()?.save_camera_quality(&scope, &home_id, &device, quality)
        }).await;
    }
    pub async fn camera_command(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        session_id: String,
        operation: crate::camera::media_control::Operation,
        destination: Option<std::path::PathBuf>,
    ) -> Result<crate::camera::media_control::Reply> {
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        if device.shared_read_only
            && matches!(
                operation,
                crate::camera::media_control::Operation::Talk { enabled: true }
                    | crate::camera::media_control::Operation::Ptz { .. }
            )
        {
            return Err(AppError::invalid("此共享设备仅有读取权限。"));
        }
        let recording = destination.map(|path| crate::camera::media_control::RecordSettings {
            path,
            home: home_id.clone(),
            generation,
            did: did.clone(),
            exports: self.camera_exports.clone(),
        });
        let quality = match &operation {
            crate::camera::media_control::Operation::Quality { quality } => Some(quality.clone()),
            _ => None,
        };
        let reply = self
            .cameras
            .command(
                &home_id,
                generation,
                &did,
                &session_id,
                operation,
                recording,
            )
            .await?;
        self.inner.lock().await.check(&home_id, generation)?;
        if let Some(quality) = quality.filter(|_| reply.state == "confirmed") {
            self.cameras.owns(&home_id, generation, &did, &session_id)?;
            self.remember_camera_quality(&cloud, home_id, device, quality).await;
        }
        Ok(reply)
    }
    pub async fn camera_microphone(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        session_id: String,
        packet: String,
    ) -> Result<()> {
        use base64::Engine;
        let (_, device) = self.device(&home_id, generation, &did).await?;
        self.cameras.owns(&home_id, generation, &did, &session_id)?;
        if !crate::camera::media_control::device_features(&device).talk {
            return Err(AppError::invalid("此设备没有可用的对讲发送权限或协议。"));
        }
        if packet.len() > 1700 {
            return Err(AppError::invalid("麦克风音频包过大。"));
        }
        let packet = base64::engine::general_purpose::STANDARD
            .decode(packet)
            .map_err(|_| AppError::invalid("麦克风音频包无效。"))?;
        self.cameras
            .command(
                &home_id,
                generation,
                &did,
                &session_id,
                crate::camera::media_control::Operation::Microphone { packet },
                None,
            )
            .await
            .map(|_| ())
    }
    pub async fn camera_screenshot(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        session_id: String,
        png: String,
        destination: std::path::PathBuf,
    ) -> Result<crate::camera::saved_media::SavedMedia> {
        use base64::Engine;
        self.device(&home_id, generation, &did).await?;
        self.cameras.owns(&home_id, generation, &did, &session_id)?;
        if png.len() > 44 * 1024 * 1024 {
            return Err(AppError::invalid("截图数据过大。"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(png)
            .map_err(|_| AppError::invalid("截图数据无效。"))?;
        self.camera_exports
            .screenshot(&home_id, generation, &did, &destination, &bytes)
    }
    pub async fn camera_media_folder(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        export_id: String,
    ) -> Result<()> {
        self.device(&home_id, generation, &did).await?;
        let directory = self
            .camera_exports
            .folder(&home_id, generation, &did, &export_id)?;
        crate::platform_paths::open_directory(&directory)
    }
    pub fn stop_camera_sessions(&self) {
        self.cloud_playbacks.clear();
        self.monitors.clear_hints();
        self.cameras.cancel_opening(None);
        self.cameras.stop_all();
        self.monitors.stop_all();
    }
    pub(crate) async fn start_camera(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        quality: Option<String>,
        intent: crate::camera::power::PlaybackIntent,
        request_id: Option<String>,
        connection_preference: crate::camera::ConnectionPreference,
    ) -> Result<String> {
        let opening = self.cameras.reserve_opening(&home_id, generation, &did, request_id)?;
        #[cfg(feature = "desktop")]
        let _detail = {
            self.device(&home_id, generation, &did).await?;
            let reservation = crate::camera_card_preview::begin_detail(&did)?;
            Box::pin(crate::camera_card_preview::release_camera(&home_id, &did)).await;
            reservation
        };
        let result = self.start_scoped_camera(home_id, generation, did, quality, intent, opening.clone(), connection_preference).await;
        self.cameras.finish_opening(&opening);
        result
    }

    #[cfg(feature = "desktop")]
    pub(crate) async fn adopt_camera_card(
        &self,
        preview: &Self,
        target: &crate::camera_card_preview::Target,
        session: &str,
        alive: &std::sync::atomic::AtomicBool,
    ) -> Result<()> {
        let _lifecycle = self.camera_lifecycle.lock().await;
        let inner = self.inner.lock().await;
        inner.check(&target.home_id, target.generation)?;
        let cloud = inner.cloud.as_ref().ok_or_else(AppError::stale)?;
        if !alive.load(std::sync::atomic::Ordering::Acquire)
            || !inner.devices.iter().any(|device| device.did == target.did && crate::monitor::eligible(device) && device.online)
        {
            return Err(AppError::stale());
        }
        self.cameras.adopt(&preview.cameras, &target.home_id, target.generation, &target.did, session, cloud)
    }

    #[cfg(feature = "desktop")]
    pub(crate) async fn camera_card_context(&self, owner: String, alive: Arc<std::sync::atomic::AtomicBool>) -> Result<Self> {
        let mut context = self.card_context().await?;
        context.media_window = owner;
        context.camera_lifecycle = Arc::new(tokio::sync::Mutex::new(()));
        context.cloud_playbacks = Arc::new(Default::default());
        context.inner.lock().await.monitor_alive = Some(alive);
        Ok(context)
    }

    #[cfg(feature = "desktop")]
    pub(crate) fn cancel_mini_opening(&self) {
        self.cameras.cancel_opening(None);
    }

    #[cfg(feature = "desktop")]
    pub(crate) async fn mini_subscription(&self, home:&str,generation:u64,did:&str,source:&str,
        label:String, alive:Arc<std::sync::atomic::AtomicBool>) -> Result<(Self,Device,String,u64,String)> {
        let context = self.camera_card_context(label,alive).await?;
        let (cloud,device) = context.device(home,generation,did).await?;
        if !device.online || !crate::monitor::eligible(&device) { return Err(AppError::stale()); }
        let mut inner = context.inner.lock().await;
        inner.devices.retain(|item| item.did==did);
        let epoch = inner.auth_version;
        drop(inner);
        self.cameras.owns(home,generation,did,source)?;
        let scope = PreferenceStore::scope(&cloud.credentials.user_id,&cloud.credentials.region);
        let session = context.cameras.subscribe_live(&self.camera_connections, cloud, home, generation, &device, context.cameras.begin())?
            .ok_or_else(|| AppError::invalid("当前画面暂时无法共享。"))?;
        Ok((context,device,session,epoch,scope))
    }

    #[cfg(feature="desktop")]
    pub(crate) fn transfer_mini(&self, mini:&Self, handoff:crate::camera::MiniHandoff<'_>, id:&str) -> Result<bool> {
        self.cameras.transfer_live(&mini.cameras,&self.camera_connections,handoff,id,&mini.media_window)
    }

    pub(crate) async fn start_scoped_camera(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        quality: Option<String>,
        intent: crate::camera::power::PlaybackIntent,
        opening_stop: Arc<std::sync::atomic::AtomicBool>,
        connection_preference: crate::camera::ConnectionPreference,
    ) -> Result<String> {
        use std::sync::atomic::Ordering;
        let _lifecycle = self.camera_lifecycle.lock().await;
        if opening_stop.load(Ordering::Acquire) { return Err(AppError::stale()); }
        let (cloud, device) = self.device(&home_id, generation, &did).await?;
        let account_epoch = self.inner.lock().await.auth_version;
        self.close_camera_sessions().await?;
        let ticket = self.cameras.begin();
        let gate = self.camera_connections.privacy(&cloud, &device)?;
        let revision = gate.revision()?;
        let panel = self.specs.panel(&device).await.map_err(|error|
            crate::camera::at_stage(error, crate::error::CameraStage::Spec))?;
        let mut reading = self.handle_monitor_transport(&cloud, account_epoch, crate::camera::power::inspect_for_playback(
            &cloud, &panel, device.shared_read_only, device.online, intent,
        ).await).await?;
        let current = || self.cameras.current(ticket) && !opening_stop.load(Ordering::Acquire);
        if !current() { return Err(AppError::stale()); }
        let (privacy, revision) = gate.observe(reading.privacy, revision)?;
        reading.privacy = privacy;
        crate::camera::power::allow_playback(privacy, reading.prior.as_ref(), intent)?;
        let home = {
            let inner = self.inner.lock().await;
            inner.check(&home_id, generation)?;
            if !current() || !inner.cloud.as_ref().is_some_and(|actual| Arc::ptr_eq(actual, &cloud)) {
                return Err(AppError::stale());
            }
            gate.check(revision)?;
            if connection_preference == crate::camera::ConnectionPreference::Auto {
                if let Some(id) = self.cameras.subscribe_live(
                    &self.camera_connections, cloud.clone(), &home_id, generation, &device, ticket,
                )? {
                    return Ok(id);
                }
            }
            inner.homes.iter().find(|h| h.id == home_id).cloned().ok_or_else(AppError::stale)?
        };
        let claim = self.camera_connections.claim(&did, &self.media_window, cloud.clone())?;
        let host = self.handle_monitor_transport(
            &cloud, account_epoch, crate::camera::resolve_camera_host(&cloud, &home, &device).await,
        ).await?;
        let opening = tokio::time::timeout(std::time::Duration::from_secs(18), Box::pin(
            crate::camera::open_live(&cloud, &home, &device, &panel, host, &reading, intent, gate, revision,
                current)
        )).await.map_err(|_| AppError::new("videoConnectTimeout", "摄像机视频连接超时。", true))?;
        let mut config = self.handle_monitor_transport(&cloud, account_epoch, opening).await?;
        config.select_quality(quality.as_deref().unwrap_or("auto"))?;
        config.select_connection(connection_preference)?;
        if !current() { return Err(AppError::stale()); }
        crate::camera::cloud_live::prepare(&mut config, &cloud, &home, &device, &panel, &reading);
        config.cancellable(opening_stop);
        config.share_live(cloud.clone(), &home_id, &device);
        // Hold the identity lock through session registration; a family switch
        // or logout cannot leave a just-negotiated stream behind.
        let inner = self.inner.lock().await;
        inner.check(&home_id, generation)?;
        if !inner.cloud.as_ref().is_some_and(|c| Arc::ptr_eq(c, &cloud))
            || !inner
                .devices
                .iter()
                .any(|d| d.did == did && d.model == device.model && d.online)
        {
            return Err(AppError::stale());
        }
        if config.uses_cloud_live() || config.uses_legacy() {
            let actual_home = inner.homes.iter().find(|h| h.id == home_id).ok_or_else(AppError::stale)?;
            let actual = inner.devices.iter().find(|d| d.did == did).ok_or_else(AppError::stale)?;
            if !config.legacy_scope_current(&cloud, actual_home, actual, &panel) {
                return Err(AppError::stale());
            }
            if config.uses_cloud_live() {
                inner.check_control(&home_id, generation, &panel)?;
                if !crate::camera::cloud_live::eligible(&cloud, actual_home, actual) {
                    return Err(AppError::stale());
                }
            }
        }
        self.cameras
            .start_reserved(home_id, generation, did, config, ticket, Some(claim))
    }
    pub async fn read_camera(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        session_id: String,
    ) -> Result<Vec<crate::camera::Event>> {
        let inner = self.inner.lock().await;
        inner.check(&home_id, generation)?;
        if !inner
            .devices
            .iter()
            .any(|d| d.did == did && crate::camera::category_supported(d))
        {
            return Err(AppError::stale());
        }
        let account_epoch = inner.auth_version;
        let origin = self.cameras.origin(&home_id, generation, &did, &session_id);
        let events = self.cameras.read(&home_id, generation, &did, &session_id)?;
        drop(inner);
        if let Some(source) = origin {
            if let Some(error) = events.iter().filter_map(|event| event.error.as_ref()).find(|error| error.kind == "authExpired") {
                return self.handle_monitor_transport(&source, account_epoch, Err(error.clone())).await;
            }
        }
        Ok(events)
    }
    pub async fn stop_camera(
        &self,
        home_id: String,
        generation: u64,
        did: String,
        session_id: String,
    ) -> Result<()> {
        // The caller can cancel its own preliminary read before a session ID exists.
        if self.cameras.cancel_opening(Some((&home_id, generation, &did, &session_id))) {
            return Ok(());
        }
        // A stale viewer may stop only its own opaque session, never the newer one.
        let _lifecycle = self.camera_lifecycle.lock().await;
        if let Some(done) = self
            .cameras
            .stop_request(&home_id, generation, &did, &session_id)?
        {
            for _ in 0..100 {
                if done.load(std::sync::atomic::Ordering::Acquire) {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            return Err(AppError::new(
                "videoStopping",
                "视频连接尚未完成关闭，请返回后重试。",
                true,
            ));
        }
        Ok(())
    }
}
