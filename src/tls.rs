//! TLS front door and host dispatch.
//!
//! Two listeners sit next to the plain `:8553` admin port:
//!
//! * `:443` terminates TLS with a rustls acceptor whose certificate is chosen by
//!   SNI from an in-memory map ([`CertResolver`], refreshed whenever a route or
//!   certificate changes). After the handshake the request head decides where it
//!   goes: the admin hostname is served the embedded SPA and `/api/*` (through
//!   the same login-gated router as `:8553`), every other hostname is raw-proxied
//!   to its upstream.
//! * `:80` only ever redirects to `https://`.
//!
//! Reading the head before dispatching (rather than trusting SNI alone) is what
//! lets a bare-IP request still reach the admin UI while a proxied hostname gets
//! its bytes pumped verbatim. The head is replayed into hyper for the admin
//! path, so nothing is lost.
//!
//! Everything that touches `openssl` goes through [`crate::ca`]; this module only
//! assembles rustls structures from PEM on disk.

use std::collections::HashMap;
use std::fmt;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpListener;

use crate::ca::CaContext;
use crate::error::ApiError;
use crate::proxy::forward;
use crate::proxy::{self, ProxyConfig, ProxyRoute, ProxyTls, Upstream};
use crate::state::AppState;

/// How long a client has to send its request head before we give up.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// Backoff after an accept error so a transient failure cannot spin the CPU.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(200);

/// The certificate map, consulted by rustls for every handshake.
#[derive(Clone, Default)]
pub struct CertResolver {
    by_name: Arc<RwLock<HashMap<String, Arc<CertifiedKey>>>>,
    fallback: Arc<RwLock<Option<Arc<CertifiedKey>>>>,
}

impl fmt::Debug for CertResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.by_name.read().map(|map| map.len()).unwrap_or(0);
        f.debug_struct("CertResolver")
            .field("names", &count)
            .finish()
    }
}

impl CertResolver {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace the map wholesale. Called after any route or certificate change.
    pub fn set(
        &self,
        by_name: HashMap<String, Arc<CertifiedKey>>,
        fallback: Option<Arc<CertifiedKey>>,
    ) {
        *self.by_name.write().expect("cert lock") = by_name;
        *self.fallback.write().expect("cert lock") = fallback;
    }

    pub fn len(&self) -> usize {
        self.by_name.read().map(|map| map.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lookup(&self, name: &str) -> Option<Arc<CertifiedKey>> {
        self.by_name
            .read()
            .expect("cert lock")
            .get(&name.to_ascii_lowercase())
            .cloned()
    }
}

impl ResolvesServerCert for CertResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        if let Some(name) = hello.server_name()
            && let Some(cert) = self.lookup(name)
        {
            return Some(cert);
        }
        self.fallback.read().expect("cert lock").clone()
    }
}

/// In-memory per-route reverse proxy counters. Zero disk writes.
#[derive(Default)]
pub struct ProxyMetrics {
    routes: RwLock<HashMap<String, Arc<RouteCounters>>>,
}

#[derive(Default)]
struct RouteCounters {
    requests: AtomicU64,
    errors_502: AtomicU64,
    bytes_in: AtomicU64,
    bytes_out: AtomicU64,
    last_hit_unix: AtomicU64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RouteMetricsSnapshot {
    pub requests: u64,
    pub errors_502: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub last_hit_unix: Option<u64>,
}

/// Live upstream reachability and request metrics for one configured route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RouteHealth {
    pub hostname: String,
    /// `up`, `down`, or `disabled`.
    pub status: String,
    pub latency_ms: Option<u64>,
    pub resolved_addr: Option<String>,
    pub detail: Option<String>,
    pub requests: u64,
    pub errors_502: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub last_hit_unix: Option<u64>,
}

impl ProxyMetrics {
    pub fn new() -> Self {
        Self::default()
    }

    fn counters_for(&self, hostname: &str) -> Arc<RouteCounters> {
        let key = proxy::normalise_host(hostname);
        if let Some(existing) = self
            .routes
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(&key)
            .cloned()
        {
            return existing;
        }
        let mut guard = self.routes.write().unwrap_or_else(|p| p.into_inner());
        Arc::clone(
            guard
                .entry(key)
                .or_insert_with(|| Arc::new(RouteCounters::default())),
        )
    }

    pub fn record_hit(&self, hostname: &str) {
        let counters = self.counters_for(hostname);
        counters.requests.fetch_add(1, Ordering::Relaxed);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        counters.last_hit_unix.store(now, Ordering::Relaxed);
    }

    pub fn record_finish(&self, hostname: &str, outcome: forward::ForwardOutcome) {
        let counters = self.counters_for(hostname);
        if outcome.upstream_error {
            counters.errors_502.fetch_add(1, Ordering::Relaxed);
        }
        if outcome.bytes_in > 0 {
            counters
                .bytes_in
                .fetch_add(outcome.bytes_in, Ordering::Relaxed);
        }
        if outcome.bytes_out > 0 {
            counters
                .bytes_out
                .fetch_add(outcome.bytes_out, Ordering::Relaxed);
        }
    }

    pub fn snapshot(&self) -> HashMap<String, RouteMetricsSnapshot> {
        let guard = self.routes.read().unwrap_or_else(|p| p.into_inner());
        guard
            .iter()
            .map(|(host, counters)| {
                let last_hit = counters.last_hit_unix.load(Ordering::Relaxed);
                (
                    host.clone(),
                    RouteMetricsSnapshot {
                        requests: counters.requests.load(Ordering::Relaxed),
                        errors_502: counters.errors_502.load(Ordering::Relaxed),
                        bytes_in: counters.bytes_in.load(Ordering::Relaxed),
                        bytes_out: counters.bytes_out.load(Ordering::Relaxed),
                        last_hit_unix: (last_hit > 0).then_some(last_hit),
                    },
                )
            })
            .collect()
    }
}

/// Probe every enabled reverse-proxy route's upstream in parallel (650 ms TCP timeout)
/// and join the results with in-memory request counters.
pub async fn probe_upstreams(state: &AppState, config: &ProxyConfig) -> Vec<RouteHealth> {
    const PROBE_TIMEOUT: Duration = Duration::from_millis(650);
    let metrics = state.tls.proxy_metrics.snapshot();

    let mut handles = Vec::with_capacity(config.routes.len());
    for route in &config.routes {
        let state = state.clone();
        let route = route.clone();
        let cfg = config.clone();
        let key = proxy::normalise_host(&route.hostname);
        let stat = metrics.get(&key).copied().unwrap_or_default();

        handles.push(tokio::spawn(async move {
            if !route.enabled {
                return RouteHealth {
                    hostname: route.hostname,
                    status: "disabled".to_string(),
                    latency_ms: None,
                    resolved_addr: None,
                    detail: None,
                    requests: stat.requests,
                    errors_502: stat.errors_502,
                    bytes_in: stat.bytes_in,
                    bytes_out: stat.bytes_out,
                    last_hit_unix: stat.last_hit_unix,
                };
            }

            let started = Instant::now();
            match resolve_upstream(&state, &route, &cfg).await {
                Ok(addr) => {
                    match tokio::time::timeout(PROBE_TIMEOUT, tokio::net::TcpStream::connect(addr))
                        .await
                    {
                        Ok(Ok(stream)) => {
                            drop(stream);
                            let elapsed = started.elapsed().as_millis() as u64;
                            RouteHealth {
                                hostname: route.hostname,
                                status: "up".to_string(),
                                latency_ms: Some(elapsed.max(1)),
                                resolved_addr: Some(addr.to_string()),
                                detail: None,
                                requests: stat.requests,
                                errors_502: stat.errors_502,
                                bytes_in: stat.bytes_in,
                                bytes_out: stat.bytes_out,
                                last_hit_unix: stat.last_hit_unix,
                            }
                        }
                        Ok(Err(err)) => RouteHealth {
                            hostname: route.hostname,
                            status: "down".to_string(),
                            latency_ms: None,
                            resolved_addr: Some(addr.to_string()),
                            detail: Some(err.to_string()),
                            requests: stat.requests,
                            errors_502: stat.errors_502,
                            bytes_in: stat.bytes_in,
                            bytes_out: stat.bytes_out,
                            last_hit_unix: stat.last_hit_unix,
                        },
                        Err(_) => RouteHealth {
                            hostname: route.hostname,
                            status: "down".to_string(),
                            latency_ms: None,
                            resolved_addr: Some(addr.to_string()),
                            detail: Some("connect timed out (650 ms)".to_string()),
                            requests: stat.requests,
                            errors_502: stat.errors_502,
                            bytes_in: stat.bytes_in,
                            bytes_out: stat.bytes_out,
                            last_hit_unix: stat.last_hit_unix,
                        },
                    }
                }
                Err(detail) => RouteHealth {
                    hostname: route.hostname,
                    status: "down".to_string(),
                    latency_ms: None,
                    resolved_addr: None,
                    detail: Some(detail),
                    requests: stat.requests,
                    errors_502: stat.errors_502,
                    bytes_in: stat.bytes_in,
                    bytes_out: stat.bytes_out,
                    last_hit_unix: stat.last_hit_unix,
                },
            }
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(item) = handle.await {
            out.push(item);
        }
    }
    out
}

/// Runtime state for the TLS front door, shared through [`AppState`].
#[derive(Clone)]
pub struct TlsRuntime {
    pub admin_hostname: String,
    pub http_port: u16,
    pub https_port: u16,
    /// Explicit default certificate name, if any.
    pub default_cert: Option<String>,
    pub ca: CaContext,
    pub resolver: CertResolver,
    pub supervisor: TlsSupervisor,
    pub proxy_metrics: Arc<ProxyMetrics>,
    proxy_cache: Arc<RwLock<Option<ProxyDocCache>>>,
    /// Short-TTL cache of container upstream addresses. A container-backed
    /// route otherwise re-scans every container and re-detects the host IP on
    /// each proxied connection.
    upstream_cache: Arc<RwLock<HashMap<String, UpstreamEntry>>>,
}

type ProxyDocCache = (Option<SystemTime>, ProxyConfig);
type UpstreamEntry = (std::time::Instant, SocketAddr);

impl TlsRuntime {
    pub fn new(config: &crate::config::Config, ca: CaContext) -> Self {
        Self {
            admin_hostname: config.tls_admin_hostname.to_ascii_lowercase(),
            http_port: config.tls_http_port,
            https_port: config.tls_https_port,
            default_cert: config.tls_default_cert.clone(),
            ca,
            resolver: CertResolver::new(),
            supervisor: TlsSupervisor::default(),
            proxy_metrics: Arc::new(ProxyMetrics::new()),
            proxy_cache: Arc::new(RwLock::new(None)),
            upstream_cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }
}

async fn load_proxy_cached(state: &AppState) -> ProxyConfig {
    let mtime = tokio::fs::metadata(&state.config.proxy_path)
        .await
        .ok()
        .and_then(|meta| meta.modified().ok());
    if let Some((cached_mtime, cfg)) = state
        .tls
        .proxy_cache
        .read()
        .expect("proxy cache lock")
        .as_ref()
        && *cached_mtime == mtime
    {
        return cfg.clone();
    }
    let path = PathBuf::from(&state.config.proxy_path);
    let fresh = tokio::task::spawn_blocking(move || proxy::load(&path).0)
        .await
        .unwrap_or_default();
    *state.tls.proxy_cache.write().expect("proxy cache lock") = Some((mtime, fresh.clone()));
    fresh
}

/// One port's preflight result, shown before the listener is switched on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PortCheck {
    pub port: u16,
    /// `https` or `http`.
    pub role: String,
    pub available: bool,
    pub detail: String,
}

/// True if `host` is the configured admin hostname, an IP literal, or an
/// enabled reverse-proxy route whose upstream points directly to this admin port.
async fn is_admin_or_self_proxy(state: &AppState, host: &str) -> bool {
    if is_admin_host(host, &state.tls.admin_hostname) {
        return true;
    }
    let config = load_proxy_cached(state).await;
    let Some(route) = config.find(host) else {
        return false;
    };
    if let Upstream::Url { url } = &route.upstream
        && let Some(parsed) = proxy::parse_upstream_url(url)
        && !parsed.tls
        && parsed.port == state.config.port
        && matches!(
            parsed.host.to_ascii_lowercase().as_str(),
            "127.0.0.1" | "localhost" | "::1" | "[::1]"
        )
    {
        return true;
    }
    false
}

/// True for the admin hostname, a bare IP literal, or a missing host.
pub fn is_admin_host(host: &str, admin_hostname: &str) -> bool {
    let host = proxy::normalise_host(host);
    if host.is_empty() {
        return true;
    }
    if host.eq_ignore_ascii_case(admin_hostname.trim()) {
        return true;
    }
    host.parse::<IpAddr>().is_ok()
}

// ---------------------------------------------------------------------------
// Certificate loading
// ---------------------------------------------------------------------------

/// Load a PEM certificate/key pair into a rustls signing key.
pub fn load_certified(cert_path: &Path, key_path: &Path) -> Option<Arc<CertifiedKey>> {
    let cert_pem = std::fs::read(cert_path).ok()?;
    let key_pem = std::fs::read(key_path).ok()?;

    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut &cert_pem[..])
        .collect::<Result<_, _>>()
        .ok()?;
    if certs.is_empty() {
        return None;
    }
    let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut &key_pem[..]).ok()??;
    let signing = rustls::crypto::ring::sign::any_supported_type(&key).ok()?;
    Some(Arc::new(CertifiedKey::new(certs, signing)))
}

/// The leaf name `ca::issue_leaf` uses for a hostname.
fn leaf_name(hostname: &str) -> String {
    hostname.trim().to_ascii_lowercase()
}

/// Rebuild the resolver map from proxy routes, the CA directory and the router's
/// certificate directory. Cheap enough to run on every mutation.
pub fn refresh(state: &AppState) -> Result<(), ApiError> {
    let ca_dir = PathBuf::from(&state.config.ca_dir);
    let certs_dir = network_certs_dir(state);
    let (config, _) = proxy::load(std::path::Path::new(&state.config.proxy_path));
    *state.tls.proxy_cache.write().expect("proxy cache lock") = None;

    let mut map: HashMap<String, Arc<CertifiedKey>> = HashMap::new();
    let mut fallback: Option<Arc<CertifiedKey>> = None;

    // The admin hostname's own CA leaf is the natural fallback.
    let admin_cert = load_certified(
        &ca_dir.join(format!("{}.crt", leaf_name(&state.tls.admin_hostname))),
        &ca_dir.join(format!("{}.key", leaf_name(&state.tls.admin_hostname))),
    );
    if let Some(cert) = &admin_cert {
        map.insert(state.tls.admin_hostname.clone(), Arc::clone(cert));
        fallback = Some(Arc::clone(cert));
    }

    for route in &config.routes {
        if !route.enabled {
            continue;
        }
        if let Some(cert) = route_cert(&ca_dir, &certs_dir, route) {
            map.insert(proxy::normalise_host(&route.hostname), cert);
        }
    }

    // An explicit default certificate wins over the admin leaf.
    if let Some(name) = state
        .tls
        .default_cert
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        && let Some(cert) = load_certified(
            &certs_dir.join(format!("{name}.crt")),
            &certs_dir.join(format!("{name}.key")),
        )
    {
        fallback = Some(cert);
    }

    state.tls.resolver.set(map, fallback);
    tracing::debug!(
        hosts = state.tls.resolver.len(),
        "TLS certificate map refreshed"
    );
    Ok(())
}

fn route_cert(ca_dir: &Path, certs_dir: &Path, route: &ProxyRoute) -> Option<Arc<CertifiedKey>> {
    match route.tls {
        ProxyTls::Off => None,
        ProxyTls::CaManaged => {
            let name = leaf_name(&route.hostname);
            load_certified(
                &ca_dir.join(format!("{name}.crt")),
                &ca_dir.join(format!("{name}.key")),
            )
        }
        ProxyTls::Cert => {
            let name = route.tls_cert.as_deref()?.trim();
            if name.is_empty() {
                return None;
            }
            load_certified(
                &certs_dir.join(format!("{name}.crt")),
                &certs_dir.join(format!("{name}.key")),
            )
        }
    }
}

/// The router document's certificate directory (Phase 3's certs API).
fn network_certs_dir(state: &AppState) -> PathBuf {
    let path = PathBuf::from(&state.config.network_path);
    let (config, _) = crate::networking::store::load(&path);
    PathBuf::from(config.certs.directory)
}

/// Issue the admin hostname's CA leaf if it is missing or close to expiry.
pub fn ensure_admin_cert(state: &AppState) -> Result<(), ApiError> {
    let dir = PathBuf::from(&state.config.ca_dir);
    let name = leaf_name(&state.tls.admin_hostname);
    let cert_path = dir.join(format!("{name}.crt"));
    let key_path = dir.join(format!("{name}.key"));

    if cert_path.is_file() && key_path.is_file() {
        let existing = state
            .tls
            .ca
            .list()
            .into_iter()
            .find(|leaf| leaf.name == name);
        if existing.as_ref().is_some_and(|leaf| !leaf.needs_renewal) {
            return Ok(());
        }
    }

    let ip = crate::containers::host::detect().ip;
    let ip = if ip == "0.0.0.0" { None } else { Some(ip) };
    state
        .tls
        .ca
        .issue_leaf(&state.tls.admin_hostname, &[], ip.as_deref())?;
    Ok(())
}

/// Scan every CA-managed route (and the admin hostname) and re-issue leaves
/// inside the renewal window. Returns the hostnames that were re-issued.
///
/// Called on boot and after any route mutation, so a certificate can never sit
/// expired while the box is running.
pub fn renew_due_routes(state: &AppState) -> Vec<String> {
    let mut renewed = Vec::new();
    if !state.tls.ca.runner.available("openssl", &["version"]) {
        return renewed;
    }

    let (config, _) = proxy::load(std::path::Path::new(&state.config.proxy_path));
    let mut targets: Vec<String> = config
        .routes
        .iter()
        .filter(|route| route.enabled && route.tls == ProxyTls::CaManaged)
        .map(|route| route.hostname.clone())
        .collect();
    targets.push(state.tls.admin_hostname.clone());

    let leaves = state.tls.ca.list();
    let ip = crate::containers::host::detect().ip;
    let ip = (ip != "0.0.0.0").then_some(ip);

    for hostname in targets {
        let leaf = leaves
            .iter()
            .find(|leaf| leaf.hostname.eq_ignore_ascii_case(&hostname));
        let due = leaf.is_none_or(|leaf| leaf.needs_renewal);
        if !due {
            continue;
        }
        if let Some(leaf) = leaf
            && let Some(days) = leaf.days_remaining
            && days >= 0
        {
            // Warning *before* the re-issue, so the operator sees why.
            state
                .notify
                .emit(crate::notify::NotificationRequest::warning(
                    crate::notify::event::CERT_EXPIRING,
                    format!("Certificate for {hostname} expires in {days} days"),
                    format!(
                        "{hostname} was inside the {} day renewal window and has been re-issued.",
                        crate::ca::RENEW_DAYS
                    ),
                ));
        }
        match state.tls.ca.issue_leaf(&hostname, &[], ip.as_deref()) {
            Ok(_) => {
                renewed.push(hostname.clone());
                tracing::info!(%hostname, "CA leaf re-issued");
            }
            Err(err) => {
                tracing::warn!(%hostname, %err, "could not renew the CA leaf");
            }
        }
    }

    if !renewed.is_empty()
        && let Err(err) = refresh(state)
    {
        tracing::warn!(%err, "could not refresh the TLS map after renewal");
    }
    renewed
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

/// Check that the front-door ports can be bound, naming what is in the way.
pub fn preflight(state: &AppState) -> Vec<PortCheck> {
    vec![
        check_port(state.tls.https_port, "https"),
        check_udp_port(state.tls.https_port, "http3"),
        check_port(state.tls.http_port, "http"),
    ]
}

fn check_udp_port(port: u16, role: &str) -> PortCheck {
    match std::net::UdpSocket::bind(("0.0.0.0", port)) {
        Ok(socket) => {
            drop(socket);
            PortCheck {
                port,
                role: role.to_string(),
                available: true,
                detail: format!("udp port {port} is free (HTTP/3 QUIC ready)"),
            }
        }
        Err(err) => PortCheck {
            port,
            role: role.to_string(),
            available: false,
            detail: format!("udp port {port} check failed: {err}"),
        },
    }
}

fn check_port(port: u16, role: &str) -> PortCheck {
    match std::net::TcpListener::bind(("0.0.0.0", port)) {
        Ok(listener) => {
            drop(listener);
            PortCheck {
                port,
                role: role.to_string(),
                available: true,
                detail: format!("port {port} is free"),
            }
        }
        Err(err) => {
            let detail = if err.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "port {port} cannot be bound (permission denied; process lacks CAP_NET_BIND_SERVICE)"
                )
            } else if err.kind() == std::io::ErrorKind::AddrInUse {
                format!(
                    "port {port} is already in use ({err}); stop the conflicting service first{}",
                    conflicting_unit(port)
                        .map(|unit| format!(" (looks like {unit})"))
                        .unwrap_or_default()
                )
            } else {
                format!("port {port} check failed: {err}")
            };
            PortCheck {
                port,
                role: role.to_string(),
                available: false,
                detail,
            }
        }
    }
}

/// Best-effort: name the unit holding a port, so the operator knows what to stop.
fn conflicting_unit(port: u16) -> Option<String> {
    let output = std::process::Command::new("ss")
        .args(["-ltnpH", &format!("sport = :{port}")])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    // `users:(("nginx",pid=1,fd=6))`
    let start = text.find("((\"")?;
    let rest = &text[start + 3..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

/// Owns the two listener tasks so the front door can be started and stopped at
/// runtime (the Settings toggle) without a service restart.
#[derive(Clone, Default)]
pub struct TlsSupervisor {
    inner: Arc<tokio::sync::Mutex<Option<Supervisor>>>,
}

struct Supervisor {
    http: tokio::task::JoinHandle<()>,
    https: tokio::task::JoinHandle<()>,
    http3: Option<tokio::task::JoinHandle<()>>,
}

impl TlsSupervisor {
    pub async fn running(&self) -> bool {
        let guard = self.inner.lock().await;
        guard
            .as_ref()
            .is_some_and(|s| !s.http.is_finished() && !s.https.is_finished())
    }

    fn build_server_config(
        resolver: Arc<CertResolver>,
        alpn: Vec<Vec<u8>>,
    ) -> Result<rustls::ServerConfig, ApiError> {
        let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|err| ApiError::internal(format!("cannot configure TLS: {err}")))?
        .with_no_client_auth()
        .with_cert_resolver(resolver);
        config.alpn_protocols = alpn;
        Ok(config)
    }

    /// Bind and serve HTTP redirect, HTTPS (HTTP/2 + HTTP/1.1), and HTTP/3 (QUIC UDP).
    pub async fn start(&self, state: AppState) -> Result<(), ApiError> {
        {
            let guard = self.inner.lock().await;
            if let Some(supervisor) = guard.as_ref()
                && !supervisor.http.is_finished()
                && !supervisor.https.is_finished()
            {
                return Ok(());
            }
        }

        let resolver = Arc::new(state.tls.resolver.clone());
        let admin_tls = Arc::new(Self::build_server_config(
            Arc::clone(&resolver),
            vec![b"h2".to_vec(), b"http/1.1".to_vec()],
        )?);
        let proxy_tls = Arc::new(Self::build_server_config(
            Arc::clone(&resolver),
            vec![b"http/1.1".to_vec()],
        )?);
        let mut quic_tls = Self::build_server_config(resolver, vec![b"h3".to_vec()])?;
        // 0-RTT lets an on-path attacker replay recorded early data (including
        // state-mutating POSTs) without fresh handshake verification, and the
        // admin API has no request-level replay defence. Keep early data off.
        quic_tls.max_early_data_size = 0;

        // Bind both TCP listeners before spawning so a failure leaves no half-open front door.
        let https = TcpListener::bind(("0.0.0.0", state.tls.https_port))
            .await
            .map_err(|err| {
                ApiError::unavailable(format!(
                    "cannot bind :{} for HTTPS: {err}",
                    state.tls.https_port
                ))
            })?;
        let http = TcpListener::bind(("0.0.0.0", state.tls.http_port))
            .await
            .map_err(|err| {
                ApiError::unavailable(format!(
                    "cannot bind :{} for the HTTP redirect: {err}",
                    state.tls.http_port
                ))
            })?;

        let router = crate::web::router(state.clone());
        let http_task = tokio::spawn(accept_http_redirect(state.clone(), http));
        let https_task = tokio::spawn(accept_https(
            state.clone(),
            https,
            admin_tls,
            proxy_tls,
            router.clone(),
        ));

        // Optional QUIC / HTTP/3 listener on the same UDP port (best-effort so TCP HTTPS always comes up).
        let http3_task = match quinn::crypto::rustls::QuicServerConfig::try_from(quic_tls) {
            Ok(quic_crypto) => {
                let server_cfg = quinn::ServerConfig::with_crypto(Arc::new(quic_crypto));
                let bind_addr = SocketAddr::from(([0, 0, 0, 0], state.tls.https_port));
                match quinn::Endpoint::server(server_cfg, bind_addr) {
                    Ok(endpoint) => {
                        tracing::info!(
                            udp_port = state.tls.https_port,
                            "HTTP/3 QUIC front door listening"
                        );
                        Some(tokio::spawn(accept_http3(state.clone(), endpoint, router)))
                    }
                    Err(err) => {
                        tracing::warn!(%err, port = state.tls.https_port, "HTTP/3 UDP endpoint unavailable; continuing with HTTP/2 + HTTP/1.1");
                        None
                    }
                }
            }
            Err(err) => {
                tracing::warn!(%err, "could not build HTTP/3 QUIC crypto config");
                None
            }
        };

        let mut guard = self.inner.lock().await;
        *guard = Some(Supervisor {
            http: http_task,
            https: https_task,
            http3: http3_task,
        });
        Ok(())
    }

    /// Stop all front-door listeners and release the ports.
    pub async fn stop(&self) {
        let taken = self.inner.lock().await.take();
        if let Some(supervisor) = taken {
            supervisor.http.abort();
            supervisor.https.abort();
            if let Some(h3) = supervisor.http3 {
                h3.abort();
                let _ = h3.await;
            }
            let _ = supervisor.http.await;
            let _ = supervisor.https.await;
        }
    }
}

async fn accept_https(
    state: AppState,
    listener: TcpListener,
    admin_tls: Arc<rustls::ServerConfig>,
    proxy_tls: Arc<rustls::ServerConfig>,
    router: axum::Router,
) {
    loop {
        let (tcp, peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(err) => {
                tracing::warn!(%err, "https accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        let _ = tcp.set_nodelay(true);
        let state = state.clone();
        let admin_tls = Arc::clone(&admin_tls);
        let proxy_tls = Arc::clone(&proxy_tls);
        let router = router.clone();
        tokio::spawn(async move {
            let start = match tokio_rustls::LazyConfigAcceptor::new(
                rustls::server::Acceptor::default(),
                tcp,
            )
            .await
            {
                Ok(start) => start,
                Err(err) => {
                    tracing::debug!(%err, peer = %peer, "TLS ClientHello failed");
                    return;
                }
            };
            let is_admin = {
                let hello = start.client_hello();
                let sni = hello.server_name().unwrap_or("").to_string();
                is_admin_or_self_proxy(&state, &sni).await
            };
            let cfg = if is_admin { admin_tls } else { proxy_tls };
            let tls = match start.into_stream(cfg).await {
                Ok(stream) => stream,
                Err(err) => {
                    tracing::debug!(%err, peer = %peer, "TLS handshake failed");
                    return;
                }
            };
            let negotiated_h2 = tls.get_ref().1.alpn_protocol() == Some(b"h2");
            if is_admin && negotiated_h2 {
                serve_admin(router, tls, state.tls.https_port).await;
            } else {
                dispatch(state, tls, peer, router).await;
            }
        });
    }
}

async fn accept_http3(state: AppState, endpoint: quinn::Endpoint, router: axum::Router) {
    while let Some(incoming) = endpoint.accept().await {
        let state = state.clone();
        let router = router.clone();
        tokio::spawn(async move {
            let conn = match incoming.await {
                Ok(c) => c,
                Err(err) => {
                    tracing::debug!(%err, "QUIC handshake failed");
                    return;
                }
            };
            let mut h3_conn: h3::server::Connection<h3_quinn::Connection, bytes::Bytes> =
                match h3::server::Connection::new(h3_quinn::Connection::new(conn)).await {
                    Ok(c) => c,
                    Err(err) => {
                        tracing::debug!(%err, "H3 connection setup failed");
                        return;
                    }
                };
            loop {
                match h3_conn.accept().await {
                    Ok(Some(resolver)) => {
                        let state = state.clone();
                        let router = router.clone();
                        tokio::spawn(async move {
                            if let Err(err) = handle_h3_request(state, router, resolver).await {
                                tracing::debug!(%err, "H3 request failed");
                            }
                        });
                    }
                    Ok(None) => break,
                    Err(err) => {
                        tracing::debug!(%err, "H3 connection closed");
                        break;
                    }
                }
            }
        });
    }
}

async fn handle_h3_request<C>(
    state: AppState,
    router: axum::Router,
    resolver: h3::server::RequestResolver<C, bytes::Bytes>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    C: h3::quic::Connection<bytes::Bytes>,
    C::BidiStream: h3::quic::BidiStream<bytes::Bytes> + Send + 'static,
    <C::BidiStream as h3::quic::BidiStream<bytes::Bytes>>::RecvStream: Send + 'static,
    <C::BidiStream as h3::quic::BidiStream<bytes::Bytes>>::SendStream: Send + 'static,
{
    use tower::ServiceExt;

    let (req, mut stream) = resolver.resolve_request().await?;
    let host = req
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .or_else(|| req.uri().host())
        .unwrap_or("")
        .to_string();

    if !is_admin_or_self_proxy(&state, &host).await {
        let resp = axum::http::Response::builder().status(421).body(())?;
        stream.send_response(resp).await?;
        stream
            .send_data(bytes::Bytes::from(format!(
                "HTTP/3 direct admin endpoint only; connect via HTTP/1.1 for {host:?}"
            )))
            .await?;
        stream.finish().await?;
        return Ok(());
    }

    let (mut parts, ()) = req.into_parts();
    if !parts.headers.contains_key(axum::http::header::HOST)
        && let Some(authority) = parts.uri.authority()
        && let Ok(val) = axum::http::HeaderValue::from_str(authority.as_str())
    {
        parts.headers.insert(axum::http::header::HOST, val);
    }
    parts.headers.insert(
        axum::http::header::HeaderName::from_static("x-forwarded-proto"),
        axum::http::header::HeaderValue::from_static("https"),
    );

    // Stream the HTTP/3 request body into the Axum body without buffering it
    // here: the router's body limit and per-route extractors enforce the cap as
    // the handler reads. Buffering the whole body first let an unauthenticated
    // client grow process memory before any limit applied.
    let (mut send_stream, recv_stream) = stream.split();
    let body = axum::body::Body::from_stream(futures_util::stream::unfold(
        recv_stream,
        |mut recv| async move {
            use bytes::Buf;
            match recv.recv_data().await {
                Ok(Some(mut buf)) => {
                    let chunk = buf.copy_to_bytes(buf.remaining());
                    Some((Ok::<bytes::Bytes, std::io::Error>(chunk), recv))
                }
                Ok(None) => None,
                Err(err) => Some((Err(std::io::Error::other(err.to_string())), recv)),
            }
        },
    ));
    let axum_req = axum::http::Request::from_parts(parts, body);
    let response = router
        .oneshot(axum_req)
        .await
        .unwrap_or_else(|err| match err {});

    let (mut resp_parts, resp_body) = response.into_parts();
    if let Ok(alt) =
        axum::http::HeaderValue::from_str(&format!("h3=\":{}\"; ma=86400", state.tls.https_port))
    {
        resp_parts
            .headers
            .insert(axum::http::header::HeaderName::from_static("alt-svc"), alt);
    }
    let out_bytes = axum::body::to_bytes(resp_body, 64 * 1024 * 1024).await?;
    let head_resp = axum::http::Response::from_parts(resp_parts, ());
    send_stream.send_response(head_resp).await?;
    if !out_bytes.is_empty() {
        send_stream.send_data(out_bytes).await?;
    }
    send_stream.finish().await?;
    Ok(())
}

async fn dispatch<S>(state: AppState, mut tls: S, peer: SocketAddr, router: axum::Router)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let head = match tokio::time::timeout(HEAD_TIMEOUT, forward::read_head(&mut tls)).await {
        Ok(Ok(Some(head))) => head,
        Ok(Ok(None)) => return,
        Ok(Err(err)) => {
            tracing::debug!(%err, peer = %peer, "cannot read request head");
            return;
        }
        Err(_) => {
            let _ = write_plain(&mut tls, 408, "Request Timeout", "no request was sent").await;
            return;
        }
    };
    let (raw, offset, parsed) = head;
    let host = parsed.host().unwrap_or_default();

    if is_admin_or_self_proxy(&state, &host).await {
        serve_admin(router, PrefixedIo::new(raw, tls), state.tls.https_port).await;
        return;
    }

    let config = load_proxy_cached(&state).await;
    let Some(route) = config.find(&host) else {
        let _ = write_plain(
            &mut tls,
            421,
            "Misdirected Request",
            &format!("no proxy route is configured for {host:?}"),
        )
        .await;
        return;
    };

    let host_key = proxy::normalise_host(&host);
    state.tls.proxy_metrics.record_hit(&host_key);

    match resolve_upstream(&state, route, &config).await {
        Ok(upstream) => {
            tracing::debug!(
                %host,
                %upstream,
                upgrade = parsed.is_upgrade(),
                "proxy connection"
            );
            let context = forward::ForwardContext {
                upstream,
                original_host: &host,
                proto: "https",
                client_ip: Some(peer.ip()),
            };
            match forward::forward(tls, &raw, offset, &parsed, &context).await {
                Ok(outcome) => state.tls.proxy_metrics.record_finish(&host_key, outcome),
                Err(err) => {
                    tracing::debug!(%err, %host, "proxy forward failed");
                    state.tls.proxy_metrics.record_finish(
                        &host_key,
                        forward::ForwardOutcome {
                            upstream_error: true,
                            ..Default::default()
                        },
                    );
                }
            }
        }
        Err(detail) => {
            state.tls.proxy_metrics.record_finish(
                &host_key,
                forward::ForwardOutcome {
                    upstream_error: true,
                    ..Default::default()
                },
            );
            let body = serde_json::json!({ "error": detail }).to_string();
            let _ = forward::write_error(&mut tls, 502, "Bad Gateway", &body).await;
        }
    }
}

/// Resolve a route's upstream to a concrete socket address.
pub async fn resolve_upstream(
    state: &AppState,
    route: &ProxyRoute,
    _config: &ProxyConfig,
) -> Result<SocketAddr, String> {
    match &route.upstream {
        Upstream::Url { url } => {
            let parsed = proxy::parse_upstream_url(url)
                .ok_or_else(|| format!("upstream URL {url:?} is not usable"))?;
            let addr = format!("{}:{}", parsed.host, parsed.port);
            tokio::net::lookup_host(&addr)
                .await
                .map_err(|err| format!("cannot resolve {addr}: {err}"))?
                .next()
                .ok_or_else(|| format!("{addr} did not resolve to an address"))
        }
        Upstream::Container { id, port } => {
            // Cache the resolved address for a few seconds: a proxied page
            // issues dozens of requests, and each one would otherwise re-list
            // every container and re-detect the host IP.
            const UPSTREAM_TTL: Duration = Duration::from_secs(5);
            let key = format!("{id}:{}", port.map(|p| p.to_string()).unwrap_or_default());
            if let Some((_, addr)) = state
                .tls
                .upstream_cache
                .read()
                .unwrap_or_else(|poison| poison.into_inner())
                .get(&key)
                .filter(|(at, _)| at.elapsed() < UPSTREAM_TTL)
            {
                return Ok(*addr);
            }

            let containers = state
                .docker
                .list("", &[], &[])
                .await
                .map_err(|err| format!("cannot ask Docker about {id:?}: {err}"))?;
            let container = containers
                .iter()
                .find(|c| c.id == *id || c.name == *id)
                .ok_or_else(|| format!("container {id:?} was not found"))?;
            let public = choose_public_port(container, *port)
                .ok_or_else(|| format!("container {id:?} has no published port to forward to"))?;
            let ip = crate::containers::host::detect().ip;
            let addr = format!("{ip}:{public}");
            let resolved = addr
                .parse::<SocketAddr>()
                .map_err(|err| format!("{addr} is not a usable upstream address: {err}"))?;
            state
                .tls
                .upstream_cache
                .write()
                .unwrap_or_else(|poison| poison.into_inner())
                .insert(key, (std::time::Instant::now(), resolved));
            Ok(resolved)
        }
    }
}

/// Pick the host port to forward to: the requested private port if given,
/// otherwise the container's web port, otherwise the first published TCP port.
fn choose_public_port(
    container: &crate::containers::model::Container,
    requested: Option<u16>,
) -> Option<u16> {
    let published: Vec<&crate::containers::model::ContainerPort> = container
        .ports
        .iter()
        .filter(|port| port.public.is_some())
        .filter(|port| port.protocol.eq_ignore_ascii_case("tcp"))
        .collect();
    if published.is_empty() {
        return None;
    }

    if let Some(requested) = requested {
        return published
            .iter()
            .find(|port| port.private == requested)
            .and_then(|port| port.public);
    }
    published.first().and_then(|port| port.public)
}

async fn serve_admin<S>(router: axum::Router, io: S, https_port: u16)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use tower::ServiceExt;

    let alt_value = format!("h3=\":{https_port}\"; ma=86400");
    let service = service_fn(move |request: hyper::Request<Incoming>| {
        let router = router.clone();
        let alt_value = alt_value.clone();
        async move {
            let (mut parts, body) = request.into_parts();
            if !parts.headers.contains_key(axum::http::header::HOST)
                && let Some(authority) = parts.uri.authority()
                && let Ok(val) = axum::http::HeaderValue::from_str(authority.as_str())
            {
                parts.headers.insert(axum::http::header::HOST, val);
            }
            parts.headers.insert(
                axum::http::header::HeaderName::from_static("x-forwarded-proto"),
                axum::http::header::HeaderValue::from_static("https"),
            );
            let request = hyper::Request::from_parts(parts, body);
            let mut response = router
                .oneshot(request)
                .await
                .unwrap_or_else(|err| match err {});
            if let Ok(alt) = axum::http::HeaderValue::from_str(&alt_value) {
                response
                    .headers_mut()
                    .insert(axum::http::header::HeaderName::from_static("alt-svc"), alt);
            }
            Ok::<_, std::convert::Infallible>(response)
        }
    });

    let builder =
        hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new());
    let connection =
        builder.serve_connection_with_upgrades(hyper_util::rt::TokioIo::new(io), service);
    if let Err(err) = connection.await {
        tracing::debug!(%err, "admin TLS connection ended");
    }
}

async fn accept_http_redirect(state: AppState, listener: TcpListener) {
    let https_port = state.tls.https_port;
    loop {
        let (mut tcp, _) = match listener.accept().await {
            Ok(pair) => pair,
            Err(err) => {
                tracing::warn!(%err, "http accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        tokio::spawn(async move {
            let mut buffer = [0u8; 2048];
            let read = match tokio::time::timeout(
                Duration::from_secs(5),
                tokio::io::AsyncReadExt::read(&mut tcp, &mut buffer),
            )
            .await
            {
                Ok(Ok(read)) if read > 0 => read,
                _ => return,
            };
            let request = String::from_utf8_lossy(&buffer[..read]);
            let response = redirect_response(&request, https_port);
            let _ = tcp.write_all(response.as_bytes()).await;
            let _ = tcp.flush().await;
        });
    }
}

/// Build the `301` that sends a plain-HTTP request to HTTPS.
pub fn redirect_response(request: &str, https_port: u16) -> String {
    let mut lines = request.lines();
    let target = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");
    let host = lines
        .find_map(|line| {
            let lower = line.to_ascii_lowercase();
            lower
                .starts_with("host:")
                .then(|| line[5..].trim().to_string())
        })
        .unwrap_or_default();

    // Strip any `:80` and control characters; keep authority clean.
    let host: String = proxy::normalise_host(&host)
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .collect();
    let authority = if https_port == 443 {
        host
    } else {
        format!("{host}:{https_port}")
    };
    let clean_target: String = target
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .collect();
    let mut target = if clean_target.starts_with('/') {
        clean_target.as_str()
    } else {
        "/"
    };
    while target.starts_with("//") {
        target = &target[1..];
    }
    let location = format!("https://{authority}{target}");

    format!(
        "HTTP/1.1 301 Moved Permanently\r\n\
         location: {location}\r\n\
         content-length: 0\r\n\
         connection: close\r\n\
         strict-transport-security: max-age=31536000\r\n\
         \r\n"
    )
}

/// Minimal plain HTTP error for the pre-hyper paths.
async fn write_plain<S: AsyncWrite + Unpin>(
    stream: &mut S,
    status: u16,
    reason: &str,
    message: &str,
) -> io::Result<()> {
    let body = serde_json::json!({ "error": message }).to_string();
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         content-type: application/json\r\n\
         content-length: {}\r\n\
         connection: close\r\n\
         \r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await
}

// ---------------------------------------------------------------------------
// PrefixedIo: replay buffered bytes, then delegate
// ---------------------------------------------------------------------------

/// An `AsyncRead`/`AsyncWrite` that yields a buffered prefix before the
/// underlying stream. Used to hand hyper a head we already consumed while
/// dispatching by `Host`.
struct PrefixedIo<S> {
    prefix: Vec<u8>,
    position: usize,
    inner: S,
}

impl<S> PrefixedIo<S> {
    fn new(prefix: Vec<u8>, inner: S) -> Self {
        Self {
            prefix,
            position: 0,
            inner,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedIo<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if this.position < this.prefix.len() {
            let remaining = &this.prefix[this.position..];
            let take = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..take]);
            this.position += take;
            if this.position >= this.prefix.len() {
                this.prefix = Vec::new();
                this.position = 0;
            }
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedIo<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn admin_host_matching_covers_hostname_ips_and_empty() {
        assert!(is_admin_host("stack-stack.lan", "stack-stack.lan"));
        assert!(is_admin_host("STACK-STACK.LAN:443", "stack-stack.lan"));
        assert!(is_admin_host("192.168.1.1", "stack-stack.lan"));
        assert!(is_admin_host("", "stack-stack.lan"));
        assert!(!is_admin_host("app.lan", "stack-stack.lan"));
    }

    #[test]
    fn redirect_rewrites_to_https_and_drops_the_plain_port() {
        let request = "GET /files?x=1 HTTP/1.1\r\nHost: stack-stack.lan\r\n\r\n";
        let response = redirect_response(request, 443);
        assert!(response.starts_with("HTTP/1.1 301"));
        assert!(response.contains("location: https://stack-stack.lan/files?x=1\r\n"));

        let request = "GET / HTTP/1.1\r\nHost: 192.168.1.1:80\r\n\r\n";
        let response = redirect_response(request, 8443);
        assert!(response.contains("location: https://192.168.1.1:8443/\r\n"));
    }

    #[test]
    fn redirect_without_a_host_still_produces_a_location() {
        let response = redirect_response("GET /x HTTP/1.1\r\n", 443);
        assert!(response.contains("location: https:///x\r\n"));
    }

    #[tokio::test]
    async fn prefixed_io_replays_then_delegates() {
        let mut io = PrefixedIo::new(b"HEAD".to_vec(), &b"tail"[..]);
        let mut out = Vec::new();
        io.read_to_end(&mut out).await.expect("read");
        assert_eq!(out, b"HEADtail");
    }

    #[test]
    fn leaf_names_are_the_hostname() {
        assert_eq!(leaf_name("App.Lan "), "app.lan");
    }

    #[test]
    fn resolver_falls_back_when_sni_is_unknown() {
        let resolver = CertResolver::new();
        assert!(resolver.is_empty());
        resolver.set(HashMap::new(), None);
        assert!(resolver.lookup("nope").is_none());
    }

    #[test]
    fn proxy_metrics_tracks_hits_502s_and_bytes() {
        let metrics = ProxyMetrics::new();
        metrics.record_hit("Sonarr.OmaRitani.Dev:443");
        metrics.record_finish(
            "sonarr.omaritani.dev",
            forward::ForwardOutcome {
                upstream_error: false,
                bytes_in: 120,
                bytes_out: 480,
            },
        );
        metrics.record_hit("sonarr.omaritani.dev");
        metrics.record_finish(
            "sonarr.omaritani.dev",
            forward::ForwardOutcome {
                upstream_error: true,
                bytes_in: 0,
                bytes_out: 0,
            },
        );
        let snap = metrics.snapshot();
        let entry = snap.get("sonarr.omaritani.dev").expect("entry");
        assert_eq!(entry.requests, 2);
        assert_eq!(entry.errors_502, 1);
        assert_eq!(entry.bytes_in, 120);
        assert_eq!(entry.bytes_out, 480);
        assert!(entry.last_hit_unix.is_some());
    }
}
