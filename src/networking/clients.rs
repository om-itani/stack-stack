//! Connected LAN/Wi-Fi device discovery and Wake-on-LAN.
//!
//! Merges dnsmasq DHCP leases, Linux IPv4 neighbor cache (`ip -4 neigh`),
//! optional `iw` wireless station info, and static reservations from
//! [`NetworkConfig`] into a single sorted list so the Static Lease modal can
//! pick connected devices in one click.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};

use serde::Serialize;

use crate::error::ApiError;
use crate::networking::conntrack::ClientTrafficStat;
use crate::networking::dns_filter::{self, ClientRules};
use crate::networking::ipmath::{Ipv4Net, MacAddr};
use crate::networking::model::{DevicePolicy, NetworkConfig};
use crate::networking::nftables::DeviceCap;
use crate::networking::runner::Runner;

const LEASE_FILES: [&str; 2] = [
    "/var/lib/misc/dnsmasq.leases",
    "/var/lib/dnsmasq/dnsmasq.leases",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConnectedClient {
    pub ip: String,
    pub mac: String,
    pub hostname: String,
    pub vendor: Option<String>,
    pub interface: String,
    pub sources: Vec<String>,
    pub state: String,
    pub lease_expires_at: Option<u64>,
    pub pinned: bool,
    pub pinned_name: Option<String>,
    pub wifi_signal_dbm: Option<i32>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_bps: u64,
    pub tx_bps: u64,
    pub active_flows: u32,
    pub blocked: bool,
    pub policy: Option<DevicePolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DhcpLease {
    pub expires_at: u64,
    pub mac: String,
    pub ip: String,
    pub hostname: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArpEntry {
    pub ip: String,
    pub interface: String,
    pub mac: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WifiStation {
    pub mac: String,
    pub interface: String,
    pub signal_dbm: Option<i32>,
}

/// Parse `/var/lib/misc/dnsmasq.leases` (`<expiry> <mac> <ip> <hostname> <cid>`).
pub fn parse_dnsmasq_leases(text: &str) -> Vec<DhcpLease> {
    let mut out = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        let Ok(expires_at) = cols[0].parse::<u64>() else {
            continue;
        };
        let Ok(mac) = MacAddr::parse(cols[1]) else {
            continue;
        };
        let ip = cols[2].trim();
        if crate::networking::ipmath::parse_ipv4(ip).is_err() {
            continue;
        }
        let host = match cols[3].trim() {
            "*" | "?" | "" => String::new(),
            other => other.to_string(),
        };
        out.push(DhcpLease {
            expires_at,
            mac: mac.to_string(),
            ip: ip.to_string(),
            hostname: host,
        });
    }
    out
}

/// Parse `ip -4 neigh show` lines into structured neighbor entries.
pub fn parse_ip_neigh(text: &str) -> Vec<ArpEntry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        let ip = cols[0].trim();
        if crate::networking::ipmath::parse_ipv4(ip).is_err() {
            continue;
        }
        let mut interface = String::new();
        let mut mac_raw = None;
        let mut i = 1usize;
        while i < cols.len() {
            if cols[i] == "dev" && i + 1 < cols.len() {
                interface = cols[i + 1].to_string();
                i += 2;
                continue;
            }
            if cols[i] == "lladdr" && i + 1 < cols.len() {
                mac_raw = Some(cols[i + 1]);
                i += 2;
                continue;
            }
            i += 1;
        }
        let Some(mac_str) = mac_raw else {
            continue;
        };
        let Ok(mac) = MacAddr::parse(mac_str) else {
            continue;
        };
        let raw_state = cols.last().copied().unwrap_or("UNKNOWN");
        let state = match raw_state {
            "REACHABLE" | "PERMANENT" | "DELAY" | "PROBE" => "online",
            "STALE" => "stale",
            "FAILED" | "INCOMPLETE" => continue,
            _ => "stale",
        };
        out.push(ArpEntry {
            ip: ip.to_string(),
            interface,
            mac: mac.to_string(),
            state: state.to_string(),
        });
    }
    out
}

/// Parse `iw dev <iface> station dump` output for associated Wi-Fi clients.
pub fn parse_iw_stations(interface: &str, text: &str) -> Vec<WifiStation> {
    let mut out = Vec::new();
    let mut cur_mac: Option<String> = None;
    let mut cur_signal: Option<i32> = None;

    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Station ") {
            if let Some(mac) = cur_mac.take() {
                out.push(WifiStation {
                    mac,
                    interface: interface.to_string(),
                    signal_dbm: cur_signal.take(),
                });
            }
            let raw = rest.split_whitespace().next().unwrap_or("");
            cur_mac = MacAddr::parse(raw).ok().map(|m| m.to_string());
            cur_signal = None;
        } else if let Some(rest) = trimmed.strip_prefix("signal:") {
            let dbm = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<i32>().ok());
            if dbm.is_some() {
                cur_signal = dbm;
            }
        }
    }
    if let Some(mac) = cur_mac {
        out.push(WifiStation {
            mac,
            interface: interface.to_string(),
            signal_dbm: cur_signal,
        });
    }
    out
}

/// Best-effort vendor hint from common IEEE OUI prefixes and locally administered bit.
pub fn infer_vendor(mac: &str) -> Option<String> {
    let prefix = mac.get(0..8)?.to_ascii_lowercase();
    let known = match prefix.as_str() {
        "52:54:00" => Some("QEMU / KVM"),
        "00:16:3e" => Some("Xen / LXC"),
        "00:0c:29" | "00:50:56" => Some("VMware"),
        "b8:27:eb" | "dc:a6:32" | "e4:5f:01" | "2c:cf:67" | "d8:3a:dd" => Some("Raspberry Pi"),
        "9c:69:d3" => Some("Lenovo / AzureWave"),
        "f4:26:79" | "ac:9b:0a" | "08:a1:36" | "94:e2:3c" => Some("Intel / Consumer Device"),
        "a8:63:7d" => Some("Router / Gateway"),
        "14:3f:a6" | "00:1b:63" | "3c:15:c2" | "a4:83:e7" | "f0:18:98" => Some("Apple"),
        "24:0a:c4" | "30:ae:a4" | "7c:9e:bd" | "c8:c9:a3" => Some("Espressif (IoT)"),
        "00:11:32" => Some("Synology"),
        _ => None,
    };
    if let Some(name) = known {
        return Some(name.to_string());
    }
    // Check IEEE locally administered (randomized MAC) bit (bit 1 of first octet).
    let first_byte = u8::from_str_radix(mac.get(0..2)?, 16).ok()?;
    if (first_byte & 0x02) != 0 {
        return Some("Randomized MAC (Phone/OS)".to_string());
    }
    None
}

/// Merge live leases, neighbor cache, Wi-Fi stations, and pinned reservations.
pub fn merge_clients(
    config: &NetworkConfig,
    leases: &[DhcpLease],
    neigh: &[ArpEntry],
    wifi: &[WifiStation],
) -> Vec<ConnectedClient> {
    let mut by_mac: BTreeMap<String, ConnectedClient> = BTreeMap::new();

    for lease in leases {
        let entry = by_mac
            .entry(lease.mac.clone())
            .or_insert_with(|| ConnectedClient {
                ip: lease.ip.clone(),
                mac: lease.mac.clone(),
                hostname: lease.hostname.clone(),
                vendor: infer_vendor(&lease.mac),
                interface: config.dhcp.interface.clone(),
                sources: Vec::new(),
                state: "lease".to_string(),
                lease_expires_at: Some(lease.expires_at),
                pinned: false,
                pinned_name: None,
                wifi_signal_dbm: None,
                rx_bytes: 0,
                tx_bytes: 0,
                rx_bps: 0,
                tx_bps: 0,
                active_flows: 0,
                blocked: false,
                policy: None,
            });
        entry.ip = lease.ip.clone();
        if entry.hostname.is_empty() && !lease.hostname.is_empty() {
            entry.hostname = lease.hostname.clone();
        }
        entry.lease_expires_at = Some(lease.expires_at);
        push_unique(&mut entry.sources, "dhcp");
    }

    for arp in neigh {
        // Ignore upstream WAN ARP neighbors (e.g. ISP router / upstream LAN) and
        // container/virtual bridges unless the MAC already belongs to a local lease.
        if is_excluded_arp_interface(&arp.interface, config) && !by_mac.contains_key(&arp.mac) {
            continue;
        }
        let entry = by_mac
            .entry(arp.mac.clone())
            .or_insert_with(|| ConnectedClient {
                ip: arp.ip.clone(),
                mac: arp.mac.clone(),
                hostname: String::new(),
                vendor: infer_vendor(&arp.mac),
                interface: arp.interface.clone(),
                sources: Vec::new(),
                state: arp.state.clone(),
                lease_expires_at: None,
                pinned: false,
                pinned_name: None,
                wifi_signal_dbm: None,
                rx_bytes: 0,
                tx_bytes: 0,
                rx_bps: 0,
                tx_bps: 0,
                active_flows: 0,
                blocked: false,
                policy: None,
            });
        if entry.ip.is_empty() {
            entry.ip = arp.ip.clone();
        }
        if !arp.interface.is_empty() {
            entry.interface = arp.interface.clone();
        }
        if arp.state == "online" || entry.state == "lease" {
            entry.state = arp.state.clone();
        }
        push_unique(&mut entry.sources, "arp");
    }

    for sta in wifi {
        let entry = by_mac
            .entry(sta.mac.clone())
            .or_insert_with(|| ConnectedClient {
                ip: String::new(),
                mac: sta.mac.clone(),
                hostname: String::new(),
                vendor: infer_vendor(&sta.mac),
                interface: sta.interface.clone(),
                sources: Vec::new(),
                state: "online".to_string(),
                lease_expires_at: None,
                pinned: false,
                pinned_name: None,
                wifi_signal_dbm: sta.signal_dbm,
                rx_bytes: 0,
                tx_bytes: 0,
                rx_bps: 0,
                tx_bps: 0,
                active_flows: 0,
                blocked: false,
                policy: None,
            });
        if sta.signal_dbm.is_some() {
            entry.wifi_signal_dbm = sta.signal_dbm;
        }
        entry.state = "online".to_string();
        push_unique(&mut entry.sources, "wifi");
    }

    for res in &config.dhcp.reservations {
        let Ok(mac) = MacAddr::parse(&res.mac) else {
            continue;
        };
        let mac_key = mac.to_string();
        if let Some(entry) = by_mac.get_mut(&mac_key) {
            entry.pinned = true;
            if !res.name.trim().is_empty() {
                entry.pinned_name = Some(res.name.trim().to_string());
                if entry.hostname.is_empty() {
                    entry.hostname = res.name.trim().to_string();
                }
            }
            push_unique(&mut entry.sources, "pinned");
        } else {
            by_mac.insert(
                mac_key.clone(),
                ConnectedClient {
                    ip: res.ip.clone(),
                    mac: mac_key.clone(),
                    hostname: res.name.clone(),
                    vendor: infer_vendor(&mac_key),
                    interface: config.dhcp.interface.clone(),
                    sources: vec!["pinned".to_string()],
                    state: "offline".to_string(),
                    lease_expires_at: None,
                    pinned: true,
                    pinned_name: (!res.name.trim().is_empty()).then(|| res.name.trim().to_string()),
                    wifi_signal_dbm: None,
                    rx_bytes: 0,
                    tx_bytes: 0,
                    rx_bps: 0,
                    tx_bps: 0,
                    active_flows: 0,
                    blocked: false,
                    policy: None,
                },
            );
        }
    }

    for policy in &config.device_policies {
        let Ok(mac) = MacAddr::parse(&policy.mac) else {
            continue;
        };
        let mac_key = mac.to_string();
        let effective_blocked = policy.is_effectively_blocked_now();
        if let Some(entry) = by_mac.get_mut(&mac_key) {
            entry.blocked = effective_blocked;
            entry.policy = Some(policy.clone());
            if !policy.label.trim().is_empty() && entry.pinned_name.is_none() {
                entry.pinned_name = Some(policy.label.trim().to_string());
                if entry.hostname.is_empty() {
                    entry.hostname = policy.label.trim().to_string();
                }
            }
        } else {
            by_mac.insert(
                mac_key.clone(),
                ConnectedClient {
                    ip: String::new(),
                    mac: mac_key.clone(),
                    hostname: policy.label.trim().to_string(),
                    vendor: infer_vendor(&mac_key),
                    interface: config.dhcp.interface.clone(),
                    sources: vec!["policy".to_string()],
                    state: "offline".to_string(),
                    lease_expires_at: None,
                    pinned: false,
                    pinned_name: (!policy.label.trim().is_empty())
                        .then(|| policy.label.trim().to_string()),
                    wifi_signal_dbm: None,
                    rx_bytes: 0,
                    tx_bytes: 0,
                    rx_bps: 0,
                    tx_bps: 0,
                    active_flows: 0,
                    blocked: effective_blocked,
                    policy: Some(policy.clone()),
                },
            );
        }
    }

    let mut list: Vec<ConnectedClient> = by_mac.into_values().collect();
    list.sort_by(|a, b| {
        state_rank(&a.state)
            .cmp(&state_rank(&b.state))
            .then_with(|| {
                b.sources
                    .contains(&"dhcp".to_string())
                    .cmp(&a.sources.contains(&"dhcp".to_string()))
            })
            .then_with(|| a.ip.cmp(&b.ip))
            .then_with(|| a.mac.cmp(&b.mac))
    });
    list
}

fn state_rank(state: &str) -> u8 {
    match state {
        "online" => 0,
        "stale" => 1,
        "lease" => 2,
        _ => 3,
    }
}

fn is_excluded_arp_interface(iface: &str, config: &NetworkConfig) -> bool {
    let trimmed = iface.trim();
    if trimmed.is_empty() {
        return false;
    }
    if config.interfaces.iter().any(|i| {
        i.role == crate::networking::model::InterfaceRole::Wan
            && i.name.eq_ignore_ascii_case(trimmed)
    }) {
        return true;
    }
    trimmed == "lo"
        || trimmed == "docker0"
        || trimmed.starts_with("veth")
        || trimmed.starts_with("br-")
        || trimmed.starts_with("lxcbr")
        || trimmed.starts_with("virbr")
        || trimmed.starts_with("ifb")
}

fn push_unique(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|existing| existing == item) {
        list.push(item.to_string());
    }
}

/// Probe live host leases, IPv4 neighbors, and Wi-Fi stations.
pub fn discover(config: &NetworkConfig, runner: &dyn Runner) -> Vec<ConnectedClient> {
    let leases = LEASE_FILES
        .iter()
        .find_map(|path| fs::read_to_string(path).ok())
        .map(|text| parse_dnsmasq_leases(&text))
        .unwrap_or_default();

    let neigh = runner
        .call("ip", &["-4", "neigh", "show"])
        .ok()
        .filter(|out| out.success())
        .map(|out| parse_ip_neigh(&out.stdout))
        .unwrap_or_default();

    let wifi = if config.wifi.enabled && !config.wifi.interface.trim().is_empty() {
        let iface = config.wifi.interface.trim();
        runner
            .call("iw", &["dev", iface, "station", "dump"])
            .ok()
            .filter(|out| out.success())
            .map(|out| parse_iw_stations(iface, &out.stdout))
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    merge_clients(config, &leases, &neigh, &wifi)
}

/// Merge conntrack traffic stats onto discovered clients by IP.
pub fn attach_traffic(clients: &mut [ConnectedClient], stats: &HashMap<String, ClientTrafficStat>) {
    for client in clients {
        if let Some(stat) = stats.get(&client.ip) {
            client.rx_bytes = stat.rx_bytes;
            client.tx_bytes = stat.tx_bytes;
            client.rx_bps = stat.rx_bps;
            client.tx_bps = stat.tx_bps;
            client.active_flows = stat.active_flows;
        }
    }
}

/// Static IPv4 addresses configured on the router itself (never permitted in `@blocked_clients`).
pub fn router_ipv4_addrs(config: &NetworkConfig) -> HashSet<Ipv4Addr> {
    let mut set = HashSet::new();
    set.insert(Ipv4Addr::LOCALHOST);
    for raw in config
        .interfaces
        .iter()
        .filter_map(|i| i.address.as_deref())
        .chain(config.vlans.iter().filter_map(|v| v.address.as_deref()))
        .chain(config.bridges.iter().filter_map(|b| b.address.as_deref()))
    {
        if let Ok(net) = Ipv4Net::parse(raw) {
            set.insert(net.addr());
        }
    }
    set
}

fn resolve_policy_ips(
    config: &NetworkConfig,
    discovered: &[ConnectedClient],
    mac: &str,
    router_ips: &HashSet<Ipv4Addr>,
) -> Vec<Ipv4Addr> {
    let mut ips = Vec::new();
    for client in discovered {
        if client.mac.eq_ignore_ascii_case(mac)
            && let Ok(ip) = client.ip.parse::<Ipv4Addr>()
            && !ip.is_loopback()
            && !ip.is_unspecified()
            && !ip.is_multicast()
            && !router_ips.contains(&ip)
            && !ips.contains(&ip)
        {
            ips.push(ip);
        }
    }
    for res in &config.dhcp.reservations {
        if MacAddr::parse(&res.mac)
            .ok()
            .map(|m| m.to_string())
            .as_deref()
            == Some(mac)
            && let Ok(ip) = res.ip.parse::<Ipv4Addr>()
            && !ip.is_loopback()
            && !ip.is_unspecified()
            && !ip.is_multicast()
            && !router_ips.contains(&ip)
            && !ips.contains(&ip)
        {
            ips.push(ip);
        }
    }
    ips
}

/// Safe list of client IPv4 addresses currently paused manually or inside an active curfew.
pub fn blocked_client_ips(config: &NetworkConfig, discovered: &[ConnectedClient]) -> Vec<Ipv4Addr> {
    let router_ips = router_ipv4_addrs(config);
    let mut out = Vec::new();
    for policy in &config.device_policies {
        if !policy.is_effectively_blocked_now() {
            continue;
        }
        let Ok(mac) = MacAddr::parse(&policy.mac) else {
            continue;
        };
        for ip in resolve_policy_ips(config, discovered, &mac.to_string(), &router_ips) {
            if !out.contains(&ip) {
                out.push(ip);
            }
        }
    }
    out.sort();
    out
}

/// Build per-IP DNS overrides from `config.device_policies` + live/reserved client IPs.
pub fn build_dns_client_rules(
    config: &NetworkConfig,
    discovered: &[ConnectedClient],
) -> HashMap<IpAddr, ClientRules> {
    let router_ips = router_ipv4_addrs(config);
    let mut pairs = Vec::new();
    for policy in &config.device_policies {
        let Ok(mac) = MacAddr::parse(&policy.mac) else {
            continue;
        };
        for ip in resolve_policy_ips(config, discovered, &mac.to_string(), &router_ips) {
            pairs.push((IpAddr::V4(ip), policy.clone()));
        }
    }
    dns_filter::build_client_rule_map(&pairs)
}

/// Safe list of per-device bandwidth caps (`DeviceCap`) excluding router/loopback IPs.
pub fn device_bandwidth_caps(
    config: &NetworkConfig,
    discovered: &[ConnectedClient],
) -> Vec<DeviceCap> {
    let router_ips = router_ipv4_addrs(config);
    let mut caps_by_ip: BTreeMap<Ipv4Addr, DeviceCap> = BTreeMap::new();
    for policy in &config.device_policies {
        let down = policy.download_kbps.filter(|v| *v > 0);
        let up = policy.upload_kbps.filter(|v| *v > 0);
        if down.is_none() && up.is_none() {
            continue;
        }
        let Ok(mac) = MacAddr::parse(&policy.mac) else {
            continue;
        };
        for ip in resolve_policy_ips(config, discovered, &mac.to_string(), &router_ips) {
            caps_by_ip.insert(
                ip,
                DeviceCap {
                    ip,
                    download_kbps: down,
                    upload_kbps: up,
                },
            );
        }
    }
    caps_by_ip.into_values().collect()
}

/// Sync `nftables` `chain device_caps` in `table inet stackstack` without reloading the firewall.
#[cfg_attr(not(unix), allow(dead_code))]
pub fn sync_device_caps(caps: &[DeviceCap], runner: &dyn Runner) -> Result<(), String> {
    let table_check = runner.call("nft", &["list", "table", "inet", "stackstack"])?;
    if !table_check.success() {
        return Ok(());
    }
    let chain_check = runner.call(
        "nft",
        &["list", "chain", "inet", "stackstack", "device_caps"],
    )?;
    if !chain_check.success() {
        let add_chain = runner.call(
            "nft",
            &["add", "chain", "inet", "stackstack", "device_caps"],
        )?;
        if !add_chain.success() {
            return Err(format!(
                "nft add chain device_caps failed: {}",
                add_chain.combined().trim()
            ));
        }
        let ins_jump = runner.call(
            "nft",
            &[
                "insert",
                "rule",
                "inet",
                "stackstack",
                "forward",
                "jump",
                "device_caps",
            ],
        )?;
        if !ins_jump.success() {
            return Err(format!(
                "nft insert jump device_caps failed: {}",
                ins_jump.combined().trim()
            ));
        }
    }
    let flush = runner.call(
        "nft",
        &["flush", "chain", "inet", "stackstack", "device_caps"],
    )?;
    if !flush.success() {
        return Err(format!(
            "nft flush device_caps failed: {}",
            flush.combined().trim()
        ));
    }
    for cap in caps {
        for rule in crate::networking::nftables::device_cap_rules(cap) {
            let mut args = vec!["add", "rule", "inet", "stackstack", "device_caps"];
            args.extend(rule.split_ascii_whitespace());
            let added = runner.call("nft", &args)?;
            if !added.success() {
                return Err(format!(
                    "nft add device_cap rule failed: {}",
                    added.combined().trim()
                ));
            }
        }
    }
    Ok(())
}

/// Update `nftables` `set blocked_clients` in `table inet stackstack` without touching `chain input`
/// or reloading the whole table.
#[cfg_attr(not(unix), allow(dead_code))]
pub fn sync_blocked_clients(ips: &[Ipv4Addr], runner: &dyn Runner) -> Result<(), String> {
    let table_check = runner.call("nft", &["list", "table", "inet", "stackstack"])?;
    if !table_check.success() {
        return Ok(());
    }
    let set_check = runner.call(
        "nft",
        &["list", "set", "inet", "stackstack", "blocked_clients"],
    )?;
    if !set_check.success() {
        let add_set = runner.call(
            "nft",
            &[
                "add",
                "set",
                "inet",
                "stackstack",
                "blocked_clients",
                "{ type ipv4_addr; }",
            ],
        )?;
        if !add_set.success() {
            return Err(format!("nft add set failed: {}", add_set.combined().trim()));
        }
        let ins_rule = runner.call(
            "nft",
            &[
                "insert",
                "rule",
                "inet",
                "stackstack",
                "forward",
                "ip",
                "saddr",
                "@blocked_clients",
                "drop",
            ],
        )?;
        if !ins_rule.success() {
            return Err(format!(
                "nft insert forward rule failed: {}",
                ins_rule.combined().trim()
            ));
        }
    }
    let flush = runner.call(
        "nft",
        &["flush", "set", "inet", "stackstack", "blocked_clients"],
    )?;
    if !flush.success() {
        return Err(format!(
            "nft flush blocked_clients failed: {}",
            flush.combined().trim()
        ));
    }
    if !ips.is_empty() {
        let elements = ips
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let elem_expr = format!("{{ {elements} }}");
        let add_elems = runner.call(
            "nft",
            &[
                "add",
                "element",
                "inet",
                "stackstack",
                "blocked_clients",
                &elem_expr,
            ],
        )?;
        if !add_elems.success() {
            return Err(format!(
                "nft add blocked_clients elements failed: {}",
                add_elems.combined().trim()
            ));
        }
    }
    Ok(())
}

/// Broadcast a Wake-on-LAN magic packet for `mac` on UDP port 9.
pub fn send_wol(mac: &str) -> Result<String, ApiError> {
    let parsed = MacAddr::parse(mac).map_err(ApiError::bad_request)?;
    let octets = parsed.octets();
    let mut packet = [0xFFu8; 102];
    let (repeats, _) = packet[6..].as_chunks_mut::<6>();
    for chunk in repeats {
        chunk.copy_from_slice(&octets);
    }

    let socket = UdpSocket::bind("0.0.0.0:0")
        .map_err(|err| ApiError::internal(format!("failed to bind UDP socket for WoL: {err}")))?;
    socket
        .set_broadcast(true)
        .map_err(|err| ApiError::internal(format!("failed to enable WoL broadcast: {err}")))?;
    socket
        .send_to(&packet, "255.255.255.255:9")
        .map_err(|err| ApiError::internal(format!("failed to send WoL packet: {err}")))?;
    Ok(parsed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::networking::model::DhcpReservation;

    #[test]
    fn parses_dnsmasq_leases_and_ignores_wildcard_names() {
        let raw = "\
1797337516 9c:69:d3:f6:91:72 10.0.0.177 Omars-Lenovo 01:9c:69:d3:f6:91:72
1797325287 86:80:0b:d3:5e:2e 10.0.0.159 * 01:86:80:0b:d3:5e:2e
bad line here
";
        let leases = parse_dnsmasq_leases(raw);
        assert_eq!(leases.len(), 2);
        assert_eq!(leases[0].hostname, "Omars-Lenovo");
        assert_eq!(leases[0].mac, "9c:69:d3:f6:91:72");
        assert_eq!(leases[0].ip, "10.0.0.177");
        assert_eq!(leases[1].hostname, "");
    }

    #[test]
    fn parses_ip_neigh_filtering_failed_entries() {
        let raw = "\
10.0.0.177 dev br0 lladdr 9c:69:d3:f6:91:72 REACHABLE
10.0.0.53 dev br0 FAILED
192.168.0.199 dev enp1s0 lladdr 08:a1:36:4a:88:e3 STALE
";
        let entries = parse_ip_neigh(raw);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].state, "online");
        assert_eq!(entries[0].interface, "br0");
        assert_eq!(entries[1].state, "stale");
    }

    #[test]
    fn merges_leases_arp_wifi_and_reservations() {
        let mut cfg = NetworkConfig::default();
        cfg.dhcp.interface = "br0".to_string();
        cfg.dhcp.reservations.push(DhcpReservation {
            mac: "9C:69:D3:F6:91:72".to_string(),
            ip: "10.0.0.177".to_string(),
            name: "Workstation".to_string(),
        });
        let leases = vec![DhcpLease {
            expires_at: 1797337516,
            mac: "9c:69:d3:f6:91:72".to_string(),
            ip: "10.0.0.177".to_string(),
            hostname: "Omars-Lenovo".to_string(),
        }];
        let neigh = vec![ArpEntry {
            ip: "10.0.0.177".to_string(),
            interface: "br0".to_string(),
            mac: "9c:69:d3:f6:91:72".to_string(),
            state: "online".to_string(),
        }];
        let wifi = vec![WifiStation {
            mac: "86:80:0b:d3:5e:2e".to_string(),
            interface: "wlan0".to_string(),
            signal_dbm: Some(-52),
        }];

        let merged = merge_clients(&cfg, &leases, &neigh, &wifi);
        assert_eq!(merged.len(), 2);
        assert!(merged[0].pinned);
        assert_eq!(merged[0].pinned_name.as_deref(), Some("Workstation"));
        assert_eq!(merged[0].hostname, "Omars-Lenovo");
        assert_eq!(merged[1].wifi_signal_dbm, Some(-52));
    }

    #[test]
    fn blocked_client_ips_excludes_router_and_unblocked_devices() {
        let mut cfg = NetworkConfig::default();
        cfg.bridges.push(crate::networking::model::BridgeConfig {
            name: "br0".to_string(),
            members: vec![],
            address: Some("10.0.0.1/24".to_string()),
            stp: false,
            comment: String::new(),
        });
        cfg.dhcp.reservations.push(DhcpReservation {
            mac: "aa:bb:cc:dd:ee:01".to_string(),
            ip: "10.0.0.1".to_string(), // router IP must be refused
            name: "GatewayGuard".to_string(),
        });
        cfg.dhcp.reservations.push(DhcpReservation {
            mac: "aa:bb:cc:dd:ee:02".to_string(),
            ip: "10.0.0.50".to_string(),
            name: "KidTablet".to_string(),
        });
        cfg.device_policies.push(DevicePolicy {
            mac: "aa:bb:cc:dd:ee:01".to_string(),
            blocked: true,
            ..Default::default()
        });
        cfg.device_policies.push(DevicePolicy {
            mac: "aa:bb:cc:dd:ee:02".to_string(),
            blocked: true,
            ..Default::default()
        });
        let ips = blocked_client_ips(&cfg, &[]);
        assert_eq!(ips, vec!["10.0.0.50".parse::<Ipv4Addr>().expect("ip")]);
    }

    #[test]
    fn device_bandwidth_caps_excludes_router_and_maps_kbps() {
        let mut cfg = NetworkConfig::default();
        cfg.bridges.push(crate::networking::model::BridgeConfig {
            name: "br0".to_string(),
            members: vec![],
            address: Some("10.0.0.1/24".to_string()),
            stp: false,
            comment: String::new(),
        });
        cfg.dhcp.reservations.push(DhcpReservation {
            mac: "aa:bb:cc:dd:ee:01".to_string(),
            ip: "10.0.0.1".to_string(),
            name: "Gateway".to_string(),
        });
        cfg.dhcp.reservations.push(DhcpReservation {
            mac: "aa:bb:cc:dd:ee:03".to_string(),
            ip: "10.0.0.88".to_string(),
            name: "Console".to_string(),
        });
        cfg.device_policies.push(DevicePolicy {
            mac: "aa:bb:cc:dd:ee:01".to_string(),
            download_kbps: Some(10_000),
            ..Default::default()
        });
        cfg.device_policies.push(DevicePolicy {
            mac: "aa:bb:cc:dd:ee:03".to_string(),
            download_kbps: Some(25_000),
            upload_kbps: Some(5_000),
            ..Default::default()
        });
        let caps = device_bandwidth_caps(&cfg, &[]);
        assert_eq!(caps.len(), 1);
        assert_eq!(caps[0].ip, "10.0.0.88".parse::<Ipv4Addr>().expect("ip"));
        assert_eq!(caps[0].download_kbps, Some(25_000));
        assert_eq!(caps[0].upload_kbps, Some(5_000));
    }

    #[test]
    fn merge_clients_excludes_wan_and_container_arp_neighbors() {
        let mut cfg = NetworkConfig::default();
        cfg.interfaces
            .push(crate::networking::model::InterfaceConfig {
                name: "enp1s0".to_string(),
                role: crate::networking::model::InterfaceRole::Wan,
                address: None,
            });
        cfg.bridges.push(crate::networking::model::BridgeConfig {
            name: "br0".to_string(),
            members: vec!["enp1s0.20".to_string()],
            address: Some("10.0.0.1/24".to_string()),
            stp: false,
            comment: String::new(),
        });
        let neigh = vec![
            ArpEntry {
                ip: "192.168.0.1".to_string(),
                interface: "enp1s0".to_string(),
                mac: "a8:63:7d:af:e7:7d".to_string(),
                state: "online".to_string(),
            },
            ArpEntry {
                ip: "172.17.0.2".to_string(),
                interface: "docker0".to_string(),
                mac: "02:42:ac:11:00:02".to_string(),
                state: "online".to_string(),
            },
            ArpEntry {
                ip: "10.0.0.177".to_string(),
                interface: "br0".to_string(),
                mac: "9c:69:d3:f6:91:72".to_string(),
                state: "online".to_string(),
            },
        ];
        let clients = merge_clients(&cfg, &[], &neigh, &[]);
        assert_eq!(clients.len(), 1);
        assert_eq!(clients[0].ip, "10.0.0.177");
    }
}
