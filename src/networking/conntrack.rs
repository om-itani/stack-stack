//! Active network connections and blocked-packet drop inspector.
//!
//! Reads `/proc/net/nf_conntrack` (with `ss -tupn` fallback) for live flows
//! and parses recent `[UFW BLOCK]` kernel journal entries into structured
//! events so operators do not have to grep raw kernel logs.

use std::fs;

use serde::Serialize;

use crate::networking::runner::Runner;

const MAX_FLOWS: usize = 300;
const MAX_DROPS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConntrackFlow {
    pub protocol: String,
    pub state: String,
    pub src: String,
    pub sport: Option<u16>,
    pub dst: String,
    pub dport: Option<u16>,
    pub packets: u64,
    pub bytes: u64,
    pub assured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FirewallDropEvent {
    pub time: String,
    pub in_if: String,
    pub out_if: String,
    pub src: String,
    pub dst: String,
    pub protocol: String,
    pub sport: Option<u16>,
    pub dport: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FirewallConnectionsReport {
    pub source: &'static str,
    pub total_flows: usize,
    pub flows: Vec<ConntrackFlow>,
    pub drops: Vec<FirewallDropEvent>,
}

/// Parse `/proc/net/nf_conntrack` lines into active flow records.
pub fn parse_proc_conntrack(text: &str) -> Vec<ConntrackFlow> {
    let mut out = Vec::new();
    for line in text.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 6 {
            continue;
        }
        // Only IPv4 flows for clarity with LAN client correlation; skip ipv6 unless needed.
        if tokens[0] != "ipv4" {
            continue;
        }
        let protocol = tokens[2].to_ascii_lowercase();
        let mut state = String::new();
        let mut src: Option<String> = None;
        let mut dst: Option<String> = None;
        let mut sport: Option<u16> = None;
        let mut dport: Option<u16> = None;
        let mut packets_total = 0u64;
        let mut bytes_total = 0u64;
        let mut assured = false;

        for tok in &tokens[4..] {
            if let Some(val) = tok.strip_prefix("src=") {
                if src.is_none() {
                    src = Some(val.to_string());
                }
            } else if let Some(val) = tok.strip_prefix("dst=") {
                if dst.is_none() {
                    dst = Some(val.to_string());
                }
            } else if let Some(val) = tok.strip_prefix("sport=") {
                if sport.is_none() {
                    sport = val.parse::<u16>().ok();
                }
            } else if let Some(val) = tok.strip_prefix("dport=") {
                if dport.is_none() {
                    dport = val.parse::<u16>().ok();
                }
            } else if let Some(val) = tok.strip_prefix("packets=") {
                packets_total = packets_total.saturating_add(val.parse::<u64>().unwrap_or(0));
            } else if let Some(val) = tok.strip_prefix("bytes=") {
                bytes_total = bytes_total.saturating_add(val.parse::<u64>().unwrap_or(0));
            } else if *tok == "[ASSURED]" {
                assured = true;
            } else if !tok.contains('=') && !tok.starts_with('[') && state.is_empty() {
                state = tok.to_string();
            }
        }

        let (Some(src), Some(dst)) = (src, dst) else {
            continue;
        };
        if state.is_empty() {
            state = if assured {
                "ESTABLISHED".to_string()
            } else {
                "ACTIVE".to_string()
            };
        }
        out.push(ConntrackFlow {
            protocol,
            state,
            src,
            sport,
            dst,
            dport,
            packets: packets_total,
            bytes: bytes_total,
            assured,
        });
    }

    out.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| b.packets.cmp(&a.packets)));
    out
}

/// Fallback when `/proc/net/nf_conntrack` is not readable: parse `ss -H -tupn`.
pub fn parse_ss_sockets(text: &str) -> Vec<ConntrackFlow> {
    let mut out = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 6 {
            continue;
        }
        let protocol = cols[0].to_ascii_lowercase();
        let state = cols[1].to_string();
        let (src, sport) = split_host_port(cols[4]);
        let (dst, dport) = split_host_port(cols[5]);
        if src.is_empty() || dst.is_empty() || dst == "*:*" {
            continue;
        }
        let assured = state == "ESTAB";
        out.push(ConntrackFlow {
            protocol,
            state,
            src,
            sport,
            dst,
            dport,
            packets: 0,
            bytes: 0,
            assured,
        });
    }
    out
}

fn split_host_port(addr: &str) -> (String, Option<u16>) {
    if let Some((host, port)) = addr.rsplit_once(':') {
        let clean = host.trim_matches(|c| c == '[' || c == ']').to_string();
        (clean, port.parse::<u16>().ok())
    } else {
        (addr.to_string(), None)
    }
}

/// Parse kernel `[UFW BLOCK]` / netfilter drop log lines (`journalctl -k --no-pager`).
pub fn parse_firewall_drops(text: &str) -> Vec<FirewallDropEvent> {
    let mut out = Vec::new();
    for line in text.lines().rev() {
        if !line.contains("[UFW BLOCK]") && !line.contains("STACK_STACK_DROP") {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        // Extract HH:MM:SS if journalctl short format starts with "Dec 15 00:29:05 ..."
        let time = tokens
            .iter()
            .find(|t| t.len() == 8 && t.as_bytes().get(2) == Some(&b':') && t.as_bytes().get(5) == Some(&b':'))
            .copied()
            .unwrap_or("")
            .to_string();

        let mut in_if = String::new();
        let mut out_if = String::new();
        let mut src = String::new();
        let mut dst = String::new();
        let mut protocol = String::new();
        let mut sport = None;
        let mut dport = None;

        for tok in tokens {
            if let Some(v) = tok.strip_prefix("IN=") {
                in_if = v.to_string();
            } else if let Some(v) = tok.strip_prefix("OUT=") {
                out_if = v.to_string();
            } else if let Some(v) = tok.strip_prefix("SRC=") {
                src = v.to_string();
            } else if let Some(v) = tok.strip_prefix("DST=") {
                dst = v.to_string();
            } else if let Some(v) = tok.strip_prefix("PROTO=") {
                protocol = v.to_ascii_lowercase();
            } else if let Some(v) = tok.strip_prefix("SPT=") {
                sport = v.parse::<u16>().ok();
            } else if let Some(v) = tok.strip_prefix("DPT=") {
                dport = v.parse::<u16>().ok();
            }
        }
        if src.is_empty() && dst.is_empty() {
            continue;
        }
        out.push(FirewallDropEvent {
            time,
            in_if,
            out_if,
            src,
            dst,
            protocol,
            sport,
            dport,
        });
        if out.len() >= MAX_DROPS {
            break;
        }
    }
    out
}

pub fn probe(runner: &dyn Runner) -> FirewallConnectionsReport {
    let (source, mut flows) = if let Ok(raw) = fs::read_to_string("/proc/net/nf_conntrack") {
        ("nf_conntrack", parse_proc_conntrack(&raw))
    } else if let Ok(out) = runner.call("ss", &["-H", "-tupn"])
        && out.success()
    {
        ("ss", parse_ss_sockets(&out.stdout))
    } else {
        ("unavailable", Vec::new())
    };

    let total_flows = flows.len();
    flows.truncate(MAX_FLOWS);

    let drops = runner
        .call("journalctl", &["-k", "-n", "400", "--no-pager"])
        .ok()
        .filter(|out| out.success())
        .map(|out| parse_firewall_drops(&out.stdout))
        .unwrap_or_default();

    FirewallConnectionsReport {
        source,
        total_flows,
        flows,
        drops,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_nf_conntrack_flows() {
        let raw = "\
ipv4     2 tcp      6 431999 ESTABLISHED src=10.0.0.177 dst=140.82.114.4 sport=51234 dport=443 packets=45 bytes=12000 src=140.82.114.4 dst=10.0.0.177 sport=443 dport=51234 packets=30 bytes=85000 [ASSURED] mark=0 use=1
ipv4     2 udp      17 29 src=10.0.0.159 dst=10.0.0.1 sport=44444 dport=53 packets=1 bytes=64 src=10.0.0.1 dst=10.0.0.159 sport=53 dport=44444 packets=1 bytes=128 mark=0 use=1
";
        let flows = parse_proc_conntrack(raw);
        assert_eq!(flows.len(), 2);
        assert_eq!(flows[0].protocol, "tcp");
        assert_eq!(flows[0].src, "10.0.0.177");
        assert_eq!(flows[0].dport, Some(443));
        assert_eq!(flows[0].bytes, 97000);
        assert!(flows[0].assured);
        assert_eq!(flows[1].protocol, "udp");
        assert_eq!(flows[1].dport, Some(53));
    }

    #[test]
    fn parses_ufw_block_drops_newest_first() {
        let raw = "\
Dec 15 00:29:02 fujitsu kernel: [UFW BLOCK] IN=br0 OUT=br0 SRC=10.0.0.177 DST=239.255.255.250 PROTO=UDP SPT=56603 DPT=1900 LEN=178
Dec 15 00:29:05 fujitsu kernel: [UFW BLOCK] IN=enp1s0 OUT= SRC=185.10.20.30 DST=192.168.0.3 PROTO=TCP SPT=44444 DPT=22
";
        let drops = parse_firewall_drops(raw);
        assert_eq!(drops.len(), 2);
        assert_eq!(drops[0].time, "00:29:05");
        assert_eq!(drops[0].src, "185.10.20.30");
        assert_eq!(drops[0].dport, Some(22));
        assert_eq!(drops[1].in_if, "br0");
    }
}
