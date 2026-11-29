use super::{
    protocol::{read, write, Closed, Rejection, Request, Startup},
    worker::Worker,
    Phase,
};
use crate::platform::authorization;
use std::{path::PathBuf, time::Duration};

pub(super) fn dispatch(args: &[std::ffi::OsString]) -> Option<Result<(), String>> {
    let mode = args.get(1)?.to_str()?;
    if mode != "--network-worker" && mode != "--network-daemon" {
        return None;
    }
    Some((|| {
        if mode == "--network-daemon" {
            return Err("旧网络服务已停用，请从当前应用重新连接并完成系统授权".into());
        }
        if !authorization::elevated() {
            return Err("网络 helper 需要系统授权".into());
        }
        crate::private_files::protect_worker_writes();
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name.starts_with("DYLD_")
                || name.starts_with("LD_")
                || [
                    "HTTP_PROXY",
                    "HTTPS_PROXY",
                    "ALL_PROXY",
                    "NO_PROXY",
                    "SSL_CERT_FILE",
                    "SSL_CERT_DIR",
                    "CURL_CA_BUNDLE",
                    "REQUESTS_CA_BUNDLE",
                ]
                .contains(&name.as_str())
                || name.contains("TOKEN")
                || name.contains("SECRET")
                || name.contains("PASSWORD")
                || name.contains("PRIVATE_KEY")
            {
                std::env::remove_var(key);
            }
        }
        crate::platform::network_worker().map_err(|e| e.to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        runtime.block_on(async {
            let peer = {
                let endpoint = args.get(2).map(PathBuf::from).ok_or("缺少网络控制端点")?;
                let parent = args
                    .get(3)
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.parse().ok())
                    .ok_or("缺少网络控制端身份")?;
                authorization::worker(&endpoint, parent).await?
            };
            let mut channel = peer.channel;
            let root = match authorization::prepare_root() {
                Ok(root) => root,
                Err(message) => {
                    write(
                        &mut channel,
                        &Startup::Rejected {
                            reason: Rejection::Unavailable,
                            message,
                        },
                    )
                    .await?;
                    return Ok(());
                }
            };
            let lease = match crate::instance::Lease::try_acquire(&root) {
                Ok(lease) => lease,
                Err(error) => {
                    let reason = if error.kind() == std::io::ErrorKind::WouldBlock {
                        Rejection::Busy
                    } else {
                        Rejection::Unavailable
                    };
                    let message = match reason {
                        Rejection::Busy => {
                            "另一 Sing Shell 网络会话正在使用，请先退出原应用或切换其运行模式"
                                .into()
                        }
                        Rejection::Unavailable => format!("无法取得网络管理所有权：{error}"),
                    };
                    write(&mut channel, &Startup::Rejected { reason, message }).await?;
                    return Ok(());
                }
            };
            serve(channel, root, peer.owner_key, lease).await
        })
    })())
}

async fn serve(
    mut channel: authorization::Channel,
    root: PathBuf,
    owner_key: String,
    lease: crate::instance::Lease,
) -> Result<(), String> {
    let mut worker = Worker::new(root, owner_key);
    worker.runtime.record_network(worker.root.clone());
    write(
        &mut channel,
        &Startup::Owned {
            snapshot: worker.snapshot(),
        },
    )
    .await?;
    let mut initialized = false;
    let result = loop {
        worker.observe_exit();
        let request = match tokio::time::timeout(
            Duration::from_secs(10),
            read::<Request>(&mut channel),
        )
        .await
        {
            Ok(Ok(request)) => request,
            Ok(Err(error)) => break Err(error),
            Err(_) => break Err("网络控制端已失去联系".into()),
        };
        let quit = matches!(request, Request::Quit);
        let stopping = matches!(request, Request::Stop | Request::Quit);
        let activity = if let Request::Activity { query } = &request {
            Some(worker.activity(query))
        } else {
            None
        };
        let logs = if let Request::Logs { query } = &request {
            Some(worker.runtime.logs.page(*query))
        } else {
            None
        };
        let write_request = matches!(
            request,
            Request::Start { .. }
                | Request::CoreBegin { .. }
                | Request::CoreChunk { .. }
                | Request::CoreFinish
        );
        let outcome = if write_request
            && (!initialized || worker.snapshot().phase == Phase::CleanupRequired)
        {
            Err("网络残留尚未完成核对，请先清理".into())
        } else {
            match request {
                Request::Start {
                    input,
                    core_version,
                    operation_id,
                } => worker.start(input, core_version, operation_id),
                Request::CoreBegin {
                    version,
                    material,
                    operation_id,
                } => worker.begin_core(&version, material, operation_id),
                Request::CoreChunk { offset, bytes } => worker
                    .transfer
                    .as_mut()
                    .ok_or("没有活动核心传输".to_string())
                    .and_then(|t| t.chunk(offset, &bytes)),
                Request::CoreFinish => worker
                    .transfer
                    .take()
                    .ok_or("没有活动核心传输".to_string())
                    .and_then(|t| t.finish(&worker.root, &worker.runtime)),
                Request::Poll | Request::Activity { .. } | Request::Logs { .. } => Ok(()),
                Request::Stop | Request::Quit => {
                    let result = worker.stop();
                    if result.is_ok() {
                        initialized = true;
                    }
                    result
                }
            }
        };
        if let Err(error) = outcome {
            worker.transfer.take();
            let mut state = worker.state.lock().unwrap();
            state.error = Some(error);
            state.operation = None;
            state.operation_error = state.error.clone();
            if worker.runtime.snapshot().pid.is_none() && state.phase != Phase::CleanupRequired {
                state.phase = Phase::Failed;
            }
        }
        let mut response = worker.snapshot();
        if stopping {
            // Diagnostics must never change the result of resource cleanup.
            response.log_page = worker.runtime.logs.latest().ok();
        }
        if let Some(page) = activity {
            match page {
                Ok(page) => response.activity_page = Some(page),
                Err(e) => response.operation_error = Some(e),
            }
        }
        if let Some(logs) = logs {
            match logs {
                Ok(page) => response.log_page = Some(page),
                Err(error) => response.log_error = Some(error),
            }
        }
        if let Err(error) =
            tokio::time::timeout(Duration::from_secs(10), write(&mut channel, &response))
                .await
                .map_err(|_| "网络控制端未读取状态".to_string())
                .and_then(|r| r)
        {
            break Err(error);
        }
        if quit && worker.snapshot().phase == Phase::Stopped {
            drop(lease);
            tokio::time::timeout(
                Duration::from_secs(10),
                write(&mut channel, &Closed { closed: true }),
            )
            .await
            .map_err(|_| "网络控制端未读取结束结果")??;
            return Ok(());
        }
    };
    let cleaned = worker.finish();
    cleaned?;
    result
}

#[cfg(test)]
mod tests {
    use super::super::protocol::{confirm_closed, exchange, startup};
    use super::*;
    #[test]
    fn failed_initial_recovery_keeps_owner_and_can_be_retried_without_restarting() {
        let root = std::env::temp_dir().join(format!(
            "ss-entry-retry-{}",
            crate::random::token().unwrap()
        ));
        std::fs::create_dir_all(root.join("runtime")).unwrap();
        std::fs::write(root.join("runtime/current.json"), b"invalid").unwrap();
        let lease = crate::instance::Lease::acquire(&root).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let (client, server) = tokio::io::duplex(16384);
            let mut client: authorization::Channel = Box::new(client);
            let (served, _) = tokio::join!(
                serve(Box::new(server), root.clone(), "a".repeat(64), lease),
                async {
                    assert!(matches!(
                        startup(&mut client).await.unwrap(),
                        Startup::Owned { .. }
                    ));
                    assert_eq!(
                        exchange(&mut client, &Request::Stop).await.unwrap().phase,
                        Phase::CleanupRequired
                    );
                    let blocked = exchange(
                        &mut client,
                        &Request::CoreBegin {
                            version: "2.0.0".into(),
                            material: None,
                            operation_id: 1,
                        },
                    )
                    .await
                    .unwrap();
                    assert!(blocked.error.unwrap().contains("先清理"));
                    assert!(crate::instance::Lease::try_acquire(&root).is_err());
                    std::fs::remove_file(root.join("runtime/current.json")).unwrap();
                    assert_eq!(
                        exchange(&mut client, &Request::Stop).await.unwrap().phase,
                        Phase::Stopped
                    );
                    assert_eq!(
                        exchange(&mut client, &Request::Quit).await.unwrap().phase,
                        Phase::Stopped
                    );
                    confirm_closed(&mut client).await.unwrap();
                }
            );
            served.unwrap();
        });
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn owned_worker_requires_initial_cleanup_and_survives_normal_stops() {
        let root =
            std::env::temp_dir().join(format!("ss-entry-{}", crate::random::token().unwrap()));
        let lease = crate::instance::Lease::acquire(&root).unwrap();
        assert_eq!(
            crate::instance::Lease::try_acquire(&root)
                .err()
                .unwrap()
                .kind(),
            std::io::ErrorKind::WouldBlock
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let (client, server) = tokio::io::duplex(16384);
            let mut client: authorization::Channel = Box::new(client);
            let request = || Request::CoreBegin {
                version: "2.0.0".into(),
                material: None,
                operation_id: 1,
            };
            let (served, _) = tokio::join!(
                serve(Box::new(server), root.clone(), "a".repeat(64), lease),
                async {
                    assert!(matches!(
                        startup(&mut client).await.unwrap(),
                        Startup::Owned { .. }
                    ));
                    let blocked = exchange(&mut client, &request()).await.unwrap();
                    assert!(blocked.error.unwrap().contains("先清理"));
                    for _ in 0..2 {
                        assert_eq!(
                            exchange(&mut client, &Request::Stop).await.unwrap().phase,
                            Phase::Stopped
                        );
                    }
                    let rejected = exchange(&mut client, &request()).await.unwrap();
                    assert!(rejected.error.is_some());
                    assert_ne!(rejected.phase, Phase::CleanupRequired);
                    assert_eq!(
                        exchange(&mut client, &Request::Quit).await.unwrap().phase,
                        Phase::Stopped
                    );
                    confirm_closed(&mut client).await.unwrap();
                }
            );
            served.unwrap();
        });
        crate::instance::Lease::acquire(&root).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}
