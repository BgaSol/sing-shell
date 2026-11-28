use serde_json::{json, Value};

pub(super) fn migrate(mut value: Value) -> Result<(Value, bool), String> {
    let version = value
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if version == 6 {
        return Ok((value, false));
    }
    if version != 5 {
        return Err("大版本数据格式已变更，请备份并重新初始化".into());
    }
    let profile = value
        .get_mut("profile")
        .and_then(Value::as_object_mut)
        .ok_or("节点设置无效")?;
    if profile.contains_key("subscriptions") {
        return Err("旧版本包含未知订阅字段".into());
    }
    profile.insert("subscriptions".into(), json!([]));
    for node in profile
        .get_mut("nodes")
        .and_then(Value::as_array_mut)
        .ok_or("节点列表无效")?
    {
        migrate_node(node)?;
    }
    if let Some(node) = value.pointer_mut("/startup/lastConnection/node") {
        migrate_node(node)?;
    }
    value["schemaVersion"] = json!(6);
    Ok((value, true))
}
fn migrate_node(value: &mut Value) -> Result<(), String> {
    let object = value.as_object_mut().ok_or("节点设置无效")?;
    if object.contains_key("origin") || !object.get("source").is_some_and(Value::is_string) {
        return Err("旧节点来源字段无效".into());
    }
    object.remove("source");
    object.insert("origin".into(), json!({"kind":"manual"}));
    Ok(())
}
