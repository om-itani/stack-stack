//! Built-in DNS sinkhole: an async UDP/TCP front door on `:53`.
//!
//! Unbound stays the recursive resolver, the DNSSEC validator and the local
//! rewrite authority, but it no longer has to carry a subscription blocklist as
//! one `local-zone ... always_nxdomain` directive per domain. A 1.3M-entry list
//! is tens of megabytes of text that Unbound expands into hundreds of MiB of
//! zones. This module holds the same list in one packed byte arena plus a sorted
//! offset table (roughly 25-35 bytes per domain in total) and answers blocked
//! names with an NXDOMAIN built directly from the query, without an upstream
//! round trip.
//!
//! Layout while the built-in filter is active:
//!
//! ```text
//! client :53 -> [this filter] -> 127.0.0.1:5335 [unbound]
//!                    |
//!                    +-> NXDOMAIN for blocked names
//! ```
//!
//! Semantics mirror Unbound's `always_nxdomain` local zones: a blocked parent
//! covers every name beneath it. The allowlist and local rewrites are evaluated
//! at query time and always win, so editing either needs no recompile. The rule
//! table is an immutable snapshot behind an `RwLock`, which means a running
//! `:53` listener survives a blocklist refresh without a restart.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinHandle;
use tokio::time::timeout;

use crate::networking::blocklists;
use crate::networking::ipmath;
use crate::networking::model::{ClientAdblockMode, DevicePolicy, DnsConfig, DnsRewrite};

/// Port clients talk to when the built-in filter is the front door.
pub const DNS_PORT: u16 = 53;
/// Port Unbound moves to when the built-in filter owns `:53`. Loopback only.
pub const UPSTREAM_PORT: u16 = 5335;
/// Compatible with the largest EDNS0 buffer a client is expected to advertise.
const UDP_BUFFER: usize = 4096;
/// Concurrent in-flight queries per listener family. Anything above this waits
/// for a slot instead of growing an unbounded task/task-stack pile.
const MAX_INFLIGHT: usize = 512;
/// How long a client waits for an upstream answer before we give up.
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(4);
/// How long a TCP client may keep a connection open between questions.
const TCP_IDLE: Duration = Duration::from_secs(30);
/// Maximum number of recent queries held in memory for the live UI query log.
const MAX_QUERY_LOG: usize = 500;

#[derive(Debug, Clone, Serialize)]
pub struct DnsQueryEntry {
    pub ts_ms: u64,
    pub client_ip: String,
    pub qname: String,
    pub qtype: String,
    pub action: &'static str,
    pub latency_us: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DnsQuerySnapshot {
    pub total_queries: u64,
    pub blocked_queries: u64,
    pub paused: bool,
    pub paused_until: u64,
    pub entries: Vec<DnsQueryEntry>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct DnsBucketPoint {
    pub ts_s: u64,
    pub total: u32,
    pub blocked: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct DnsTopEntry {
    pub name: String,
    pub count: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct DnsAnalyticsSnapshot {
    pub listening: bool,
    pub paused: bool,
    pub paused_until: u64,
    pub rules_count: usize,
    pub total_queries: u64,
    pub blocked_queries: u64,
    pub blocked_pct: f32,
    pub queries_per_min: u64,
    pub series_60s: Vec<DnsBucketPoint>,
    pub top_blocked: Vec<DnsTopEntry>,
}

const DNS_RING_SECS: usize = 60;
const MAX_TOP_BLOCKED: usize = 2048;

struct TelemetryState {
    total_queries: AtomicU64,
    blocked_queries: AtomicU64,
    pause_until: AtomicU64,
    log: Mutex<VecDeque<DnsQueryEntry>>,
    ring: Mutex<Vec<DnsBucketPoint>>,
    blocked_counts: Mutex<HashMap<String, u64>>,
}

impl TelemetryState {
    fn new() -> Self {
        Self {
            total_queries: AtomicU64::new(0),
            blocked_queries: AtomicU64::new(0),
            pause_until: AtomicU64::new(0),
            log: Mutex::new(VecDeque::with_capacity(MAX_QUERY_LOG)),
            ring: Mutex::new(vec![DnsBucketPoint::default(); DNS_RING_SECS]),
            blocked_counts: Mutex::new(HashMap::new()),
        }
    }

    fn is_paused(&self, now_secs: u64) -> bool {
        self.pause_until.load(Ordering::Relaxed) > now_secs
    }

    fn record(&self, entry: DnsQueryEntry) {
        self.total_queries.fetch_add(1, Ordering::Relaxed);
        let is_blocked = entry.action == "blocked" || entry.action == "client_blocked";
        if is_blocked {
            self.blocked_queries.fetch_add(1, Ordering::Relaxed);
            if !entry.qname.is_empty() {
                let mut counts = self.blocked_counts.lock().expect("dns blocked counts lock");
                if counts.len() < MAX_TOP_BLOCKED || counts.contains_key(&entry.qname) {
                    *counts.entry(entry.qname.clone()).or_insert(0) += 1;
                }
            }
        }
        let sec = entry.ts_ms / 1000;
        {
            let mut ring = self.ring.lock().expect("dns ring lock");
            let idx = (sec as usize) % DNS_RING_SECS;
            if ring[idx].ts_s != sec {
                ring[idx] = DnsBucketPoint {
                    ts_s: sec,
                    total: 0,
                    blocked: 0,
                };
            }
            ring[idx].total = ring[idx].total.saturating_add(1);
            if is_blocked {
                ring[idx].blocked = ring[idx].blocked.saturating_add(1);
            }
        }
        let mut guard = self.log.lock().expect("dns filter query log lock");
        if guard.len() >= MAX_QUERY_LOG {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    fn analytics(&self, listening: bool, rules_count: usize) -> DnsAnalyticsSnapshot {
        let now_s = now_unix_secs();
        let pause_until = self.pause_until.load(Ordering::Relaxed);
        let paused = pause_until > now_s;
        let total_queries = self.total_queries.load(Ordering::Relaxed);
        let blocked_queries = self.blocked_queries.load(Ordering::Relaxed);
        let blocked_pct = if total_queries == 0 {
            0.0
        } else {
            ((blocked_queries as f64 / total_queries as f64) * 100.0) as f32
        };

        let start_s = now_s.saturating_sub((DNS_RING_SECS as u64) - 1);
        let mut series_60s = Vec::with_capacity(DNS_RING_SECS);
        let mut queries_per_min: u64 = 0;
        {
            let ring = self.ring.lock().expect("dns ring lock");
            for sec in start_s..=now_s {
                let slot = &ring[(sec as usize) % DNS_RING_SECS];
                if slot.ts_s == sec {
                    queries_per_min = queries_per_min.saturating_add(u64::from(slot.total));
                    series_60s.push(slot.clone());
                } else {
                    series_60s.push(DnsBucketPoint {
                        ts_s: sec,
                        total: 0,
                        blocked: 0,
                    });
                }
            }
        }

        let mut top: Vec<DnsTopEntry> = {
            let counts = self.blocked_counts.lock().expect("dns blocked counts lock");
            counts
                .iter()
                .map(|(name, &count)| DnsTopEntry {
                    name: name.clone(),
                    count,
                })
                .collect()
        };
        top.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
        top.truncate(5);

        DnsAnalyticsSnapshot {
            listening,
            paused,
            paused_until: if paused { pause_until } else { 0 },
            rules_count,
            total_queries,
            blocked_queries,
            blocked_pct,
            queries_per_min,
            series_60s,
            top_blocked: top,
        }
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_qtype(qtype: u16) -> String {
    match qtype {
        1 => "A".to_string(),
        2 => "NS".to_string(),
        5 => "CNAME".to_string(),
        6 => "SOA".to_string(),
        12 => "PTR".to_string(),
        15 => "MX".to_string(),
        16 => "TXT".to_string(),
        28 => "AAAA".to_string(),
        33 => "SRV".to_string(),
        64 => "SVCB".to_string(),
        65 => "HTTPS".to_string(),
        255 => "ANY".to_string(),
        other => format!("TYPE{other}"),
    }
}

// ---------------------------------------------------------------------------
// DNS wire format
// ---------------------------------------------------------------------------

/// Read one domain name from `msg` starting at `pos`, following compression
/// pointers. Returns the lowercased dotted name plus the offset just past the
/// encoding in the original message.
fn read_name(msg: &[u8], pos: usize) -> Option<(String, usize)> {
    let mut out = String::with_capacity(64);
    let mut next: Option<usize> = None;
    let mut cursor = pos;
    let mut jumps = 0usize;
    let mut total = 0usize;

    loop {
        if cursor >= msg.len() {
            return None;
        }
        let length = msg[cursor];
        match length & 0xC0 {
            0x00 => {
                let length = length as usize;
                if length == 0 {
                    return Some((out, next.unwrap_or(cursor + 1)));
                }
                // Labels are at most 63 bytes; the traditional cap.
                if length > 63 || cursor + 1 + length > msg.len() {
                    return None;
                }
                total += length + 1;
                if total > 255 {
                    return None;
                }
                if !out.is_empty() {
                    out.push('.');
                }
                for &byte in &msg[cursor + 1..cursor + 1 + length] {
                    out.push((byte as char).to_ascii_lowercase());
                }
                cursor += 1 + length;
            }
            0xC0 => {
                if cursor + 1 >= msg.len() {
                    return None;
                }
                let pointer = (((length as usize) & 0x3F) << 8) | msg[cursor + 1] as usize;
                if next.is_none() {
                    next = Some(cursor + 2);
                }
                jumps += 1;
                // A pointer that does not move backwards (or a long chain) is a
                // loop or a hostile packet; either way, refuse it.
                if jumps > 64 || pointer >= msg.len() || pointer >= cursor {
                    return None;
                }
                cursor = pointer;
            }
            // 0x40/0x80 are reserved label types (extended / bitstring labels).
            _ => return None,
        }
    }
}

/// The first question of a query: lowercased name, its type, and the offset
/// just past the QNAME/QTYPE/QCLASS triple.
fn question(msg: &[u8]) -> Option<(String, u16, usize)> {
    if msg.len() < 12 {
        return None;
    }
    let qdcount = u16::from_be_bytes([msg[4], msg[5]]);
    if qdcount == 0 {
        return None;
    }
    let (name, end) = read_name(msg, 12)?;
    if end + 4 > msg.len() {
        return None;
    }
    let qtype = u16::from_be_bytes([msg[end], msg[end + 1]]);
    Some((name, qtype, end + 4))
}

/// The lowercased question name of a wire-format query.
#[cfg(test)]
pub fn extract_qname(msg: &[u8]) -> Option<String> {
    question(msg).map(|(name, _, _)| name)
}

/// Build a response with the given RCODE from a query: ID, opcode and RD are
/// preserved, QR/RA are set, the first question is echoed verbatim (so the
/// client's original capitalisation survives), and there are no other records.
fn error_response(msg: &[u8], rcode: u16) -> Option<Vec<u8>> {
    let (_, _, question_end) = question(msg)?;
    let request_flags = u16::from_be_bytes([msg[2], msg[3]]);
    let flags = 0x8000                    // QR
        | (request_flags & 0x7800)        // opcode
        | (request_flags & 0x0100)        // RD
        | 0x0080                          // RA
        | (rcode & 0x000F);
    let mut out = Vec::with_capacity(question_end);
    out.extend_from_slice(&msg[0..2]);
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
    out.extend_from_slice(&[0, 0, 0, 0, 0, 0]); // AN, NS, AR
    // The question section starts at 12; `question_error` guarantees it exists.
    out.extend_from_slice(&msg[12..question_end]);
    Some(out)
}

/// A valid NXDOMAIN response for `query` (the sinkhole answer).
pub fn nxdomain_response(query: &[u8]) -> Option<Vec<u8>> {
    error_response(query, 3)
}

/// A SERVFAIL response, sent when the upstream could not be reached in time.
pub fn servfail_response(query: &[u8]) -> Option<Vec<u8>> {
    error_response(query, 2)
}

// ---------------------------------------------------------------------------
// Packed domain set
// ---------------------------------------------------------------------------

/// An immutable, sorted set of domain names backed by one contiguous byte
/// arena plus `u32` offsets. This is the whole memory story: ~20 bytes of text
/// and 4 bytes of offset per domain, no per-entry allocation, no hash table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomainSet {
    arena: Vec<u8>,
    /// `offsets[i]`..`offsets[i + 1]` is domain `i`, and there are
    /// `offsets.len() - 1` domains. Always starts with a zero, so `len()` is
    /// never negative and an empty set is well-formed.
    offsets: Vec<u32>,
}

impl Default for DomainSet {
    fn default() -> Self {
        Self {
            arena: Vec::new(),
            offsets: vec![0],
        }
    }
}

impl DomainSet {
    /// Normalise, deduplicate and pack domains. Entries that are not plausible
    /// DNS names are dropped exactly like the unbound generator dropped them.
    pub fn build<'a, I>(domains: I) -> Self
    where
        I: IntoIterator<Item = &'a str>,
    {
        let mut sorted: Vec<String> = domains.into_iter().filter_map(normalize_name).collect();
        sorted.sort_unstable();
        sorted.dedup();

        let mut arena = Vec::with_capacity(sorted.iter().map(|domain| domain.len()).sum());
        let mut offsets = Vec::with_capacity(sorted.len() + 1);
        offsets.push(0u32);
        for domain in &sorted {
            arena.extend_from_slice(domain.as_bytes());
            offsets.push(arena.len() as u32);
        }
        Self { arena, offsets }
    }

    /// Pack already-normalised, strictly sorted, deduplicated domain names
    /// without re-normalising or allocating a second `Vec<String>`.
    pub fn from_sorted_normalized(sorted: &[String]) -> Self {
        let mut arena = Vec::with_capacity(sorted.iter().map(|domain| domain.len()).sum());
        let mut offsets = Vec::with_capacity(sorted.len() + 1);
        offsets.push(0u32);
        for domain in sorted {
            arena.extend_from_slice(domain.as_bytes());
            offsets.push(arena.len() as u32);
        }
        Self { arena, offsets }
    }

    #[cfg(test)]
    pub fn from_owned(domains: Vec<String>) -> Self {
        Self::build(domains.iter().map(String::as_str))
    }

    /// Rebuild from the binary filter file's payload. Offsets are validated,
    /// because a truncated or corrupted file must load as "no rules" rather
    /// than panic a resolver.
    fn from_parts(arena: Vec<u8>, offsets: Vec<u32>) -> Option<Self> {
        if offsets.len() < 2 || offsets[0] != 0 {
            return None;
        }
        if offsets[offsets.len() - 1] as usize != arena.len() {
            return None;
        }
        if offsets.windows(2).any(|pair| pair[0] >= pair[1]) {
            return None;
        }
        Some(Self { arena, offsets })
    }

    pub fn len(&self) -> usize {
        self.offsets.len() - 1
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Heap bytes this set occupies, for the UI and tests.
    pub fn memory_bytes(&self) -> usize {
        self.arena.len() + self.offsets.len() * std::mem::size_of::<u32>()
    }

    pub fn arena(&self) -> &[u8] {
        &self.arena
    }

    pub fn offsets(&self) -> &[u32] {
        &self.offsets
    }

    fn entry(&self, index: usize) -> &[u8] {
        let start = self.offsets[index] as usize;
        let end = self.offsets[index + 1] as usize;
        &self.arena[start..end]
    }

    pub fn iter(&self) -> impl Iterator<Item = &str> + '_ {
        (0..self.len()).filter_map(|index| std::str::from_utf8(self.entry(index)).ok())
    }

    /// Sorted merge of two packed sets, one pass and no intermediate copies of
    /// either input. Used to fold the hand-managed `blocked_domains` into the
    /// compiled list without re-normalising a million entries.
    pub fn union(&self, other: &Self) -> Self {
        let mut arena = Vec::with_capacity(self.arena.len() + other.arena.len());
        let mut offsets = Vec::with_capacity(self.len() + other.len() + 1);
        offsets.push(0u32);
        let (mut left, mut right) = (0usize, 0usize);
        while left < self.len() || right < other.len() {
            let order = match (left < self.len(), right < other.len()) {
                (true, true) => self.entry(left).cmp(other.entry(right)),
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                (false, false) => break,
            };
            match order {
                std::cmp::Ordering::Less => {
                    arena.extend_from_slice(self.entry(left));
                    left += 1;
                }
                std::cmp::Ordering::Greater => {
                    arena.extend_from_slice(other.entry(right));
                    right += 1;
                }
                std::cmp::Ordering::Equal => {
                    arena.extend_from_slice(self.entry(left));
                    left += 1;
                    right += 1;
                }
            }
            offsets.push(arena.len() as u32);
        }
        Self { arena, offsets }
    }

    /// Exact membership.
    pub fn contains(&self, name: &str) -> bool {
        self.position(name.as_bytes()).is_some()
    }

    fn position(&self, needle: &[u8]) -> Option<usize> {
        let mut low = 0usize;
        let mut high = self.len();
        while low < high {
            let mid = (low + high) / 2;
            match self.entry(mid).cmp(needle) {
                std::cmp::Ordering::Less => low = mid + 1,
                std::cmp::Ordering::Greater => high = mid,
                std::cmp::Ordering::Equal => return Some(mid),
            }
        }
        None
    }

    /// True when `name` or any parent of it is in the set: `sub.ads.example.com`
    /// matches a blocked `ads.example.com`, exactly like a local zone.
    pub fn contains_name_or_parent(&self, name: &str) -> bool {
        if self.is_empty() {
            return false;
        }
        let mut start = 0usize;
        loop {
            if self.position(&name.as_bytes()[start..]).is_some() {
                return true;
            }
            match name[start..].find('.') {
                Some(offset) => start += offset + 1,
                None => return false,
            }
        }
    }
}

/// Case-fold, trim one trailing dot, and reject anything that is not a plain
/// DNS name. Shared by the packer and the query path.
fn normalize_name(raw: &str) -> Option<String> {
    let domain = raw.trim().trim_end_matches('.');
    if domain.is_empty()
        || domain.len() > 253
        || domain.starts_with('.')
        || domain.contains("..")
        || domain.contains('/')
        || domain.contains(':')
        || domain.contains('*')
        || domain.contains('"')
        || domain.contains('\\')
        || domain.contains(' ')
    {
        return None;
    }
    // A blocklist entry is a name under some zone, not a literal address.
    if !domain.contains('.')
        || domain
            .split('.')
            .all(|label| label.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    let mut normalised = String::with_capacity(domain.len());
    for label in domain.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return None;
        }
        if !normalised.is_empty() {
            normalised.push('.');
        }
        normalised.push_str(&label.to_ascii_lowercase());
    }
    Some(normalised)
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/// A local rewrite, pre-digested so a query-time check is a handful of bytes
/// comparisons instead of parsing `*.` prefixes every packet.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RewriteRule {
    /// Lowercased apex without the wildcard marker.
    name: String,
    /// `true` for `*.apex` (covers the apex and every name beneath it).
    subtree: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Answer NXDOMAIN from the filter.
    NxDomain,
    /// Hand the query to Unbound unchanged.
    Forward,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppPresetInfo {
    pub id: &'static str,
    pub label: &'static str,
    pub domains: &'static [&'static str],
}

pub const APP_PRESETS: &[AppPresetInfo] = &[
    AppPresetInfo {
        id: "youtube",
        label: "YouTube",
        domains: &[
            "youtube.com",
            "youtu.be",
            "googlevideo.com",
            "ytimg.com",
            "yt3.ggpht.com",
            "youtubei.googleapis.com",
            "youtube-nocookie.com",
        ],
    },
    AppPresetInfo {
        id: "tiktok",
        label: "TikTok",
        domains: &[
            "tiktok.com",
            "tiktokv.com",
            "tiktokcdn.com",
            "tiktokcdn-us.com",
            "musical.ly",
            "byteoversea.com",
            "ibytedtos.com",
        ],
    },
    AppPresetInfo {
        id: "roblox",
        label: "Roblox",
        domains: &["roblox.com", "rbxcdn.com", "robloxlabs.com", "rbxinfra.net"],
    },
    AppPresetInfo {
        id: "instagram",
        label: "Instagram",
        domains: &["instagram.com", "cdninstagram.com", "ig.me"],
    },
    AppPresetInfo {
        id: "discord",
        label: "Discord",
        domains: &[
            "discord.com",
            "discordapp.com",
            "discordapp.net",
            "discord.gg",
            "discord.media",
            "discordstatus.com",
        ],
    },
    AppPresetInfo {
        id: "gaming",
        label: "Gaming stores",
        domains: &[
            "steampowered.com",
            "steamcommunity.com",
            "steamstatic.com",
            "epicgames.com",
            "unrealengine.com",
            "ea.com",
            "riotgames.com",
            "blizzard.com",
            "battle.net",
            "playstation.net",
            "xboxlive.com",
        ],
    },
    AppPresetInfo {
        id: "reddit",
        label: "Reddit",
        domains: &[
            "reddit.com",
            "redd.it",
            "redditmedia.com",
            "redditstatic.com",
        ],
    },
    AppPresetInfo {
        id: "netflix",
        label: "Netflix",
        domains: &["netflix.com", "nflxvideo.net", "nflximg.net", "nflxext.com"],
    },
];

const STRICT_TRACKER_DOMAINS: &[&str] = &[
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "adservice.google.com",
    "app-measurement.com",
    "pixel.facebook.com",
    "an.facebook.com",
    "analytics.tiktok.com",
    "ads-api.tiktok.com",
    "telemetry.microsoft.com",
    "vortex.data.microsoft.com",
    "metrics.icloud.com",
    "ads.yahoo.com",
    "analytics.twitter.com",
    "ads.linkedin.com",
];

pub fn app_preset_domains(id: &str) -> &'static [&'static str] {
    let needle = id.trim().to_ascii_lowercase();
    APP_PRESETS
        .iter()
        .find(|p| p.id == needle)
        .map(|p| p.domains)
        .unwrap_or(&[])
}

pub fn available_app_presets() -> Vec<AppPresetInfo> {
    APP_PRESETS.to_vec()
}

/// Per-device DNS override rules keyed by client IP.
#[derive(Debug, Default)]
pub struct ClientRules {
    pub mode: ClientAdblockMode,
    pub blocked: DomainSet,
    pub allowed: DomainSet,
}

impl ClientRules {
    pub fn from_policy(policy: &DevicePolicy) -> Self {
        let mut blocked_list: Vec<&str> = Vec::new();
        for service in &policy.blocked_services {
            blocked_list.extend_from_slice(app_preset_domains(service));
        }
        for domain in &policy.custom_blocked_domains {
            let trimmed = domain.trim();
            if !trimmed.is_empty() {
                blocked_list.push(trimmed);
            }
        }
        if policy.adblock_mode == ClientAdblockMode::Strict {
            blocked_list.extend_from_slice(STRICT_TRACKER_DOMAINS);
        }
        let allowed_list: Vec<&str> = policy
            .custom_allowed_domains
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .collect();
        Self {
            mode: policy.adblock_mode,
            blocked: DomainSet::build(blocked_list),
            allowed: DomainSet::build(allowed_list),
        }
    }
}

pub fn build_client_rule_map(policies: &[(IpAddr, DevicePolicy)]) -> HashMap<IpAddr, ClientRules> {
    let mut map = HashMap::new();
    for (ip, policy) in policies {
        if policy.adblock_mode != ClientAdblockMode::Default
            || !policy.blocked_services.is_empty()
            || !policy.custom_blocked_domains.is_empty()
            || !policy.custom_allowed_domains.is_empty()
        {
            map.insert(*ip, ClientRules::from_policy(policy));
        }
    }
    map
}

/// The immutable rule snapshot served to every listener task.
#[derive(Debug, Default)]
pub struct Rules {
    blocked: DomainSet,
    allowed: DomainSet,
    rewrites: Vec<RewriteRule>,
}

impl Rules {
    pub fn new(dns: &DnsConfig, blocked: DomainSet) -> Self {
        // Hand-managed `blocked_domains` are part of the stored document, not
        // the subscription list, so they are folded in at snapshot time. They
        // are also persisted into the packed file; the union is idempotent.
        let manual = DomainSet::build(dns.blocked_domains.iter().map(String::as_str));
        let blocked = if manual.is_empty() {
            blocked
        } else {
            blocked.union(&manual)
        };
        Self {
            blocked,
            allowed: DomainSet::build(dns.allowlist.iter().map(String::as_str)),
            rewrites: dns.rewrites.iter().filter_map(digest_rewrite).collect(),
        }
    }

    /// Empty rules that forward everything; used when no list is compiled yet.
    pub fn empty() -> Self {
        Self::default()
    }

    /// True when the snapshot never answers locally — no blocklist, no
    /// allowlist and no rewrite — so every query is forwarded.
    pub fn is_empty(&self) -> bool {
        self.blocked.is_empty() && self.allowed.is_empty() && self.rewrites.is_empty()
    }

    /// A one-line summary for the apply report and the blocklist panel.
    pub fn summary(&self) -> String {
        if self.is_empty() {
            return "empty (forwarding only)".to_string();
        }
        format!(
            "{} blocked, {} allowed, {} rewrites",
            self.blocked.len(),
            self.allowed.len(),
            self.rewrites.len()
        )
    }

    /// The query-time decision, mirroring Unbound's semantics: a local rewrite
    /// or an allowlist match always wins over the sinkhole.
    pub fn decide(&self, qname: &str) -> Decision {
        if qname.is_empty() {
            return Decision::Forward;
        }
        if self.matches_rewrite(qname) {
            return Decision::Forward;
        }
        if self.allowed.contains_name_or_parent(qname) {
            return Decision::Forward;
        }
        if self.blocked.contains_name_or_parent(qname) {
            return Decision::NxDomain;
        }
        Decision::Forward
    }

    /// Evaluate per-client override rules on top of global rules.
    /// Returns `(Decision, telemetry_action_if_decided_blocked)`.
    pub fn decide_for_client(
        &self,
        client: Option<&ClientRules>,
        qname: &str,
        global_paused: bool,
    ) -> (Decision, Option<&'static str>) {
        if qname.is_empty() || self.matches_rewrite(qname) {
            return (Decision::Forward, None);
        }
        if let Some(cr) = client {
            if cr.allowed.contains_name_or_parent(qname) {
                return (Decision::Forward, None);
            }
            if cr.blocked.contains_name_or_parent(qname) {
                return (Decision::NxDomain, Some("client_blocked"));
            }
            if cr.mode == ClientAdblockMode::Bypass {
                return (Decision::Forward, None);
            }
        }
        if matches!(self.decide(qname), Decision::NxDomain) {
            if global_paused {
                return (Decision::Forward, Some("paused"));
            }
            return (Decision::NxDomain, Some("blocked"));
        }
        (Decision::Forward, None)
    }

    fn matches_rewrite(&self, qname: &str) -> bool {
        self.rewrites.iter().any(|rule| {
            if rule.subtree {
                qname == rule.name
                    || (qname.len() > rule.name.len()
                        && qname.ends_with(rule.name.as_str())
                        && qname.as_bytes()[qname.len() - rule.name.len() - 1] == b'.')
            } else {
                qname == rule.name
            }
        })
    }

    pub fn blocked_bytes(&self) -> usize {
        self.blocked.memory_bytes()
    }
}

fn digest_rewrite(rewrite: &DnsRewrite) -> Option<RewriteRule> {
    let host = rewrite.host.trim().to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return None;
    }
    match host.strip_prefix("*.") {
        Some(apex) if !apex.is_empty() => Some(RewriteRule {
            name: apex.to_string(),
            subtree: true,
        }),
        Some(_) => None,
        None => Some(RewriteRule {
            name: host.to_string(),
            subtree: false,
        }),
    }
}

// ---------------------------------------------------------------------------
// The filter
// ---------------------------------------------------------------------------

struct Listening {
    addrs: Vec<SocketAddr>,
    /// One per listener task. Sending on each stops its task; dropping them
    /// would also work, but an explicit signal keeps the shutdown deterministic.
    shutdowns: Vec<watch::Sender<bool>>,
    tasks: Vec<JoinHandle<()>>,
}

struct Inner {
    upstream: RwLock<SocketAddr>,
    pin_upstream: bool,
    rules: Arc<RwLock<Arc<Rules>>>,
    client_rules: Arc<RwLock<Arc<HashMap<IpAddr, ClientRules>>>>,
    listening: Mutex<Option<Listening>>,
    telemetry: Arc<TelemetryState>,
}

/// Handle to the built-in filter. Cloneable and cheap; every clone shares the
/// same in-memory rules and listener set.
#[derive(Clone)]
pub struct DnsFilter {
    inner: Arc<Inner>,
}

impl Default for DnsFilter {
    fn default() -> Self {
        Self::new()
    }
}

impl DnsFilter {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                upstream: RwLock::new(SocketAddr::from((Ipv4Addr::LOCALHOST, UPSTREAM_PORT))),
                pin_upstream: false,
                rules: Arc::new(RwLock::new(Arc::new(Rules::empty()))),
                client_rules: Arc::new(RwLock::new(Arc::new(HashMap::new()))),
                listening: Mutex::new(None),
                telemetry: Arc::new(TelemetryState::new()),
            }),
        }
    }

    #[cfg(test)]
    pub fn with_upstream(upstream: SocketAddr) -> Self {
        Self {
            inner: Arc::new(Inner {
                upstream: RwLock::new(upstream),
                pin_upstream: true,
                rules: Arc::new(RwLock::new(Arc::new(Rules::empty()))),
                client_rules: Arc::new(RwLock::new(Arc::new(HashMap::new()))),
                listening: Mutex::new(None),
                telemetry: Arc::new(TelemetryState::new()),
            }),
        }
    }

    /// Replace per-client DNS rules atomically without reloading global blocklists.
    pub fn set_client_rules(&self, map: HashMap<IpAddr, ClientRules>) {
        let mut guard = self
            .inner
            .client_rules
            .write()
            .expect("dns filter client rules lock");
        *guard = Arc::new(map);
    }

    fn upstream_addr(&self) -> SocketAddr {
        *self
            .inner
            .upstream
            .read()
            .expect("dns filter upstream lock")
    }

    /// Swap in a fresh snapshot. Returning the old `Arc` lets the caller hold
    /// it until the last in-flight query finishes, then drop it off the hot path.
    pub fn install(&self, rules: Rules) {
        let mut guard = self.inner.rules.write().expect("dns filter rules lock");
        *guard = Arc::new(rules);
    }

    /// Load the packed list for `config_path` plus the allowlist and rewrites
    /// from `dns`, then install it. Never fails: a missing file is `Rules::empty`.
    pub fn reload(&self, config_path: &Path, dns: &DnsConfig) {
        if !self.inner.pin_upstream && dns.internal_port != 0 && dns.internal_port != DNS_PORT {
            *self
                .inner
                .upstream
                .write()
                .expect("dns filter upstream lock") =
                SocketAddr::from((Ipv4Addr::LOCALHOST, dns.internal_port));
        }
        let blocked = blocklists::load_filter_set(config_path).unwrap_or_default();
        self.install(Rules::new(dns, blocked));
    }

    /// Live lookup for the UI/MCP. `None` means the filter is not serving, so
    /// the caller should fall back to the compiled file on disk.
    pub fn is_blocked(&self, qname: &str) -> Option<bool> {
        self.bound_addrs()?;
        let rules = Arc::clone(&self.inner.rules.read().expect("dns filter rules lock"));
        Some(matches!(rules.decide(qname), Decision::NxDomain))
    }

    /// Live exact membership check against the in-memory rule set, avoiding
    /// re-reading `dns-filter.bin` off disk on every UI lookup.
    pub fn contains_exact(&self, qname: &str) -> Option<bool> {
        self.bound_addrs()?;
        let rules = Arc::clone(&self.inner.rules.read().expect("dns filter rules lock"));
        Some(rules.blocked.contains(qname))
    }

    /// Return real-time 60s DNS query & block analytics for the System dashboard.
    pub fn analytics_snapshot(&self) -> DnsAnalyticsSnapshot {
        let rules_count = self
            .inner
            .rules
            .read()
            .expect("dns filter rules lock")
            .blocked
            .len();
        self.inner
            .telemetry
            .analytics(self.is_listening(), rules_count)
    }

    /// Bytes held by the installed rule snapshot, for the blocklist panel.
    pub fn rules_bytes(&self) -> usize {
        self.inner
            .rules
            .read()
            .expect("dns filter rules lock")
            .blocked_bytes()
    }

    /// A one-line snapshot summary for the apply report.
    pub fn summary(&self) -> String {
        let rules = Arc::clone(&self.inner.rules.read().expect("dns filter rules lock"));
        format!("{} ({} KiB)", rules.summary(), rules.blocked_bytes() / 1024)
    }

    fn bound_addrs(&self) -> Option<Vec<SocketAddr>> {
        self.inner
            .listening
            .lock()
            .expect("dns filter listener lock")
            .as_ref()
            .map(|listening| listening.addrs.clone())
    }

    /// Bind `:port` on every address unless the listener set already matches.
    /// Bound addresses are returned so tests can use port 0.
    pub async fn ensure_listening(&self, addrs: &[SocketAddr]) -> Result<Vec<SocketAddr>, String> {
        let existing = self.bound_addrs();
        // A port-0 request resolves to a concrete port on first bind; a later
        // call with the resolved addresses is the same set, so compare by
        // address *and* port, not by spelling.
        if let Some(bound) = &existing
            && bound.len() == addrs.len()
            && bound
                .iter()
                .zip(addrs)
                .all(|(have, want)| have.port() == want.port() && have.ip() == want.ip())
        {
            return Ok(existing.unwrap_or_default());
        }

        let mut bound = Vec::with_capacity(addrs.len());
        let mut tasks = Vec::new();
        let mut shutdowns = Vec::with_capacity(addrs.len() * 2);

        // Bind every socket first: a port clash must fail before we retire the
        // old listener, and half-bound is worse than not bound.
        let mut udp = Vec::with_capacity(addrs.len());
        let mut tcp = Vec::with_capacity(addrs.len());
        for addr in addrs {
            let udp_socket = UdpSocket::bind(addr)
                .await
                .map_err(|err| format!("cannot bind udp {}: {err}", addr))?;
            let actual = udp_socket
                .local_addr()
                .map_err(|err| format!("cannot read udp {} address: {err}", addr))?;
            // Port 0 lets the kernel pick; TCP must then use the port UDP got,
            // or the two halves of the same "address" would be different ports.
            let tcp_target = SocketAddr::new(actual.ip(), actual.port());
            let tcp_listener = TcpListener::bind(tcp_target)
                .await
                .map_err(|err| format!("cannot bind tcp {}: {err}", tcp_target))?;
            bound.push(actual);
            udp.push((actual, udp_socket));
            tcp.push((actual, tcp_listener));
        }

        // Every socket is safely bound; only now retire the previous listener.
        self.stop();

        let upstream = self.upstream_addr();
        for (addr, socket) in udp {
            let (shutdown, receiver) = watch::channel(false);
            shutdowns.push(shutdown);
            tasks.push(tokio::spawn(serve_udp(
                socket,
                self.inner.rules.clone(),
                self.inner.client_rules.clone(),
                Arc::clone(&self.inner.telemetry),
                upstream,
                receiver,
                addr,
            )));
        }
        for (addr, listener) in tcp {
            let (shutdown, receiver) = watch::channel(false);
            shutdowns.push(shutdown);
            tasks.push(tokio::spawn(serve_tcp(
                listener,
                self.inner.rules.clone(),
                self.inner.client_rules.clone(),
                Arc::clone(&self.inner.telemetry),
                upstream,
                receiver,
                addr,
            )));
        }

        let mut guard = self
            .inner
            .listening
            .lock()
            .expect("dns filter listener lock");
        *guard = Some(Listening {
            addrs: bound.clone(),
            shutdowns,
            tasks,
        });
        tracing::info!(addrs = ?bound, "built-in DNS filter listening");
        Ok(bound)
    }

    /// Stop every listener. In-flight queries finish or die on their timeout.
    pub fn stop(&self) {
        let taken = self
            .inner
            .listening
            .lock()
            .expect("dns filter listener lock")
            .take();
        if let Some(listening) = taken {
            for shutdown in &listening.shutdowns {
                let _ = shutdown.send(true);
            }
            for task in listening.tasks {
                task.abort();
            }
            tracing::info!("built-in DNS filter stopped");
        }
    }

    pub fn is_listening(&self) -> bool {
        self.bound_addrs().is_some()
    }

    /// Pause ad blocking for `seconds` (`0` resumes immediately).
    pub fn pause_for(&self, seconds: u64) -> u64 {
        let until = if seconds == 0 {
            0
        } else {
            now_unix_secs().saturating_add(seconds)
        };
        self.inner
            .telemetry
            .pause_until
            .store(until, Ordering::Relaxed);
        until
    }

    pub fn paused_until(&self) -> u64 {
        let until = self.inner.telemetry.pause_until.load(Ordering::Relaxed);
        if until > now_unix_secs() { until } else { 0 }
    }

    /// Return recent DNS queries (newest first) and cumulative counters.
    pub fn query_snapshot(&self, limit: usize) -> DnsQuerySnapshot {
        let until = self.paused_until();
        let guard = self
            .inner
            .telemetry
            .log
            .lock()
            .expect("dns filter query log lock");
        let entries = guard
            .iter()
            .rev()
            .take(limit.clamp(1, MAX_QUERY_LOG))
            .cloned()
            .collect();
        DnsQuerySnapshot {
            total_queries: self.inner.telemetry.total_queries.load(Ordering::Relaxed),
            blocked_queries: self.inner.telemetry.blocked_queries.load(Ordering::Relaxed),
            paused: until > 0,
            paused_until: until,
            entries,
        }
    }
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

async fn serve_udp(
    socket: UdpSocket,
    rules: Arc<RwLock<Arc<Rules>>>,
    client_rules: Arc<RwLock<Arc<HashMap<IpAddr, ClientRules>>>>,
    telemetry: Arc<TelemetryState>,
    upstream: SocketAddr,
    mut shutdown: watch::Receiver<bool>,
    local: SocketAddr,
) {
    let socket = Arc::new(socket);
    let inflight = Arc::new(Semaphore::new(MAX_INFLIGHT));
    loop {
        let permit = tokio::select! {
            _ = shutdown.changed() => break,
            permit = Arc::clone(&inflight).acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => break,
            },
        };
        let mut buffer = [0u8; UDP_BUFFER];
        let received = tokio::select! {
            _ = shutdown.changed() => break,
            received = socket.recv_from(&mut buffer) => received,
        };
        let (length, peer) = match received {
            Ok(pair) => pair,
            Err(err) => {
                tracing::debug!(%local, %err, "dns filter udp receive failed");
                continue;
            }
        };
        let query = buffer[..length].to_vec();
        let rules = Arc::clone(&rules);
        let client_rules = Arc::clone(&client_rules);
        let telemetry = Arc::clone(&telemetry);
        let socket = Arc::clone(&socket);
        tokio::spawn(async move {
            let _permit = permit;
            if let Some(answer) = answer(
                &rules,
                &client_rules,
                Some(&telemetry),
                peer.ip(),
                upstream,
                &query,
                false,
            )
            .await
                && let Err(err) = socket.send_to(&answer, peer).await
            {
                tracing::debug!(%err, "dns filter udp send failed");
            }
        });
    }
}

async fn serve_tcp(
    listener: TcpListener,
    rules: Arc<RwLock<Arc<Rules>>>,
    client_rules: Arc<RwLock<Arc<HashMap<IpAddr, ClientRules>>>>,
    telemetry: Arc<TelemetryState>,
    upstream: SocketAddr,
    mut shutdown: watch::Receiver<bool>,
    local: SocketAddr,
) {
    let inflight = Arc::new(Semaphore::new(MAX_INFLIGHT));
    loop {
        let permit = tokio::select! {
            _ = shutdown.changed() => break,
            permit = Arc::clone(&inflight).acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => break,
            },
        };
        let accepted = tokio::select! {
            _ = shutdown.changed() => break,
            accepted = listener.accept() => accepted,
        };
        let (stream, peer) = match accepted {
            Ok(pair) => pair,
            Err(err) => {
                tracing::debug!(%local, %err, "dns filter tcp accept failed");
                continue;
            }
        };
        let rules = Arc::clone(&rules);
        let client_rules = Arc::clone(&client_rules);
        let telemetry = Arc::clone(&telemetry);
        tokio::spawn(async move {
            let _permit = permit;
            if let Err(err) =
                handle_tcp(stream, rules, client_rules, telemetry, peer.ip(), upstream).await
            {
                tracing::debug!(%peer, %err, "dns filter tcp client ended with an error");
            }
        });
    }
}

async fn handle_tcp(
    mut stream: TcpStream,
    rules: Arc<RwLock<Arc<Rules>>>,
    client_rules: Arc<RwLock<Arc<HashMap<IpAddr, ClientRules>>>>,
    telemetry: Arc<TelemetryState>,
    client_ip: IpAddr,
    upstream: SocketAddr,
) -> std::io::Result<()> {
    loop {
        let mut length = [0u8; 2];
        match timeout(TCP_IDLE, stream.read_exact(&mut length)).await {
            Err(_) | Ok(Err(_)) => return Ok(()),
            Ok(Ok(_)) => {}
        }
        let length = u16::from_be_bytes(length) as usize;
        if length < 12 {
            return Ok(());
        }
        let mut query = vec![0u8; length];
        match timeout(TCP_IDLE, stream.read_exact(&mut query)).await {
            Ok(Ok(_)) => {}
            _ => return Ok(()),
        }

        let Some(answer) = answer(
            &rules,
            &client_rules,
            Some(&telemetry),
            client_ip,
            upstream,
            &query,
            true,
        )
        .await
        else {
            return Ok(());
        };
        if answer.len() > u16::MAX as usize {
            return Ok(());
        }
        let mut framed = Vec::with_capacity(answer.len() + 2);
        framed.extend_from_slice(&(answer.len() as u16).to_be_bytes());
        framed.extend_from_slice(&answer);
        match timeout(TCP_IDLE, stream.write_all(&framed)).await {
            Ok(Ok(_)) => {}
            _ => return Ok(()),
        }
    }
}

/// Decide and either answer locally or relay to Unbound. Returns `None` when no
/// response can be produced (an unparseable datagram, a dead upstream).
async fn answer(
    rules: &Arc<RwLock<Arc<Rules>>>,
    client_rules: &Arc<RwLock<Arc<HashMap<IpAddr, ClientRules>>>>,
    telemetry: Option<&Arc<TelemetryState>>,
    client_ip: IpAddr,
    upstream: SocketAddr,
    query: &[u8],
    tcp: bool,
) -> Option<Vec<u8>> {
    let started = Instant::now();
    let snapshot = Arc::clone(&rules.read().expect("dns filter rules lock"));
    let clients = Arc::clone(&client_rules.read().expect("dns filter client rules lock"));
    let parsed = question(query);
    if let Some((ref qname, qtype, _)) = parsed {
        let paused = telemetry.is_some_and(|t| t.is_paused(now_unix_secs()));
        let (decision, action_override) =
            snapshot.decide_for_client(clients.get(&client_ip), qname, paused);
        if matches!(decision, Decision::NxDomain) {
            tracing::trace!(%qname, "dns filter sinkholed a query");
            let resp = nxdomain_response(query);
            if let Some(t) = telemetry {
                t.record(DnsQueryEntry {
                    ts_ms: now_unix_ms(),
                    client_ip: client_ip.to_string(),
                    qname: qname.clone(),
                    qtype: format_qtype(qtype),
                    action: action_override.unwrap_or("blocked"),
                    latency_us: started.elapsed().as_micros() as u64,
                });
            }
            return resp;
        }
        let forwarded = if tcp {
            forward_tcp(upstream, query).await
        } else {
            forward_udp(upstream, query).await
        };
        let action = if let Some(ov) = action_override {
            ov
        } else if snapshot.matches_rewrite(qname) {
            "rewritten"
        } else {
            "allowed"
        };
        if let Some(t) = telemetry {
            t.record(DnsQueryEntry {
                ts_ms: now_unix_ms(),
                client_ip: client_ip.to_string(),
                qname: qname.clone(),
                qtype: format_qtype(qtype),
                action,
                latency_us: started.elapsed().as_micros() as u64,
            });
        }
        return forwarded.or_else(|| servfail_response(query));
    }

    let forwarded = if tcp {
        forward_tcp(upstream, query).await
    } else {
        forward_udp(upstream, query).await
    };
    forwarded.or_else(|| servfail_response(query))
}

async fn forward_udp(upstream: SocketAddr, query: &[u8]) -> Option<Vec<u8>> {
    let bind = if upstream.is_ipv4() {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::from(([0u16; 8], 0))
    };
    let socket = UdpSocket::bind(bind).await.ok()?;
    socket.connect(upstream).await.ok()?;
    socket.send(query).await.ok()?;
    let mut buffer = vec![0u8; UDP_BUFFER];
    let received = timeout(UPSTREAM_TIMEOUT, socket.recv(&mut buffer)).await;
    let length = match received {
        Ok(Ok(length)) => length,
        _ => return None,
    };
    buffer.truncate(length);
    Some(buffer)
}

async fn forward_tcp(upstream: SocketAddr, query: &[u8]) -> Option<Vec<u8>> {
    let exchange = async {
        let mut stream = TcpStream::connect(upstream).await.ok()?;
        let mut framed = Vec::with_capacity(query.len() + 2);
        framed.extend_from_slice(&(query.len() as u16).to_be_bytes());
        framed.extend_from_slice(query);
        stream.write_all(&framed).await.ok()?;
        let mut length = [0u8; 2];
        stream.read_exact(&mut length).await.ok()?;
        let mut answer = vec![0u8; u16::from_be_bytes(length) as usize];
        stream.read_exact(&mut answer).await.ok()?;
        Some(answer)
    };
    timeout(UPSTREAM_TIMEOUT, exchange).await.ok().flatten()
}

// ---------------------------------------------------------------------------
// Compiled file (shared with blocklists)
// ---------------------------------------------------------------------------

/// Magic and version of the packed on-disk list.
pub const FILE_MAGIC: &[u8; 4] = b"SSDF";
pub const FILE_VERSION: u8 = 1;

/// Write a [`DomainSet`] to `path` in the packed binary format. Layout, all
/// little-endian: magic, version, count `u32`, then `count + 1` `u32` offsets,
/// then the arena bytes.
pub fn write_packed(path: &Path, set: &DomainSet) -> std::io::Result<()> {
    crate::networking::store::write_atomic_with(path, None, |writer| {
        writer.write_all(FILE_MAGIC)?;
        writer.write_all(&[FILE_VERSION])?;
        writer.write_all(&(set.len() as u32).to_le_bytes())?;
        for offset in set.offsets() {
            writer.write_all(&offset.to_le_bytes())?;
        }
        writer.write_all(set.arena())?;
        Ok(())
    })
}

/// Read a [`DomainSet`] from the packed binary format. Any malformed input is
/// an error; the caller decides whether that means "empty rules".
pub fn read_packed(path: &Path) -> std::io::Result<DomainSet> {
    let mut reader = std::io::BufReader::with_capacity(64 * 1024, std::fs::File::open(path)?);
    let mut header = [0u8; 9];
    std::io::Read::read_exact(&mut reader, &mut header)?;
    if header[..4] != FILE_MAGIC[..] || header[4] != FILE_VERSION {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not a stack-stack DNS filter file",
        ));
    }
    let count = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as usize;
    // One domain needs at least one byte and every offset is 4 bytes; a count
    // beyond the file's own length is corrupt.
    let length = std::fs::metadata(path)?.len();
    if count > length as usize {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "DNS filter count exceeds file size",
        ));
    }
    let mut offsets = Vec::with_capacity(count + 1);
    let mut raw = [0u8; 4];
    for _ in 0..=count {
        std::io::Read::read_exact(&mut reader, &mut raw)?;
        offsets.push(u32::from_le_bytes(raw));
    }
    let mut arena = Vec::new();
    std::io::Read::read_to_end(&mut reader, &mut arena)?;
    DomainSet::from_parts(arena, offsets).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "DNS filter offsets are inconsistent",
        )
    })
}

/// The compiled list as a [`DomainSet`], for the filter.
pub fn load_packed(path: &Path) -> Option<DomainSet> {
    read_packed(path).ok()
}

/// Fallback loader: parse an old-style Unbound include (`local-zone: "x." ...`)
/// so a deployment that upgrades without recompiling still gets a filter.
pub fn parse_unbound_include(path: &Path) -> Option<DomainSet> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut domains = BTreeSet::new();
    for line in text.lines() {
        let Some(rest) = line.trim().strip_prefix("local-zone:") else {
            continue;
        };
        let Some(rest) = rest.trim().strip_prefix('"') else {
            continue;
        };
        let Some((domain, _)) = rest.split_once('"') else {
            continue;
        };
        if let Some(domain) = normalize_name(domain) {
            domains.insert(domain);
        }
    }
    Some(DomainSet::build(domains.iter().map(String::as_str)))
}

/// Rewrite a legacy include into the packed file and drop the old text, so the
/// next boot loads the compact form. Best effort; returns whether it migrated.
pub fn migrate_legacy_include(dir: &Path) -> bool {
    let legacy = dir.join("unbound-blocklist.conf");
    if !legacy.is_file() {
        return false;
    }
    let Some(set) = parse_unbound_include(&legacy) else {
        return false;
    };
    let target = dir.join("dns-filter.bin");
    if write_packed(&target, &set).is_err() {
        return false;
    }
    // Only remove the text once the packed file is safely in place.
    if std::fs::remove_file(&legacy).is_err() {
        return false;
    }
    tracing::info!(
        domains = set.len(),
        bytes = set.memory_bytes(),
        "migrated the legacy unbound include to the packed DNS filter file"
    );
    true
}

/// Parse an address list from the model's `dns.listen` for binding.
pub fn listen_addrs(dns: &DnsConfig) -> Vec<SocketAddr> {
    dns.listen
        .iter()
        .filter_map(|address| ipmath::parse_ipv4(address).ok())
        .map(|address| SocketAddr::from((address, DNS_PORT)))
        .collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
        let mut message = Vec::new();
        message.extend_from_slice(&id.to_be_bytes());
        message.extend_from_slice(&0x0100u16.to_be_bytes()); // RD
        message.extend_from_slice(&1u16.to_be_bytes());
        message.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        for label in name.split('.').filter(|label| !label.is_empty()) {
            message.push(label.len() as u8);
            message.extend_from_slice(label.as_bytes());
        }
        message.push(0);
        message.extend_from_slice(&qtype.to_be_bytes());
        message.extend_from_slice(&1u16.to_be_bytes());
        message
    }

    /// A mock upstream answer with one A record.
    fn mock_answer(request: &[u8]) -> Vec<u8> {
        let (_, _, end) = question(request).expect("mock upstream question");
        let mut answer = Vec::with_capacity(end + 16);
        answer.extend_from_slice(&request[0..2]);
        let flags = u16::from_be_bytes([request[2], request[3]]);
        let flags = 0x8000 | (flags & 0x0100) | 0x0080; // QR | RD | RA
        answer.extend_from_slice(&flags.to_be_bytes());
        answer.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
        answer.extend_from_slice(&1u16.to_be_bytes()); // ANCOUNT
        answer.extend_from_slice(&[0, 0, 0, 0]); // NS, AR
        answer.extend_from_slice(&request[12..end]);
        answer.extend_from_slice(&[0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01]);
        answer.extend_from_slice(&60u32.to_be_bytes()); // TTL
        answer.extend_from_slice(&4u16.to_be_bytes()); // RDLENGTH
        answer.extend_from_slice(&[192, 0, 2, 1]); // 192.0.2.1
        answer
    }

    async fn mock_upstream_udp(queried: Arc<AtomicUsize>) -> (SocketAddr, JoinHandle<()>) {
        let socket = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("bind mock udp");
        let addr = socket.local_addr().expect("mock udp addr");
        let task = tokio::spawn(async move {
            let mut buffer = [0u8; UDP_BUFFER];
            loop {
                let Ok((length, peer)) = socket.recv_from(&mut buffer).await else {
                    break;
                };
                queried.fetch_add(1, Ordering::Relaxed);
                let answer = mock_answer(&buffer[..length]);
                let _ = socket.send_to(&answer, peer).await;
            }
        });
        (addr, task)
    }

    async fn mock_upstream_tcp() -> (SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("bind mock tcp");
        let addr = listener.local_addr().expect("mock tcp addr");
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut length = [0u8; 2];
                    if stream.read_exact(&mut length).await.is_err() {
                        return;
                    }
                    let mut request = vec![0u8; u16::from_be_bytes(length) as usize];
                    if stream.read_exact(&mut request).await.is_err() {
                        return;
                    }
                    let answer = mock_answer(&request);
                    let mut framed = Vec::with_capacity(answer.len() + 2);
                    framed.extend_from_slice(&(answer.len() as u16).to_be_bytes());
                    framed.extend_from_slice(&answer);
                    let _ = stream.write_all(&framed).await;
                });
            }
        });
        (addr, task)
    }

    fn rules(blocked: &[&str], allowed: &[&str], rewrites: &[(&str, &str)]) -> Rules {
        let dns = DnsConfig {
            allowlist: allowed.iter().map(|entry| (*entry).to_string()).collect(),
            rewrites: rewrites
                .iter()
                .map(|(host, address)| DnsRewrite {
                    host: (*host).to_string(),
                    address: (*address).to_string(),
                    comment: String::new(),
                })
                .collect(),
            ..DnsConfig::default()
        };
        Rules::new(&dns, DomainSet::build(blocked.iter().copied()))
    }

    #[test]
    fn wire_name_parsing_handles_compression_pointers() {
        // Header, then "example.com" at 12, then a pointer to it at 25.
        // Header with QDCOUNT=1; the name follows at offset 12.
        let mut message = [0u8; 12].to_vec();
        message[4..6].copy_from_slice(&1u16.to_be_bytes());
        message.extend_from_slice(&[7]);
        message.extend_from_slice(b"example");
        message.extend_from_slice(&[3]);
        message.extend_from_slice(b"com");
        message.push(0);
        let pointer_at = message.len();
        message.extend_from_slice(&[0xC0, 12]);
        // A real question carries QTYPE/QCLASS after the (possibly compressed)
        // name; the pointer occupies the name, so those go next.
        message.extend_from_slice(&[0x00, 0x01, 0x00, 0x01]);

        let (name, end) = read_name(&message, 12).expect("plain name");
        assert_eq!(name, "example.com");
        assert_eq!(end, pointer_at);

        let (name, end) = read_name(&message, pointer_at).expect("pointer name");
        assert_eq!(name, "example.com", "compression pointer must resolve");
        assert_eq!(end, pointer_at + 2, "a pointer consumes its own two bytes");

        // The first question of a message cannot itself be a pointer (there is
        // nothing earlier to point at), so `question()` is exercised on its own
        // plain encoding, which must stop exactly past QTYPE/QCLASS.
        let mut plain = [0u8; 12].to_vec();
        plain[4..6].copy_from_slice(&1u16.to_be_bytes());
        plain.extend_from_slice(&[7]);
        plain.extend_from_slice(b"example");
        plain.extend_from_slice(&[3]);
        plain.extend_from_slice(b"com");
        plain.push(0);
        plain.extend_from_slice(&[0x00, 0x01, 0x00, 0x01]);
        let (name, qtype, end) = question(&plain).expect("question");
        assert_eq!(name, "example.com");
        assert_eq!(qtype, 1, "QTYPE A");
        assert_eq!(end, plain.len());
    }

    #[test]
    fn wire_name_parsing_rejects_loops_and_garbage() {
        // A pointer to itself must not spin.
        let mut message = vec![0u8; 12];
        message.extend_from_slice(&[0xC0, 12]);
        assert!(read_name(&message, 12).is_none());
        // Reserved label type.
        assert!(read_name(&[0x45, 0, 0, 0], 0).is_none());
        // Truncated label.
        assert!(read_name(&[5, b'a'], 0).is_none());
        // Name longer than 255 bytes.
        let mut long = vec![63u8];
        long.extend(std::iter::repeat_n(b'a', 63));
        long.extend_from_slice(&[63u8]);
        long.extend(std::iter::repeat_n(b'b', 63));
        long.extend_from_slice(&[63u8]);
        long.extend(std::iter::repeat_n(b'c', 63));
        long.extend_from_slice(&[63u8]);
        long.extend(std::iter::repeat_n(b'd', 63));
        long.push(0);
        assert!(read_name(&long, 0).is_none());
    }

    #[test]
    fn nxdomain_bytes_preserve_id_question_and_flags() {
        let request = query(0xABCD, "ads.example.com", 1);
        let answer = nxdomain_response(&request).expect("nxdomain");
        assert_eq!(&answer[0..2], &[0xAB, 0xCD], "transaction ID is preserved");
        let flags = u16::from_be_bytes([answer[2], answer[3]]);
        assert_eq!(flags & 0x8000, 0x8000, "QR");
        assert_eq!(flags & 0x0100, 0x0100, "RD is echoed");
        assert_eq!(flags & 0x0080, 0x0080, "RA");
        assert_eq!(flags & 0x000F, 3, "RCODE is NXDOMAIN");
        let counts = &answer[4..12];
        assert_eq!(&counts[..2], &[0, 1], "one question echoed");
        assert_eq!(&counts[2..], &[0, 0, 0, 0, 0, 0], "no records");
        // The question section, including the original casing, is echoed.
        assert_eq!(&answer[12..answer.len()], &request[12..]);
        // And a per-question verdict is reachable straight from the wire form.
        assert_eq!(extract_qname(&request).as_deref(), Some("ads.example.com"));
    }

    #[test]
    fn packed_set_matches_names_and_parents() {
        let set = DomainSet::build(["ads.example.com", "tracker.example.net"]);
        assert!(set.contains("ads.example.com"));
        assert!(!set.contains("example.com"));
        assert!(set.contains_name_or_parent("ads.example.com"));
        assert!(set.contains_name_or_parent("sub.ads.example.com"));
        assert!(set.contains_name_or_parent("a.b.ads.example.com"));
        assert!(!set.contains_name_or_parent("notads.example.com"));
        assert!(!set.contains_name_or_parent("example.com"));
        assert_eq!(set.len(), 2);
        // Purely pathological names never make it in.
        let junk = DomainSet::build(["", "nodot", "1.2.3.4", "a..b", "-x.com"]);
        assert!(junk.is_empty());
    }

    #[test]
    fn memory_stays_close_to_the_arena_size() {
        // A representative mixed-length blocklist, not toy one-label names.
        let domains: Vec<String> = (0..100_000)
            .map(|index| format!("ad{:06}.tracker{:03}.example.com", index, index % 1000))
            .collect();
        let set = DomainSet::from_owned(domains);
        assert_eq!(set.len(), 100_000);
        // Layout is `domain bytes + 4-byte offset` per entry, so 27-char names
        // land at ~31 bytes and nothing is stored twice. Unbound's per-domain
        // zone cost is in the hundreds, which is the whole point of the change.
        let per_domain = set.memory_bytes() / set.len();
        assert!(
            per_domain < 40,
            "packed set should be a few dozen bytes per domain, got {per_domain}"
        );
        assert!(
            set.memory_bytes() < 3_600_000,
            "{} bytes",
            set.memory_bytes()
        );
    }

    #[test]
    fn decisions_follow_allowlist_and_rewrite_precedence() {
        let rules = rules(
            &["ads.example.com"],
            &["allowed.example.com"],
            &[
                ("router.example.com", "192.168.1.1"),
                ("*.home.arpa", "192.168.1.1"),
            ],
        );
        assert_eq!(rules.decide("ads.example.com"), Decision::NxDomain);
        assert_eq!(rules.decide("sub.ads.example.com"), Decision::NxDomain);
        assert_eq!(rules.decide("example.com"), Decision::Forward);
        // Allowlist wins even though the parent is blocked elsewhere.
        assert_eq!(rules.decide("allowed.example.com"), Decision::Forward);
        // Rewrites win over everything.
        assert_eq!(rules.decide("router.example.com"), Decision::Forward);
        assert_eq!(rules.decide("home.arpa"), Decision::Forward);
        assert_eq!(rules.decide("nas.home.arpa"), Decision::Forward);
    }

    #[test]
    fn packed_file_round_trips_and_never_panics_on_damage() {
        let dir = std::env::temp_dir().join(format!(
            "stack-stack-dns-filter-{}-roundtrip",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("dns-filter.bin");
        let set = DomainSet::build(["ads.example.com", "tracker.example.net"]);
        write_packed(&path, &set).expect("write");
        assert_eq!(read_packed(&path).expect("read"), set);

        // Truncated file: an error, never a panic.
        let bytes = std::fs::read(&path).expect("read bytes");
        std::fs::write(&path, &bytes[..bytes.len() - 2]).expect("truncate");
        assert!(read_packed(&path).is_err());
        // Wrong magic.
        std::fs::write(&path, b"NOPE and more bytes").expect("corrupt");
        assert!(read_packed(&path).is_err());
    }

    #[test]
    fn legacy_unbound_include_still_loads() {
        let dir = std::env::temp_dir().join(format!(
            "stack-stack-dns-filter-{}-legacy",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("unbound-blocklist.conf");
        std::fs::write(
            &path,
            "# generated\nlocal-zone: \"ads.example.com.\" always_nxdomain\n\
             local-zone: \"tracker.example.net.\" always_nxdomain\n",
        )
        .expect("write");
        let set = parse_unbound_include(&path).expect("legacy set");
        assert!(set.contains_name_or_parent("sub.ads.example.com"));
        assert!(set.contains("tracker.example.net"));

        // The one-time migration packs it and removes the text include, so the
        // next boot reads the compact form and Unbound never sees the list.
        assert!(migrate_legacy_include(&dir));
        assert!(!path.exists(), "legacy include is consumed");
        let packed = read_packed(&dir.join("dns-filter.bin")).expect("packed");
        assert!(packed.contains_name_or_parent("sub.ads.example.com"));
    }

    #[tokio::test]
    async fn end_to_end_packed_file_sinkholes_from_disk() {
        let queried = Arc::new(AtomicUsize::new(0));
        let (upstream, mock) = mock_upstream_udp(Arc::clone(&queried)).await;
        let dir =
            std::env::temp_dir().join(format!("stack-stack-dns-filter-{}-e2e", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let config_path = dir.join("network.json");
        // Exactly what `blocklists::update` writes, and nothing else: the
        // filter must serve the list with no in-process install step.
        write_packed(
            &dir.join("dns-filter.bin"),
            &DomainSet::build(["ads.example.com", "meter.example.net"]),
        )
        .expect("write list");

        let filter = DnsFilter::with_upstream(upstream);
        let dns = DnsConfig::default();
        filter.reload(&config_path, &dns);
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");
        let client = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("client");
        client.connect(bound[0]).await.expect("connect");

        let mut buffer = [0u8; UDP_BUFFER];
        for (id, name, rcode, answers) in [
            (0x0001u16, "banner.ads.example.com", 3u16, 0u16),
            (0x0002u16, "meter.example.net", 3u16, 0u16),
            (0x0003u16, "clean.example.org", 0u16, 1u16),
        ] {
            client.send(&query(id, name, 1)).await.expect("send");
            let length = timeout(Duration::from_secs(2), client.recv(&mut buffer))
                .await
                .expect("reply timed out")
                .expect("reply");
            let flags = u16::from_be_bytes([buffer[2], buffer[3]]);
            assert_eq!(flags & 0x000F, rcode, "{name}");
            assert_eq!(
                u16::from_be_bytes([buffer[6], buffer[7]]),
                answers,
                "{name}"
            );
            assert_eq!(&buffer[..2], &id.to_be_bytes(), "{name}");
            let _ = length;
        }
        filter.stop();
        mock.abort();
    }

    #[tokio::test]
    async fn a_rewrite_or_allowlist_entry_bypasses_the_sinkhole_end_to_end() {
        let queried = Arc::new(AtomicUsize::new(0));
        let (upstream, mock) = mock_upstream_udp(Arc::clone(&queried)).await;
        let filter = DnsFilter::with_upstream(upstream);
        filter.install(rules(
            &["example.com"],
            &["allowed.example.com"],
            &[
                ("*.home.arpa", "192.168.1.1"),
                ("router.example.com", "192.168.1.1"),
            ],
        ));
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");
        let client = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("client");
        client.connect(bound[0]).await.expect("connect");

        let mut buffer = [0u8; UDP_BUFFER];
        // Blocked: the parent covers the subdomain and the apex itself.
        for name in ["example.com", "deep.example.com"] {
            client.send(&query(0x00A0, name, 1)).await.expect("send");
            timeout(Duration::from_secs(2), client.recv(&mut buffer))
                .await
                .expect("blocked reply timed out")
                .expect("blocked reply");
            assert_eq!(
                u16::from_be_bytes([buffer[2], buffer[3]]) & 0x000F,
                3,
                "{name}"
            );
        }
        assert_eq!(queried.load(Ordering::Relaxed), 0);

        // Rewritten and allowlisted names are both forwarded to the upstream.
        for name in ["nas.home.arpa", "router.example.com", "allowed.example.com"] {
            client.send(&query(0x00B0, name, 1)).await.expect("send");
            timeout(Duration::from_secs(2), client.recv(&mut buffer))
                .await
                .expect("forwarded reply timed out")
                .expect("forwarded reply");
            let flags = u16::from_be_bytes([buffer[2], buffer[3]]);
            assert_eq!(flags & 0x000F, 0, "{name} must resolve, not sinkhole");
            assert_eq!(u16::from_be_bytes([buffer[6], buffer[7]]), 1, "{name}");
        }
        assert_eq!(queried.load(Ordering::Relaxed), 3);
        filter.stop();
        mock.abort();
    }

    #[tokio::test]
    async fn udp_proxy_answers_blocked_names_and_forwards_the_rest() {
        let queried = Arc::new(AtomicUsize::new(0));
        let (upstream, mock) = mock_upstream_udp(Arc::clone(&queried)).await;
        let filter = DnsFilter::with_upstream(upstream);
        filter.install(rules(&["ads.example.com"], &[], &[]));
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");
        let front = bound[0];

        let client = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("client");
        client.connect(front).await.expect("connect");

        // A blocked subdomain: NXDOMAIN, and the upstream never sees it.
        client
            .send(&query(0x1111, "sub.ads.example.com", 1))
            .await
            .expect("send blocked");
        let mut buffer = [0u8; UDP_BUFFER];
        timeout(Duration::from_secs(2), client.recv(&mut buffer))
            .await
            .expect("blocked reply timed out")
            .expect("blocked reply");
        let flags = u16::from_be_bytes([buffer[2], buffer[3]]);
        assert_eq!(flags & 0x000F, 3, "NXDOMAIN");
        assert_eq!(&buffer[0..2], &[0x11, 0x11]);
        assert_eq!(queried.load(Ordering::Relaxed), 0);

        // An ordinary name is proxied and the upstream's answer comes back.
        client
            .send(&query(0x2222, "clean.example.org", 1))
            .await
            .expect("send clean");
        let length = timeout(Duration::from_secs(2), client.recv(&mut buffer))
            .await
            .expect("clean reply timed out")
            .expect("clean reply");
        let answer = &buffer[..length];
        assert_eq!(&answer[0..2], &[0x22, 0x22]);
        let ancount = u16::from_be_bytes([answer[6], answer[7]]);
        assert_eq!(ancount, 1, "the upstream answer is relayed intact");
        assert_eq!(queried.load(Ordering::Relaxed), 1);

        filter.stop();
        mock.abort();
    }

    #[tokio::test]
    async fn udp_proxy_dead_upstream_answers_servfail() {
        // Bind and immediately drop a socket to get a port with nothing on it.
        let dead = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("dead socket")
            .local_addr()
            .expect("dead addr");
        let filter = DnsFilter::with_upstream(dead);
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");
        let client = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("client");
        client
            .send_to(&query(0x3333, "clean.example.org", 1), bound[0])
            .await
            .expect("send");
        let mut buffer = [0u8; UDP_BUFFER];
        let length = timeout(Duration::from_secs(8), client.recv(&mut buffer))
            .await
            .expect("servfail timed out")
            .expect("servfail reply");
        let flags = u16::from_be_bytes([buffer[2], buffer[3]]);
        assert_eq!(flags & 0x000F, 2, "SERVFAIL");
        assert_eq!(&buffer[..2], &[0x33, 0x33]);
        assert!(length >= 12);
        filter.stop();
    }

    #[tokio::test]
    async fn tcp_proxy_answers_blocked_names_and_forwards_the_rest() {
        let (upstream, mock) = mock_upstream_tcp().await;
        let filter = DnsFilter::with_upstream(upstream);
        filter.install(rules(&["ads.example.com"], &[], &[]));
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");

        let mut stream = TcpStream::connect(bound[0]).await.expect("connect");

        for (id, name, expected_rcode, expected_answers) in [
            (0x4444u16, "sub.ads.example.com", 3u16, 0u16),
            (0x5555u16, "clean.example.org", 0u16, 1u16),
        ] {
            let request = query(id, name, 1);
            let mut framed = Vec::with_capacity(request.len() + 2);
            framed.extend_from_slice(&(request.len() as u16).to_be_bytes());
            framed.extend_from_slice(&request);
            stream.write_all(&framed).await.expect("write");
            let mut length = [0u8; 2];
            stream.read_exact(&mut length).await.expect("read length");
            let mut answer = vec![0u8; u16::from_be_bytes(length) as usize];
            stream.read_exact(&mut answer).await.expect("read answer");
            assert_eq!(u16::from_be_bytes([answer[0], answer[1]]), id);
            let flags = u16::from_be_bytes([answer[2], answer[3]]);
            assert_eq!(flags & 0x000F, expected_rcode, "{name}");
            assert_eq!(u16::from_be_bytes([answer[6], answer[7]]), expected_answers);
        }

        drop(stream);
        filter.stop();
        mock.abort();
    }

    #[tokio::test]
    async fn listeners_restart_cleanly_on_a_rule_refresh() {
        let (upstream, mock) = mock_upstream_udp(Arc::new(AtomicUsize::new(0))).await;
        let filter = DnsFilter::with_upstream(upstream);
        let addrs = [SocketAddr::from((Ipv4Addr::LOCALHOST, 0))];
        let first = filter.ensure_listening(&addrs).await.expect("first listen");
        filter.install(rules(&["ads.example.com"], &[], &[]));
        // Same *concrete* addresses (port 0 resolved): no rebind, still listening.
        let second = filter
            .ensure_listening(&first)
            .await
            .expect("second listen");
        assert_eq!(first, second);
        assert!(filter.is_listening());
        assert_eq!(filter.is_blocked("ads.example.com"), Some(true));
        filter.stop();
        assert!(!filter.is_listening());
        assert_eq!(filter.is_blocked("ads.example.com"), None);
        mock.abort();
    }

    #[tokio::test]
    async fn query_log_records_queries_and_pause_bypasses_sinkhole() {
        let (upstream, mock) = mock_upstream_udp(Arc::new(AtomicUsize::new(0))).await;
        let filter = DnsFilter::with_upstream(upstream);
        filter.install(rules(&["ads.example.com"], &[], &[]));
        let bound = filter
            .ensure_listening(&[SocketAddr::from((Ipv4Addr::LOCALHOST, 0))])
            .await
            .expect("listen");

        let client = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("client");

        // 1. Blocked while active
        client
            .send_to(&query(0x6001, "tracker.ads.example.com", 1), bound[0])
            .await
            .expect("send1");
        let mut buf = [0u8; UDP_BUFFER];
        let n1 = client.recv(&mut buf).await.expect("recv1");
        assert_eq!(u16::from_be_bytes([buf[2], buf[3]]) & 0x0F, 3);
        assert!(n1 >= 12);

        // 2. Paused -> forwarded
        filter.pause_for(60);
        client
            .send_to(&query(0x6002, "tracker.ads.example.com", 1), bound[0])
            .await
            .expect("send2");
        let n2 = client.recv(&mut buf).await.expect("recv2");
        assert_eq!(u16::from_be_bytes([buf[2], buf[3]]) & 0x0F, 0);
        assert!(n2 >= 12);

        let snap = filter.query_snapshot(10);
        assert!(snap.paused);
        assert_eq!(snap.total_queries, 2);
        assert_eq!(snap.blocked_queries, 1);
        assert_eq!(snap.entries[0].action, "paused");
        assert_eq!(snap.entries[1].action, "blocked");

        filter.pause_for(0);
        assert!(!filter.query_snapshot(10).paused);
        filter.stop();
        mock.abort();
    }

    #[test]
    fn per_client_rules_enforce_presets_bypass_and_allow_precedence() {
        let global = rules(&["ads.example.com"], &[], &[]);
        let bypass = ClientRules::from_policy(&DevicePolicy {
            mac: "aa:bb:cc:dd:ee:01".to_string(),
            adblock_mode: ClientAdblockMode::Bypass,
            ..Default::default()
        });
        assert_eq!(
            global.decide_for_client(Some(&bypass), "ads.example.com", false),
            (Decision::Forward, None)
        );

        let restricted = ClientRules::from_policy(&DevicePolicy {
            mac: "aa:bb:cc:dd:ee:02".to_string(),
            adblock_mode: ClientAdblockMode::Strict,
            blocked_services: vec!["youtube".to_string()],
            custom_allowed_domains: vec!["music.youtube.com".to_string()],
            ..Default::default()
        });
        assert_eq!(
            global.decide_for_client(Some(&restricted), "www.youtube.com", false),
            (Decision::NxDomain, Some("client_blocked"))
        );
        // Custom per-device allow overrides the preset block.
        assert_eq!(
            global.decide_for_client(Some(&restricted), "music.youtube.com", false),
            (Decision::Forward, None)
        );
        // Strict mode blocks telemetry even when not in the global blocklist.
        assert_eq!(
            global.decide_for_client(Some(&restricted), "doubleclick.net", false),
            (Decision::NxDomain, Some("client_blocked"))
        );
    }

    #[test]
    fn analytics_snapshot_rolls_60s_buckets_and_top_blocked() {
        let filter = DnsFilter::new();
        filter.install(rules(&["ads.example.com", "tracker.test"], &[], &[]));
        let now_ms = now_unix_ms();
        filter.inner.telemetry.record(DnsQueryEntry {
            ts_ms: now_ms,
            client_ip: "10.0.0.10".to_string(),
            qname: "ads.example.com".to_string(),
            qtype: "A".to_string(),
            action: "blocked",
            latency_us: 12,
        });
        filter.inner.telemetry.record(DnsQueryEntry {
            ts_ms: now_ms,
            client_ip: "10.0.0.10".to_string(),
            qname: "ads.example.com".to_string(),
            qtype: "A".to_string(),
            action: "blocked",
            latency_us: 10,
        });
        filter.inner.telemetry.record(DnsQueryEntry {
            ts_ms: now_ms,
            client_ip: "10.0.0.10".to_string(),
            qname: "example.org".to_string(),
            qtype: "A".to_string(),
            action: "passed",
            latency_us: 200,
        });

        let snap = filter.analytics_snapshot();
        assert_eq!(snap.rules_count, 2);
        assert_eq!(snap.total_queries, 3);
        assert_eq!(snap.blocked_queries, 2);
        assert_eq!(snap.queries_per_min, 3);
        assert_eq!(snap.series_60s.len(), 60);
        assert_eq!(snap.top_blocked[0].name, "ads.example.com");
        assert_eq!(snap.top_blocked[0].count, 2);
    }
}
