//! The router: interfaces, firewall, DHCP, DNS, traffic shaping, tunnels and
//! certificates.
//!
//! Design rules for this whole module:
//!
//! * **Nothing is applied that has not been validated.** `model::validate` runs
//!   before a config is persisted or rendered.
//! * **Generators are pure.** `nftables`, `dnsmasq`, `unbound`, `cloudflared`
//!   and `sqm` turn a [`model::NetworkConfig`] into text or argv, with no I/O,
//!   so they are unit-testable on any host.
//! * **Applying is reversible where it matters.** [`apply::ApplyManager`] holds
//!   a firewall change open for confirmation and restores the previous ruleset
//!   if the operator never confirms.
//! * **Everything degrades.** On a host without `nft`, `ip`, `iw`, `openssl` or
//!   `systemctl`, probes report `unavailable` and the UI still loads.

pub mod apply;
pub mod blocklists;
pub mod certs;
pub mod clients;
pub mod cloudflared;
pub mod conntrack;
pub mod dns_filter;
pub mod dnsmasq;
pub mod hostapd;
pub mod interfaces;
pub mod ipmath;
pub mod model;
pub mod nftables;
pub mod runner;
pub mod sqm;
pub mod status;
pub mod store;
pub mod unbound;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::networking::apply::{ApplyManager, ApplyPaths, CONFIRM_WINDOW_S};
use crate::networking::clients::ConnectedClient;
use crate::networking::conntrack::ClientTrafficTracker;
use crate::networking::dns_filter::DnsFilter;
use crate::networking::interfaces::InterfaceInfo;
use crate::networking::model::NetworkConfig;
use crate::networking::runner::{Runner, SystemRunner};
use crate::networking::status::NetworkStatus;
use crate::notify::Notifier;

/// Every generated file the UI can show side by side.
#[derive(Debug, Clone, Serialize)]
pub struct PreviewBundle {
    pub nftables: String,
    pub dnsmasq: String,
    pub unbound: String,
    pub cloudflared: String,
    pub sqm: String,
}

/// Render every subsystem's configuration without touching the system.
pub fn preview(config: &NetworkConfig) -> PreviewBundle {
    PreviewBundle {
        nftables: nftables::render(config),
        dnsmasq: dnsmasq::render(config),
        unbound: unbound::render(config),
        cloudflared: cloudflared::render(config),
        sqm: sqm::script(config),
    }
}

type ClientsCache = (Instant, Vec<ConnectedClient>);
type ProbeCache = (Instant, Vec<InterfaceInfo>, NetworkStatus);

/// Shared runtime handles for the network API.
#[derive(Clone)]
pub struct NetworkContext {
    /// Where the configuration document lives.
    pub config_path: PathBuf,
    /// Owns the firewall confirmation window.
    pub apply: ApplyManager,
    /// Command executor for probes, apply and certificate work.
    pub runner: Arc<dyn Runner>,
    /// The built-in DNS sinkhole (`:53` while active) and its reloadable rules.
    pub dns_filter: DnsFilter,
    /// In-memory per-client conntrack traffic delta tracker.
    pub traffic_tracker: ClientTrafficTracker,
    /// Short-TTL cache of discovered LAN/Wi-Fi clients to coalesce adjacent UI/DNS calls.
    pub clients_cache: Arc<Mutex<Option<ClientsCache>>>,
    /// Short-TTL cache of OS interface/daemon probes to coalesce rapid tab switches.
    pub probe_cache: Arc<Mutex<Option<ProbeCache>>>,
}

impl NetworkContext {
    pub fn invalidate_caches(&self) {
        if let Ok(mut c) = self.clients_cache.lock() {
            *c = None;
        }
        if let Ok(mut p) = self.probe_cache.lock() {
            *p = None;
        }
    }

    /// Cached client discovery (2 s TTL), keeping live traffic sampling fresh per request.
    pub fn discover_clients_cached(&self, config: &NetworkConfig) -> Vec<ConnectedClient> {
        const TTL: Duration = Duration::from_secs(2);
        if let Ok(guard) = self.clients_cache.lock()
            && let Some((ts, cached)) = guard.as_ref()
            && ts.elapsed() < TTL
        {
            return cached.clone();
        }
        let fresh = clients::discover(config, self.runner.as_ref());
        if let Ok(mut guard) = self.clients_cache.lock() {
            *guard = Some((Instant::now(), fresh.clone()));
        }
        fresh
    }

    /// Cached OS interface & daemon probe (2 s TTL).
    pub fn probe_cached(&self, config: &NetworkConfig) -> (Vec<InterfaceInfo>, NetworkStatus) {
        const TTL: Duration = Duration::from_secs(2);
        if let Ok(guard) = self.probe_cache.lock()
            && let Some((ts, ifaces, status)) = guard.as_ref()
            && ts.elapsed() < TTL
        {
            return (ifaces.clone(), status.clone());
        }
        let ifaces = interfaces::discover(self.runner.as_ref());
        let status = status::probe(config, self.runner.as_ref());
        if let Ok(mut guard) = self.probe_cache.lock() {
            *guard = Some((Instant::now(), ifaces.clone(), status.clone()));
        }
        (ifaces, status)
    }

    /// `notifier` is threaded into the firewall safe-mode window so an automatic
    /// rollback reaches the operator; it is `None` in bare unit tests.
    pub fn new(config_path: PathBuf, notifier: Option<Arc<dyn Notifier>>) -> Self {
        let runner: Arc<dyn Runner> = Arc::new(SystemRunner::default());
        let dns_filter = DnsFilter::new();
        let mut apply = ApplyManager::new(
            ApplyPaths::default(),
            Arc::clone(&runner),
            Duration::from_secs(CONFIRM_WINDOW_S),
            dns_filter.clone(),
            config_path.clone(),
        );
        if let Some(notifier) = notifier {
            apply = apply.with_notifier(notifier);
        }
        Self {
            config_path,
            apply,
            runner,
            dns_filter,
            traffic_tracker: ClientTrafficTracker::default(),
            clients_cache: Arc::new(Mutex::new(None)),
            probe_cache: Arc::new(Mutex::new(None)),
        }
    }
}
