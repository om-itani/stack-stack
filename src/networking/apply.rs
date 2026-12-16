//! Config rendering, application, and the firewall safe-mode window.
//!
//! Applying is per-subsystem and never fatal for the whole run: nftables,
//! dnsmasq, unbound, cloudflared and SQM each report their own result so one
//! missing daemon cannot block the rest.
//!
//! The firewall gets an extra guarantee. After a *successful* apply the previous
//! ruleset is held for [`CONFIRM_WINDOW_S`]; if the operator does not confirm,
//! it is restored. That is what stops a bad rule from locking out SSH or the
//! web UI with no way back in.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::Mutex;

use crate::networking::dns_filter::DnsFilter;
use crate::networking::model::{InterfaceRole, NetworkConfig};
use crate::networking::runner::Runner;
use crate::networking::{blocklists, cloudflared, dnsmasq, hostapd, nftables, sqm, unbound};
use crate::notify::{NotificationRequest, Notifier, event};

/// How long a fresh firewall ruleset stays reversible.
pub const CONFIRM_WINDOW_S: u64 = 30;

#[derive(Debug, Clone)]
pub struct ApplyPaths {
    pub nftables: PathBuf,
    pub rollback: PathBuf,
    pub dnsmasq: PathBuf,
    pub unbound: PathBuf,
    pub cloudflared: PathBuf,
    pub hostapd: PathBuf,
}

impl Default for ApplyPaths {
    fn default() -> Self {
        Self {
            nftables: PathBuf::from("/etc/stack-stack/net/nftables.conf"),
            rollback: PathBuf::from("/etc/stack-stack/net/nftables.rollback.conf"),
            dnsmasq: PathBuf::from("/etc/dnsmasq.d/stack-stack.conf"),
            unbound: PathBuf::from("/etc/unbound/unbound.conf.d/stack-stack.conf"),
            cloudflared: PathBuf::from("/etc/cloudflared/config.yml"),
            hostapd: PathBuf::from("/etc/hostapd/stack-stack.conf"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StepResult {
    pub subsystem: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingInfo {
    pub generation: u64,
    pub expires_in_s: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ApplyReport {
    pub steps: Vec<StepResult>,
    /// Present when a firewall change is reversible and awaits confirmation.
    pub pending: Option<PendingInfo>,
}

// ---------------------------------------------------------------------------
// Synchronous apply
// ---------------------------------------------------------------------------

/// Result of applying every subsystem: per-step outcomes plus the previous
/// firewall ruleset when the firewall step succeeded (empty string means
/// "there were no rules to restore").
struct Applied {
    steps: Vec<StepResult>,
    rollback: Option<String>,
}

fn apply_sync(config: &NetworkConfig, paths: &ApplyPaths, runner: &dyn Runner) -> Applied {
    let mut steps = Vec::new();
    // Interfaces first. Everything below binds to (or filters on) addresses
    // that only exist once the VLAN and LAN devices are up: unbound cannot bind
    // 10.0.0.1 otherwise, and the firewall would be filtering an interface
    // that is not there.
    apply_interfaces(config, runner, &mut steps);
    apply_forwarding(config, runner, &mut steps);
    let rollback = apply_firewall(config, paths, runner, &mut steps);
    apply_dnsmasq(config, paths, runner, &mut steps);
    // Unbound first: in filter mode it must have moved off `:53` before the
    // filter binds that port, which is what makes the hand-off seamless.
    apply_unbound(config, paths, runner, &mut steps);
    apply_cloudflared(config, paths, runner, &mut steps);
    apply_hostapd(config, paths, runner, &mut steps);
    // A hostapd restart can drop the bridge's other ports; re-assert
    // membership and addresses right after it without repeating creation.
    reconcile_bridge_members(config, runner);
    apply_sqm(config, runner, &mut steps);
    Applied { steps, rollback }
}

/// Bring declared VLAN, bridge and LAN devices up with their addresses.
///
/// Idempotent: an interface that already exists is only given its configured
/// address if the address is missing. Nothing is torn down, so a failed run
/// leaves the previous state intact.
fn apply_interfaces(config: &NetworkConfig, runner: &dyn Runner, steps: &mut Vec<StepResult>) {
    let outcome = (|| -> Result<String, String> {
        let mut created = Vec::new();

        // VLANs ride a parent that must already exist.
        for vlan in &config.vlans {
            // A VLAN that is a bridge member must not carry an address: the
            // address belongs on the bridge, and `ip link set master` refuses
            // while the member still has one. Clear it before enslaving rather
            // than after, so the move is atomic enough to survive a retry.
            let enslaved = config
                .bridges
                .iter()
                .any(|bridge| bridge.members.contains(&vlan.name));
            if enslaved {
                let _ = runner.call("ip", &["addr", "flush", "dev", &vlan.name]);
            }

            let link = runner.call("ip", &["link", "show", "dev", &vlan.name])?;
            if !link.success() {
                let id = vlan.id.to_string();
                let made = runner.call(
                    "ip",
                    &[
                        "link",
                        "add",
                        "link",
                        &vlan.parent,
                        "name",
                        &vlan.name,
                        "type",
                        "vlan",
                        "id",
                        &id,
                    ],
                )?;
                if !made.success() {
                    return Err(format!(
                        "cannot create {}: {}",
                        vlan.name,
                        trimmed(&made.combined())
                    ));
                }
                created.push(vlan.name.clone());
            }

            let up = runner.call("ip", &["link", "set", "up", "dev", &vlan.name])?;
            if !up.success() {
                return Err(format!(
                    "cannot bring up {}: {}",
                    vlan.name,
                    trimmed(&up.combined())
                ));
            }

            if !enslaved && let Some(address) = &vlan.address {
                ensure_address(runner, &vlan.name, address)?;
            }
        }

        // Bridges come after their members exist. A member that carries an
        // address of its own must give it up first: an enslaved interface
        // cannot hold an L3 address, and the address belongs on the bridge.
        for bridge in &config.bridges {
            let exists = runner
                .call("ip", &["link", "show", "dev", &bridge.name])?
                .success();
            if !exists {
                let created_bridge = runner.call(
                    "ip",
                    &["link", "add", "name", &bridge.name, "type", "bridge"],
                )?;
                if !created_bridge.success() {
                    return Err(format!(
                        "cannot create bridge {}: {}",
                        bridge.name,
                        trimmed(&created_bridge.combined())
                    ));
                }
                created.push(bridge.name.clone());
            }

            let mut member_err: Option<String> = None;
            for member in &bridge.members {
                // Move any address off the member. `ip link set master` refuses
                // otherwise, and leaving it would put two interfaces on one
                // subnet.
                let _ = runner.call("ip", &["addr", "flush", "dev", member]);
                match runner.call("ip", &["link", "set", member, "master", &bridge.name]) {
                    Ok(enslave) if enslave.success() => {}
                    Ok(enslave) if member_err.is_none() => {
                        member_err = Some(format!(
                            "cannot attach {member} to {}: {}",
                            bridge.name,
                            trimmed(&enslave.combined())
                        ));
                    }
                    Err(err) if member_err.is_none() => member_err = Some(err),
                    _ => {}
                }
            }

            let up = runner.call("ip", &["link", "set", "up", "dev", &bridge.name])?;
            if !up.success() {
                return Err(format!(
                    "cannot bring up bridge {}: {}",
                    bridge.name,
                    trimmed(&up.combined())
                ));
            }

            if let Some(address) = &bridge.address {
                ensure_address(runner, &bridge.name, address)?;
            }

            if let Some(err) = member_err {
                return Err(err);
            }
        }

        // Plain interface addresses (a LAN NIC without a bridge or VLAN).
        for iface in &config.interfaces {
            if let Some(address) = &iface.address {
                ensure_address(runner, &iface.name, address)?;
            }
        }

        Ok(if created.is_empty() {
            "no interfaces created".to_string()
        } else {
            format!("created {}", created.join(", "))
        })
    })();
    step(steps, "interfaces", outcome);
}

/// Add `address` to `name` unless an interface already carries that exact CIDR.
///
/// The presence check parses `ip -j addr`, so `10.0.0.10/24` is not mistaken for
/// `10.0.0.1/24` (a substring match would say the address was already assigned
/// when only a longer address on the same subnet is).
fn ensure_address(runner: &dyn Runner, name: &str, address: &str) -> Result<(), String> {
    if has_address(runner, name, address)? {
        return Ok(());
    }
    let added = runner.call("ip", &["addr", "replace", address, "dev", name])?;
    if !added.success() {
        return Err(format!(
            "cannot assign {address} to {name}: {}",
            trimmed(&added.combined())
        ));
    }
    Ok(())
}

/// True when `name` already carries the exact `address` CIDR, per `ip -j addr`.
fn has_address(runner: &dyn Runner, name: &str, address: &str) -> Result<bool, String> {
    let current = runner.call("ip", &["-j", "addr", "show", "dev", name])?;
    if !current.success() {
        return Ok(false);
    }
    let (wanted_ip, wanted_prefix) = match address.split_once('/') {
        Some((ip, prefix)) => (ip.trim(), prefix.trim().parse::<u32>().ok()),
        None => (address.trim(), None),
    };
    let Ok(entries) = serde_json::from_str::<serde_json::Value>(&current.stdout) else {
        // Non-JSON output (or an older iproute2): fall back to a token-aware
        // line check rather than substring matching.
        return Ok(current
            .stdout
            .split_whitespace()
            .any(|token| token.trim_end_matches(',') == address));
    };
    let Some(iface) = entries.as_array().and_then(|array| array.first()) else {
        return Ok(false);
    };
    let Some(addrs) = iface.get("addr_info").and_then(serde_json::Value::as_array) else {
        return Ok(false);
    };
    Ok(addrs.iter().any(|info| {
        let local = info.get("local").and_then(serde_json::Value::as_str);
        let prefix = info.get("prefixlen").and_then(serde_json::Value::as_u64);
        local == Some(wanted_ip)
            && (wanted_prefix.is_none() || prefix == wanted_prefix.map(u64::from))
    }))
}

/// Parse `ip -j link show` into the interface list, or `None` when the command
/// failed or produced non-JSON output (for example a scripted test runner).
fn link_entries(runner: &dyn Runner) -> Option<Vec<serde_json::Value>> {
    let out = runner.call("ip", &["-j", "link", "show"]).ok()?;
    if !out.success() {
        return None;
    }
    serde_json::from_str::<Vec<serde_json::Value>>(&out.stdout).ok()
}

fn link_entry<'a>(entries: &'a [serde_json::Value], name: &str) -> Option<&'a serde_json::Value> {
    entries
        .iter()
        .find(|entry| entry.get("ifname").and_then(serde_json::Value::as_str) == Some(name))
}

fn link_master_is(entry: &serde_json::Value, bridge: &str) -> bool {
    entry.get("master").and_then(serde_json::Value::as_str) == Some(bridge)
}

fn link_is_up(entry: &serde_json::Value) -> bool {
    entry
        .get("flags")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|flags| flags.iter().any(|flag| flag.as_str() == Some("UP")))
}

/// Re-attach configured bridge members and re-apply bridge addresses without
/// creating anything. Used after hostapd restarts, which can leave other
/// bridge ports detached or the bridge itself down.
pub fn reconcile_bridge_members(config: &NetworkConfig, runner: &dyn Runner) {
    let Some(entries) = link_entries(runner) else {
        return;
    };
    for bridge in &config.bridges {
        let Some(bridge_entry) = link_entry(&entries, &bridge.name) else {
            continue;
        };
        let mut changed = false;
        if !link_is_up(bridge_entry) {
            let _ = runner.call("ip", &["link", "set", "up", "dev", &bridge.name]);
            changed = true;
        }
        for member in &bridge.members {
            // A disabled AP must not be re-enslaved: hostapd is stopped and
            // owns the radio's bridge membership only while it runs.
            if !config.wifi.enabled && member == &config.wifi.interface {
                continue;
            }
            let Some(entry) = link_entry(&entries, member) else {
                continue;
            };
            if !link_master_is(entry, &bridge.name) || !link_is_up(entry) {
                let _ = runner.call("ip", &["link", "set", member, "master", &bridge.name]);
                let _ = runner.call("ip", &["link", "set", "up", "dev", member]);
                changed = true;
            }
        }
        if changed && let Some(address) = &bridge.address {
            let _ = ensure_address(runner, &bridge.name, address);
        }
    }
}

/// Describe every declared interface/bridge/address that is currently missing
/// or down. Empty means the live network matches the document.
pub fn interface_drift(config: &NetworkConfig, runner: &dyn Runner) -> Vec<String> {
    let mut drift = Vec::new();
    let Some(entries) = link_entries(runner) else {
        return drift;
    };
    for vlan in &config.vlans {
        match link_entry(&entries, &vlan.name) {
            None => drift.push(format!("vlan {} is missing", vlan.name)),
            Some(entry) if !link_is_up(entry) => {
                drift.push(format!("vlan {} is down", vlan.name));
            }
            _ => {}
        }
    }
    for bridge in &config.bridges {
        match link_entry(&entries, &bridge.name) {
            None => {
                drift.push(format!("bridge {} is missing", bridge.name));
                continue;
            }
            Some(entry) if !link_is_up(entry) => {
                drift.push(format!("bridge {} is down", bridge.name));
            }
            _ => {}
        }
        for member in &bridge.members {
            if !config.wifi.enabled && member == &config.wifi.interface {
                continue;
            }
            match link_entry(&entries, member) {
                None => drift.push(format!("member {member} of {} is missing", bridge.name)),
                Some(entry) => {
                    if !link_master_is(entry, &bridge.name) {
                        drift.push(format!(
                            "member {member} is not attached to {}",
                            bridge.name
                        ));
                    }
                    if !link_is_up(entry) {
                        drift.push(format!("member {member} is down"));
                    }
                }
            }
        }
        if let Some(address) = &bridge.address
            && !has_address(runner, &bridge.name, address).unwrap_or(false)
        {
            drift.push(format!("{} is missing address {address}", bridge.name));
        }
    }
    for iface in &config.interfaces {
        if let Some(address) = &iface.address
            && !has_address(runner, &iface.name, address).unwrap_or(false)
        {
            drift.push(format!("{} is missing address {address}", iface.name));
        }
    }
    drift
}

/// Idempotently bring every declared interface back to the document's state.
pub fn heal_interfaces(config: &NetworkConfig, runner: &dyn Runner) -> Result<String, String> {
    let mut steps = Vec::new();
    apply_interfaces(config, runner, &mut steps);
    reconcile_bridge_members(config, runner);
    let failed: Vec<String> = steps
        .into_iter()
        .filter(|step| !step.ok)
        .map(|step| step.detail)
        .collect();
    if failed.is_empty() {
        Ok("interfaces healed".to_string())
    } else {
        Err(failed.join("; "))
    }
}

/// Let the LAN be routed to the WAN.
///
/// The nftables ruleset already carries `ip saddr @lan_nets accept` in its own
/// forward chain, but that table only decides its own verdict: when Docker or
/// UFW has installed an `iptables` FORWARD chain with policy DROP — which is the
/// default on any host running Docker — every forwarded packet is dropped before
/// it ever reaches the nft rule. Clients then get DHCP and DNS from the router
/// but no internet, which looks like a broken DHCP setup rather than a firewall.
///
/// This installs the narrow rule that is missing: LAN source, out the WAN. It is
/// idempotent (checked before adding) and scoped to one direction, so it does
/// not weaken the host's own filtering.
fn apply_forwarding(config: &NetworkConfig, runner: &dyn Runner, steps: &mut Vec<StepResult>) {
    #[cfg(unix)]
    {
        let _ = std::fs::write("/proc/sys/net/netfilter/nf_conntrack_acct", b"1");
        let _ = std::fs::write("/proc/sys/net/core/rmem_max", b"7500000");
        let _ = std::fs::write("/proc/sys/net/core/wmem_max", b"7500000");
        let sysctl_conf = std::path::Path::new("/etc/sysctl.d/99-stack-stack-net.conf");
        if std::path::Path::new("/etc/sysctl.d").is_dir() && !sysctl_conf.exists() {
            let _ = std::fs::write(
                sysctl_conf,
                "net.netfilter.nf_conntrack_acct = 1\nnet.core.rmem_max = 7500000\nnet.core.wmem_max = 7500000\n",
            );
        }
    }
    let outcome = (|| -> Result<String, String> {
        let Some(wan) = config
            .interfaces
            .iter()
            .find(|iface| iface.role == InterfaceRole::Wan)
            .map(|iface| iface.name.clone())
        else {
            return Ok("no WAN interface; forwarding not required".to_string());
        };
        let networks = config.lan_networks();
        if networks.is_empty() {
            return Ok("no LAN networks; forwarding not required".to_string());
        }

        let mut added = Vec::new();
        for net in networks {
            let source = net.to_string();
            if ensure_iptables_rule(
                runner,
                "FORWARD",
                &["-s", &source, "-o", &wan, "-j", "ACCEPT"],
                &format!("forwarding for {source}"),
            )? {
                added.push(source);
            }
        }

        // UFW + Docker (`br_netfilter`) install `iptables` `INPUT`/`FORWARD`
        // DROP policies alongside our `nftables` table. Mirror the `nftables`
        // trust of LAN bridge interfaces so intra-bridge discovery/multicast
        // (e.g. `br0 -> br0` UDP broadcast/mDNS/SSDP) and LAN->host services
        // (e.g. HTTP/3 QUIC UDP/443) are not dropped by UFW while WAN remains
        // locked down.
        for lan in config.lan_interfaces() {
            if ensure_iptables_rule(
                runner,
                "FORWARD",
                &["-i", &lan, "-o", &lan, "-j", "ACCEPT"],
                &format!("intra-LAN bridge forwarding on {lan}"),
            )? {
                added.push(format!("{lan}<->{lan}"));
            }
            if ensure_iptables_rule(
                runner,
                "FORWARD",
                &[
                    "-i",
                    &wan,
                    "-o",
                    &lan,
                    "-m",
                    "conntrack",
                    "--ctstate",
                    "RELATED,ESTABLISHED",
                    "-j",
                    "ACCEPT",
                ],
                &format!("return forwarding to {lan}"),
            )? {
                added.push(format!("{wan}->{lan}"));
            }
            if ensure_iptables_rule(
                runner,
                "INPUT",
                &["-i", &lan, "-j", "ACCEPT"],
                &format!("LAN input on {lan}"),
            )? {
                added.push(format!("in:{lan}"));
            }
        }

        Ok(if added.is_empty() {
            "forwarding already permitted".to_string()
        } else {
            format!("permitted {} out {wan}", added.join(", "))
        })
    })();
    step(steps, "forwarding", outcome);
}

fn ensure_iptables_rule(
    runner: &dyn Runner,
    chain: &str,
    spec: &[&str],
    label: &str,
) -> Result<bool, String> {
    let mut check = Vec::with_capacity(spec.len() + 2);
    check.extend(["-C", chain]);
    check.extend_from_slice(spec);
    if runner.call("iptables", &check)?.success() {
        return Ok(false);
    }

    let mut insert = Vec::with_capacity(spec.len() + 3);
    insert.extend(["-I", chain, "1"]);
    insert.extend_from_slice(spec);
    let res = runner.call("iptables", &insert)?;
    if !res.success() {
        return Err(format!(
            "cannot permit {label}: {}",
            trimmed(&res.combined())
        ));
    }
    Ok(true)
}

fn step(steps: &mut Vec<StepResult>, subsystem: &str, result: Result<String, String>) {
    match result {
        Ok(detail) => steps.push(StepResult {
            subsystem: subsystem.to_string(),
            ok: true,
            detail,
        }),
        Err(detail) => {
            tracing::warn!(subsystem, %detail, "network apply step failed");
            steps.push(StepResult {
                subsystem: subsystem.to_string(),
                ok: false,
                detail,
            });
        }
    }
}

fn apply_firewall(
    config: &NetworkConfig,
    paths: &ApplyPaths,
    runner: &dyn Runner,
    steps: &mut Vec<StepResult>,
) -> Option<String> {
    let outcome = (|| -> Result<(String, Option<String>), String> {
        let discovered = crate::networking::clients::discover(config, runner);
        let blocked_ips = crate::networking::clients::blocked_client_ips(config, &discovered);
        let device_caps = crate::networking::clients::device_bandwidth_caps(config, &discovered);
        let ruleset = nftables::render_with_policies(config, &blocked_ips, &device_caps);
        crate::networking::store::write_atomic(&paths.nftables, ruleset.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.nftables.display()))?;

        // Check first: a ruleset that does not parse is never loaded.
        let check = runner.call("nft", &["-c", "-f", &paths.nftables.to_string_lossy()])?;
        if !check.success() {
            return Err(format!(
                "nftables check failed: {}",
                trimmed(&check.combined())
            ));
        }

        // Snapshot only our managed table so we can restore or delete it without
        // ever flushing unrelated tables (e.g. Docker).
        let snapshot = runner.call("nft", &["list", "table", "inet", "stackstack"])?;
        let previous = if snapshot.success() {
            Some(snapshot.stdout)
        } else {
            let err_text = snapshot.combined().to_ascii_lowercase();
            if snapshot.stdout.trim().is_empty()
                && (err_text.contains("no such file")
                    || err_text.contains("does not exist")
                    || err_text.trim().is_empty())
            {
                // Table did not exist before this apply; rollback removes only `inet stackstack`.
                Some(String::new())
            } else {
                // Unknown snapshot error: refuse to wipe rules on rollback.
                None
            }
        };

        let applied = runner.call("nft", &["-f", &paths.nftables.to_string_lossy()])?;
        if !applied.success() {
            return Err(format!(
                "nftables apply failed: {}",
                trimmed(&applied.combined())
            ));
        }

        Ok((format!("{} bytes loaded", ruleset.len()), previous))
    })();

    match outcome {
        Ok((detail, Some(previous))) => {
            steps.push(StepResult {
                subsystem: "firewall".to_string(),
                ok: true,
                detail,
            });
            Some(previous)
        }
        Ok((detail, None)) => {
            steps.push(StepResult {
                subsystem: "firewall".to_string(),
                ok: true,
                detail: format!("{detail} (prior ruleset snapshot unavailable; rollback disabled)"),
            });
            None
        }
        Err(detail) => {
            steps.push(StepResult {
                subsystem: "firewall".to_string(),
                ok: false,
                detail,
            });
            None
        }
    }
}

/// Tail of a unit's journal, used to explain a failed restart. `systemctl`'s own
/// stderr is usually just "Job for X failed"; the reason (address in use, bad
/// config, missing binary) only appears in the journal.
fn journal_tail(runner: &dyn Runner, unit: &str) -> String {
    let service = format!("{unit}.service");
    match runner.call(
        "journalctl",
        &["-u", &service, "-n", "20", "--no-pager", "-o", "cat"],
    ) {
        Ok(output) => trimmed(&output.combined()),
        Err(err) => format!("journalctl unavailable: {err}"),
    }
}

/// A port-53 clash is the single most common reason a resolver will not start,
/// and it is indistinguishable from a generic failure in `systemctl`'s output.
fn restart_failure(runner: &dyn Runner, unit: &str, restart: &crate::proc::Output) -> String {
    let journal = journal_tail(runner, unit);
    let mut message = format!("systemctl restart {unit}: {}", trimmed(&restart.combined()));
    let lower = journal.to_lowercase();
    if lower.contains("address already in use") || lower.contains("failed to bind") {
        message.push_str(
            "\nhint: another resolver already holds the port (check `ss -lunp | grep :53`); \
             stop it or point unbound at a different port",
        );
    }
    if !journal.is_empty() {
        message.push_str(&format!("\njournalctl -u {unit}:\n{journal}"));
    }
    message
}

fn apply_dnsmasq(
    config: &NetworkConfig,
    paths: &ApplyPaths,
    runner: &dyn Runner,
    steps: &mut Vec<StepResult>,
) {
    let result = (|| -> Result<String, String> {
        // The config is always written, even with DHCP off, so the daemon is
        // left in a defined (inert) state rather than holding stale leases.
        let rendered = dnsmasq::render(config);
        let unchanged = std::fs::read_to_string(&paths.dnsmasq)
            .map(|current| current == rendered)
            .unwrap_or(false);
        if unchanged {
            let active = runner.call("systemctl", &["is-active", "dnsmasq"])?;
            if active.success() {
                return Ok(if config.dhcp.enabled {
                    "DHCP active, unchanged".to_string()
                } else {
                    "DHCP disabled, unchanged".to_string()
                });
            }
        }
        crate::networking::store::write_atomic(&paths.dnsmasq, rendered.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.dnsmasq.display()))?;

        let check = runner.call(
            "dnsmasq",
            &[
                "--test",
                &format!("--conf-file={}", paths.dnsmasq.display()),
            ],
        )?;
        if !check.success() {
            return Err(format!(
                "dnsmasq config rejected: {}",
                trimmed(&check.combined())
            ));
        }

        let restart = runner.call("systemctl", &["restart", "dnsmasq"])?;
        if !restart.success() {
            return Err(restart_failure(runner, "dnsmasq", &restart));
        }

        Ok(if config.dhcp.enabled {
            "DHCP active".to_string()
        } else {
            "DHCP disabled (inert config)".to_string()
        })
    })();
    step(steps, "dhcp", result);
}

fn apply_unbound(
    config: &NetworkConfig,
    paths: &ApplyPaths,
    runner: &dyn Runner,
    steps: &mut Vec<StepResult>,
) {
    let result = (|| -> Result<String, String> {
        if !config.dns.enabled {
            // Best effort: a stopped resolver is the expected state here.
            let _ = runner.call("systemctl", &["stop", "unbound"]);
            return Ok("DNS disabled".to_string());
        }

        // The filter reads the packed list itself; Unbound must never see an
        // `include:` in that mode. Legacy mode may still point `blocklist_file`
        // at the packed file, so mirror it into zone text for Unbound.
        let mut effective = config.clone();
        if !config.dns.filter_active()
            && let Some(src) = effective
                .dns
                .blocklist_file
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            let src_path = std::path::Path::new(src);
            if !src_path.exists() {
                effective.dns.blocklist_file = None;
            } else if paths.unbound.starts_with("/etc/unbound") {
                // Debian's AppArmor profile (usr.sbin.unbound) only permits reads
                // under /etc/unbound/**, so mirror the list there. A packed file
                // is expanded to zone text once; a text include is copied as is.
                let mirror = std::path::Path::new("/etc/unbound/stack-stack-blocklist.inc");
                match crate::networking::dns_filter::load_packed(src_path) {
                    Some(set) => {
                        blocklists::write_legacy_include(&set, mirror)
                            .map_err(|err| format!("cannot write {}: {err}", mirror.display()))?;
                    }
                    None => {
                        crate::networking::store::copy_atomic_mode(src_path, mirror, Some(0o644))
                            .map_err(|err| format!("cannot write {}: {err}", mirror.display()))?;
                    }
                }
                effective.dns.blocklist_file = Some(mirror.to_string_lossy().into_owned());
                blocklists::trim_heap();
            }
        } else if config.dns.filter_active() {
            effective.dns.blocklist_file = None;
        }

        let mut rendered = unbound::render(&effective);
        if !rendered.ends_with('\n') {
            rendered.push('\n');
        }
        crate::networking::store::write_atomic(&paths.unbound, rendered.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.unbound.display()))?;

        let check = runner.call("unbound-checkconf", &[&paths.unbound.to_string_lossy()])?;
        if !check.success() {
            return Err(format!(
                "unbound config rejected: {}",
                trimmed(&check.combined())
            ));
        }

        let restart = runner.call("systemctl", &["restart", "unbound"])?;
        if !restart.success() {
            return Err(restart_failure(runner, "unbound", &restart));
        }

        if config.dns.filter_active() {
            Ok(format!(
                "{} rewrites; :{} filter with {} blocked domains",
                config.dns.rewrites.len(),
                crate::networking::dns_filter::DNS_PORT,
                config.dns.blocked_domains.len()
            ))
        } else {
            Ok(format!(
                "{} rewrites, {} blocked domains",
                config.dns.rewrites.len(),
                config.dns.blocked_domains.len()
            ))
        }
    })();
    step(steps, "dns", result);
}

fn apply_cloudflared(
    config: &NetworkConfig,
    paths: &ApplyPaths,
    runner: &dyn Runner,
    steps: &mut Vec<StepResult>,
) {
    let result = (|| -> Result<String, String> {
        if !config.tunnel.enabled {
            let _ = runner.call("systemctl", &["stop", "cloudflared"]);
            return Ok("tunnel disabled".to_string());
        }

        let rendered = cloudflared::render(config);

        // Only restart the tunnel when its config actually changed. A restart
        // drops every connection through it — including the browser session that
        // asked for this apply when the UI is reached over the tunnel — and a
        // WiFi or firewall change has no reason to interrupt it.
        let unchanged = std::fs::read_to_string(&paths.cloudflared)
            .map(|current| current == rendered)
            .unwrap_or(false);
        if unchanged {
            let active = runner.call("systemctl", &["is-active", "cloudflared"])?;
            if active.success() {
                return Ok(format!(
                    "{} hostnames, unchanged",
                    config.tunnel.ingress.len()
                ));
            }
        }

        crate::networking::store::write_atomic(&paths.cloudflared, rendered.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.cloudflared.display()))?;

        let config_path = paths.cloudflared.to_string_lossy().to_string();
        let check = runner.call(
            "cloudflared",
            &["tunnel", "--config", &config_path, "ingress", "validate"],
        )?;
        if !check.success() {
            return Err(format!(
                "cloudflared config rejected: {}",
                trimmed(&check.combined())
            ));
        }

        let restart = runner.call("systemctl", &["restart", "cloudflared"])?;
        if !restart.success() {
            return Err(format!(
                "systemctl restart cloudflared: {}",
                trimmed(&restart.combined())
            ));
        }

        // A tunnel restart is a fresh outbound connection to Cloudflare's edge.
        // Report its state but never let it hold the whole apply: every other
        // step has already succeeded, and a slow edge handshake here used to
        // burn the API's request budget and surface as a blanket timeout.
        let state = runner.call("systemctl", &["is-active", "cloudflared"])?;
        let state = trimmed(&state.stdout);
        Ok(format!(
            "{} hostnames, cloudflared {state}",
            config.tunnel.ingress.len()
        ))
    })();
    step(steps, "tunnel", result);
}

/// Write the hostapd config and bring the access point up.
///
/// The regulatory domain is part of the contract: without it the kernel reports
/// every 5 GHz channel as usable-for-scan only, and hostapd exits before
/// beaconing. It is set here rather than relying on the operator, because the
/// failure (`AP-ENABLED` never appears) is silent otherwise.
fn apply_hostapd(
    config: &NetworkConfig,
    paths: &ApplyPaths,
    runner: &dyn Runner,
    steps: &mut Vec<StepResult>,
) {
    let result = (|| -> Result<String, String> {
        if !config.wifi.enabled {
            let _ = runner.call("systemctl", &["stop", "hostapd"]);
            return Ok("wifi disabled".to_string());
        }
        if config.wifi.interface.trim().is_empty() {
            return Err("wifi is enabled but no interface is set".to_string());
        }
        if config.wifi.ssid.trim().is_empty() {
            return Err("wifi is enabled but no SSID is set".to_string());
        }
        if config.wifi.security != "open" && config.wifi.passphrase.len() < 8 {
            return Err("wpa2/wpa3 needs a passphrase of at least 8 characters".to_string());
        }

        let iface = &config.wifi.interface;
        let rendered = hostapd::render(config);

        // Skip tearing down and re-scanning the Wi-Fi radio (~12s 5 GHz HT scan)
        // when hostapd.conf is unchanged and the AP is already up and ENABLED.
        let unchanged = std::fs::read_to_string(&paths.hostapd)
            .map(|current| current == rendered)
            .unwrap_or(false);
        if unchanged {
            let active = runner.call("systemctl", &["is-active", "hostapd"])?;
            if active.success() {
                let cli = runner.call("hostapd_cli", &["-p", hostapd::CONTROL_DIR, "status"])?;
                if cli.stdout.contains("state=ENABLED") {
                    return Ok(format!(
                        "{} on {} ch{}, unchanged",
                        config.wifi.ssid, config.wifi.band, config.wifi.channel
                    ));
                }
            }
        }

        // Order matters, and every step exists because of a real failure:
        //
        // 1. Clear any stray `hostapd -t`. That flag does not only parse the
        //    file — it initialises the driver, and the process can outlive the
        //    call still holding the interface, after which every start fails
        //    with "Match already configured".
        // 2. Stop hostapd, for the same reason.
        // 3. Detach from the bridge: membership belongs to hostapd's `bridge=`,
        //    and our own enslavement leaves the radio in managed mode.
        // 4. Bounce the link: stopping hostapd leaves the radio in managed mode
        //    and only a down/up cycle returns it to something nl80211 accepts.
        // 5. Set the regulatory domain before the AP asks for a channel.
        let _ = runner.call("pkill", &["-f", "hostapd -t"]);
        let _ = runner.call("systemctl", &["stop", "hostapd"]);
        let _ = runner.call("ip", &["link", "set", iface, "nomaster"]);
        let _ = runner.call("ip", &["link", "set", iface, "down"]);
        let _ = runner.call("ip", &["link", "set", iface, "up"]);

        if !config.wifi.country.is_empty() {
            let _ = runner.call("iw", &["reg", "set", &config.wifi.country]);
        }

        crate::networking::store::write_atomic(&paths.hostapd, rendered.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.hostapd.display()))?;

        // No `hostapd -t` dry run: it touches the driver, not just the parser,
        // and leaks a process that keeps the interface busy. Starting the unit
        // and requiring AP-ENABLED is the real validation — it rejects exactly
        // the configs `-t` would, and it cannot leave the radio wedged.
        let start = runner.call("systemctl", &["start", "hostapd"])?;
        if !start.success() {
            // The unit fails after logging the reason, so read it back rather
            // than reporting a bare exit code.
            let log = runner.call("journalctl", &["-u", "hostapd", "-n", "8", "--no-pager"])?;
            return Err(format!("hostapd failed to start: {}", trimmed(&log.stdout)));
        }

        // The AP does not reach ENABLED the instant the unit starts: hostapd
        // moves through COUNTRY_UPDATE and HT_SCAN first, which takes around
        // twelve seconds on this radio (5 GHz, 80 MHz). Poll for it instead of
        // reading the state once and calling a healthy AP a failure.
        let mut verified = false;
        for _ in 0..30 {
            let state = runner.call("hostapd_cli", &["-p", hostapd::CONTROL_DIR, "status"])?;
            if state.stdout.contains("state=ENABLED") {
                verified = true;
                break;
            }
            // A unit that has already exited will never become ENABLED.
            let active = runner.call("systemctl", &["is-active", "hostapd"])?;
            if !active.success() {
                break;
            }
            // apply_sync already runs on a blocking task, so sleeping here
            // does not stall the async runtime.
            std::thread::sleep(std::time::Duration::from_secs(1));
        }

        if verified {
            Ok(format!(
                "{} on {} ch{}",
                config.wifi.ssid, config.wifi.band, config.wifi.channel
            ))
        } else {
            let log = runner.call("journalctl", &["-u", "hostapd", "-n", "8", "--no-pager"])?;
            Err(format!(
                "hostapd did not reach AP-ENABLED: {}",
                trimmed(&log.stdout)
            ))
        }
    })();
    step(steps, "wifi", result);
}
fn exec_sqm_install(config: &NetworkConfig, runner: &dyn Runner) -> Result<(), String> {
    for (program, args) in sqm::apply_commands(config) {
        let output = runner.run(&program, &args)?;
        if !output.success() {
            let combined = output.combined();
            if program == "ip"
                && args.get(1).map(String::as_str) == Some("add")
                && combined.to_ascii_lowercase().contains("file exists")
            {
                continue;
            }
            return Err(format!(
                "{program} {} failed: {}",
                args.join(" "),
                trimmed(&combined)
            ));
        }
    }
    Ok(())
}

fn apply_sqm(config: &NetworkConfig, runner: &dyn Runner, steps: &mut Vec<StepResult>) {
    let result = (|| -> Result<String, String> {
        run_commands(runner, &sqm::clear_commands(config))?;
        if !config.sqm.enabled {
            return Ok("SQM disabled".to_string());
        }
        exec_sqm_install(config, runner)?;
        Ok(format!(
            "cake {} / {} kbit",
            config.sqm.download_kbps, config.sqm.upload_kbps
        ))
    })();
    step(steps, "sqm", result);
}

/// Apply CAKE SQM + DSCP rules + per-device bandwidth caps immediately without
/// triggering a full firewall rollback window.
pub fn apply_sqm_live(
    config: &NetworkConfig,
    runner: &dyn Runner,
) -> Result<String, crate::error::ApiError> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut warnings: Vec<String> = Vec::new();
    let clear = sqm::clear_commands(config);
    run_commands(runner, &clear).map_err(crate::error::ApiError::internal)?;

    let summary = if !config.sqm.enabled {
        "CAKE shaping disabled; qdiscs cleared".to_string()
    } else if config.sqm.interface.trim().is_empty() {
        return Err(crate::error::ApiError::bad_request(
            "SQM WAN interface is required when SQM is enabled",
        ));
    } else {
        exec_sqm_install(config, runner).map_err(crate::error::ApiError::internal)?;
        format!(
            "CAKE active on {} (↓ {} kbps / ↑ {} kbps)",
            config.sqm.interface, config.sqm.download_kbps, config.sqm.upload_kbps
        )
    };

    #[cfg(unix)]
    {
        if let Err(err) = sync_qos_dscp_live(config, runner) {
            warnings.push(format!("DSCP sync: {err}"));
        }
        let discovered = crate::networking::clients::discover(config, runner);
        let caps = crate::networking::clients::device_bandwidth_caps(config, &discovered);
        if let Err(err) = crate::networking::clients::sync_device_caps(&caps, runner) {
            warnings.push(format!("device caps: {err}"));
        }
    }

    if warnings.is_empty() {
        Ok(summary)
    } else {
        Ok(format!("{summary} ({})", warnings.join("; ")))
    }
}

#[cfg(unix)]
fn sync_qos_dscp_live(config: &NetworkConfig, runner: &dyn Runner) -> Result<(), String> {
    let table_check = runner.call("nft", &["list", "table", "inet", "stackstack"])?;
    if !table_check.success() {
        return Ok(());
    }
    let rules = nftables::qos_dscp_rules(config);
    if rules.is_empty() {
        let chain_check =
            runner.call("nft", &["list", "chain", "inet", "stackstack", "qos_dscp"])?;
        if chain_check.success() {
            let flush =
                runner.call("nft", &["flush", "chain", "inet", "stackstack", "qos_dscp"])?;
            if !flush.success() {
                return Err(format!(
                    "nft flush qos_dscp failed: {}",
                    trimmed(&flush.combined())
                ));
            }
        }
        return Ok(());
    }
    let chain_exists = runner.call("nft", &["list", "chain", "inet", "stackstack", "qos_dscp"])?;
    // `add chain` fails with "File exists" when the chain already exists, which
    // would abort the whole `nft -f` transaction before the flush + rules are
    // applied. Only create the chain when it is absent; otherwise flush it.
    let mut script = if chain_exists.success() {
        String::from("flush chain inet stackstack qos_dscp\n")
    } else {
        String::from(
            "add chain inet stackstack qos_dscp { type filter hook forward priority mangle; policy accept; }\n",
        )
    };
    for rule in rules {
        script.push_str("add rule inet stackstack qos_dscp ");
        script.push_str(&rule);
        script.push('\n');
    }
    let script_path = std::env::temp_dir().join("stack-stack-qos-dscp.nft");
    crate::networking::store::write_atomic(&script_path, script.as_bytes())
        .map_err(|err| format!("cannot write {}: {err}", script_path.display()))?;
    let out = runner.call("nft", &["-f", &script_path.to_string_lossy()])?;
    if !out.success() {
        return Err(format!(
            "nft apply qos_dscp failed: {}",
            trimmed(&out.combined())
        ));
    }
    Ok(())
}

fn run_commands(runner: &dyn Runner, commands: &[(String, Vec<String>)]) -> Result<(), String> {
    for (program, args) in commands {
        let output = runner.run(program, args)?;
        // `qdisc del` on an unshaped interface legitimately fails; the caller
        // asked for the end state, not for every intermediate step to succeed.
        if !output.success() && !output.timed_out {
            tracing::debug!(
                program,
                %output.stderr,
                "best-effort SQM command returned non-zero"
            );
        }
    }
    Ok(())
}

fn trimmed(text: &str) -> String {
    let text = text.trim();
    if text.is_empty() {
        "no output".to_string()
    } else if text.chars().count() > 400 {
        text.chars().take(400).collect()
    } else {
        text.to_string()
    }
}

/// Restore only our managed `inet stackstack` table so we never wipe unrelated
/// host tables (such as Docker's).
fn restore_firewall(runner: &dyn Runner, paths: &ApplyPaths, previous: &str) -> Result<(), String> {
    if previous.trim().is_empty() {
        let output = runner.call("nft", &["delete", "table", "inet", "stackstack"])?;
        if output.success() {
            return Ok(());
        }
        let err_text = output.combined().to_ascii_lowercase();
        if err_text.contains("no such file") || err_text.contains("does not exist") {
            Ok(())
        } else {
            Err(format!(
                "nft delete table inet stackstack: {}",
                trimmed(&output.combined())
            ))
        }
    } else {
        // Drop any modified `inet stackstack` table first so reloading the snapshot
        // cannot fail on existing objects.
        let _ = runner.call("nft", &["delete", "table", "inet", "stackstack"]);
        crate::networking::store::write_atomic(&paths.rollback, previous.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", paths.rollback.display()))?;
        let output = runner.call("nft", &["-f", &paths.rollback.to_string_lossy()])?;
        if output.success() {
            Ok(())
        } else {
            Err(format!(
                "nft restore failed: {}",
                trimmed(&output.combined())
            ))
        }
    }
}

// ---------------------------------------------------------------------------
// Manager: owns the confirmation window
// ---------------------------------------------------------------------------

struct Pending {
    generation: u64,
    expires_at: Instant,
    previous_ruleset: String,
    previous_config: Option<(PathBuf, Option<Vec<u8>>)>,
}

#[derive(Clone)]
pub struct ApplyManager {
    paths: Arc<ApplyPaths>,
    runner: Arc<dyn Runner>,
    window: Duration,
    generation: Arc<AtomicU64>,
    state: Arc<Mutex<Option<Pending>>>,
    notifier: Option<Arc<dyn Notifier>>,
    /// The built-in filter this manager starts, restarts and hot-reloads.
    filter: DnsFilter,
    /// Where the network document lives, so the filter can find its list.
    config_path: PathBuf,
}

impl ApplyManager {
    pub fn new(
        paths: ApplyPaths,
        runner: Arc<dyn Runner>,
        window: Duration,
        filter: DnsFilter,
        config_path: PathBuf,
    ) -> Self {
        Self {
            paths: Arc::new(paths),
            runner,
            window,
            generation: Arc::new(AtomicU64::new(1)),
            state: Arc::new(Mutex::new(None)),
            notifier: None,
            filter,
            config_path,
        }
    }

    /// Attach a notification sink. Set by [`crate::networking::NetworkContext`]
    /// when the router runs inside the full app; absent in unit tests.
    pub fn with_notifier(mut self, notifier: Arc<dyn Notifier>) -> Self {
        self.notifier = Some(notifier);
        self
    }

    fn notify(&self, request: NotificationRequest) {
        if let Some(notifier) = &self.notifier {
            notifier.notify(request);
        }
    }

    /// Apply every subsystem. The returned report always covers all of them,
    /// even when some failed.
    #[cfg(test)]
    pub async fn apply(
        &self,
        config: &NetworkConfig,
    ) -> Result<ApplyReport, crate::error::ApiError> {
        self.apply_with_config_backup(config, None).await
    }

    /// Apply every subsystem and attach an optional prior config snapshot to
    /// restore if the safe-mode confirmation window expires.
    pub async fn apply_with_config_backup(
        &self,
        config: &NetworkConfig,
        previous_config: Option<(PathBuf, Option<Vec<u8>>)>,
    ) -> Result<ApplyReport, crate::error::ApiError> {
        let generation = self.generation.fetch_add(1, Ordering::Relaxed);
        let applied = self.run_apply(config).await?;

        let mut pending_info = None;
        if let Some(previous) = applied.rollback {
            let expires_at = Instant::now() + self.window;
            {
                let mut guard = self.state.lock().await;
                *guard = Some(Pending {
                    generation,
                    expires_at,
                    previous_ruleset: previous,
                    previous_config,
                });
            }
            self.spawn_expiry(generation);
            pending_info = Some(PendingInfo {
                generation,
                expires_in_s: self.window.as_secs(),
            });
        }

        Ok(ApplyReport {
            steps: applied.steps,
            pending: pending_info,
        })
    }

    /// Re-apply an already-committed network document on service startup
    /// without arming the 30-second UI rollback timer.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub async fn apply_boot(
        &self,
        config: &NetworkConfig,
    ) -> Result<ApplyReport, crate::error::ApiError> {
        let applied = self.run_apply(config).await?;
        Ok(ApplyReport {
            steps: applied.steps,
            pending: None,
        })
    }

    async fn run_apply(&self, config: &NetworkConfig) -> Result<Applied, crate::error::ApiError> {
        let config = config.clone();
        let paths = Arc::clone(&self.paths);
        let runner = Arc::clone(&self.runner);
        let config_path = self.config_path.clone();

        // Release :53 before Unbound tries to reclaim it when switching from
        // the built-in filter back to legacy Unbound zones.
        if !config.dns.filter_active() {
            self.filter.stop();
        }

        let blocking_config = config.clone();
        let mut applied = tokio::task::spawn_blocking(move || {
            apply_sync(&blocking_config, &paths, runner.as_ref())
        })
        .await
        .map_err(|err| crate::error::ApiError::internal(format!("apply task failed: {err}")))?;

        // Bind the DNS filter on this runtime: its listeners are tasks, and a
        // task must not be spawned onto a throwaway one. This happens after
        // Unbound has already moved to its internal port above.
        applied
            .steps
            .push(self.apply_filter_step(&config, &config_path).await);

        Ok(applied)
    }

    /// Apply only the DNS subsystem.
    ///
    /// Used when a proxy route changes a local rewrite. It deliberately never
    /// touches the firewall, so it cannot open the safe-mode confirmation window
    /// or risk a lockout — the operator is editing proxy routes, not rules.
    pub async fn apply_dns(
        &self,
        config: &NetworkConfig,
    ) -> Result<StepResult, crate::error::ApiError> {
        let config = config.clone();
        let paths = Arc::clone(&self.paths);
        let runner = Arc::clone(&self.runner);
        let config_path = self.config_path.clone();
        if !config.dns.filter_active() {
            self.filter.stop();
        }
        let blocking_config = config.clone();
        let resolver_step = tokio::task::spawn_blocking(move || {
            let mut steps = Vec::new();
            apply_unbound(&blocking_config, &paths, runner.as_ref(), &mut steps);
            steps
                .into_iter()
                .find(|step| step.subsystem == "dns")
                .expect("the DNS step is always pushed")
        })
        .await
        .map_err(|err| crate::error::ApiError::internal(format!("dns apply task failed: {err}")))?;

        // The filter binds asynchronously on the application runtime, after
        // Unbound has released `:53` above.
        let filter_step = self.apply_filter_step(&config, &config_path).await;
        if !filter_step.ok {
            tracing::warn!(detail = %filter_step.detail, "built-in DNS filter step failed");
        }
        Ok(resolver_step)
    }

    /// Start, restart or stop the built-in filter as the document requires.
    /// Runs on the application runtime so the listeners it spawns outlive the
    /// call; a throwaway runtime would drop them with it.
    async fn apply_filter_step(&self, config: &NetworkConfig, config_path: &Path) -> StepResult {
        let filter = self.filter.clone();
        if !config.dns.filter_active() {
            filter.stop();
            return StepResult {
                subsystem: "dns-filter".to_string(),
                ok: true,
                detail: "disabled".to_string(),
            };
        }
        filter.reload(config_path, &config.dns);

        let addrs = crate::networking::dns_filter::listen_addrs(&config.dns);
        if addrs.is_empty() {
            return StepResult {
                subsystem: "dns-filter".to_string(),
                ok: false,
                detail: "dns.listen has no usable address".to_string(),
            };
        }
        match filter.ensure_listening(&addrs).await {
            Ok(bound) => {
                if !self.unbound_is_active() {
                    tracing::warn!(
                        "built-in DNS filter is listening but unbound is not active; \
                         forwarded queries will fail until it starts"
                    );
                }
                StepResult {
                    subsystem: "dns-filter".to_string(),
                    ok: true,
                    detail: format!(
                        "listening on {}; forwarding to 127.0.0.1:{}; {}",
                        bound
                            .iter()
                            .map(|addr| addr.to_string())
                            .collect::<Vec<_>>()
                            .join(", "),
                        config.dns.internal_port,
                        filter.summary()
                    ),
                }
            }
            Err(err) => {
                let hint = if err.contains("in use") {
                    " (is Unbound or dnsmasq still on :53?)"
                } else {
                    ""
                };
                StepResult {
                    subsystem: "dns-filter".to_string(),
                    ok: false,
                    detail: format!("{err}{hint}"),
                }
            }
        }
    }

    fn unbound_is_active(&self) -> bool {
        self.runner
            .call("systemctl", &["is-active", "unbound"])
            .map(|output| output.success())
            .unwrap_or(false)
    }

    /// Accept the new ruleset, cancelling the automatic rollback.
    pub async fn confirm(&self) -> Result<u64, crate::error::ApiError> {
        let taken = self.state.lock().await.take();
        match taken {
            Some(pending) => {
                tracing::info!(generation = pending.generation, "firewall change confirmed");
                Ok(pending.generation)
            }
            None => Err(crate::error::ApiError::bad_request(
                "no firewall change is awaiting confirmation (it was already confirmed or rolled back)",
            )),
        }
    }

    pub async fn pending(&self) -> Option<PendingInfo> {
        let guard = self.state.lock().await;
        guard.as_ref().map(|pending| PendingInfo {
            generation: pending.generation,
            expires_in_s: pending
                .expires_at
                .saturating_duration_since(Instant::now())
                .as_secs(),
        })
    }

    fn spawn_expiry(&self, generation: u64) {
        let manager = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(manager.window).await;
            manager.expire(generation).await;
        });
    }

    /// Called by the timer; also safe to call directly (tests do).
    pub async fn expire(&self, generation: u64) {
        let taken = {
            let mut guard = self.state.lock().await;
            match guard.as_ref() {
                Some(pending) if pending.generation == generation => guard.take(),
                _ => None,
            }
        };

        let Some(pending) = taken else {
            return;
        };

        let paths = Arc::clone(&self.paths);
        let runner = Arc::clone(&self.runner);
        let previous = pending.previous_ruleset;
        let previous_config = pending.previous_config;
        let result = tokio::task::spawn_blocking(move || {
            let res = restore_firewall(runner.as_ref(), &paths, &previous);
            if res.is_ok()
                && let Some((cfg_path, prior_bytes)) = previous_config
            {
                match prior_bytes {
                    Some(bytes) => {
                        let _ = crate::networking::store::write_atomic(&cfg_path, &bytes);
                    }
                    None => {
                        let _ = std::fs::remove_file(&cfg_path);
                    }
                }
            }
            res
        })
        .await;

        match result {
            Ok(Ok(())) => {
                tracing::warn!(
                    generation,
                    "firewall change was not confirmed in time; previous ruleset restored"
                );
                self.notify(NotificationRequest::warning(
                    event::FIREWALL_ROLLBACK,
                    "Firewall change rolled back",
                    "The new firewall ruleset was not confirmed in time, so the previous ruleset \
                     was restored. Any intended change did not take effect.",
                ));
            }
            Ok(Err(err)) => {
                tracing::error!(
                    generation,
                    %err,
                    "firewall rollback FAILED; the host may be unreachable"
                );
                self.notify(NotificationRequest::error(
                    event::FIREWALL_ROLLBACK,
                    "Firewall rollback FAILED",
                    format!(
                        "The unconfirmed ruleset could not be rolled back: {err}. The host may be \
                         unreachable."
                    ),
                ));
            }
            Err(err) => {
                tracing::error!(generation, %err, "firewall rollback task failed");
                self.notify(NotificationRequest::error(
                    event::FIREWALL_ROLLBACK,
                    "Firewall rollback task failed",
                    format!("The rollback task could not run: {err}."),
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::networking::model::{
        BridgeConfig, DhcpConfig, InterfaceConfig, InterfaceRole, VlanConfig,
    };
    use crate::networking::runner::fake::FakeRunner;

    /// A throwaway document path in the same temp tree as `temp_paths`.
    fn config_path() -> PathBuf {
        std::env::temp_dir().join(format!(
            "stack-stack-apply-{}-network.json",
            std::process::id()
        ))
    }

    fn temp_paths(name: &str) -> ApplyPaths {
        let dir =
            std::env::temp_dir().join(format!("stack-stack-apply-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        ApplyPaths {
            nftables: dir.join("nftables.conf"),
            rollback: dir.join("nftables.rollback.conf"),
            dnsmasq: dir.join("dnsmasq.conf"),
            unbound: dir.join("unbound.conf"),
            cloudflared: dir.join("cloudflared.yml"),
            hostapd: dir.join("hostapd.conf"),
        }
    }

    fn example_config() -> NetworkConfig {
        NetworkConfig {
            interfaces: vec![
                InterfaceConfig {
                    name: "eth0".to_string(),
                    role: InterfaceRole::Wan,
                    address: None,
                },
                InterfaceConfig {
                    name: "eth1".to_string(),
                    role: InterfaceRole::Lan,
                    address: None,
                },
            ],
            bridges: vec![BridgeConfig {
                name: "br0".to_string(),
                members: vec!["eth1".to_string()],
                address: Some("192.168.1.1/24".to_string()),
                stp: false,
                comment: String::new(),
            }],
            dhcp: DhcpConfig {
                interface: "br0".to_string(),
                range_start: "192.168.1.100".to_string(),
                range_end: "192.168.1.250".to_string(),
                gateway: "192.168.1.1".to_string(),
                dns_servers: vec!["192.168.1.1".to_string()],
                ..DhcpConfig::default()
            },
            dns: crate::networking::model::DnsConfig {
                listen: vec!["192.168.1.1".to_string()],
                // These tests cover the legacy apply path; the filter's own
                // loopback tests cover binding `:53`.
                builtin_filter: false,
                ..crate::networking::model::DnsConfig::default()
            },
            ..NetworkConfig::default()
        }
    }

    #[test]
    fn apply_writes_config_and_snapshots_the_firewall() {
        let paths = temp_paths("apply");
        let runner = FakeRunner::new().respond("nft", Some(0), "table inet filter {}\n", "");

        let applied = apply_sync(&example_config(), &paths, &runner);

        assert!(
            applied.rollback.is_some(),
            "a successful firewall step is reversible"
        );
        assert_eq!(applied.rollback.as_deref(), Some("table inet filter {}\n"));
        assert!(paths.nftables.is_file());
        assert!(paths.dnsmasq.is_file());
        assert!(paths.unbound.is_file());
        assert!(
            applied.steps.iter().all(|step| step.ok),
            "{:?}",
            applied.steps
        );
    }

    #[test]
    fn firewall_check_failure_prevents_apply_and_rollback() {
        let paths = temp_paths("check-fail");
        // `nft -c` fails; the ruleset must never be loaded.
        let runner = FakeRunner::new()
            .respond("nft", None, "", "")
            .respond("nft", None, "", "");
        let applied = apply_sync(&example_config(), &paths, &runner);
        assert!(applied.rollback.is_none());

        let firewall = applied
            .steps
            .iter()
            .find(|step| step.subsystem == "firewall")
            .expect("firewall step");
        assert!(!firewall.ok);
    }

    #[test]
    fn missing_systemctl_fails_only_that_subsystem() {
        let paths = temp_paths("no-systemctl");
        let runner = FakeRunner::new().missing("systemctl");
        let applied = apply_sync(&example_config(), &paths, &runner);

        let dhcp = applied
            .steps
            .iter()
            .find(|step| step.subsystem == "dhcp")
            .expect("dhcp step");
        assert!(!dhcp.ok);
        // The firewall still applied, so the box is not left half-configured.
        let firewall = applied
            .steps
            .iter()
            .find(|step| step.subsystem == "firewall")
            .expect("firewall step");
        assert!(firewall.ok);
    }

    #[tokio::test]
    async fn unconfirmed_firewall_change_is_rolled_back() {
        let paths = temp_paths("rollback");
        let runner = Arc::new(FakeRunner::new().respond("nft", Some(0), "old ruleset\n", ""));
        let manager = ApplyManager::new(
            paths.clone(),
            Arc::clone(&runner) as Arc<dyn Runner>,
            Duration::from_secs(60),
            DnsFilter::new(),
            config_path(),
        );

        let report = manager.apply(&example_config()).await.expect("apply");
        let pending = report.pending.expect("firewall change is reversible");
        assert!(manager.pending().await.is_some());

        // Simulate the window elapsing.
        manager.expire(pending.generation).await;

        assert!(manager.pending().await.is_none());
        assert!(
            runner.ran_with("nft", &["-f", &paths.rollback.to_string_lossy()]),
            "the previous ruleset must be restored: {:?}",
            runner.calls()
        );
        assert_eq!(
            std::fs::read_to_string(&paths.rollback).expect("rollback file"),
            "old ruleset\n"
        );
    }

    #[tokio::test]
    async fn confirm_cancels_the_rollback() {
        let paths = temp_paths("confirm");
        let runner = Arc::new(FakeRunner::new().respond("nft", Some(0), "old ruleset\n", ""));
        let manager = ApplyManager::new(
            paths,
            Arc::clone(&runner) as Arc<dyn Runner>,
            Duration::from_secs(60),
            DnsFilter::new(),
            config_path(),
        );

        let report = manager.apply(&example_config()).await.expect("apply");
        let pending = report.pending.expect("pending");

        assert_eq!(
            manager.confirm().await.expect("confirm"),
            pending.generation
        );
        manager.expire(pending.generation).await;
        assert!(
            !runner.ran("nft") || !runner.ran_with("nft", &["flush", "ruleset"]),
            "a confirmed change must not be rolled back"
        );
        assert!(manager.pending().await.is_none());
    }

    #[tokio::test]
    async fn empty_snapshot_rolls_back_only_stackstack_table() {
        let paths = temp_paths("flush");
        // No pre-existing managed table: `nft list table inet stackstack` returns nothing.
        let runner = Arc::new(FakeRunner::new().respond("nft", Some(0), "", ""));
        let manager = ApplyManager::new(
            paths,
            Arc::clone(&runner) as Arc<dyn Runner>,
            Duration::from_secs(60),
            DnsFilter::new(),
            config_path(),
        );

        let report = manager.apply(&example_config()).await.expect("apply");
        let pending = report.pending.expect("pending");
        manager.expire(pending.generation).await;

        assert!(
            runner.ran_with("nft", &["delete", "table", "inet", "stackstack"]),
            "{:?}",
            runner.calls()
        );
        assert!(
            !runner.ran_with("nft", &["flush", "ruleset"]),
            "must never flush unrelated tables"
        );
    }

    #[tokio::test]
    async fn boot_apply_does_not_arm_firewall_rollback() {
        let paths = temp_paths("boot");
        let runner = Arc::new(FakeRunner::new().respond("nft", Some(0), "old ruleset\n", ""));
        let manager = ApplyManager::new(
            paths,
            Arc::clone(&runner) as Arc<dyn Runner>,
            Duration::from_secs(60),
            DnsFilter::new(),
            config_path(),
        );

        let report = manager
            .apply_boot(&example_config())
            .await
            .expect("apply_boot");
        assert!(report.pending.is_none());
        assert!(manager.pending().await.is_none());
        assert!(
            report
                .steps
                .iter()
                .find(|s| s.subsystem == "firewall")
                .is_some_and(|s| s.ok)
        );
    }

    #[test]
    fn interfaces_step_creates_a_missing_vlan_before_anything_binds_to_it() {
        // Regression: apply used to write the firewall and restart unbound
        // without ever creating the VLAN, so unbound died on
        // "Cannot assign requested address for 10.0.0.1" and the appliance
        // filtered an interface that did not exist.
        let paths = temp_paths("vlan");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond_when("ip", "link show", Some(1), "", "Device does not exist.")
            .respond("ip", Some(0), "", "");

        let mut config = example_config();
        config.vlans.push(VlanConfig {
            name: "eth1.20".to_string(),
            parent: "eth1".to_string(),
            id: 20,
            address: Some("10.0.0.1/24".to_string()),
            comment: String::new(),
        });

        let applied = apply_sync(&config, &paths, &runner);

        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "interfaces")
            .expect("interfaces step must exist");
        assert!(step.ok, "{step:?}");
        // The step runs before the firewall, and creates the tagged device.
        let subsystems: Vec<&str> = applied.steps.iter().map(|s| s.subsystem.as_str()).collect();
        assert_eq!(subsystems.first(), Some(&"interfaces"), "{subsystems:?}");
        assert!(
            runner.calls().iter().any(|(prog, args)| {
                prog == "ip"
                    && args.iter().any(|a| a == "eth1.20")
                    && args.iter().any(|a| a == "vlan")
            }),
            "expected an `ip link add ... type vlan` call: {:?}",
            runner.calls()
        );
    }

    #[test]
    fn forwarding_step_permits_lan_to_wan_through_iptables() {
        // Regression: with Docker installed the host has `iptables -P FORWARD
        // DROP`, so the nft ruleset's own forward chain never gets a say and
        // LAN clients get DHCP/DNS but no internet.
        let paths = temp_paths("fwd");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond_when("iptables", "-C", Some(1), "", "") // not present yet
            .respond("iptables", Some(0), "", "");

        let applied = apply_sync(&example_config(), &paths, &runner);

        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "forwarding")
            .expect("forwarding step must exist");
        assert!(step.ok, "{step:?}");
        assert!(
            runner.calls().iter().any(|(prog, args)| {
                prog == "iptables"
                    && args.iter().any(|a| a == "-I")
                    && args.iter().any(|a| a == "192.168.1.1/24")
                    && args.iter().any(|a| a == "eth0")
            }),
            "expected an iptables insert for the LAN out the WAN: {:?}",
            runner.calls()
        );
        assert!(
            runner.calls().iter().any(|(prog, args)| {
                prog == "iptables"
                    && args.as_slice()
                        == [
                            "-I", "FORWARD", "1", "-i", "br0", "-o", "br0", "-j", "ACCEPT",
                        ]
            }),
            "expected intra-LAN bridge FORWARD rule: {:?}",
            runner.calls()
        );
        assert!(
            runner.calls().iter().any(|(prog, args)| {
                prog == "iptables"
                    && args.as_slice() == ["-I", "INPUT", "1", "-i", "br0", "-j", "ACCEPT"]
            }),
            "expected LAN INPUT accept rule: {:?}",
            runner.calls()
        );
    }

    #[test]
    fn forwarding_is_skipped_when_the_rule_already_exists() {
        let paths = temp_paths("fwd-dup");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond("iptables", Some(0), "", ""); // -C succeeds: already there

        let applied = apply_sync(&example_config(), &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "forwarding")
            .expect("forwarding step");
        assert!(step.ok, "{step:?}");
        assert!(
            !runner
                .calls()
                .iter()
                .any(|(p, a)| p == "iptables" && a.iter().any(|x| x == "-I")),
            "must not add a duplicate rule: {:?}",
            runner.calls()
        );
    }

    #[test]
    fn wifi_disabled_stops_hostapd_and_writes_nothing() {
        let paths = temp_paths("wifi-off");
        let runner = FakeRunner::new().respond("nft", Some(0), "", "");
        let mut config = example_config();
        config.wifi.enabled = false;

        let applied = apply_sync(&config, &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "wifi")
            .expect("wifi step must exist");
        assert!(step.ok, "{step:?}");
        assert_eq!(step.detail, "wifi disabled");
        assert!(!paths.hostapd.exists(), "no config written when disabled");
        assert!(runner.calls().iter().any(|(p, a)| p == "systemctl"
            && a.iter().any(|x| x == "stop")
            && a.iter().any(|x| x == "hostapd")));
    }

    #[test]
    fn wifi_enabled_sets_the_regulatory_domain_before_hostapd() {
        // Without the country the kernel marks 5 GHz channels `(no IR)` and the
        // AP never beacons, so this ordering is part of the contract.
        let paths = temp_paths("wifi-on");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("hostapd", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond(
                "hostapd_cli",
                Some(0),
                "state=ENABLED
",
                "",
            );
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "long enough passphrase".to_string();
        config.wifi.country = "AU".to_string();

        let applied = apply_sync(&config, &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "wifi")
            .expect("wifi step");
        assert!(step.ok, "{step:?}");

        let calls = runner.calls();
        let reg = calls
            .iter()
            .position(|(p, a)| p == "iw" && a.iter().any(|x| x == "reg"))
            .expect("iw reg set must be called");
        let start = calls
            .iter()
            .position(|(p, a)| p == "systemctl" && a.iter().any(|x| x == "start"))
            .expect("hostapd must be started");
        assert!(
            reg < start,
            "regulatory domain must be set first: {calls:?}"
        );
        // The dry run must not be used at all: it initialises the driver and
        // can leave a process holding the interface.
        assert!(
            !calls
                .iter()
                .any(|(p, a)| p == "hostapd" && a.iter().any(|x| x == "-t")),
            "hostapd -t must not be run: {calls:?}"
        );
        assert!(paths.hostapd.is_file());
    }

    #[test]
    fn wifi_rejects_a_short_passphrase() {
        let paths = temp_paths("wifi-short");
        let runner = FakeRunner::new().respond("nft", Some(0), "", "");
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "short".to_string();

        let applied = apply_sync(&config, &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "wifi")
            .expect("wifi step");
        assert!(!step.ok, "a short WPA2 passphrase must be rejected");
    }

    #[test]
    fn a_bridged_vlan_gives_up_its_address_to_the_bridge() {
        // Regression: `ip link set master` fails while the member still has an
        // address, and two interfaces on one subnet is wrong anyway.
        let paths = temp_paths("bridge");
        let runner =
            FakeRunner::new()
                .respond("nft", Some(0), "", "")
                .respond("ip", Some(0), "", "");
        let mut config = example_config();
        config.vlans.push(VlanConfig {
            name: "eth1.20".to_string(),
            parent: "eth1".to_string(),
            id: 20,
            address: Some("10.0.0.1/24".to_string()),
            comment: String::new(),
        });
        config.bridges = vec![BridgeConfig {
            name: "br0".to_string(),
            members: vec!["eth1.20".to_string()],
            address: Some("10.0.0.1/24".to_string()),
            stp: false,
            comment: String::new(),
        }];

        let applied = apply_sync(&config, &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "interfaces")
            .expect("interfaces step");
        assert!(step.ok, "{step:?}");

        let calls = runner.calls();
        // The VLAN is flushed, and enslaved to the bridge.
        assert!(
            calls.iter().any(|(p, a)| p == "ip"
                && a.iter().any(|x| x == "flush")
                && a.iter().any(|x| x == "eth1.20")),
            "the bridged vlan must be flushed: {calls:?}"
        );
        assert!(
            calls.iter().any(|(p, a)| p == "ip"
                && a.iter().any(|x| x == "master")
                && a.iter().any(|x| x == "br0")),
            "the vlan must be attached to the bridge: {calls:?}"
        );
        // Its address is assigned to the bridge, never back to the VLAN.
        assert!(
            calls.iter().any(|(p, a)| p == "ip"
                && a.iter().any(|x| x == "10.0.0.1/24")
                && a.iter().any(|x| x == "br0")),
            "the address belongs on the bridge: {calls:?}"
        );
    }

    #[test]
    fn any_stray_dry_run_process_is_cleared_before_starting() {
        // Regression: `hostapd -t` opens the interface, so against a running AP
        // it fails with "Match already configured" and the apply reports a
        // rejection for a perfectly valid config.
        let paths = temp_paths("wifi-t");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("hostapd", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond(
                "hostapd_cli",
                Some(0),
                "state=ENABLED
",
                "",
            );
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "long enough passphrase".to_string();

        apply_sync(&config, &paths, &runner);

        let calls = runner.calls();
        let stop = calls
            .iter()
            .position(|(p, a)| {
                p == "systemctl"
                    && a.iter().any(|x| x == "stop")
                    && a.iter().any(|x| x == "hostapd")
            })
            .expect("hostapd must be stopped first");
        let start = calls
            .iter()
            .position(|(p, a)| p == "systemctl" && a.iter().any(|x| x == "start"))
            .expect("hostapd must be started");
        assert!(stop < start, "stop must precede the start: {calls:?}");
    }

    #[test]
    fn an_ap_that_never_reaches_enabled_is_reported_as_failed() {
        // Regression: `systemctl start` succeeding only means the daemon forked.
        // hostapd exits with the reason when nl80211 refuses the interface, and
        // reporting that as a successful apply is how the AP was left down
        // while the UI said the change had been saved.
        let paths = temp_paths("wifi-noenable");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("hostapd", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond(
                "hostapd_cli",
                Some(0),
                "state=DISABLED
",
                "",
            )
            // The unit is dead, so the poll must give up immediately rather
            // than waiting out the whole loop.
            .respond_when(
                "systemctl",
                "is-active",
                Some(1),
                "failed
",
                "",
            )
            .respond("systemctl", Some(0), "", "");
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "long enough passphrase".to_string();

        let applied = apply_sync(&config, &paths, &runner);
        let step = applied
            .steps
            .iter()
            .find(|s| s.subsystem == "wifi")
            .expect("wifi step");
        assert!(!step.ok, "an AP that is not ENABLED must fail: {step:?}");
        assert!(step.detail.contains("AP-ENABLED"), "{step:?}");
    }

    #[test]
    fn the_radio_is_detached_and_bounced_before_hostapd_starts() {
        // All three exist because of a distinct real failure: a running AP
        // breaks `-t`, our own bridge membership breaks driver mode, and a
        // stopped hostapd leaves the radio in managed mode.
        let paths = temp_paths("wifi-order");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("hostapd", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond(
                "hostapd_cli",
                Some(0),
                "state=ENABLED
",
                "",
            );
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "long enough passphrase".to_string();
        config.wifi.bridge = "br0".to_string();

        apply_sync(&config, &paths, &runner);

        let calls = runner.calls();
        // Scoped to the wifi interface: the bridge step issues its own
        // `link set up dev br0` earlier and must not be mistaken for this.
        let idx = |arg: &str| {
            calls.iter().position(|(p, a)| {
                p == "ip" && a.iter().any(|x| x == arg) && a.iter().any(|x| x == "wlan0")
            })
        };
        let nomaster = idx("nomaster").expect("must detach from the bridge");
        let down = idx("down").expect("must bounce the link");
        let up = idx("up").expect("must bring the link back");
        let start = calls
            .iter()
            .position(|(p, a)| p == "systemctl" && a.iter().any(|x| x == "start"))
            .expect("must start hostapd");
        assert!(nomaster < down, "detach before the bounce: {calls:?}");
        assert!(down < up, "down before up: {calls:?}");
        assert!(up < start, "bounce before the start: {calls:?}");
    }

    #[test]
    fn an_unchanged_tunnel_config_is_not_restarted() {
        // Restarting the tunnel drops every connection through it, including
        // the browser session that requested the apply when the UI is reached
        // over the tunnel. A WiFi or firewall change must not interrupt it.
        let paths = temp_paths("tunnel-same");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("cloudflared", Some(0), "", "")
            .respond(
                "systemctl",
                Some(0),
                "active
",
                "",
            );

        let config = example_config();
        // First apply writes the file.
        apply_sync(&config, &paths, &runner);
        let before = runner
            .calls()
            .iter()
            .filter(|(p, a)| {
                p == "systemctl"
                    && a.iter().any(|x| x == "restart")
                    && a.iter().any(|x| x == "cloudflared")
            })
            .count();

        // Second apply, identical config: no further restart.
        apply_sync(&config, &paths, &runner);
        let after = runner
            .calls()
            .iter()
            .filter(|(p, a)| {
                p == "systemctl"
                    && a.iter().any(|x| x == "restart")
                    && a.iter().any(|x| x == "cloudflared")
            })
            .count();
        assert_eq!(before, after, "an unchanged tunnel must not restart");
    }

    #[test]
    fn sqm_disabled_clears_queues_instead_of_applying() {
        let paths = temp_paths("sqm-off");
        let runner = FakeRunner::new();
        let applied = apply_sync(&example_config(), &paths, &runner);

        let sqm = applied
            .steps
            .iter()
            .find(|step| step.subsystem == "sqm")
            .expect("sqm step");
        assert!(sqm.ok);
        assert_eq!(sqm.detail, "SQM disabled");
    }

    #[test]
    fn unchanged_wifi_and_dhcp_do_not_restart() {
        let paths = temp_paths("wifi-unchanged");
        let runner = FakeRunner::new()
            .respond("nft", Some(0), "", "")
            .respond("hostapd", Some(0), "", "")
            .respond("ip", Some(0), "", "")
            .respond("hostapd_cli", Some(0), "state=ENABLED\n", "")
            .respond("systemctl", Some(0), "active\n", "");
        let mut config = example_config();
        config.wifi.enabled = true;
        config.wifi.interface = "wlan0".to_string();
        config.wifi.ssid = "Fujitsu".to_string();
        config.wifi.passphrase = "long enough passphrase".to_string();

        // First apply starts hostapd and dnsmasq.
        apply_sync(&config, &paths, &runner);
        let starts_before = runner
            .calls()
            .iter()
            .filter(|(p, a)| {
                p == "systemctl" && (a == &["start", "hostapd"] || a == &["restart", "dnsmasq"])
            })
            .count();

        // Second apply with identical config skips tearing down Wi-Fi and DHCP.
        let second = apply_sync(&config, &paths, &runner);
        let starts_after = runner
            .calls()
            .iter()
            .filter(|(p, a)| {
                p == "systemctl" && (a == &["start", "hostapd"] || a == &["restart", "dnsmasq"])
            })
            .count();
        assert_eq!(
            starts_before, starts_after,
            "unchanged wifi/dhcp must not restart"
        );
        let wifi_step = second
            .steps
            .iter()
            .find(|s| s.subsystem == "wifi")
            .expect("wifi");
        assert!(wifi_step.detail.contains("unchanged"), "{wifi_step:?}");
    }
    #[test]
    fn has_address_matches_the_exact_cidr_not_a_substring() {
        // Regression: the old substring check treated 10.0.0.10/24 as the
        // configured 10.0.0.1/24 and skipped assigning the bridge address.
        let addr_json = r#"[{"ifname":"br0","addr_info":[
            {"family":"inet","local":"10.0.0.10","prefixlen":24}
        ]}]"#;
        let runner = FakeRunner::new().respond_when("ip", "-j addr show", Some(0), addr_json, "");
        assert!(
            !has_address(&runner, "br0", "10.0.0.1/24").expect("query"),
            "10.0.0.10/24 must not satisfy 10.0.0.1/24"
        );
        assert!(
            has_address(&runner, "br0", "10.0.0.10/24").expect("query"),
            "the exact address is recognised"
        );
    }

    #[test]
    fn interface_drift_flags_a_detached_member_and_missing_address() {
        let links = r#"[
            {"ifname":"eth1","flags":["UP","LOWER_UP"]},
            {"ifname":"br0","flags":["UP","LOWER_UP"]}
        ]"#;
        let addrs = r#"[{"ifname":"br0","addr_info":[]}]"#;
        let runner = FakeRunner::new()
            .respond_when("ip", "-j link show", Some(0), links, "")
            .respond_when("ip", "-j addr show", Some(0), addrs, "");
        let drift = interface_drift(&example_config(), &runner);
        assert!(
            drift
                .iter()
                .any(|d| d.contains("eth1") && d.contains("not attached")),
            "{drift:?}"
        );
        assert!(
            drift
                .iter()
                .any(|d| d.contains("missing address 192.168.1.1/24")),
            "{drift:?}"
        );
    }

    #[test]
    fn reconcile_reattaches_a_detached_bridge_member() {
        let links = r#"[
            {"ifname":"enp1s0","flags":["UP","LOWER_UP"]},
            {"ifname":"enp1s0.20","flags":["UP","LOWER_UP"]},
            {"ifname":"br0","flags":["UP","LOWER_UP"]}
        ]"#;
        let runner = FakeRunner::new()
            .respond_when("ip", "-j link show", Some(0), links, "")
            .respond_when(
                "ip",
                "-j addr show",
                Some(0),
                r#"[{"ifname":"br0","addr_info":[{"local":"192.168.1.1","prefixlen":24}]}]"#,
                "",
            )
            .respond("ip", Some(0), "", "");
        let mut config = example_config();
        config.bridges[0].members = vec!["enp1s0.20".to_string()];
        reconcile_bridge_members(&config, &runner);
        assert!(
            runner.calls().iter().any(|(p, a)| {
                p == "ip" && a.windows(3).any(|w| w == ["link", "set", "enp1s0.20"])
            }),
            "{:?}",
            runner.calls()
        );
    }
}
