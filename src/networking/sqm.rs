//! Bufferbloat control: CAKE on egress and, via an intermediate device, on
//! ingress.
//!
//! Egress shaping is simply a CAKE qdisc on the WAN interface. Ingress cannot be
//! shaped in place, so the standard trick is used: mirror everything arriving on
//! the WAN into an `ifb` device and give *that* a CAKE qdisc. Both directions
//! then have a single queue with fair queueing, so a bulk transfer cannot add
//! hundreds of milliseconds to a video call.

use std::fmt::Write;

use serde::Serialize;

use crate::networking::model::NetworkConfig;
use crate::networking::runner::Runner;

/// One `program [args…]` invocation.
pub type Command = (String, Vec<String>);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SqmTinStat {
    pub name: String,
    pub sent_bytes: u64,
    pub sent_packets: u64,
    pub drops: u64,
    pub ecn_mark: u64,
    pub ack_drops: u64,
    pub peak_delay_us: u64,
    pub avg_delay_us: u64,
    pub base_delay_us: u64,
    pub sparse_flows: u64,
    pub bulk_flows: u64,
    pub unresponsive_flows: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SqmDirectionStats {
    pub interface: String,
    pub kind: String,
    pub bandwidth_bps: u64,
    pub bytes: u64,
    pub packets: u64,
    pub drops: u64,
    pub overlimits: u64,
    pub backlog_bytes: u64,
    pub memory_used: u64,
    pub memory_limit: u64,
    pub capacity_estimate_bps: u64,
    pub tins: Vec<SqmTinStat>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SqmLiveStats {
    pub enabled: bool,
    pub interface: String,
    pub ifb: String,
    pub egress: Option<SqmDirectionStats>,
    pub ingress: Option<SqmDirectionStats>,
    pub collected_at_epoch_ms: u64,
}

/// CAKE parameters shared by both directions.
fn cake_args(download: bool, config: &NetworkConfig) -> Vec<String> {
    let sqm = &config.sqm;
    let bandwidth = if download {
        sqm.download_kbps
    } else {
        sqm.upload_kbps
    };

    let mut args = vec!["bandwidth".to_string(), format!("{bandwidth}kbit")];
    if sqm.diffserv4 {
        args.push("diffserv4".to_string());
    }
    // Egress is per-source fair, ingress is per-destination fair.
    args.push(if download {
        "dual-dsthost".to_string()
    } else {
        "dual-srchost".to_string()
    });
    if sqm.nat {
        args.push("nat".to_string());
    }
    if !download && sqm.ack_filter {
        args.push("ack-filter".to_string());
    }
    if download && sqm.wash {
        args.push("wash".to_string());
    }
    if !sqm.split_gso {
        args.push("no-split-gso".to_string());
    }
    if download && sqm.autorate_ingress {
        args.push("autorate-ingress".to_string());
    }
    let rtt = sqm.rtt_preset.trim();
    if !rtt.is_empty() && rtt != "auto" && rtt != "internet" {
        args.push(rtt.to_string());
    }
    match sqm.link_layer.as_str() {
        "atm" => args.push("atm".to_string()),
        "ptm" => args.push("ptm".to_string()),
        "ethernet" if sqm.overhead == 0 => args.push("noatm".to_string()),
        _ => {}
    }
    if sqm.overhead != 0 {
        args.push("overhead".to_string());
        args.push(sqm.overhead.to_string());
    }
    if download {
        args.push("ingress".to_string());
    }
    args
}

/// Commands that install the shaping, in order. Idempotent: every qdisc/filter
/// uses `replace`, so re-running an apply is safe.
pub fn apply_commands(config: &NetworkConfig) -> Vec<Command> {
    let wan = &config.sqm.interface;
    let ifb = &config.sqm.ifb;

    let mut child_vlans: Vec<u16> = config
        .vlans
        .iter()
        .filter(|v| v.parent == *wan)
        .map(|v| v.id)
        .collect();
    child_vlans.sort_unstable();
    child_vlans.dedup();

    let mut commands: Vec<Command> = Vec::with_capacity(8 + child_vlans.len() * 2);

    if child_vlans.is_empty() {
        let mut egress = vec![
            "qdisc".to_string(),
            "replace".to_string(),
            "dev".to_string(),
            wan.clone(),
            "root".to_string(),
            "cake".to_string(),
        ];
        egress.extend(cake_args(false, config));
        commands.push(("tc".to_string(), egress));
    } else {
        // Router-on-a-stick: `wan` carries both untagged WAN upload and tagged
        // LAN VLAN frames (`enp1s0.20` download). Split egress with `prio` so
        // tagged LAN VLAN frames take unthrottled band `1:1` (`fq_codel`) while
        // untagged WAN upload hits band `1:2` (`cake`).
        commands.push((
            "tc".to_string(),
            vec![
                "qdisc", "replace", "dev", wan, "root", "handle", "1:", "prio", "bands", "3",
                "priomap", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1",
                "1", "1",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
        ));
        commands.push((
            "tc".to_string(),
            vec![
                "qdisc", "replace", "dev", wan, "parent", "1:1", "handle", "10:", "fq_codel",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
        ));
        let mut egress_cake = vec![
            "qdisc".to_string(),
            "replace".to_string(),
            "dev".to_string(),
            wan.clone(),
            "parent".to_string(),
            "1:2".to_string(),
            "handle".to_string(),
            "20:".to_string(),
            "cake".to_string(),
        ];
        egress_cake.extend(cake_args(false, config));
        commands.push(("tc".to_string(), egress_cake));

        for vlan_id in &child_vlans {
            commands.push((
                "tc".to_string(),
                vec![
                    "filter".to_string(),
                    "replace".to_string(),
                    "dev".to_string(),
                    wan.clone(),
                    "parent".to_string(),
                    "1:".to_string(),
                    "protocol".to_string(),
                    "802.1Q".to_string(),
                    "pref".to_string(),
                    "100".to_string(),
                    "handle".to_string(),
                    vlan_id.to_string(),
                    "flower".to_string(),
                    "vlan_id".to_string(),
                    vlan_id.to_string(),
                    "classid".to_string(),
                    "1:1".to_string(),
                ],
            ));
        }
    }

    // Ingress: mirror WAN traffic into the ifb device, shape there.
    commands.push(("modprobe".to_string(), vec!["ifb".to_string()]));
    commands.push((
        "ip".to_string(),
        vec![
            "link".to_string(),
            "add".to_string(),
            "dev".to_string(),
            ifb.clone(),
            "type".to_string(),
            "ifb".to_string(),
        ],
    ));
    commands.push((
        "ip".to_string(),
        vec![
            "link".to_string(),
            "set".to_string(),
            ifb.clone(),
            "up".to_string(),
        ],
    ));
    commands.push((
        "tc".to_string(),
        vec![
            "qdisc".to_string(),
            "replace".to_string(),
            "dev".to_string(),
            wan.clone(),
            "handle".to_string(),
            "ffff:".to_string(),
            "ingress".to_string(),
        ],
    ));
    for vlan_id in &child_vlans {
        commands.push((
            "tc".to_string(),
            vec![
                "filter".to_string(),
                "replace".to_string(),
                "dev".to_string(),
                wan.clone(),
                "parent".to_string(),
                "ffff:".to_string(),
                "protocol".to_string(),
                "802.1Q".to_string(),
                "pref".to_string(),
                "10".to_string(),
                "handle".to_string(),
                vlan_id.to_string(),
                "flower".to_string(),
                "vlan_id".to_string(),
                vlan_id.to_string(),
                "action".to_string(),
                "pass".to_string(),
            ],
        ));
    }
    commands.push((
        "tc".to_string(),
        vec![
            "filter".to_string(),
            "replace".to_string(),
            "dev".to_string(),
            wan.clone(),
            "parent".to_string(),
            "ffff:".to_string(),
            "protocol".to_string(),
            "all".to_string(),
            "pref".to_string(),
            "100".to_string(),
            "u32".to_string(),
            "match".to_string(),
            "u32".to_string(),
            "0".to_string(),
            "0".to_string(),
            "action".to_string(),
            "mirred".to_string(),
            "egress".to_string(),
            "redirect".to_string(),
            "dev".to_string(),
            ifb.clone(),
        ],
    ));

    let mut ingress = vec![
        "qdisc".to_string(),
        "replace".to_string(),
        "dev".to_string(),
        ifb.clone(),
        "root".to_string(),
        "cake".to_string(),
    ];
    ingress.extend(cake_args(true, config));
    commands.push(("tc".to_string(), ingress));

    commands
}

/// Tear the shaping back down. Every command is best-effort: removing a qdisc
/// that is not there is not an error worth surfacing.
pub fn clear_commands(config: &NetworkConfig) -> Vec<Command> {
    let wan = &config.sqm.interface;
    let ifb = &config.sqm.ifb;

    vec![
        (
            "tc".to_string(),
            vec![
                "qdisc".to_string(),
                "del".to_string(),
                "dev".to_string(),
                wan.clone(),
                "root".to_string(),
            ],
        ),
        (
            "tc".to_string(),
            vec![
                "qdisc".to_string(),
                "del".to_string(),
                "dev".to_string(),
                wan.clone(),
                "ingress".to_string(),
            ],
        ),
        (
            "tc".to_string(),
            vec![
                "qdisc".to_string(),
                "del".to_string(),
                "dev".to_string(),
                ifb.clone(),
                "root".to_string(),
            ],
        ),
    ]
}

/// Shell-rendered form of [`apply_commands`], for the UI preview.
pub fn script(config: &NetworkConfig) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "#!/bin/sh");
    let _ = writeln!(
        out,
        "# Generated by stack-stack. Manual edits are overwritten."
    );
    for (program, args) in apply_commands(config) {
        let _ = writeln!(out, "{program} {}", args.join(" "));
    }
    out
}

fn tin_label(total: usize, idx: usize) -> String {
    match (total, idx) {
        (4, 0) => "Bulk".to_string(),
        (4, 1) => "Best Effort".to_string(),
        (4, 2) => "Video".to_string(),
        (4, 3) => "Voice".to_string(),
        (3, 0) => "Bulk".to_string(),
        (3, 1) => "Best Effort".to_string(),
        (3, 2) => "Voice".to_string(),
        _ => format!("Tin {idx}"),
    }
}

/// Parse `tc -s -j qdisc show dev <iface>` JSON output for CAKE stats.
pub fn parse_tc_cake_json(interface: &str, json_text: &str) -> Option<SqmDirectionStats> {
    let arr: Vec<serde_json::Value> = serde_json::from_str(json_text.trim()).ok()?;
    let cake = arr
        .into_iter()
        .find(|item| item.get("kind").and_then(|v| v.as_str()) == Some("cake"))?;

    let raw_tins = cake
        .get("tins")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let total_tins = raw_tins.len();
    let tins = raw_tins
        .into_iter()
        .enumerate()
        .map(|(idx, tin)| SqmTinStat {
            name: tin_label(total_tins, idx),
            sent_bytes: tin.get("sent_bytes").and_then(|v| v.as_u64()).unwrap_or(0),
            sent_packets: tin
                .get("sent_packets")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            drops: tin.get("drops").and_then(|v| v.as_u64()).unwrap_or(0),
            ecn_mark: tin.get("ecn_mark").and_then(|v| v.as_u64()).unwrap_or(0),
            ack_drops: tin.get("ack_drops").and_then(|v| v.as_u64()).unwrap_or(0),
            peak_delay_us: tin
                .get("peak_delay_us")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            avg_delay_us: tin
                .get("avg_delay_us")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            base_delay_us: tin
                .get("base_delay_us")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            sparse_flows: tin
                .get("sparse_flows")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            bulk_flows: tin.get("bulk_flows").and_then(|v| v.as_u64()).unwrap_or(0),
            unresponsive_flows: tin
                .get("unresponsive_flows")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
        })
        .collect();

    let bandwidth_bps = cake
        .get("options")
        .and_then(|opts| opts.get("bandwidth"))
        .and_then(|v| v.as_u64())
        .map(|bytes_per_sec| bytes_per_sec.saturating_mul(8))
        .unwrap_or(0);

    Some(SqmDirectionStats {
        interface: interface.to_string(),
        kind: "cake".to_string(),
        bandwidth_bps,
        bytes: cake.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
        packets: cake.get("packets").and_then(|v| v.as_u64()).unwrap_or(0),
        drops: cake.get("drops").and_then(|v| v.as_u64()).unwrap_or(0),
        overlimits: cake.get("overlimits").and_then(|v| v.as_u64()).unwrap_or(0),
        backlog_bytes: cake.get("backlog").and_then(|v| v.as_u64()).unwrap_or(0),
        memory_used: cake
            .get("memory_used")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        memory_limit: cake
            .get("memory_limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        capacity_estimate_bps: cake
            .get("capacity_estimate")
            .and_then(|v| v.as_u64())
            .map(|bytes_per_sec| bytes_per_sec.saturating_mul(8))
            .unwrap_or(0),
        tins,
    })
}

fn probe_iface_stats(iface: &str, runner: &dyn Runner) -> Option<SqmDirectionStats> {
    if iface.trim().is_empty() {
        return None;
    }
    let out = runner
        .call("tc", &["-s", "-j", "qdisc", "show", "dev", iface])
        .ok()?;
    if !out.success() {
        return None;
    }
    parse_tc_cake_json(iface, &out.stdout)
}

/// Probe live CAKE qdisc stats on WAN egress and IFB ingress.
pub fn probe_stats(config: &NetworkConfig, runner: &dyn Runner) -> SqmLiveStats {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let iface = config.sqm.interface.trim();
    let ifb = config.sqm.ifb.trim();
    SqmLiveStats {
        enabled: config.sqm.enabled,
        interface: iface.to_string(),
        ifb: ifb.to_string(),
        egress: probe_iface_stats(iface, runner),
        ingress: probe_iface_stats(ifb, runner),
        collected_at_epoch_ms: now_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::networking::model::{InterfaceConfig, InterfaceRole, SqmConfig};

    fn sqm_config() -> NetworkConfig {
        NetworkConfig {
            interfaces: vec![InterfaceConfig {
                name: "eth0".to_string(),
                role: InterfaceRole::Wan,
                address: None,
            }],
            sqm: SqmConfig {
                enabled: true,
                interface: "eth0".to_string(),
                download_kbps: 80_000,
                upload_kbps: 20_000,
                link_layer: "ethernet".to_string(),
                overhead: 38,
                diffserv4: true,
                ifb: "ifb0".to_string(),
                nat: false,
                split_gso: true,
                ..SqmConfig::default()
            },
            ..NetworkConfig::default()
        }
    }

    #[test]
    fn egress_and_ingress_are_both_queued() {
        let commands = apply_commands(&sqm_config());
        let rendered: Vec<String> = commands
            .iter()
            .map(|(program, args)| format!("{program} {}", args.join(" ")))
            .collect();

        assert_eq!(
            rendered[0],
            "tc qdisc replace dev eth0 root cake bandwidth 20000kbit diffserv4 dual-srchost overhead 38"
        );
        assert!(rendered.iter().any(|line| line == "modprobe ifb"));
        assert!(rendered.iter().any(|line| line == "ip link set ifb0 up"));
        assert!(
            rendered
                .iter()
                .any(|line| line.contains("handle ffff: ingress"))
        );
        assert!(
            rendered
                .iter()
                .any(|line| line.contains("action mirred egress redirect dev ifb0"))
        );
        assert_eq!(
            rendered.last().expect("last"),
            "tc qdisc replace dev ifb0 root cake bandwidth 80000kbit diffserv4 dual-dsthost overhead 38 ingress"
        );
    }

    #[test]
    fn optional_cake_arguments_are_omitted_when_defaulted() {
        let mut config = sqm_config();
        config.sqm.overhead = 0;
        config.sqm.link_layer = "none".to_string();
        config.sqm.diffserv4 = false;
        let commands = apply_commands(&config);
        let egress = format!("{} {}", commands[0].0, commands[0].1.join(" "));
        assert_eq!(
            egress,
            "tc qdisc replace dev eth0 root cake bandwidth 20000kbit dual-srchost"
        );
    }

    #[test]
    fn every_install_command_is_idempotent() {
        // Re-applying must not fail on an already-configured interface.
        for (program, args) in apply_commands(&sqm_config()) {
            if program == "tc" {
                assert!(
                    matches!(args[1].as_str(), "replace"),
                    "expected replace, got {program} {}",
                    args.join(" ")
                );
            }
        }
    }

    #[test]
    fn clearing_removes_both_directions() {
        let commands = clear_commands(&sqm_config());
        let rendered: Vec<String> = commands
            .iter()
            .map(|(program, args)| format!("{program} {}", args.join(" ")))
            .collect();
        assert_eq!(rendered[0], "tc qdisc del dev eth0 root");
        assert_eq!(rendered[1], "tc qdisc del dev eth0 ingress");
        assert_eq!(rendered[2], "tc qdisc del dev ifb0 root");
    }

    #[test]
    fn extended_cake_flags_emit_on_appropriate_directions() {
        let mut config = sqm_config();
        config.sqm.nat = true;
        config.sqm.ack_filter = true;
        config.sqm.wash = true;
        config.sqm.autorate_ingress = true;
        config.sqm.split_gso = false;
        config.sqm.rtt_preset = "metro".to_string();

        let commands = apply_commands(&config);
        let egress = format!("{} {}", commands[0].0, commands[0].1.join(" "));
        let ingress = format!(
            "{} {}",
            commands.last().expect("ingress").0,
            commands.last().expect("ingress").1.join(" ")
        );
        assert!(
            egress.contains("nat ack-filter no-split-gso metro"),
            "{egress}"
        );
        assert!(!egress.contains("wash"), "{egress}");
        assert!(
            ingress.contains("nat wash no-split-gso autorate-ingress metro"),
            "{ingress}"
        );
        assert!(!ingress.contains("ack-filter"), "{ingress}");
    }

    #[test]
    fn parses_tc_cake_json_with_four_tins() {
        let sample = r#"[
          {
            "kind": "cake",
            "handle": "8001:",
            "options": { "bandwidth": 10000000 },
            "bytes": 987654321,
            "packets": 123456,
            "drops": 14,
            "overlimits": 42,
            "backlog": 0,
            "memory_used": 65536,
            "memory_limit": 4194304,
            "capacity_estimate": 10000000,
            "tins": [
              { "sent_bytes": 1000, "sent_packets": 10, "drops": 2, "ecn_mark": 1, "ack_drops": 0, "peak_delay_us": 4500, "avg_delay_us": 1200, "base_delay_us": 200, "sparse_flows": 1, "bulk_flows": 2, "unresponsive_flows": 0 },
              { "sent_bytes": 5000, "sent_packets": 50, "drops": 12, "ecn_mark": 0, "ack_drops": 4, "peak_delay_us": 2200, "avg_delay_us": 600, "base_delay_us": 100, "sparse_flows": 3, "bulk_flows": 1, "unresponsive_flows": 0 },
              { "sent_bytes": 2000, "sent_packets": 20, "drops": 0, "ecn_mark": 0, "ack_drops": 0, "peak_delay_us": 800, "avg_delay_us": 250, "base_delay_us": 50, "sparse_flows": 2, "bulk_flows": 0, "unresponsive_flows": 0 },
              { "sent_bytes": 900, "sent_packets": 30, "drops": 0, "ecn_mark": 0, "ack_drops": 0, "peak_delay_us": 300, "avg_delay_us": 90, "base_delay_us": 20, "sparse_flows": 1, "bulk_flows": 0, "unresponsive_flows": 0 }
            ]
          }
        ]"#;
        let parsed = parse_tc_cake_json("eth0", sample).expect("parsed cake");
        assert_eq!(parsed.bandwidth_bps, 80_000_000);
        assert_eq!(parsed.drops, 14);
        assert_eq!(parsed.tins.len(), 4);
        assert_eq!(parsed.tins[0].name, "Bulk");
        assert_eq!(parsed.tins[3].name, "Voice");
        assert_eq!(parsed.tins[3].peak_delay_us, 300);
    }

    #[test]
    fn router_on_a_stick_vlans_bypass_wan_cake_shaping() {
        let mut config = sqm_config();
        config.vlans.push(crate::networking::model::VlanConfig {
            name: "eth0.20".to_string(),
            parent: "eth0".to_string(),
            id: 20,
            address: None,
            comment: "LAN".to_string(),
        });
        let commands = apply_commands(&config);
        let rendered: Vec<String> = commands
            .iter()
            .map(|(program, args)| format!("{program} {}", args.join(" ")))
            .collect();

        assert!(
            rendered
                .iter()
                .any(|l| l.contains("root handle 1: prio bands 3"))
        );
        assert!(
            rendered
                .iter()
                .any(|l| l.contains("parent 1:1 handle 10: fq_codel"))
        );
        assert!(
            rendered
                .iter()
                .any(|l| l.contains("parent 1:2 handle 20: cake bandwidth 20000kbit"))
        );
        assert!(rendered.iter().any(|l| l.contains(
            "parent 1: protocol 802.1Q pref 100 handle 20 flower vlan_id 20 classid 1:1"
        )));
        assert!(rendered.iter().any(|l| l.contains(
            "parent ffff: protocol 802.1Q pref 10 handle 20 flower vlan_id 20 action pass"
        )));
    }
}
