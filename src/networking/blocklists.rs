//! Blocklist subscriptions, compiled into a packed rule set.
//!
//! Unbound is the only resolver in the stack, but it no longer carries the
//! subscription list as `local-zone` directives: the built-in
//! [`crate::networking::dns_filter`] answers blocked names with NXDOMAIN before
//! they reach it. This module turns subscription lists (hosts-format files or
//! plain domain lists) into one packed binary file — a byte arena plus sorted
//! offsets — so a million-entry list costs tens of MiB instead of the hundreds
//! of MiB Unbound would expand the same list into.
//!
//! Fetching goes through the `curl` binary on the shared runner, exactly like
//! the Docker Hub search: no HTTP client crate is added for a daily download
//! that `curl` already does.
//!
//! The generated file lives beside the network document rather than in
//! `/etc/unbound/unbound.conf.d`, because the systemd unit only makes
//! `/etc/stack-stack` writable.

use std::collections::BTreeSet;
// `writeln!` targets the atomic file writer in this module.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::networking::dns_filter::{self, DomainSet};
use crate::networking::model::NetworkConfig;
use crate::networking::store;
use crate::runner::Runner;

/// Compiled, packed rule set, relative to the directory holding `network.json`.
pub const COMPILED_FILE: &str = "dns-filter.bin";
/// Legacy Unbound include kept only so an upgrade can migrate it in place.
pub const LEGACY_INCLUDE: &str = "unbound-blocklist.conf";
/// Stats written beside it for the UI.
pub const STATS_FILE: &str = "blocklist-stats.json";

/// Ceiling on compiled domains. Keeps pathological lists bounded while allowing
/// combined threat-intel + multi-pro + OS telemetry subscriptions without
/// alphabetical truncation.
pub const MAX_DOMAINS: usize = 2_000_000;

/// Names hosts files legitimately point at loopback. Turning these into NXDOMAIN
/// breaks the machine that asked.
const NEVER_BLOCK: [&str; 10] = [
    "localhost",
    "localhost.localdomain",
    "local",
    "broadcasthost",
    "ip6-localhost",
    "ip6-loopback",
    "ip6-localnet",
    "ip6-mcastprefix",
    "ip6-allnodes",
    "ip6-allrouters",
];

/// How long after the last successful fetch the daily refresh becomes due.
const REFRESH_AFTER_S: u64 = 20 * 3600;
/// Local hour the daily refresh waits for.
const REFRESH_HOUR: i32 = 3;

pub fn compiled_path(config_path: &Path) -> PathBuf {
    config_dir(config_path).join(COMPILED_FILE)
}

pub fn stats_path(config_path: &Path) -> PathBuf {
    config_dir(config_path).join(STATS_FILE)
}

fn config_dir(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/etc/stack-stack"))
}

/// Per-source outcome, for the UI table.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceStats {
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub builtin: bool,
    pub domains: usize,
    /// `ok`, `failed` or `skipped`.
    pub status: String,
    pub error: Option<String>,
    pub fetched_at: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlocklistStats {
    pub updated_at: Option<u64>,
    pub total: usize,
    pub sources: Vec<SourceStats>,
}

impl BlocklistStats {
    pub fn load(config_path: &Path) -> Self {
        std::fs::read_to_string(stats_path(config_path))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    fn save(&self, config_path: &Path) -> Result<(), ApiError> {
        let path = stats_path(config_path);
        let mut body = serde_json::to_vec_pretty(self).map_err(|err| {
            ApiError::internal(format!("cannot serialise blocklist stats: {err}"))
        })?;
        body.push(b'\n');
        store::write_atomic(&path, &body)
            .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
    }
}

/// Cap parallel downloads to 4 worker threads so network I/O overlaps without
/// pinning a dozen per-thread glibc arenas or peak download buffers in RAM.
const FETCH_WORKERS: usize = 4;

/// Return freed per-thread glibc arena pages back to the OS after heavy
/// batch allocations (no-op on non-glibc targets).
pub(crate) fn trim_heap() {
    #[cfg(all(unix, target_env = "gnu"))]
    // SAFETY: `libc::malloc_trim(0)` is safe to invoke on Linux/glibc at any time.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Fetch every enabled subscription, compile the result and notify the caller
/// so it can install the new snapshot into the live filter.
///
/// `config` is mutated only for legacy mode, where Unbound carries the zones
/// itself and `dns.blocklist_file` must point at the generated include. In
/// filter mode there is no include to point at, so the field is cleared.
pub fn update(
    config: &mut NetworkConfig,
    config_path: &Path,
    runner: &dyn Runner,
) -> Result<BlocklistStats, ApiError> {
    let now = now_secs();
    let total_sources = config.dns.blocklists.len();
    let mut fetched: BTreeSet<String> = BTreeSet::new();
    let mut stats_slots: Vec<Option<SourceStats>> = vec![None; total_sources];

    if total_sources > 0 {
        let next_idx = AtomicUsize::new(0);
        let worker_count = total_sources.min(FETCH_WORKERS);
        let (tx, rx) = std::sync::mpsc::channel::<(usize, SourceStats, BTreeSet<String>)>();

        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                let tx = tx.clone();
                let next_idx = &next_idx;
                let blocklists = &config.dns.blocklists;
                scope.spawn(move || {
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= blocklists.len() {
                            break;
                        }
                        let source = &blocklists[idx];
                        let mut stat = SourceStats {
                            name: source.name.clone(),
                            url: source.url.clone(),
                            enabled: source.enabled,
                            builtin: source.builtin,
                            status: "skipped".to_string(),
                            ..Default::default()
                        };
                        let mut domains = BTreeSet::new();

                        if source.enabled {
                            if let Err(err) = validate_url(&source.url) {
                                stat.status = "failed".to_string();
                                stat.error = Some(err);
                            } else {
                                match fetch(runner, &source.url) {
                                    Ok(body) => {
                                        parse_domains(&body, &mut domains);
                                        drop(body);
                                        stat.domains = domains.len();
                                        if domains.is_empty() {
                                            stat.status = "warning".to_string();
                                            stat.error =
                                                Some("0 domains parsed from source".to_string());
                                        } else {
                                            stat.status = "ok".to_string();
                                        }
                                        stat.fetched_at = Some(now);
                                    }
                                    Err(err) => {
                                        stat.status = "failed".to_string();
                                        stat.error = Some(err);
                                    }
                                }
                            }
                        }

                        if tx.send((idx, stat, domains)).is_err() {
                            break;
                        }
                    }
                });
            }
            drop(tx);

            // Fold each source's BTreeSet into `fetched` immediately as it arrives
            // so we never keep all raw source trees alive simultaneously.
            for (idx, stat, domains) in rx {
                fetched.extend(domains);
                stats_slots[idx] = Some(stat);
            }
        });
    }

    let sources: Vec<SourceStats> = stats_slots.into_iter().flatten().collect();
    let compiled = compile_owned(&config.dns.allowlist, &config.dns.blocked_domains, fetched);
    let compiled_len = compiled.len();

    // Pack directly from already-sorted, normalised names without duplicating Strings.
    let set = DomainSet::from_sorted_normalized(&compiled);
    drop(compiled);
    let include = compiled_path(config_path);
    dns_filter::write_packed(&include, &set)
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", include.display())))?;

    // The legacy text include is no longer generated. Remove a stale one so a
    // downgrade cannot silently keep serving the old list from Unbound, then
    // re-emit it only while the operator has explicitly kept the filter off.
    let legacy = config_dir(config_path).join(LEGACY_INCLUDE);
    if config.dns.filter_active() {
        if legacy.is_file() {
            let _ = std::fs::remove_file(&legacy);
        }
        config.dns.blocklist_file = None;
    } else {
        write_legacy_include(&set, &legacy).map_err(|err| {
            ApiError::internal(format!("cannot write {}: {err}", legacy.display()))
        })?;
        config.dns.blocklist_file =
            (compiled_len > 0).then(|| legacy.to_string_lossy().into_owned());
    }

    let stats = BlocklistStats {
        updated_at: Some(now),
        total: compiled_len,
        sources,
    };
    stats.save(config_path)?;

    trim_heap();
    Ok(stats)
}

fn fetch(runner: &dyn Runner, url: &str) -> Result<String, String> {
    let args = vec![
        "-fsSL".to_string(),
        "-A".to_string(),
        "Mozilla/5.0 (compatible; stack-stack/0.1)".to_string(),
        "--max-time".to_string(),
        "90".to_string(),
        url.to_string(),
    ];
    let output = runner
        .run_timeout("curl", &args, std::time::Duration::from_secs(95))
        .map_err(|err| format!("cannot run curl: {err}"))?;
    if output.timed_out {
        return Err("fetch timed out".to_string());
    }
    if !output.success() {
        let raw = if output.stderr.trim().is_empty() {
            output.combined()
        } else {
            output.stderr
        };
        let detail: String = raw.trim().chars().take(300).collect();
        return Err(format!("curl failed: {detail}"));
    }
    Ok(output.stdout)
}

/// Domains that should end up in the compiled set: everything fetched, plus the
/// hand-managed entries, minus the allowlist.
#[cfg(test)]
pub fn compile(allowlist: &[String], manual: &[String], fetched: &BTreeSet<String>) -> Vec<String> {
    compile_owned(allowlist, manual, fetched.clone())
}

/// Owned variant of [`compile`] so batch callers avoid duplicating 1M+ strings.
pub fn compile_owned(
    allowlist: &[String],
    manual: &[String],
    mut all: BTreeSet<String>,
) -> Vec<String> {
    for entry in manual {
        if let Some(domain) = normalize_domain(entry) {
            all.insert(domain);
        }
    }
    let normalized_allow = normalize_allowlist(allowlist);
    all.into_iter()
        .filter(|domain| !matches_allowlist(domain, &normalized_allow))
        .take(MAX_DOMAINS)
        .collect()
}

fn normalize_allowlist(allowlist: &[String]) -> Vec<(String, String)> {
    allowlist
        .iter()
        .filter_map(|entry| {
            let allowed = entry.trim().trim_end_matches('.').to_ascii_lowercase();
            if allowed.is_empty() {
                None
            } else {
                let suffix = format!(".{allowed}");
                Some((allowed, suffix))
            }
        })
        .collect()
}

fn matches_allowlist(domain: &str, allowlist: &[(String, String)]) -> bool {
    allowlist
        .iter()
        .any(|(allowed, suffix)| domain == allowed || domain.ends_with(suffix))
}

/// True when `domain` is on the allowlist, directly or via a parent entry.
pub fn is_allowed(domain: &str, allowlist: &[String]) -> bool {
    let normalized = normalize_allowlist(allowlist);
    matches_allowlist(domain, &normalized)
}

/// Mirror a compiled set into a legacy Unbound include, for the shape-only
/// fallback where the built-in filter is off but a `blocklist_file` is still
/// pointed at a packed set. Returns the number of zones written.
pub fn write_legacy_include(set: &DomainSet, path: &Path) -> std::io::Result<usize> {
    store::write_atomic_with(path, Some(0o644), |writer| {
        writer.write_all(b"# Generated by stack-stack from the packed rule set.\n")?;
        writer.write_all(b"# Manual edits are overwritten on the next refresh.\n")?;
        for domain in set.iter() {
            writeln!(writer, "local-zone: \"{domain}.\" always_nxdomain")?;
        }
        Ok(())
    })?;
    Ok(set.len())
}

/// `true` when `domain` is in the compiled include. Kept for the offline
/// lookup path; the live filter answers the same question in memory.
pub fn is_blocked(config_path: &Path, allowlist: &[String], domain: &str) -> bool {
    let Some(domain) = normalize_domain(domain) else {
        return false;
    };
    if is_allowed(&domain, allowlist) {
        return false;
    }
    in_compiled_set(config_path, &domain)
}

/// The compiled packed rule set. A missing or damaged file is an empty set: a
/// resolver must never fail to start because a blocklist download is truncated.
pub fn load_filter_set(config_path: &Path) -> Option<DomainSet> {
    let dir = config_dir(config_path);
    // Upgrading from the text include: fold it into the packed file once, so
    // subsequent boots read the compact form.
    if dns_filter::migrate_legacy_include(&dir) {
        trim_heap();
    }
    let set = dns_filter::load_packed(&dir.join(COMPILED_FILE));
    trim_heap();
    set
}

/// `true` when `domain` or a parent is blocked by the compiled set, ignoring
/// the allowlist. Only used by the offline lookup fallback.
fn in_compiled_set(config_path: &Path, domain: &str) -> bool {
    load_filter_set(config_path)
        .map(|set| set.contains_name_or_parent(domain))
        .unwrap_or(false)
}

/// Pull blocking domains out of a hosts file, a plain domain list, or Adblock syntax.
pub fn parse_domains(text: &str, out: &mut BTreeSet<String>) {
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        // Ignore comments, adblock metadata, negation ($badfilter), and exception rules (@@)
        if line.is_empty()
            || line.starts_with('!')
            || line.starts_with("@@")
            || line.starts_with('[')
            || line.contains("$badfilter")
        {
            continue;
        }

        // Adblock syntax: ||example.com^ or ||example.com^$third-party
        if let Some(rest) = line.strip_prefix("||") {
            let without_opts = rest.split('$').next().unwrap_or(rest);
            let candidate = without_opts
                .split('^')
                .next()
                .unwrap_or(without_opts)
                .trim_end_matches('/');
            if let Some(domain) = normalize_domain(candidate) {
                out.insert(domain);
            }
            continue;
        }

        let mut fields = line.split_whitespace();
        let Some(first) = fields.next() else {
            continue;
        };

        // Hosts format is `<address> <name> [name…]`; a plain list is just the
        // name on its own line. Iterate without allocating per-line Vecs.
        if looks_like_address(first) {
            for candidate in fields {
                let candidate = candidate.trim_end_matches('^').trim_end_matches('/');
                if let Some(domain) = normalize_domain(candidate) {
                    out.insert(domain);
                }
            }
        } else {
            let token = first.split('$').next().unwrap_or(first);
            let candidate = token
                .split('^')
                .next()
                .unwrap_or(token)
                .trim_end_matches('/');
            if let Some(domain) = normalize_domain(candidate) {
                out.insert(domain);
            }
        }
    }
}

/// A hosts-file address, as opposed to a domain: an IPv4 quad or anything with a
/// colon (IPv6). A bare token like `dead.beef` must not be mistaken for one.
fn looks_like_address(token: &str) -> bool {
    if token.contains(':') {
        return true;
    }
    let mut parts = token.split('.');
    let mut count = 0usize;
    for part in &mut parts {
        count += 1;
        if count > 4
            || part.is_empty()
            || part.len() > 3
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
    }
    count == 4
}

/// Parse one custom DNS block rule line (`domain`, `0.0.0.0 domain`, `||domain^`,
/// or comment/blank). Returns `Ok(None)` for comments/blanks and `Err` for
/// invalid entries.
pub fn parse_custom_rule_line(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.split('#').next().unwrap_or("").trim();
    if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.starts_with('[') {
        return Ok(None);
    }
    let mut out = BTreeSet::new();
    parse_domains(trimmed, &mut out);
    if let Some(domain) = out.into_iter().next() {
        Ok(Some(domain))
    } else {
        Err(format!("{raw:?} is not a valid domain or DNS block rule"))
    }
}

/// Case-fold, drop the root dot, and reject anything that is not a plausible
/// DNS name. This is the only place a list entry becomes a config line, so it is
/// also the guard against an entry that would break the unbound file.
pub fn normalize_domain(raw: &str) -> Option<String> {
    let domain = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if domain.is_empty()
        || domain.len() > 253
        || domain.starts_with('.')
        || domain.contains("..")
        || !domain.contains('.')
        || domain.contains('/')
        || domain.contains(':')
        || domain.contains('*')
        || domain.contains('"')
        || domain.contains('\\')
        || domain.contains(' ')
        || looks_like_address(&domain)
        || NEVER_BLOCK.contains(&domain.as_str())
    {
        return None;
    }
    // Labels: letters, digits and hyphens, not starting or ending with a hyphen.
    let labels_ok = domain.split('.').all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    });
    labels_ok.then_some(domain)
}

/// Reject anything that is not a plain http(s) URL, so a stored source cannot
/// turn into a `file://` read or an option passed to curl.
pub fn validate_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("url is required".to_string());
    }
    if trimmed.len() > 2048 {
        return Err("url is too long".to_string());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("url must start with http:// or https://".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("url must not contain whitespace or control characters".to_string());
    }
    let host = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if host.is_empty() {
        return Err("url has no host".to_string());
    }
    Ok(())
}

/// True when the daily refresh should run: after the configured local hour and
/// at least [`REFRESH_AFTER_S`] since the last success.
pub fn refresh_due(last: Option<u64>, now: u64, local_hour: i32) -> bool {
    if local_hour < REFRESH_HOUR {
        return false;
    }
    last.map(|last| now.saturating_sub(last) >= REFRESH_AFTER_S)
        .unwrap_or(true)
}

/// Local wall-clock hour, so "03:00" means the operator's 03:00.
#[cfg(unix)]
pub fn local_hour() -> i32 {
    // SAFETY: `time` and `localtime_r` are called with valid pointers; the `tm`
    // is zeroed before use and only read after a non-null return.
    unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&now, &mut tm).is_null() {
            return 0;
        }
        tm.tm_hour
    }
}

#[cfg(not(unix))]
pub fn local_hour() -> i32 {
    0
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(entries: &[&str]) -> BTreeSet<String> {
        entries.iter().map(|entry| (*entry).to_string()).collect()
    }

    #[test]
    fn parses_hosts_and_plain_lists() {
        let text = "\
# comment
! adblock-style comment
0.0.0.0 ads.example.com
127.0.0.1 tracker.example.com # inline comment
::1 ipv6.example.com
0.0.0.0 localhost
plain.example.com
another.example.net
";
        let mut out = BTreeSet::new();
        parse_domains(text, &mut out);
        assert!(out.contains("ads.example.com"));
        assert!(out.contains("tracker.example.com"));
        assert!(out.contains("ipv6.example.com"));
        assert!(out.contains("plain.example.com"));
        assert!(out.contains("another.example.net"));
        // Loopback names from the hosts preamble must never be blocked.
        assert!(!out.contains("localhost"));
    }

    #[test]
    fn parses_adblock_rules() {
        let text = "\
[Adblock Plus 2.0]
! Title: OISD Small
||adservice.google.com^
||tracking.oisd.nl^$third-party
@@||trusted.com^
||bad-domain.org^$image,domain=sub.example.com
||pl.ua^$badfilter
plain-blocked.com^
";
        let mut out = BTreeSet::new();
        parse_domains(text, &mut out);
        assert!(out.contains("adservice.google.com"));
        assert!(out.contains("tracking.oisd.nl"));
        assert!(out.contains("bad-domain.org"));
        assert!(out.contains("plain-blocked.com"));
        assert!(!out.contains("trusted.com"));
        assert!(!out.contains("pl.ua"));
    }

    #[test]
    fn custom_rule_line_accepts_hosts_adblock_and_comments() {
        assert_eq!(parse_custom_rule_line("# note").unwrap(), None);
        assert_eq!(parse_custom_rule_line("! comment").unwrap(), None);
        assert_eq!(
            parse_custom_rule_line("0.0.0.0 pi.reddit.com")
                .unwrap()
                .as_deref(),
            Some("pi.reddit.com")
        );
        assert_eq!(
            parse_custom_rule_line("||alb.reddit.com^")
                .unwrap()
                .as_deref(),
            Some("alb.reddit.com")
        );
        assert!(parse_custom_rule_line("not a valid entry!!").is_err());
    }

    #[test]
    fn normalization_rejects_unusable_entries() {
        assert_eq!(
            normalize_domain("Ads.Example.COM."),
            Some("ads.example.com".to_string())
        );
        for bad in [
            "",
            "nodot",
            ".leading",
            "double..dot",
            "has space.com",
            "path/thing.com",
            "1.2.3.4",
            "wild*card.com",
            "\"quote\".com",
            "localhost",
        ] {
            assert!(
                normalize_domain(bad).is_none(),
                "{bad:?} should be rejected"
            );
        }
        // A hyphen inside a label is fine; at the edge it is not.
        assert_eq!(
            normalize_domain("a-b.example.com"),
            Some("a-b.example.com".to_string())
        );
        assert!(normalize_domain("-bad.example.com").is_none());
        assert!(normalize_domain("bad-.example.com").is_none());
    }

    #[test]
    fn allowlist_matches_subdomains_too() {
        let allow = vec!["example.com".to_string(), "other.net".to_string()];
        assert!(is_allowed("example.com", &allow));
        assert!(is_allowed("ads.example.com", &allow));
        assert!(!is_allowed("notexample.com", &allow));
        assert!(!is_allowed("example.org", &allow));
    }

    #[test]
    fn compile_dedupes_and_subtracts_the_allowlist() {
        let fetched = set(&["ads.example.com", "tracker.example.com"]);
        let manual = vec![
            "manual.example.net".to_string(),
            "ads.example.com".to_string(),
        ];
        let allow = vec!["tracker.example.com".to_string()];

        let compiled = compile(&allow, &manual, &fetched);
        assert!(compiled.contains(&"ads.example.com".to_string()));
        assert!(compiled.contains(&"manual.example.net".to_string()));
        assert!(!compiled.contains(&"tracker.example.com".to_string()));
        // Sorted and duplicate-free.
        let mut sorted = compiled.clone();
        sorted.sort();
        assert_eq!(compiled, sorted);
    }

    #[test]
    fn legacy_include_renders_one_zone_per_domain() {
        let dir = std::env::temp_dir().join(format!(
            "stack-stack-blocklists-{}-legacy",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("unbound-blocklist.conf");
        let set = DomainSet::build(["ads.example.com", "tracker.example.net"]);
        assert_eq!(write_legacy_include(&set, &path).expect("write"), 2);
        let rendered = std::fs::read_to_string(&path).expect("read");
        assert!(rendered.contains("local-zone: \"ads.example.com.\" always_nxdomain"));
        assert!(rendered.contains("local-zone: \"tracker.example.net.\" always_nxdomain"));
        // An empty set writes only the header.
        let empty = dir.join("empty.conf");
        assert_eq!(
            write_legacy_include(&DomainSet::default(), &empty).expect("write"),
            0
        );
        assert!(
            !std::fs::read_to_string(&empty)
                .expect("read")
                .contains("local-zone")
        );
    }

    #[test]
    fn url_validation_only_allows_http() {
        assert!(validate_url("https://example.com/hosts").is_ok());
        assert!(validate_url("http://example.com").is_ok());
        for bad in [
            "",
            "file:///etc/passwd",
            "ftp://x/y",
            "https://",
            "https://a b.com",
        ] {
            assert!(validate_url(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn refresh_waits_for_the_configured_hour_and_interval() {
        let now = 1_000_000_000;
        // Before 03:00 local: never due.
        assert!(!refresh_due(None, now, 2));
        // After 03:00 with no previous run: due.
        assert!(refresh_due(None, now, 3));
        // Ran recently: not due yet.
        assert!(!refresh_due(Some(now - 60), now, 4));
        // Ran more than 20 hours ago: due.
        assert!(refresh_due(Some(now - 21 * 3600), now, 4));
    }

    #[test]
    fn looks_like_address_distinguishes_hosts_from_domains() {
        assert!(looks_like_address("0.0.0.0"));
        assert!(looks_like_address("127.0.0.1"));
        assert!(looks_like_address("::1"));
        assert!(!looks_like_address("example.com"));
        assert!(!looks_like_address("dead.beef"));
        assert!(!looks_like_address("1.2.3"));
    }
}
