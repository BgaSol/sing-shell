use crate::ip_network::overlap;
use ipnet::{IpNet, Ipv4Net, Ipv6Net};
#[cfg(any(test, unix))]
use std::net::IpAddr;
use std::net::{Ipv4Addr, Ipv6Addr};

// Native route tools use shortened IPv4 networks and scoped IPv6 addresses.
#[cfg(any(test, unix))]
pub(super) fn destination(value: &str, v6: bool) -> Result<IpNet, String> {
    let invalid = || "系统路由目的网段无效".to_string();
    if value == "default" {
        return Ok(if v6 {
            IpNet::V6(Ipv6Net::new_assert(Ipv6Addr::UNSPECIFIED, 0))
        } else {
            IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::UNSPECIFIED, 0))
        });
    }
    let (address, prefix) = value
        .split_once('/')
        .map(|(a, p)| (a, Some(p)))
        .unwrap_or((value, None));
    let (address, implicit) = if v6 {
        let address = address.split('%').next().unwrap();
        (IpAddr::V6(address.parse().map_err(|_| invalid())?), 128)
    } else {
        let parts: Vec<_> = address.split('.').collect();
        if parts.is_empty() || parts.len() > 4 {
            return Err(invalid());
        }
        let mut octets = [0; 4];
        for (index, part) in parts.iter().enumerate() {
            octets[index] = part.parse().map_err(|_| invalid())?;
        }
        (IpAddr::V4(octets.into()), (parts.len() * 8) as u8)
    };
    let prefix = prefix
        .map(|p| p.parse::<u8>().map_err(|_| invalid()))
        .transpose()?
        .unwrap_or(implicit);
    IpNet::new(address, prefix)
        .map(|net| net.trunc())
        .map_err(|_| invalid())
}

pub(super) fn conflicts_with_fakeip(net: IpNet) -> bool {
    // Default and half-default routes express internet access, not a reserved local network.
    matches!(net, IpNet::V4(net) if net.prefix_len() > 1 && overlap(net.into(), crate::profile::tun::FAKEIP.into()))
}

fn exclusions_clear(destinations: &[IpNet], excluded: &[IpNet], v6: bool) -> bool {
    excluded
        .iter()
        .filter(|net| net.addr().is_ipv6() == v6)
        .all(|excluded| !destinations.iter().any(|net| overlap(*net, *excluded)))
}

fn covered(destinations: &[IpNet], v6: bool) -> bool {
    let mut nets: Vec<_> = destinations
        .iter()
        .filter(|net| net.addr().is_ipv6() == v6)
        .copied()
        .collect();
    // Official Darwin auto routes exclude 0/8, loopback and ::/8.
    if v6 {
        nets.push(IpNet::V6(Ipv6Net::new_assert(Ipv6Addr::UNSPECIFIED, 8)));
    } else {
        nets.extend([
            IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::UNSPECIFIED, 8)),
            IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(127, 0, 0, 0), 8)),
        ]);
    }
    IpNet::aggregate(&nets)
        .iter()
        .any(|net| net.prefix_len() == 0)
}

pub(super) fn matches(destinations: &[IpNet], excluded: &[IpNet], v6: bool) -> bool {
    if !exclusions_clear(destinations, excluded, v6) {
        return false;
    }
    let mut nets = destinations.to_vec();
    nets.extend(excluded.iter().copied());
    covered(&nets, v6)
}

#[cfg(any(test, target_os = "macos"))]
pub(super) fn macos_expected(text: &str, interface: &str, v6: bool, excluded: &[IpNet]) -> bool {
    let nets: Result<Vec<_>, _> = text
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let value = parts.next()?;
            parts
                .any(|part| part == interface)
                .then(|| destination(value, v6))
        })
        .collect();
    nets.is_ok_and(|nets| matches(&nets, excluded, v6))
}

#[cfg(any(test, target_os = "macos"))]
pub(super) fn macos_fakeip_conflict(text: &str, interface: &str) -> Result<bool, String> {
    let mut conflict = false;
    for line in text.lines() {
        let parts: Vec<_> = line.split_whitespace().collect();
        if parts.len() < 4 || parts[0] == "Destination" || parts.contains(&interface) {
            continue;
        }
        conflict |= conflicts_with_fakeip(destination(parts[0], false)?);
    }
    Ok(conflict)
}

#[cfg(any(test, target_os = "linux"))]
pub(super) fn linux_expected(
    routes: &str,
    rules: &str,
    interface: &str,
    v6: bool,
    excluded: &[IpNet],
) -> Result<bool, String> {
    let routes: Vec<serde_json::Value> =
        serde_json::from_str(routes).map_err(|_| "系统路由输出无效")?;
    let rules: Vec<serde_json::Value> =
        serde_json::from_str(rules).map_err(|_| "系统策略路由输出无效")?;
    let table = |value: &serde_json::Value| match value {
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Number(value) => value.to_string(),
        _ => "main".into(),
    };
    let routes: Vec<_> = routes
        .iter()
        .filter(|r| r["dev"] == interface)
        .map(|row| {
            let value = row["dst"].as_str().ok_or("系统路由缺少目的网段")?;
            Ok((table(&row["table"]), destination(value, v6)?))
        })
        .collect::<Result<_, String>>()?;
    let all: Vec<_> = routes.iter().map(|(_, net)| *net).collect();
    if !exclusions_clear(&all, excluded, v6) {
        return Ok(false);
    }
    let tables: std::collections::BTreeSet<_> = routes.iter().map(|(table, _)| table).collect();
    let complete = tables.into_iter().any(|t| {
        let active = rules.iter().any(|rule| {
            table(&rule["table"]) == *t
                && rule.get("table").is_some()
                && ["src", "dst"]
                    .into_iter()
                    .all(|key| rule.get(key).is_none() || rule[key] == "all")
                && [
                    "iif", "oif", "fwmark", "fwmask", "uidrange", "ipproto", "sport", "dport",
                    "not",
                ]
                .into_iter()
                .all(|key| rule.get(key).is_none())
        });
        let selected: Vec<_> = routes
            .iter()
            .filter(|(table, _)| table == t)
            .map(|(_, net)| *net)
            .collect();
        active && matches(&selected, excluded, v6)
    });
    Ok(complete)
}

#[cfg(test)]
mod tests {
    #[test]
    fn native_destinations_preserve_scope_and_reject_unknown_related_routes() {
        assert_eq!(destination("1", false).unwrap().to_string(), "1.0.0.0/8");
        assert_eq!(
            destination("128.0/1", false).unwrap().to_string(),
            "128.0.0.0/1"
        );
        assert_eq!(
            destination("fe80::%en0/64", true).unwrap().to_string(),
            "fe80::/64"
        );
        assert_eq!(
            destination("fe80::1%en0", true).unwrap().to_string(),
            "fe80::1/128"
        );
        for value in ["256", "1.2.3.4.5", "192.0.2/33", "garbage", ""] {
            assert!(destination(value, false).is_err());
        }
        assert!(!macos(
            "default gw flags utun223\nunknown gw flags utun223",
            "utun223",
            false
        ));
        assert!(macos(
            "default gw flags utun223\nunknown gw flags en0",
            "utun223",
            false
        ));
        let text = "Routing tables\n\nInternet:\nDestination Gateway Flags Netif Expire\ndefault 192.0.2.1 UGScg en0\n198.18 172.19.0.1 UGSc utun223";
        assert!(!macos_fakeip_conflict(text, "utun223").unwrap());
        assert!(macos_fakeip_conflict(
            &text.replace(
                "198.18 172.19.0.1 UGSc utun223",
                "198.18 192.0.2.1 UGSc en0"
            ),
            "utun223"
        )
        .unwrap());
        assert!(macos_fakeip_conflict("unknown gw flags en0", "utun223").is_err());
    }
    #[test]
    fn aggregation_keeps_gaps_and_address_families_separate() {
        let nets = [
            "0.0.0.0/1",
            "0.0.0.0/2",
            "128.0.0.0/2",
            "192.0.0.0/2",
            "128.0.0.0/2",
        ]
        .map(|value| destination(value, false).unwrap());
        assert!(super::matches(&nets, &[], false));
        assert!(!super::matches(&nets, &[], true));
        assert!(!super::matches(&[nets[0], nets[2]], &[], false));
        let mut dual = nets.to_vec();
        dual.push("::/0".parse().unwrap());
        assert!(super::matches(&dual, &[], false));
        assert!(super::matches(&dual, &[], true));
        assert!(!super::matches(
            &dual,
            &["2001:db8::/32".parse().unwrap()],
            true
        ));
    }
    #[test]
    fn linux_never_combines_partial_tables_or_ignores_invalid_tun_rows() {
        let rows = r#"[{"dev":"sing-shell","dst":"0.0.0.0/1","table":2022},{"dev":"sing-shell","dst":"128.0.0.0/1","table":2023}]"#;
        let rules = r#"[{"table":2022},{"table":2023}]"#;
        assert!(!linux(rows, rules, "sing-shell", false).unwrap());
        let rows = r#"[{"dev":"sing-shell","dst":"default","table":2022},{"dev":"sing-shell","dst":"unknown","table":2023}]"#;
        assert!(linux(rows, rules, "sing-shell", false).is_err());
        assert!(linux(
            &rows.replace("\"dst\":\"unknown\",", ""),
            rules,
            "sing-shell",
            false
        )
        .is_err());
        for selector in [
            r#""fwmark":1"#,
            r#""dst":"192.0.2.0/24""#,
            r#""iif":"eth0""#,
            r#""not":true"#,
        ] {
            let rules = format!("[{{\"table\":2022,{selector}}}]");
            assert!(!linux(
                r#"[{"dev":"sing-shell","dst":"default","table":2022}]"#,
                &rules,
                "sing-shell",
                false
            )
            .unwrap());
        }
    }
    fn covered<const N: usize>(values: [&str; N], v6: bool) -> bool {
        super::covered(
            &values.map(|value| super::destination(value, v6).unwrap()),
            v6,
        )
    }
    fn matches<const N: usize>(values: [&str; N], excluded: &[IpNet], v6: bool) -> bool {
        super::matches(
            &values.map(|value| super::destination(value, v6).unwrap()),
            excluded,
            v6,
        )
    }
    fn macos(text: &str, interface: &str, v6: bool) -> bool {
        super::macos_expected(text, interface, v6, &[])
    }
    fn linux(routes: &str, rules: &str, interface: &str, v6: bool) -> Result<bool, String> {
        super::linux_expected(routes, rules, interface, v6, &[])
    }
    #[test]
    fn exclusions_require_both_actual_holes_and_complete_remaining_coverage() {
        let excluded = vec!["128.0.0.0/2".parse().unwrap()];
        assert!(matches(["0.0.0.0/1", "192.0.0.0/2"], &excluded, false));
        assert!(!matches(["0.0.0.0/0"], &excluded, false));
        assert!(!matches(["0.0.0.0/2", "192.0.0.0/2"], &excluded, false));
        assert!(matches(
            ["::/1", "c000::/2"],
            &["8000::/2".parse().unwrap()],
            true
        ));
        assert!(!matches(["::/0"], &["8000::/2".parse().unwrap()], true));
    }
    #[test]
    fn fakeip_conflicts_exclude_default_routes_but_include_real_pool_routes() {
        assert!(super::conflicts_with_fakeip(
            destination("198.18.0.0/15", false).unwrap()
        ));
        assert!(super::conflicts_with_fakeip(
            destination("198.19.3.4/32", false).unwrap()
        ));
        assert!(super::conflicts_with_fakeip(
            destination("198.0.0.0/8", false).unwrap()
        ));
        for value in [
            "default",
            "0.0.0.0/0",
            "128.0.0.0/1",
            "203.0.113.0/24",
            "198.17.255.255/32",
            "198.20.0.0/32",
        ] {
            assert!(!super::conflicts_with_fakeip(
                destination(value, false).unwrap()
            ));
        }
        for value in ["198.18.0.0/32", "198.19.255.255/32", "192.0.0.0/2"] {
            assert!(super::conflicts_with_fakeip(
                destination(value, false).unwrap()
            ));
        }
    }
    use super::*;
    #[test]
    fn partial_routes_never_imply_default_coverage() {
        assert!(!covered(["128.0/1"], false));
        assert!(!covered(["172.19.0.0/30"], false));
        assert!(covered(["0.0.0.0/1", "128.0.0.0/1"], false));
        let native = "1 gw flags utun223\n2/7 gw flags utun223\n4/6 gw flags utun223\n8/5 gw flags utun223\n16/4 gw flags utun223\n32/3 gw flags utun223\n64/2 gw flags utun223\n128.0/1 gw flags utun223";
        assert!(macos(native, "utun223", false));
        assert!(!macos(&native.replace("16/4", "16/5"), "utun223", false));
        assert!(covered(
            [
                "100::/8", "200::/7", "400::/6", "800::/5", "1000::/4", "2000::/3", "4000::/2",
                "8000::/1"
            ],
            true
        ));
        assert!(!covered(["8000::/1"], true));
    }
    #[test]
    fn linux_requires_policy_selection_and_complete_routes_in_one_table() {
        let routes = r#"[{"dev":"sing-shell","dst":"default","table":2022}]"#;
        assert!(!linux(routes, "[]", "sing-shell", false).unwrap());
        assert!(!linux(
            routes,
            r#"[{"table":2022,"dst":"192.0.2.0/24"}]"#,
            "sing-shell",
            false
        )
        .unwrap());
        assert!(linux(
            routes,
            r#"[{"priority":9000,"table":2022}]"#,
            "sing-shell",
            false
        )
        .unwrap());
        assert!(!linux(
            &routes.replace("default", "172.19.0.0/30"),
            r#"[{"table":2022}]"#,
            "sing-shell",
            false
        )
        .unwrap());
        assert!(linux("invalid", "[]", "sing-shell", false).is_err());
    }
    #[test]
    fn linux_exclusions_cannot_reappear_in_another_table() {
        let routes = r#"[{"dev":"sing-shell","dst":"0.0.0.0/1","table":2022},{"dev":"sing-shell","dst":"192.0.0.0/2","table":2022}]"#;
        let rules = r#"[{"table":2022,"src":"all"}]"#;
        let excluded = vec!["128.0.0.0/2".parse().unwrap()];
        assert!(linux_expected(routes, rules, "sing-shell", false, &excluded).unwrap());
        let mut rows: Vec<serde_json::Value> = serde_json::from_str(routes).unwrap();
        rows.push(serde_json::json!({"dev":"sing-shell","dst":"128.0.0.0/2","table":2023}));
        assert!(!linux_expected(
            &serde_json::to_string(&rows).unwrap(),
            rules,
            "sing-shell",
            false,
            &excluded
        )
        .unwrap());
    }
}
