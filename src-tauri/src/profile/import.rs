use super::{Node, NodeSpec, NodeSummary};
mod clash;
mod links;
pub use links::link;
use serde::Serialize;
use serde_json::Value;

pub const MAX_BYTES: usize = 2 * 1024 * 1024;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub line: usize,
    pub node: Option<NodeSummary>,
    pub error: Option<String>,
    pub duplicate: bool,
}
pub struct Preview {
    pub nodes: Vec<Node>,
    pub items: Vec<ImportItem>,
    pub complete: bool,
}

fn finish(name: String, value: Value) -> Result<(String, NodeSpec), String> {
    let spec: NodeSpec = serde_json::from_value(value).map_err(|e| {
        if e.to_string().contains("unknown field") || e.to_string().contains("unknown variant") {
            "节点包含不支持的连接字段".to_string()
        } else {
            "节点缺少字段或参数格式错误".to_string()
        }
    })?;
    spec.validate()?;
    let name = if name.trim().is_empty() {
        format!("{} · {}", spec.protocol(), spec.endpoint().0)
    } else {
        name.trim().to_string()
    };
    if name.len() > 256 || name.chars().any(char::is_control) {
        return Err("节点名称过长或包含控制字符".into());
    }
    Ok((name, spec))
}
pub fn preview(input: &str, existing: &[Node]) -> Result<Preview, String> {
    let mut result = parse(input)?;
    let existing: std::collections::BTreeSet<_> = existing
        .iter()
        .filter(|n| n.origin == super::catalog::NodeOrigin::Manual)
        .map(|n| n.spec.fingerprint())
        .collect();
    let duplicates: std::collections::BTreeSet<_> = result
        .nodes
        .iter()
        .filter(|n| existing.contains(&n.spec.fingerprint()))
        .map(|n| n.id.clone())
        .collect();
    for item in &mut result.items {
        if item
            .node
            .as_ref()
            .is_some_and(|n| duplicates.contains(&n.id))
        {
            item.duplicate = true;
        }
    }
    result.nodes.retain(|n| !duplicates.contains(&n.id));
    Ok(result)
}
pub fn parse(input: &str) -> Result<Preview, String> {
    if input.len() > MAX_BYTES {
        return Err("导入内容超过 2 MiB".into());
    }
    let decoded;
    let mut content = input.trim_start_matches('\u{feff}');
    let trimmed = content.trim();
    if !trimmed.starts_with(['{', '[', '/']) && !trimmed.contains("://") && !trimmed.contains(':') {
        decoded = links::decode_base64(&trimmed.split_whitespace().collect::<String>())?;
        if decoded.len() > MAX_BYTES {
            return Err("解码后内容超过 2 MiB".into());
        }
        content = &decoded;
    }
    let trimmed = content.trim();
    let mut complete = true;
    let mut parsed = Vec::new();
    if trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#') && *line != "---")
            .is_some_and(|line| {
                line.contains(':')
                    && !line.split_once("://").is_some_and(|(scheme, _)| {
                        scheme
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
                    })
            })
    {
        let value: Value = if trimmed.starts_with(['{', '[']) {
            serde_json::from_str(trimmed)
                .map_err(|_| "JSON 无效；JSONC 请使用文件导入并等待核心格式化")?
        } else {
            clash::document(trimmed)?
        };
        if let Some(proxies) = value.get("proxies") {
            for (index, entry) in proxies
                .as_array()
                .ok_or("proxies 不是节点列表")?
                .iter()
                .enumerate()
            {
                let entry = clash::node(entry.clone());
                if entry.as_ref().err().is_some_and(|e| !e.contains("不支持")) {
                    complete = false;
                }
                parsed.push((index + 1, entry));
            }
        } else {
            let entries = if let Some(outbounds) = value.get("outbounds") {
                outbounds.as_array().ok_or("outbounds 不是列表")?.clone()
            } else if let Some(array) = value.as_array() {
                array.clone()
            } else {
                vec![value]
            };
            for (i, mut entry) in entries.into_iter().enumerate() {
                if matches!(
                    entry.get("type").and_then(Value::as_str),
                    Some("direct" | "block" | "dns" | "selector" | "urltest")
                ) {
                    continue;
                }
                let name = entry
                    .as_object_mut()
                    .and_then(|o| o.remove("tag"))
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default();
                let supported = matches!(
                    entry.get("type").and_then(Value::as_str),
                    Some("shadowsocks" | "trojan" | "vless" | "vmess" | "hysteria2" | "tuic")
                );
                let item = finish(name, entry);
                if item
                    .as_ref()
                    .err()
                    .is_some_and(|e| supported && !e.contains("不支持"))
                {
                    complete = false;
                }
                parsed.push((i + 1, item));
            }
        }
    } else {
        for (i, line) in content.lines().enumerate() {
            let line = line.trim();
            if !line.is_empty() {
                let item = link(line);
                if item.as_ref().err().is_some_and(|e| !e.contains("不支持")) {
                    complete = false;
                }
                parsed.push((i + 1, item));
            }
        }
    }
    if parsed.len() > 500 {
        return Err("单次最多导入 500 个节点".into());
    }
    if parsed.is_empty() {
        return Err("请输入节点链接或节点 JSON".into());
    }
    let mut fingerprints = std::collections::BTreeSet::new();
    let mut result = Preview {
        nodes: Vec::new(),
        items: Vec::new(),
        complete,
    };
    for (line, entry) in parsed {
        match entry {
            Ok((name, spec)) => {
                let duplicate = !fingerprints.insert(spec.fingerprint());
                let node = Node {
                    tags: vec![],
                    id: format!("import-{line}"),
                    name,
                    origin: super::catalog::NodeOrigin::Manual,
                    spec,
                };
                result.items.push(ImportItem {
                    line,
                    node: Some(node.summary()),
                    error: None,
                    duplicate,
                });
                if !duplicate {
                    result.nodes.push(node);
                }
            }
            Err(error) => result.items.push(ImportItem {
                line,
                node: None,
                error: Some(error),
                duplicate: false,
            }),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_sip002_ipv6_and_credentials_without_loss() {
        let (name, node) = link("ss://YWVzLTEyOC1nY206cDphc3M@[2001:db8::1]:443#test").unwrap();
        assert_eq!(name, "test");
        assert_eq!(node.endpoint(), ("2001:db8::1", 443));
        assert_eq!(node.outbound()["password"], "p:ass");
        assert!(link("ss://YWVzLTEyOC1nY206cGFzcw@host:443?plugin=x").is_err());
    }
    #[test]
    fn keeps_tls_and_transport_and_rejects_unknown_fields() {
        let (_,node)=link("vless://550e8400-e29b-41d4-a716-446655440000@example.com:443?security=tls&sni=example.com&type=ws&path=%2Fx&host=cdn.example.com#node").unwrap();
        assert_eq!(node.outbound()["transport"]["path"], "/x");
        assert_eq!(
            node.outbound()["transport"]["headers"]["Host"],
            "cdn.example.com"
        );
        let input = r#"[{"type":"trojan","server":"a","server_port":443,"password":"secret","tls":{"enabled":true,"certificate_path":"/tmp/key"}}]"#;
        assert!(preview(input, &[]).unwrap().items[0].error.is_some());
    }
    #[test]
    fn preview_deduplicates_and_does_not_echo_invalid_secrets() {
        let link = "trojan://test-secret@example.com:443#n";
        let p = preview(&format!("{link}\n{link}\nunknown://secret-value"), &[]).unwrap();
        assert_eq!(p.nodes.len(), 1);
        assert!(p.items[1].duplicate);
        let serialized = serde_json::to_string(&p.items).unwrap();
        assert!(!serialized.contains("test-secret"));
        assert!(!serialized.contains("secret-value"));
    }
}
