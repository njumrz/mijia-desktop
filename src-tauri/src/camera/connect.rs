//! Try a verified on-link route first. Only a fully authenticated session can start video.
use super::{startup::Route, transport::Connection, *};
use std::sync::mpsc;

use crate::error::{CameraNetworkEvidence, CameraNetworkPath, CameraTutkRemote};

fn connection_failure(mut error: AppError, protocol: u8) -> AppError {
    if matches!(error.kind.as_str(), "staleContext" | "authExpired" | "permissionDenied" | "forbidden" | "offline") {
        return error;
    }
    if let Some(diagnostic) = &mut error.camera_diagnostic {
        diagnostic.protocol_id = Some(protocol);
    } else {
        error.camera_diagnostic = Some(CameraDiagnostic { battery_wake: None,
            stage: CameraStage::Transport,
            initial_vendor: None,
            business_code: None,
            protocol_id: Some(protocol),
            tutk_version: None,
            legacy_mode: None,
            network: None,
        });
    }
    error
}

pub(super) fn transport_failure(error: AppError) -> AppError {
    let error = if matches!(error.kind.as_str(), "network" | "protocol") {
        at_stage(error, CameraStage::Transport)
    } else {
        error
    };
    connection_failure(error, 4)
}

pub(super) fn tutk_failure(error: AppError, network: CameraNetworkEvidence) -> AppError {
    let mut error = connection_failure(error, 1);
    if let Some(diagnostic) = &mut error.camera_diagnostic {
        if matches!(diagnostic.stage, CameraStage::Transport) {
            diagnostic.tutk_version = network.observed_version;
            diagnostic.network = Some(Box::new(network));
        }
    }
    error
}

pub(super) fn tutk(config: &Config, stop: &AtomicBool) -> Result<(tutk25::Connection, Route)> {
    let dialect = match config.legacy() {
        Some(auth) => tutk25::Dialect::Legacy {
            username: auth.username(legacy::profile(&config.model, config.firmware.as_deref())),
        },
        None => tutk25::Dialect::Miss {
            allow_18: tutk25::supports_miss18(&config.model, config.firmware.as_deref()),
        },
    };
    let local = local_tutk(config, dialect, stop).map(|mut connection| {
        connection.set_remote_eligibility(config.tutk_remote);
        connection
    });
    prefer_tutk_lan(local, config.tutk_remote, |network| {
        let uid = config.uid.as_deref().ok_or_else(invalid_negotiation)?;
        let remote = tutk25::Connection::remote(uid, network, dialect, stop)?;
        let route = if remote.is_relay() { Route::Relay } else { Route::Punch };
        Ok((remote, route))
    })
}

fn prefer_tutk_lan<T>(
    local: Result<T>,
    eligibility: Option<CameraTutkRemote>,
    remote: impl FnOnce(CameraNetworkEvidence) -> Result<(T, Route)>,
) -> Result<(T, Route)> {
    let mut error = match local {
        Ok(connection) => return Ok((connection, Route::Local)),
        Err(error) => error,
    };
    let may_fallback = cloud_live::no_direct_path(&error);
    if let Some(network) = error.camera_diagnostic.as_mut().and_then(|d| d.network.as_mut()) {
        network.remote_eligibility = eligibility;
    }
    if may_fallback && eligibility == Some(CameraTutkRemote::Eligible) {
        if let Some(network) = error.camera_diagnostic.as_mut().and_then(|d| d.network.take()) {
            return remote(*network);
        }
    }
    Err(error)
}

// An authenticated directory plus an exact UID/SID punch reply identifies
// generation 18. It does not authorize DaFang's private start commands.
// Only an already prepared, owned, awake HLS request can be used here.
pub(super) fn ipc009_cloud_fallback(model: &str, firmware: Option<&str>, error: &AppError) -> bool {
    model == "chuangmi.camera.ipc009" && firmware == Some("4.0.9_0409")
        && error.kind == "videoProtocolUnsupported"
        && error.camera_diagnostic.as_ref().is_some_and(|d| d.protocol_id == Some(1)
            && matches!(d.stage,CameraStage::Transport)
            && d.network.as_ref().is_some_and(|n| n.route == "punch"
                && matches!(n.phase,crate::error::CameraTransportPhase::Punch)
                && n.observed_version == Some(18) && n.unrecognized_replies == 0))
}

#[test]
fn ipc009_only_falls_back_before_any_handshake_on_the_observed_firmware() {
    let mut net=CameraNetworkEvidence::tutk();
    net.route="punch";
    net.observed_version=Some(18);
    net.phase=crate::error::CameraTransportPhase::Punch;
    let gate=|fw,kind,net| ipc009_cloud_fallback("chuangmi.camera.ipc009",Some(fw),&tutk_failure(err(kind,""),net));
    assert!(gate("4.0.9_0409","videoProtocolUnsupported",net.clone()));
    assert!(!gate("4.0.9_0408","videoProtocolUnsupported",net.clone()));
    assert!(!gate("4.0.9_0409","videoAuthRejected",net.clone()));
    net.route="relay";
    assert!(!gate("4.0.9_0409","videoProtocolUnsupported",net));
}

pub(super) fn can_try_alternate(error: &AppError) -> bool {
    use crate::error::CameraTransportPhase::{Directory, Rendezvous, Punch, RelayRequest, RelaySession};
    cloud_live::no_direct_path(error) || (error.kind == "videoTutkRemoteUnavailable"
        && error.camera_diagnostic.as_ref().is_some_and(|d| d.protocol_id == Some(1)
            && d.network.as_ref().is_some_and(|n| n.unrecognized_replies == 0 && matches!((n.route, n.phase),
                ("punch", Directory | Rendezvous | Punch) | ("relay", RelayRequest | RelaySession)))))
}

fn local_tutk(config: &Config, dialect: tutk25::Dialect<'_>, stop: &AtomicBool) -> Result<tutk25::Connection> {
    let host = config.host.ok_or_else(|| {
        let mut network = CameraNetworkEvidence::tutk();
        network.path = CameraNetworkPath::MissingHost;
        tutk_failure(
            AppError::new("videoTransportUnavailable", "此摄像机需要局域网连接。", false),
            network,
        )
    })?;
    let uid = config.uid.as_deref().ok_or_else(invalid_negotiation)?;
    tutk25::Connection::local(host, uid, dialect, stop)
}

// A remote-capable camera should not pay the full 15 s discovery timeout
// when two different sites use the same private subnet.
const LAN_DISCOVERY: Duration = Duration::from_millis(1200);
const LAN_AUTH: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum LanStatus {
    Direct,
    MissingHost,
    OffSubnet,
    NoRoute,
    Ambiguous,
    NoReply,
    IdentityMismatch,
    ConnectionFailed,
    AuthenticationFailed,
}

pub(super) fn cs2(
    config: &Config,
    stop: &AtomicBool,
) -> Result<(session::Connection, Route, LanStatus)> {
    if stop.load(Ordering::Acquire) {
        return Err(AppError::stale());
    }
    let uid = config.uid.as_ref().map(|id| id.as_str());
    // An invalid identifier is not a license to skip peer matching.
    let expected = uid.map(relay::uid).transpose().map_err(|_| invalid_negotiation())?;
    let has_remote = expected.is_some();
    let preference = config.connection_preference;
    let target = if preference == ConnectionPreference::Relay {
        Err(LanStatus::NoRoute)
    } else {
        transport::LocalTarget::resolve(config.host)
    };
    authenticated(
        target,
        |target| {
            let budget = if has_remote { LAN_DISCOVERY } else { Duration::from_secs(15) };
            Connection::connect(target, expected, budget, stop).map(Into::into)
        },
        || {
            let uid = uid.ok_or_else(|| err("videoTransportUnavailable", "没有可用的视频连接路径。"))?;
            let punch = || relay::connect(uid, &config.servers, stop);
            let relay = || relay_list::connect(uid, &config.servers, stop);
            let result = if let (ConnectionPreference::Auto, Some(startup)) = (preference, &config.startup) {
                race_remote(uid, &config.servers, startup.hint(), stop)
            } else {
                select_remote(preference, punch, relay, stop)
                    .and_then(|(peer, route)| Ok((Connection::from_relay(peer)?, route)))
            };
            result.map(|(connection, route)| (connection.into(), route))
        },
        |connection, route| {
            if let Some(startup) = config.startup.as_ref() {
                startup.mark(|t, ms| {
                    t.connected_ms = Some(ms);
                    t.route = Some(match route {
                        Route::Local => "local",
                        Route::Relay => "relay",
                        Route::Punch => "punch",
                    });
                });
            }
            let budget = if route == Route::Local && has_remote {
                LAN_AUTH
            } else {
                Duration::from_secs(15)
            };
            authenticate(connection, config, stop, budget)
        },
        has_remote,
        stop,
    )
}

// Prefer direct P2P for detail and card sessions. Fall back only before authentication.
fn select_remote<T>(
    preference: ConnectionPreference,
    punch: impl FnOnce() -> Result<T>,
    relay: impl FnOnce() -> Result<T>,
    stop: &AtomicBool,
) -> Result<(T, Route)> {
    if stop.load(Ordering::Acquire) { return Err(AppError::stale()); }
    if preference == ConnectionPreference::Relay { return relay().map(|peer| (peer, Route::Relay)); }
    match punch() {
        Ok(peer) => Ok((peer, Route::Punch)),
        Err(_) if stop.load(Ordering::Acquire) => Err(AppError::stale()),
        Err(_) if preference == ConnectionPreference::Auto => relay().map(|peer| (peer, Route::Relay)),
        Err(error) => Err(error),
    }
}

// The monitor still races its two remote carriers. A previous remote win
// cannot suppress a new on-link candidate after a network change.
fn race_remote(
    uid: &str,
    servers: &[Ipv4Addr],
    hint: Option<Route>,
    stop: &AtomicBool,
) -> Result<(Connection, Route)> {
    let hint = hint.filter(|route| *route != Route::Local);
    race_candidates(&[Route::Relay, Route::Punch], stop, |route, cancel| {
        let delay = if hint == Some(route) || hint.is_none() && route == Route::Relay {
            0
        } else if hint.is_some() {
            250
        } else {
            1000
        };
        let until = Instant::now() + Duration::from_millis(delay);
        while Instant::now() < until {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::stale());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::stale());
        }
        let peer = match route {
            Route::Relay => relay_list::connect(uid, servers, cancel),
            Route::Punch => relay::connect(uid, servers, cancel),
            Route::Local => unreachable!("local transport already resolved"),
        }?;
        Connection::from_relay(peer)
    })
}

/// Only transport and authentication happen here. Open media exactly once,
/// on the winning authenticated socket. Cancellation always wins a fallback.
fn authenticated<T, L>(
    target: std::result::Result<L, LanStatus>,
    local: impl FnOnce(L) -> Result<T>,
    remote: impl FnOnce() -> Result<(T, Route)>,
    mut validate: impl FnMut(&mut T, Route) -> Result<()>,
    has_remote: bool,
    stop: &AtomicBool,
) -> Result<(T, Route, LanStatus)> {
    let active = || {
        if stop.load(Ordering::Acquire) { Err(AppError::stale()) } else { Ok(()) }
    };
    active()?;
    let status = match target {
        Ok(target) => {
            let mut status = LanStatus::ConnectionFailed;
            let result = local(target).and_then(|mut value| {
                active()?;
                status = LanStatus::AuthenticationFailed;
                validate(&mut value, Route::Local)?;
                active()?;
                Ok(value)
            });
            match result {
                Ok(value) => return Ok((value, Route::Local, LanStatus::Direct)),
                Err(error) => {
                    active()?;
                    if !has_remote || matches!(error.kind.as_str(),
                        "staleContext" | "authExpired" | "permissionDenied" | "forbidden" | "offline")
                    {
                        return Err(transport_failure(error));
                    }
                    match error.kind.as_str() {
                        "videoLanMismatch" => LanStatus::IdentityMismatch,
                        "videoConnectTimeout" => LanStatus::NoReply,
                        _ => status,
                    }
                }
            }
        }
        Err(status) => status,
    };
    active()?;
    if !has_remote {
        return Err(transport_failure(err("videoTransportUnavailable", "没有可用的视频连接路径。")));
    }
    let (mut value, route) = remote().map_err(transport_failure)?;
    active()?;
    validate(&mut value, route).map_err(transport_failure)?;
    active()?;
    Ok((value, route, status))
}
fn race_candidates<T: Send>(
    routes: &[Route],
    stop: &AtomicBool,
    connect: impl Fn(Route, &AtomicBool) -> Result<T> + Sync,
) -> Result<(T, Route)> {
    let cancels = routes
        .iter()
        .map(|_| AtomicBool::new(false))
        .collect::<Vec<_>>();
    std::thread::scope(|scope| {
        let (tx, rx) = mpsc::channel();
        for (&route, cancel) in routes.iter().zip(&cancels) {
            let tx = tx.clone();
            let connect = &connect;
            scope.spawn(move || {
                let result = connect(route, cancel);
                let _ = tx.send((route, result));
            });
        }
        drop(tx);
        let mut remaining = routes.len();
        let mut last = None;
        let result = loop {
            if stop.load(Ordering::Acquire) {
                break Err(AppError::stale());
            }
            match rx.recv_timeout(Duration::from_millis(20)) {
                Ok((route, Ok(value))) => break Ok((value, route)),
                Ok((_, Err(error))) => {
                    remaining -= 1;
                    if remaining == 0 {
                        break Err(transport_failure(error));
                    }
                    last = Some(error);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break Err(last.take().map(transport_failure).unwrap_or_else(|| {
                    at_stage(err("videoTransportUnavailable", "视频连接路径未返回结果。"), CameraStage::Transport)
                })),
            }
        };
        for cancel in &cancels {
            cancel.store(true, Ordering::Release);
        }
        result
    })
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_direct_never_falls_back_to_relay() {
        let stop = AtomicBool::new(false);
        let result = select_transport(
            false,
            true,
            ConnectionPreference::Direct,
            Some(Route::Relay),
            &stop,
            |route, _| {
                assert_eq!(route, Route::Punch);
                Err::<(), _>(err("videoPunchTimeout", "直连超时"))
            },
        );
        assert!(result.is_err());
    }

    #[test]
    fn manual_relay_uses_only_the_relay_and_requires_remote_credentials() {
        let stop = AtomicBool::new(false);
        let (_, selected) = select_transport(
            true,
            true,
            ConnectionPreference::Relay,
            Some(Route::Punch),
            &stop,
            |route, _| {
                assert_eq!(route, Route::Relay);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(selected, Route::Relay);
        let unavailable = select_transport(
            true,
            false,
            ConnectionPreference::Relay,
            None,
            &stop,
            |_, _| -> Result<()> { panic!("no signed remote route") },
        );
        assert!(unavailable.is_err());
    }
    #[test]
    fn tutk_remote_requires_no_lan_response_and_an_eligible_protocol() {
        for (eligibility, expected) in [
            (CameraTutkRemote::Eligible, true),
            (CameraTutkRemote::Firmware, false),
            (CameraTutkRemote::Region, false),
            (CameraTutkRemote::PeerFormat, false),
        ] {
            let mut network = CameraNetworkEvidence::tutk();
            network.path = CameraNetworkPath::CrossSubnet;
            network.same_subnet = Some(false);
            let error = tutk_failure(err("videoTutkRemoteUnavailable", ""), network);
            let route = prefer_tutk_lan(Err(error), Some(eligibility), |network| {
                assert!(expected);
                assert_eq!(network.remote_eligibility, Some(eligibility));
                Ok(((), Route::Punch))
            });
            if expected {
                assert_eq!(route.unwrap(), ((), Route::Punch));
            } else {
                let error = route.unwrap_err();
                assert_eq!(error.camera_diagnostic.unwrap().network.unwrap().remote_eligibility, Some(eligibility));
            }
        }
        let eligible = Some(CameraTutkRemote::Eligible);
        assert_eq!(prefer_tutk_lan(Ok(()), eligible, |_| panic!("LAN worked")).unwrap(), ((), Route::Local));

        for path in [CameraNetworkPath::MissingHost, CameraNetworkPath::NoOnLink] {
            let mut network = CameraNetworkEvidence::tutk();
            network.path = path;
            let error = tutk_failure(err("videoTransportUnavailable", ""), network);
            assert_eq!(prefer_tutk_lan(Err(error), eligible, |_| Ok(((), Route::Punch))).unwrap(), ((), Route::Punch));
        }
        let mut network = CameraNetworkEvidence::tutk();
        network.phase = crate::error::CameraTransportPhase::Discovery;
        network.path = CameraNetworkPath::OnLink;
        network.same_subnet = Some(true);
        for replies in [0, 1] {
            network.target_replies = replies;
            let error = tutk_failure(err("videoConnectTimeout", ""), network.clone());
            assert_eq!(prefer_tutk_lan(Err(error), eligible, |_| Ok(((), Route::Relay))).is_ok(), replies == 0);
        }
        for kind in ["videoAuthRejected", "cameraOff", "offline", "staleContext", "permissionDenied"] {
            let error = tutk_failure(err(kind, ""), network.clone());
            assert!(prefer_tutk_lan::<()>(Err(error), eligible, |_| panic!("scoped failure")).is_err());
        }
    }

    #[test]
    fn cs2_pre_auth_failures_preserve_negotiated_vendor() {
        for kind in ["network", "videoNetwork", "videoConnectTimeout", "videoAuthTimeout", "videoTransportUnavailable"] {
            let error = transport_failure(err(kind, "fixture"));
            let json = serde_json::to_value(error).unwrap();
            assert_eq!(json["cameraDiagnostic"]["stage"], "transport");
            assert_eq!(json["cameraDiagnostic"]["protocolId"], 4);
        }
        assert!(transport_failure(AppError::stale()).camera_diagnostic.is_none());
    }

    #[test]
    fn route_evidence_contains_only_a_stable_status_code() {
        for (status, code) in [
            (LanStatus::Direct, "direct"),
            (LanStatus::MissingHost, "missingHost"),
            (LanStatus::OffSubnet, "offSubnet"),
            (LanStatus::NoRoute, "noRoute"),
            (LanStatus::Ambiguous, "ambiguous"),
            (LanStatus::NoReply, "noReply"),
            (LanStatus::IdentityMismatch, "identityMismatch"),
            (LanStatus::ConnectionFailed, "connectionFailed"),
            (LanStatus::AuthenticationFailed, "authenticationFailed"),
        ] {
            let evidence = MediaEvidence {
                lan_status: Some(status),
                ..Default::default()
            };
            assert_eq!(serde_json::to_value(evidence).unwrap()["lanStatus"], code);
        }
    }

    #[test]
    fn same_lan_authenticates_locally_without_opening_remote_paths() {
        let result = authenticated(
            Ok(7), |target| Ok(target), || panic!("unexpected remote probe"),
            |value, route| {
                assert_eq!((*value, route), (7, Route::Local));
                Ok(())
            },
            true, &AtomicBool::new(false),
        ).unwrap();
        assert_eq!(result, (7, Route::Local, LanStatus::Direct));
    }

    #[test]
    fn off_link_unknown_and_ambiguous_routes_skip_lan_even_with_a_private_address() {
        for status in [LanStatus::OffSubnet, LanStatus::NoRoute, LanStatus::MissingHost, LanStatus::Ambiguous] {
            let stop = AtomicBool::new(false);
            let result = authenticated(
                Err::<(), _>(status), |_| panic!("never probe"),
                || select_remote(ConnectionPreference::Auto, || Err(AppError::protocol()), || Ok(9), &stop),
                |_, route| { assert_eq!(route, Route::Relay); Ok(()) },
                true, &stop,
            ).unwrap();
            assert_eq!(result, (9, Route::Relay, status));
        }
    }

    #[test]
    fn unanswered_or_mismatched_lan_still_reaches_punch_without_relay() {
        for (reason, status) in [
            ("videoLanMismatch", LanStatus::IdentityMismatch),
            ("videoConnectTimeout", LanStatus::NoReply),
            ("videoNetwork", LanStatus::ConnectionFailed),
        ] {
            let stop = AtomicBool::new(false);
            let mut calls = vec![];
            let result = authenticated(
                Ok(()), |_| Err(err(reason, "fixture")),
                || select_remote(ConnectionPreference::Auto, || Ok(2), || panic!("direct already connected"), &stop),
                |_, route| { calls.push(route); Ok(()) },
                true, &stop,
            ).unwrap();
            assert_eq!(result, (2, Route::Punch, status));
            assert_eq!(calls, [Route::Punch]);
        }
    }

    #[test]
    fn rejected_foreign_local_address_falls_back_to_signed_remote_once() {
        let stop = AtomicBool::new(false);
        let mut calls = vec![];
        let result = authenticated(
            Ok(()), |_| Ok(0),
            || Ok((1, Route::Relay)),
            |value, route| {
                calls.push(route);
                if *value == 0 {
                    Err(err("videoAuthRejected", "foreign local peer"))
                } else {
                    Ok(())
                }
            },
            true, &stop,
        ).unwrap();
        assert_eq!(result, (1, Route::Relay, LanStatus::AuthenticationFailed));
        assert_eq!(calls, vec![Route::Local, Route::Relay]);
    }

    #[test]
    fn remote_auth_rejection_does_not_repeat_commands() {
        let stop = AtomicBool::new(false);
        let result = authenticated(
            Err::<(), _>(LanStatus::OffSubnet), |_| panic!("off-subnet"),
            || Ok((1, Route::Relay)),
            |_, _| Err(err("videoAuthRejected", "rejected")),
            true, &stop,
        );
        assert_eq!(result.unwrap_err().kind, "videoAuthRejected");
    }

    #[test]
    fn cancelled_local_auth_never_opens_a_remote_session() {
        let stop = AtomicBool::new(false);
        let result = authenticated(
            Ok(()), |_| Ok(1),
            || panic!("cancelled"),
            |_, _| {
                stop.store(true, Ordering::Release);
                Err(err("videoAuthTimeout", "cancelled"))
            },
            true, &stop,
        );
        assert_eq!(result.unwrap_err().kind, AppError::stale().kind);
    }

    #[test]
    fn no_device_grant_or_missing_remote_does_not_trigger_fallback() {
        for (has_remote, kind) in [(true, "permissionDenied"), (true, "authExpired"), (false, "videoNetwork")] {
            let result = authenticated(
                Ok(()), |_| Ok(1), || panic!("no fallback"),
                |_, _| Err(err(kind, "fixture")), has_remote, &AtomicBool::new(false),
            );
            assert_eq!(result.unwrap_err().kind, kind);
        }
    }

    #[test]
    fn fast_route_does_not_wait_for_slow_timeout() {
        let stop = AtomicBool::new(false);
        let started = Instant::now();
        let result = race_candidates(&[Route::Local, Route::Relay], &stop, |r, c| {
            if r == Route::Local {
                return Ok(7);
            }
            while !c.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(AppError::stale())
        })
        .unwrap();
        assert_eq!(result, (7, Route::Local));
        assert!(started.elapsed() < Duration::from_secs(1));
    }
    #[test]
    fn failures_do_not_cancel_another_viable_route() {
        let stop = AtomicBool::new(false);
        assert_eq!(
            race_candidates(&[Route::Local, Route::Relay], &stop, |r, _| {
                if r == Route::Local {
                    Err(AppError::protocol())
                } else {
                    Ok(2)
                }
            })
            .unwrap(),
            (2, Route::Relay)
        );
    }
    #[test]
    fn stop_cancels_every_candidate() {
        let stop = AtomicBool::new(true);
        assert!(
            race_candidates::<()>(&[Route::Local, Route::Relay], &stop, |_, c| {
                while !c.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(AppError::stale())
            })
            .is_err()
        );
    }
}
