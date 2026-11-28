use ipnet::IpNet;
use std::net::IpAddr;

// Keep host bits until callers have checked address-specific restrictions.
pub fn network(value: &str) -> Result<IpNet, String> {
    let value = value.trim();
    let (address, prefix) = value
        .split_once('/')
        .map(|(a, p)| (a, Some(p)))
        .unwrap_or((value, None));
    let address = address.parse::<IpAddr>().map_err(|_| "IP 地址格式无效")?;
    let prefix = prefix
        .map(|p| p.parse::<u8>().map_err(|_| "网段前缀无效"))
        .transpose()?;
    IpNet::new(
        address,
        prefix.unwrap_or(if address.is_ipv4() { 32 } else { 128 }),
    )
    .map_err(|_| "网段前缀超出地址长度".into())
}

pub fn overlap(a: IpNet, b: IpNet) -> bool {
    a.contains(&b) || b.contains(&a)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn input_compatibility_and_address_information_are_preserved() {
        for (input, expected) in [
            (" 192.0.2.7 ", "192.0.2.7/32"),
            ("192.0.2.7/+024", "192.0.2.0/24"),
            ("2001:db8::7/64", "2001:db8::/64"),
            ("::1", "::1/128"),
            ("192.0.2.7/0", "0.0.0.0/0"),
            ("2001:db8::7/0", "::/0"),
        ] {
            assert_eq!(network(input).unwrap().trunc().to_string(), expected);
        }
        for input in [
            "",
            "1",
            "192.0.2",
            "192.0.2.1/33",
            "::1/129",
            "::1/-1",
            "::1/256",
            "::1/",
            "::1/2/3",
            "fe80::1%en0",
        ] {
            assert!(network(input).is_err(), "{input}");
        }
        assert!(
            matches!(network("::ffff:192.0.2.1/64").unwrap().addr(), IpAddr::V6(ip) if ip.to_ipv4_mapped().is_some())
        );
        assert!(!overlap(
            network("::/0").unwrap(),
            network("0.0.0.0/0").unwrap()
        ));
        assert!(overlap(
            network("192.0.2.7/24").unwrap(),
            network("192.0.2.128/25").unwrap()
        ));
        assert!(!overlap(
            network("192.0.2.0/25").unwrap(),
            network("192.0.2.128/25").unwrap()
        ));
    }
}
