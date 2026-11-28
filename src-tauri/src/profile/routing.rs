use ipnet::{IpNet, Ipv4Net, Ipv6Net};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub message: String,
    pub policy_id: Option<String>,
    pub field: Option<String>,
    pub index: Option<usize>,
}
impl From<String> for Issue {
    fn from(message: String) -> Self {
        Self {
            message,
            policy_id: None,
            field: None,
            index: None,
        }
    }
}
impl From<&str> for Issue {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    #[default]
    Proxy,
    Direct,
}
impl Action {
    pub fn tag(self) -> &'static str {
        match self {
            Self::Proxy => "proxy",
            Self::Direct => "direct",
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Domain {
    pub value: String,
    pub include_subdomains: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Match {
    Custom {
        domains: Vec<Domain>,
        #[serde(rename = "ipCidrs")]
        ip_cidrs: Vec<String>,
    },
    Source {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub exit: Action,
    #[serde(default)]
    pub bypass_tun: bool,
    pub r#match: Match,
}
impl Policy {
    pub fn tag(&self) -> String {
        format!("policy-{}", self.id)
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Routing {
    pub default_exit: Action,
    pub policies: Vec<Policy>,
}
impl Default for Routing {
    fn default() -> Self {
        Self {
            default_exit: Action::Proxy,
            policies: [("cn-domain", "国内站点"), ("cn-ip", "中国大陆 IP")]
                .into_iter()
                .map(|(id, name)| Policy {
                    id: id.into(),
                    name: name.into(),
                    enabled: true,
                    bypass_tun: false,
                    exit: Action::Direct,
                    r#match: Match::Source {
                        source_id: id.into(),
                    },
                })
                .collect(),
        }
    }
}
pub const PRIVATE_NETWORKS: [IpNet; 8] = [
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(127, 0, 0, 0), 8)),
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(10, 0, 0, 0), 8)),
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(172, 16, 0, 0), 12)),
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(192, 168, 0, 0), 16)),
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(169, 254, 0, 0), 16)),
    IpNet::V6(Ipv6Net::new_assert(Ipv6Addr::LOCALHOST, 128)),
    IpNet::V6(Ipv6Net::new_assert(
        Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0),
        7,
    )),
    IpNet::V6(Ipv6Net::new_assert(
        Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0),
        10,
    )),
];
pub fn domain(value: &str) -> Result<String, String> {
    let value = value.trim().trim_end_matches('.');
    if value.is_empty()
        || value
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '/' | '\\' | ':' | '@' | '?' | '#' | '*'))
    {
        return Err("请输入主机域名，不包含 URL、端口或通配符".into());
    }
    let url = reqwest::Url::parse(&format!("https://{value}/")).map_err(|_| "域名格式无效")?;
    let host = url.host_str().ok_or("域名为空")?.to_ascii_lowercase();
    if host.len() > 253
        || host.parse::<IpAddr>().is_ok()
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return Err("域名格式无效，IP 请使用 IP 规则".into());
    }
    Ok(host)
}
use crate::ip_network::{network, overlap};
impl Routing {
    pub fn normalized(&self) -> Result<Self, String> {
        self.checked().map_err(|e| e.message)
    }
    pub fn checked(&self) -> Result<Self, Issue> {
        if self.policies.len() > 100 {
            return Err("最多保存 100 条策略".into());
        }
        let mut out = self.clone();
        let mut ids = std::collections::BTreeSet::new();
        let mut sources = std::collections::BTreeSet::new();
        let mut count = 0;
        for (index, p) in out.policies.iter_mut().enumerate() {
            if p.id.is_empty()
                || p.id.len() > 64
                || !p.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || !ids.insert(p.id.clone())
            {
                return Err(format!("第 {} 条策略标识无效或重复", index + 1).into());
            }
            p.name = p.name.trim().into();
            if p.name.is_empty()
                || p.name.chars().count() > 64
                || p.name.chars().any(char::is_control)
            {
                return Err(Issue {
                    message: "名称为空、超过 64 字符或包含控制字符".into(),
                    policy_id: Some(p.id.clone()),
                    field: Some("name".into()),
                    index: None,
                });
            }
            let name = p.name.clone();
            let id = p.id.clone();
            let issue = |field: &str, index: Option<usize>, message: &str| Issue {
                message: format!("{name}：{message}"),
                policy_id: Some(id.clone()),
                field: Some(field.into()),
                index,
            };
            if p.bypass_tun
                && (p.exit != Action::Direct || !matches!(p.r#match, Match::Custom { .. }))
            {
                return Err(issue("bypass", None, "绕过 TUN 仅支持自定义直连规则"));
            }
            match &mut p.r#match {
                Match::Source { source_id } => {
                    crate::rulesets::definition(source_id)?;
                    if !sources.insert(source_id.clone()) {
                        return Err(issue("source", None, "同一开源来源只能添加一次"));
                    }
                }
                Match::Custom { domains, ip_cidrs } => {
                    count += domains.len() + ip_cidrs.len();
                    if domains.is_empty() && ip_cidrs.is_empty() {
                        return Err(issue("domain", None, "至少填写一个域名或 IP"));
                    }
                    let mut keys = std::collections::BTreeSet::new();
                    for (i, d) in domains.iter_mut().enumerate() {
                        if p.bypass_tun && d.include_subdomains {
                            return Err(issue("domain", Some(i), "绕过 TUN 仅支持精确域名"));
                        }
                        d.value = domain(&d.value).map_err(|e| issue("domain", Some(i), &e))?;
                        if !keys.insert(format!("{}:{}", d.include_subdomains, d.value)) {
                            return Err(issue("domain", Some(i), "条件重复"));
                        }
                    }
                    let mut keys = std::collections::BTreeSet::new();
                    for (i, value) in ip_cidrs.iter_mut().enumerate() {
                        let net = network(value).map_err(|e| issue("ip", Some(i), &e))?;
                        if p.bypass_tun {
                            super::bypass::validate_network(net)
                                .map_err(|e| issue("ip", Some(i), &e))?;
                        }
                        if p.exit == Action::Proxy
                            && PRIVATE_NETWORKS.iter().any(|n| overlap(net, *n))
                        {
                            return Err(issue(
                                "ip",
                                Some(i),
                                "本机和局域网固定直连；全局出口请修改默认规则",
                            ));
                        }
                        *value = net.trunc().to_string();
                        if !keys.insert(value.clone()) {
                            return Err(issue("ip", Some(i), "条件重复"));
                        }
                    }
                    domains.sort_by(|a, b| {
                        (&a.value, a.include_subdomains).cmp(&(&b.value, b.include_subdomains))
                    });
                    ip_cidrs.sort();
                }
            }
        }
        if count > 1000 {
            return Err("自定义匹配项总数最多 1,000 个".into());
        }
        super::bypass::Targets::collect(&out)?;
        Ok(out)
    }
    pub fn validate(&self) -> Result<(), String> {
        self.normalized().map(|_| ())
    }
    pub fn effective(&self) -> Self {
        let mut v = self.clone();
        v.policies.retain(|p| p.enabled);
        for p in &mut v.policies {
            p.name.clear();
        }
        v
    }
    pub fn source_ids(&self) -> Vec<String> {
        self.policies
            .iter()
            .filter_map(|p| {
                if let Match::Source { source_id } = &p.r#match {
                    Some(source_id.clone())
                } else {
                    None
                }
            })
            .collect()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn custom(id: &str) -> Policy {
        Policy {
            id: id.into(),
            name: id.into(),
            enabled: true,
            bypass_tun: false,
            exit: Action::Direct,
            r#match: Match::Custom {
                domains: vec![Domain {
                    value: " Example.COM. ".into(),
                    include_subdomains: true,
                }],
                ip_cidrs: vec!["192.0.2.3/24".into()],
            },
        }
    }
    #[test]
    fn normalization_preserves_priority_and_overlap() {
        let r = Routing {
            default_exit: Action::Proxy,
            policies: vec![custom("b"), custom("a")],
        }
        .normalized()
        .unwrap();
        assert_eq!(r.policies[0].id, "b");
        if let Match::Custom { domains, ip_cidrs } = &r.policies[0].r#match {
            assert_eq!(domains[0].value, "example.com");
            assert_eq!(ip_cidrs[0], "192.0.2.0/24");
        } else {
            panic!()
        }
    }
    #[test]
    fn duplicate_and_protected_ranges_are_rejected() {
        let mut p = custom("a");
        if let Match::Custom { domains, .. } = &mut p.r#match {
            domains.push(domains[0].clone());
        }
        assert!(Routing {
            default_exit: Action::Proxy,
            policies: vec![p]
        }
        .validate()
        .is_err());
        let mut p = custom("a");
        p.exit = Action::Proxy;
        if let Match::Custom { ip_cidrs, .. } = &mut p.r#match {
            *ip_cidrs = vec!["0.0.0.0/0".into()];
        }
        assert!(Routing {
            default_exit: Action::Proxy,
            policies: vec![p]
        }
        .validate()
        .is_err());
    }
    #[test]
    fn metadata_and_disabled_policies_do_not_change_effective_input() {
        let mut a = Routing::default();
        let before = a.effective();
        a.policies[0].name = "改名".into();
        let mut p = custom("off");
        p.enabled = false;
        a.policies.push(p);
        assert_eq!(before, a.effective());
    }
}
