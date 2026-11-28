use super::{finish, NodeSpec};
use serde_json::{json, Map, Value};

pub(super) fn document(input: &str) -> Result<Value, String> {
    let mut options = serde_saphyr::Options::default();
    let mut budget = serde_saphyr::Budget::default();
    budget.max_depth = 64;
    budget.flow_nesting_limit = 64;
    budget.max_documents = 1;
    budget.max_nodes = 100_000;
    budget.max_events = 200_000;
    budget.max_aliases = 2_000;
    budget.max_anchors = 2_000;
    budget.max_recorded_anchor_events = 100_000;
    budget.max_recorded_anchor_bytes = super::MAX_BYTES;
    budget.max_total_scalar_bytes = super::MAX_BYTES;
    options.budget = Some(budget);
    options.duplicate_keys = serde_saphyr::DuplicateKeyPolicy::Error;
    serde_saphyr::from_str_with_options(input, options)
        .map_err(|_| "Clash YAML 结构无效、包含重复字段或超过资源限制".into())
}
fn take(map: &mut Map<String, Value>, key: &str) -> Option<Value> {
    map.remove(key)
}
fn string(map: &mut Map<String, Value>, key: &str) -> Result<Option<String>, String> {
    take(map, key)
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "节点文本字段无效".into())
        })
        .transpose()
}
fn boolean(map: &mut Map<String, Value>, key: &str, default: bool) -> Result<bool, String> {
    take(map, key)
        .map(|v| v.as_bool().ok_or_else(|| "节点开关字段无效".into()))
        .unwrap_or(Ok(default))
}
fn leftover(map: &Map<String, Value>) -> Result<(), String> {
    if map.is_empty() {
        Ok(())
    } else {
        Err("节点包含不支持的连接选项".into())
    }
}
fn number(map: &mut Map<String, Value>, key: &str) -> Result<Value, String> {
    let value = take(map, key).ok_or("节点缺少必要数字字段")?;
    if value.is_u64() {
        return Ok(value);
    }
    value
        .as_str()
        .and_then(|s| s.parse::<u64>().ok())
        .map(Value::from)
        .ok_or_else(|| "节点数字字段无效".into())
}
pub(super) fn node(value: Value) -> Result<(String, NodeSpec), String> {
    let mut fields = value.as_object().cloned().ok_or("节点条目不是对象")?;
    let name = string(&mut fields, "name")?.unwrap_or_default();
    let kind = string(&mut fields, "type")?.ok_or("节点缺少协议")?;
    let protocol = match kind.as_str() {
        "ss" => "shadowsocks",
        "hysteria2" | "hy2" => "hysteria2",
        "trojan" => "trojan",
        "vless" => "vless",
        "vmess" => "vmess",
        "tuic" => "tuic",
        _ => return Err("不支持此 Clash 节点协议".into()),
    };
    let server = string(&mut fields, "server")?.ok_or("节点缺少服务器")?;
    let port = number(&mut fields, "port")?;
    let mut spec = json!({"type":protocol,"server":server,"server_port":port});
    // udp=true is the ordinary independent-node behavior. Disabling it needs policy support.
    if !boolean(&mut fields, "udp", true)? {
        return Err("不支持节点级禁用 UDP".into());
    }
    match protocol {
        "shadowsocks" => {
            spec["method"] = json!(string(&mut fields, "cipher")?.ok_or("节点缺少加密方式")?);
            spec["password"] = json!(string(&mut fields, "password")?.ok_or("节点缺少密码")?);
        }
        "trojan" | "hysteria2" => {
            spec["password"] = json!(string(&mut fields, "password")?.ok_or("节点缺少密码")?);
        }
        "vless" | "vmess" | "tuic" => {
            spec["uuid"] = json!(string(&mut fields, "uuid")?.ok_or("节点缺少 UUID")?);
        }
        _ => unreachable!(),
    }
    if protocol == "vless" {
        if let Some(flow) = string(&mut fields, "flow")? {
            spec["flow"] = json!(flow);
        }
    }
    if protocol == "vmess" {
        spec["security"] = json!(string(&mut fields, "cipher")?.unwrap_or("auto".into()));
        if fields.contains_key("alterId") {
            spec["alter_id"] = number(&mut fields, "alterId")?;
        }
    }
    if protocol == "tuic" {
        spec["password"] = json!(string(&mut fields, "password")?.ok_or("节点缺少密码")?);
        for (clash, native) in [
            ("congestion-controller", "congestion_control"),
            ("udp-relay-mode", "udp_relay_mode"),
        ] {
            if let Some(value) = string(&mut fields, clash)? {
                spec[native] = json!(value);
            }
        }
        if boolean(&mut fields, "disable-sni", false)? {
            return Err("不支持 TUIC 禁用 SNI".into());
        }
    }
    if protocol == "hysteria2" {
        if let Some(obfs) = string(&mut fields, "obfs")? {
            spec["obfs"] = json!({"type":obfs,"password":string(&mut fields,"obfs-password")?.ok_or("混淆密码缺失")?});
        }
    }
    let mandatory_tls = matches!(protocol, "trojan" | "hysteria2" | "tuic");
    let enabled = boolean(&mut fields, "tls", mandatory_tls)?;
    if mandatory_tls && !enabled {
        return Err("此节点要求启用 TLS".into());
    }
    let sni = string(&mut fields, "sni")?;
    let servername = string(&mut fields, "servername")?;
    if sni.is_some() && servername.is_some() && sni != servername {
        return Err("TLS 服务器名称冲突".into());
    }
    let mut tls = json!({"enabled":true,"insecure":boolean(&mut fields,"skip-cert-verify",false)?});
    if let Some(sni) = sni.or(servername) {
        tls["server_name"] = json!(sni);
    }
    if let Some(alpn) = take(&mut fields, "alpn") {
        tls["alpn"] = alpn;
    }
    if let Some(fingerprint) = string(&mut fields, "client-fingerprint")? {
        tls["utls"] = json!({"enabled":true,"fingerprint":fingerprint});
    }
    if let Some(reality) = take(&mut fields, "reality-opts") {
        let mut reality = reality.as_object().cloned().ok_or("Reality 参数无效")?;
        tls["reality"] = json!({"enabled":true,"public_key":string(&mut reality,"public-key")?.ok_or("Reality 公钥缺失")?,"short_id":string(&mut reality,"short-id")?.unwrap_or_default()});
        leftover(&reality)?;
    }
    if enabled {
        spec["tls"] = tls;
    } else if tls.as_object().unwrap().len() > 2 || tls["insecure"] == true {
        return Err("未启用 TLS 却提供了 TLS 参数".into());
    }
    if let Some(network) = string(&mut fields, "network")? {
        match network.as_str() {
            "tcp" => {}
            "ws" => {
                let mut opts = take(&mut fields, "ws-opts")
                    .unwrap_or(json!({}))
                    .as_object()
                    .cloned()
                    .ok_or("WebSocket 参数无效")?;
                let path = string(&mut opts, "path")?.unwrap_or_default();
                let headers = take(&mut opts, "headers").unwrap_or(json!({}));
                leftover(&opts)?;
                spec["transport"] = json!({"type":"ws","path":path,"headers":headers});
            }
            "grpc" => {
                let mut opts = take(&mut fields, "grpc-opts")
                    .unwrap_or(json!({}))
                    .as_object()
                    .cloned()
                    .ok_or("gRPC 参数无效")?;
                let service = string(&mut opts, "grpc-service-name")?.unwrap_or_default();
                leftover(&opts)?;
                spec["transport"] = json!({"type":"grpc","service_name":service});
            }
            _ => return Err("不支持此节点传输方式".into()),
        }
    }
    leftover(&fields)?;
    finish(name, spec)
}
