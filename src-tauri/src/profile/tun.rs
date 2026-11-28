use ipnet::{IpNet, Ipv4Net, Ipv6Net};
use std::net::{Ipv4Addr, Ipv6Addr};

pub const INTERFACE: &str = if cfg!(target_os = "macos") {
    "utun223"
} else {
    "sing-shell"
};
pub const ADDRESS: [IpNet; 2] = [
    IpNet::V4(Ipv4Net::new_assert(Ipv4Addr::new(172, 19, 0, 1), 30)),
    IpNet::V6(Ipv6Net::new_assert(
        Ipv6Addr::new(0xfdfe, 0xdcba, 0x9876, 0, 0, 0, 0, 1),
        126,
    )),
];
pub const FAKEIP: Ipv4Net = Ipv4Net::new_assert(Ipv4Addr::new(198, 18, 0, 0), 15);
pub const DNS: [&str; 2] = ["172.19.0.2", "fdfe:dcba:9876::2"];

pub fn require_version(version: &str) -> Result<(), String> {
    let parsed = crate::settings::stable(version)?;
    if parsed < semver::Version::new(1, 14, 4) || parsed >= semver::Version::new(1, 15, 0) {
        return Err(
            "受控 TUN 当前需要 sing-box 1.14.4 至 1.14.x，未验证的新版本不会以管理员权限执行"
                .into(),
        );
    }
    Ok(())
}
