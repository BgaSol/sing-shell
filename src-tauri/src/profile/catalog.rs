use super::{Node, Profile};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum NodeOrigin {
    #[default]
    Manual,
    Subscription {
        id: String,
    },
}
impl NodeOrigin {
    pub fn belongs_to(&self, id: &str) -> bool {
        matches!(self, Self::Subscription { id: source } if source == id)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub url: String,
    pub revision: u64,
    pub updated_at: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionSummary {
    pub id: String,
    pub name: String,
    pub host: String,
    pub revision: u64,
    pub updated_at: u64,
    pub count: usize,
}
impl Subscription {
    pub fn summary(&self, profile: &Profile) -> SubscriptionSummary {
        SubscriptionSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            host: reqwest::Url::parse(&self.url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default(),
            revision: self.revision,
            updated_at: self.updated_at,
            count: profile
                .nodes
                .iter()
                .filter(|n| n.origin.belongs_to(&self.id))
                .count(),
        }
    }
}
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub added: usize,
    pub updated: usize,
    pub removed: usize,
}

pub fn url(value: &str) -> Result<String, String> {
    if value.len() > 16 * 1024 || value.trim().chars().any(char::is_control) {
        return Err("订阅地址过长".into());
    }
    let mut url =
        reqwest::Url::parse(value.trim()).map_err(|_| "请输入有效的 HTTP 或 HTTPS 订阅地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("请输入有效且不含用户认证信息的 HTTP 或 HTTPS 订阅地址".into());
    }
    url.set_fragment(None);
    Ok(url.to_string())
}
pub fn name(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err("名称为空、过长或包含控制字符".into());
    }
    Ok(value.into())
}
pub fn validate(profile: &Profile) -> Result<(), String> {
    let mut ids = BTreeSet::new();
    let mut urls = BTreeSet::new();
    for source in &profile.subscriptions {
        if source.id.is_empty()
            || !ids.insert(source.id.as_str())
            || !urls.insert(url(&source.url)?)
        {
            return Err("订阅标识或地址重复".into());
        }
        name(&source.name)?;
    }
    for node in &profile.nodes {
        if let NodeOrigin::Subscription { id } = &node.origin {
            if !ids.contains(id.as_str()) {
                return Err("节点引用的订阅不存在".into());
            }
        }
    }
    Ok(())
}
pub fn source<'a>(
    profile: &'a Profile,
    id: &str,
    expected: u64,
) -> Result<&'a Subscription, String> {
    let source = profile
        .subscriptions
        .iter()
        .find(|s| s.id == id)
        .ok_or("订阅已删除")?;
    if source.revision != expected {
        return Err("订阅已改变，请重新获取节点".into());
    }
    Ok(source)
}
pub fn eligible(profile: &Profile, node: &Node) -> bool {
    profile
        .nodes
        .iter()
        .any(|n| n.id == node.id && n.origin == node.origin && n.spec == node.spec)
}
pub fn reconcile(
    profile: &mut Profile,
    id: &str,
    mut incoming: Vec<Node>,
) -> Result<Changes, String> {
    if incoming.is_empty() {
        return Err("没有可导入节点，已有节点已保留".into());
    }
    if incoming.len() > 500 || !profile.subscriptions.iter().any(|s| s.id == id) {
        return Err("订阅节点数量或来源无效".into());
    }
    let mut fingerprints = BTreeSet::new();
    incoming.retain(|n| fingerprints.insert(n.spec.fingerprint()));
    let old: Vec<_> = profile
        .nodes
        .iter()
        .filter(|n| n.origin.belongs_to(id))
        .cloned()
        .collect();
    let mut matched = BTreeSet::new();
    let mut changes = Changes::default();
    // Match parameters before names so reordering or renaming cannot exchange identities.
    for node in &mut incoming {
        if let Some(previous) = old
            .iter()
            .find(|n| !matched.contains(&n.id) && n.spec == node.spec)
        {
            node.id = previous.id.clone();
            matched.insert(previous.id.clone());
        } else {
            node.id.clear();
        }
    }
    for index in 0..incoming.len() {
        if !incoming[index].id.is_empty() {
            continue;
        }
        let node = &incoming[index];
        let same =
            |other: &Node| other.name == node.name && other.spec.protocol() == node.spec.protocol();
        let candidates: Vec<_> = old
            .iter()
            .filter(|n| !matched.contains(&n.id) && same(n))
            .collect();
        let unique = incoming
            .iter()
            .filter(|n| n.id.is_empty() && same(n))
            .count()
            == 1;
        if unique && candidates.len() == 1 {
            let previous = candidates[0];
            incoming[index].id = previous.id.clone();
            matched.insert(previous.id.clone());
            changes.updated += 1;
        }
    }
    for node in &mut incoming {
        if node.id.is_empty() {
            node.id = format!("node-{}", crate::random::token()?);
            changes.added += 1;
        }
        node.origin = NodeOrigin::Subscription { id: id.into() };
        node.tags.clear();
    }
    changes.removed = old.len() - matched.len();
    profile.nodes.retain(|n| !n.origin.belongs_to(id));
    profile.nodes.extend(incoming);
    clear_removed_selection(profile);
    Ok(changes)
}
pub fn clear_removed_selection(profile: &mut Profile) {
    if profile.selected_node.is_some() && profile.selected().is_none() {
        profile.selected_node = None;
    }
}
pub fn remove(profile: &mut Profile, id: &str, expected: u64) -> Result<(), String> {
    source(profile, id, expected)?;
    profile.subscriptions.retain(|s| s.id != id);
    profile.nodes.retain(|n| !n.origin.belongs_to(id));
    clear_removed_selection(profile);
    Ok(())
}
