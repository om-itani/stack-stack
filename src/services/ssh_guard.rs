//! Lightweight native SSH brute-force guard replacing Python `fail2ban`.
//!
//! Tails `journalctl` for OpenSSH authentication failures on Linux, tracks
//! per-IP failures within a sliding window, skips loopback/private LAN CIDRs,
//! and inserts offending public IPs into a kernel-timed `nftables` set inside
//! dedicated table `inet stackstack_guard` (priority `-5`), so firewall applies
//! to `inet stackstack` never flush active SSH bans.

#![cfg_attr(not(unix), allow(dead_code))]

use std::collections::{HashMap, VecDeque};
#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(unix)]
const TABLE: &str = "stackstack_guard";
#[cfg(unix)]
const SET_V4: &str = "banned_v4";
#[cfg(unix)]
const SET_V6: &str = "banned_v6";

const FIND_WINDOW: Duration = Duration::from_secs(10 * 60);
#[cfg(unix)]
const BAN_TIMEOUT_SECS: u64 = 60 * 60;
const MAX_RETRY: usize = 5;
const MAX_TRACKED_IPS: usize = 2048;

#[derive(Debug)]
pub struct FailureTracker {
    window: Duration,
    max_retry: usize,
    attempts: HashMap<IpAddr, VecDeque<Instant>>,
}

impl Default for FailureTracker {
    fn default() -> Self {
        Self::new(FIND_WINDOW, MAX_RETRY)
    }
}

impl FailureTracker {
    pub fn new(window: Duration, max_retry: usize) -> Self {
        Self {
            window,
            max_retry,
            attempts: HashMap::new(),
        }
    }

    /// Record one failed SSH authentication attempt for `ip` at `now`.
    /// Returns `true` when the failure count hits `max_retry` and the IP should
    /// be banned (clearing its window so repeated log bursts do not re-trigger
    /// `nft` commands).
    pub fn record(&mut self, ip: IpAddr, now: Instant) -> bool {
        if is_exempt_ip(ip) {
            return false;
        }
        if self.attempts.len() >= MAX_TRACKED_IPS {
            self.prune(now);
        }

        let bucket = self.attempts.entry(ip).or_default();
        while let Some(&oldest) = bucket.front() {
            if now.saturating_duration_since(oldest) > self.window {
                bucket.pop_front();
            } else {
                break;
            }
        }
        bucket.push_back(now);

        if bucket.len() >= self.max_retry {
            self.attempts.remove(&ip);
            true
        } else {
            false
        }
    }

    fn prune(&mut self, now: Instant) {
        self.attempts.retain(|_, bucket| {
            while let Some(&oldest) = bucket.front() {
                if now.saturating_duration_since(oldest) > self.window {
                    bucket.pop_front();
                } else {
                    break;
                }
            }
            !bucket.is_empty()
        });
    }
}

/// Never ban local, loopback, RFC1918 LAN, or VPN/CGNAT addresses.
pub fn is_exempt_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_exempt_v4(v4),
        IpAddr::V6(v6) => is_exempt_v6(v6),
    }
}

fn is_exempt_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // 100.64.0.0/10 (Tailscale/CGNAT)
}

fn is_exempt_v6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_exempt_v4(mapped);
    }
    let first = v6.segments()[0];
    v6.is_loopback()
        || v6.is_unspecified()
        || (first & 0xfe00) == 0xfc00 // fc00::/7 ULA
        || (first & 0xffc0) == 0xfe80 // fe80::/10 link-local
}

/// Parse the source IP from an OpenSSH auth-failure log line.
pub fn extract_failed_ssh_ip(line: &str) -> Option<IpAddr> {
    let is_failure = line.contains("Failed password for ")
        || line.contains("Failed publickey for ")
        || line.contains("Failed keyboard-interactive")
        || line.contains("Invalid user ")
        || line.contains("maximum authentication attempts exceeded")
        || line.contains("Connection closed by authenticating user ")
        || line.contains("Connection closed by invalid user ")
        || line.contains("Connection reset by authenticating user ")
        || line.contains("Disconnected from authenticating user ")
        || line.contains("Disconnected from invalid user ");

    if !is_failure {
        return None;
    }

    if let Some(after_from) = line.rsplit(" from ").next()
        && after_from.len() < line.len()
        && let Some(token) = after_from.split_whitespace().next()
        && let Ok(ip) = token.parse::<IpAddr>()
    {
        return Some(ip);
    }

    // Newer/disconnect variants format `<user> <ip> port <port>` without `from`.
    let mut prev: Option<&str> = None;
    for token in line.split_whitespace() {
        if token == "port"
            && let Some(candidate) = prev
            && let Ok(ip) = candidate.parse::<IpAddr>()
        {
            return Some(ip);
        }
        prev = Some(token);
    }

    None
}

#[cfg(unix)]
fn ensure_nft_table() -> Result<(), String> {
    let script = format!(
        "add table inet {TABLE}\n\
         add set inet {TABLE} {SET_V4} {{ type ipv4_addr; flags timeout; timeout {BAN_TIMEOUT_SECS}s; }}\n\
         add set inet {TABLE} {SET_V6} {{ type ipv6_addr; flags timeout; timeout {BAN_TIMEOUT_SECS}s; }}\n\
         add chain inet {TABLE} input {{ type filter hook input priority -5; policy accept; }}\n\
         flush chain inet {TABLE} input\n\
         add rule inet {TABLE} input ip saddr @{SET_V4} drop\n\
         add rule inet {TABLE} input ip6 saddr @{SET_V6} drop\n"
    );

    let mut child = Command::new("nft")
        .args(["-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("spawn nft: {err}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(script.as_bytes())
            .map_err(|err| format!("write nft script: {err}"))?;
    }

    let out = child
        .wait_with_output()
        .map_err(|err| format!("wait nft: {err}"))?;
    if !out.status.success() {
        return Err(format!(
            "nft init failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn ban_ip(ip: IpAddr) -> Result<(), String> {
    let set = match ip {
        IpAddr::V4(_) => SET_V4,
        IpAddr::V6(_) => SET_V6,
    };
    let elem = format!("{{ {ip} }}");
    let out = Command::new("nft")
        .args(["add", "element", "inet", TABLE, set, &elem])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("run nft add element: {err}"))?;
    if !out.status.success() {
        return Err(format!(
            "nft ban {ip} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

/// Start the background SSH brute-force monitor on Linux.
#[cfg(unix)]
pub fn spawn_ssh_guard() {
    std::thread::Builder::new()
        .name("ssh-guard".to_string())
        .stack_size(256 * 1024)
        .spawn(move || {
            if let Err(err) = ensure_nft_table() {
                tracing::debug!(%err, "ssh-guard inactive (nftables unavailable)");
                return;
            }
            tracing::info!(
                table = TABLE,
                max_retry = MAX_RETRY,
                ban_secs = BAN_TIMEOUT_SECS,
                "native Rust SSH brute-force guard active"
            );

            let mut tracker = FailureTracker::default();
            loop {
                let child = Command::new("journalctl")
                    .args([
                        "-f",
                        "-n",
                        "0",
                        "-o",
                        "cat",
                        "-t",
                        "sshd",
                        "-t",
                        "sshd-session",
                        "-t",
                        "sshd-auth",
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn();

                let mut child = match child {
                    Ok(c) => c,
                    Err(err) => {
                        tracing::warn!(%err, "ssh-guard cannot start journalctl; stopping guard");
                        return;
                    }
                };

                if let Some(stdout) = child.stdout.take() {
                    let mut reader = BufReader::new(stdout);
                    let mut line = String::with_capacity(256);
                    loop {
                        line.clear();
                        match reader.read_line(&mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                if let Some(ip) = extract_failed_ssh_ip(&line)
                                    && tracker.record(ip, Instant::now())
                                {
                                    match ban_ip(ip) {
                                        Ok(()) => tracing::warn!(%ip, ban_secs = BAN_TIMEOUT_SECS, "banned SSH brute-force IP via nftables"),
                                        Err(err) => tracing::warn!(%ip, %err, "failed to ban SSH brute-force IP"),
                                    }
                                }
                            }
                        }
                    }
                }

                let _ = child.wait();
                std::thread::sleep(Duration::from_secs(5));
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openssh_failure_variants() {
        assert_eq!(
            extract_failed_ssh_ip(
                "Failed password for invalid user admin from 203.0.113.42 port 55210 ssh2"
            ),
            Some("203.0.113.42".parse().unwrap())
        );
        assert_eq!(
            extract_failed_ssh_ip("Invalid user ubuntu from 198.51.100.7 port 44123"),
            Some("198.51.100.7".parse().unwrap())
        );
        assert_eq!(
            extract_failed_ssh_ip(
                "Connection closed by authenticating user root 203.0.113.99 port 12345 [preauth]"
            ),
            Some("203.0.113.99".parse().unwrap())
        );
        assert_eq!(
            extract_failed_ssh_ip(
                "Disconnected from invalid user test 2001:db8::5 port 33210 [preauth]"
            ),
            Some("2001:db8::5".parse().unwrap())
        );
        assert_eq!(
            extract_failed_ssh_ip("Accepted publickey for omar from 10.0.0.5 port 51234 ssh2"),
            None
        );
    }

    #[test]
    fn tracker_bans_after_threshold_and_skips_private_ips() {
        let mut tracker = FailureTracker::new(Duration::from_secs(600), 5);
        let t0 = Instant::now();
        let pub_ip: IpAddr = "203.0.113.8".parse().unwrap();
        let lan_ip: IpAddr = "10.0.0.25".parse().unwrap();

        for i in 0..4 {
            assert!(!tracker.record(pub_ip, t0 + Duration::from_secs(i)));
            assert!(!tracker.record(lan_ip, t0 + Duration::from_secs(i)));
        }
        assert!(!tracker.record(lan_ip, t0 + Duration::from_secs(5)));
        assert!(tracker.record(pub_ip, t0 + Duration::from_secs(5)));
        // Bucket cleared after trigger so bursts don't repeat immediately.
        assert!(!tracker.record(pub_ip, t0 + Duration::from_secs(6)));
    }
}
