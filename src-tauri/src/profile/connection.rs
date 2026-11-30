use super::{routing::Routing, Mode, Node, Profile};
use crate::rulesets::Version;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionOptions {
    pub ipv4_compatibility: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionInput {
    pub node: Node,
    pub routing: Routing,
    pub versions: Vec<Version>,
    pub core_version: String,
    #[serde(default)]
    pub options: ConnectionOptions,
}

impl ConnectionInput {
    pub fn from_profile(
        profile: &Profile,
        node: Node,
        versions: Vec<Version>,
        core_version: String,
    ) -> Result<Self, String> {
        if profile.mode != Mode::Generated {
            return Err("当前为原始配置模式".into());
        }
        Ok(Self {
            node,
            routing: profile.routing.clone(),
            versions,
            core_version,
            options: profile.connection,
        })
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.node.id.is_empty() || self.node.name.is_empty() || self.node.name.len() > 256 {
            return Err("节点标识或名称无效".into());
        }
        super::normalize_tags(self.node.tags.clone())?;
        self.node.spec.validate()?;
        self.routing.validate()?;
        super::tun::require_version(&self.core_version)?;
        let expected: Vec<_> = self
            .routing
            .policies
            .iter()
            .filter(|p| p.enabled)
            .filter_map(|p| match &p.r#match {
                super::routing::Match::Source { source_id } => Some(source_id),
                _ => None,
            })
            .collect();
        if expected.len() != self.versions.len() {
            return Err("固定来源数量不符".into());
        }
        let mut unique = std::collections::BTreeSet::new();
        for version in &self.versions {
            version.validate()?;
            if !expected.contains(&&version.source_id) || !unique.insert(&version.source_id) {
                return Err("固定来源不符或重复".into());
            }
        }
        Ok(())
    }

    pub fn fingerprint(&self) -> String {
        let mut versions: Vec<_> = self
            .versions
            .iter()
            .map(|v| (&v.source_id, &v.sha256, v.size))
            .collect();
        versions.sort();
        crate::rulesets::digest(
            &serde_json::to_vec(&(
                &self.node.spec,
                self.routing.effective(),
                versions,
                self.options,
            ))
            .expect("connection serialization"),
        )
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn bypass_changes_intent_but_disabled_rules_and_legacy_defaults_do_not() {
        let node = super::super::import::preview("trojan://s@example.com:443", &[])
            .unwrap()
            .nodes
            .remove(0);
        let mut input=super::ConnectionInput{node,routing:serde_json::from_value(serde_json::json!({"defaultExit":"proxy","policies":[{"id":"rd","name":"RustDesk","enabled":true,"exit":"direct","match":{"kind":"custom","domains":[],"ipCidrs":["192.0.2.7/32"]}}]})).unwrap(),versions:vec![],core_version:"1.14.4".into(),options:Default::default()};
        let before = input.fingerprint();
        input.routing.policies[0].bypass_tun = true;
        assert_ne!(before, input.fingerprint());
        input.routing.policies[0].enabled = false;
        let disabled = input.fingerprint();
        input.routing.policies[0].bypass_tun = false;
        assert_eq!(disabled, input.fingerprint());
    }
}
