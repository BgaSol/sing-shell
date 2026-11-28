use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

pub fn get(url: &str, cancel: &AtomicBool) -> Result<String, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .user_agent("Sing-Shell")
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建订阅请求")?;
    tauri::async_runtime::block_on(async {
        let request = async {
            let mut target = reqwest::Url::parse(url).map_err(|_| "订阅地址无效")?;
            for redirects in 0..=5 {
                let mut response = client
                    .get(target.clone())
                    .send()
                    .await
                    .map_err(|_| "无法获取订阅，请检查地址或网络后重试")?;
                if response.status().is_redirection() {
                    if redirects == 5 {
                        return Err("订阅重定向过多".into());
                    }
                    let location = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|h| h.to_str().ok())
                        .ok_or("订阅重定向地址无效")?;
                    let next = target.join(location).map_err(|_| "订阅重定向地址无效")?;
                    if target.scheme() == "https" && next.scheme() != "https" {
                        return Err("订阅重定向降低了连接安全性".into());
                    }
                    super::super::catalog::url(next.as_str())?;
                    target = next;
                    continue;
                }
                if !response.status().is_success() {
                    return Err(format!(
                        "订阅服务器返回 HTTP {}，请检查地址是否有效",
                        response.status().as_u16()
                    ));
                }
                if response
                    .content_length()
                    .is_some_and(|n| n > super::super::import::MAX_BYTES as u64)
                {
                    return Err("订阅内容超过 2 MiB".into());
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| "订阅读取中断，已有节点已保留")?
                {
                    if bytes.len() + chunk.len() > super::super::import::MAX_BYTES {
                        return Err("订阅内容超过 2 MiB".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                return String::from_utf8(bytes)
                    .map_err(|_| "订阅内容不是有效的 UTF-8 文本".into());
            }
            Err("订阅重定向过多".into())
        };
        let cancelled = async {
            loop {
                if cancel.load(Ordering::Acquire) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::select! { result = tokio::time::timeout(Duration::from_secs(30), request) => result.map_err(|_| "订阅获取超时，请检查网络后重试".to_string())?, _ = cancelled => Err("订阅获取已取消".into()) }
    })
}
