use std::time::{Duration, Instant};
use tauri::{LogicalSize, WebviewWindow};

async fn evaluate(window: &WebviewWindow, script: &str) -> Result<serde_json::Value, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let send = std::sync::Mutex::new(Some(send));
    window
        .eval_with_callback(script, move |value| {
            if let Some(send) = send.lock().unwrap().take() {
                let _ = send.send(value);
            }
        })
        .map_err(|e| e.to_string())?;
    let value = tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| "窗口拖拽检查未收到 WebView 回执")?
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&value).map_err(|e| e.to_string())
}

// Only the existing --smoke-test path calls this; no production IPC or input injection.
pub async fn verify(window: &WebviewWindow) -> Result<serde_json::Value, String> {
    let original = window.inner_size().map_err(|e| e.to_string())?;
    let result = async {
        let mut reports = Vec::new();
        for (width, height) in [(960, 720), (620, 560)] {
            window
                .set_size(LogicalSize::new(width, height))
                .map_err(|e| e.to_string())?;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let actual = evaluate(window, "window.innerWidth").await?;
                if actual
                    .as_f64()
                    .is_some_and(|w| (w - width as f64).abs() <= 2.0)
                {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err(format!("窗口尺寸未就绪：期望 {width}，实际 {actual}"));
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            let report =
                evaluate(window, include_str!("../../scripts/window-drag-check.js")).await?;
            if report["passed"] != true {
                return Err(format!("窗口拖拽命中检查失败：{report}"));
            }
            reports.push(report);
        }
        Ok(serde_json::json!(reports))
    }
    .await;
    let restored = window.set_size(original).map_err(|e| e.to_string());
    let reports = result?;
    restored?;
    Ok(reports)
}
