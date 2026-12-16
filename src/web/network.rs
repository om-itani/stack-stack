//! HTTP surface for the router.
//!
//! Reads gather the stored document, live interfaces, daemon status and
//! certificates in one call so the page renders in a single round trip.
//! Everything that forks a process happens on the blocking pool.

use crate::web::auth::AuthUser;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::networking::apply::PendingInfo;
use crate::networking::blocklists::{self, BlocklistStats};
use crate::networking::certs::{self, CertInfo, CertUpload};
use crate::networking::clients::{self, ConnectedClient};
use crate::networking::conntrack::{self, FirewallConnectionsReport};
use crate::networking::dns_filter::{self, AppPresetInfo, DnsQueryEntry};
use crate::networking::interfaces::InterfaceInfo;
use crate::networking::ipmath::MacAddr;
use crate::networking::model::{
    BlocklistSource, ClientAdblockMode, CurfewWindow, DevicePolicy, NetworkConfig, Problem,
};
use crate::networking::status::NetworkStatus;
use crate::networking::{self, NetworkContext, PreviewBundle, store};
use crate::state::AppState;

/// Everything the network page needs for its first paint.
#[derive(Debug, Clone, Serialize)]
pub struct NetworkState {
    pub config: NetworkConfig,
    /// Validation problems for the stored document, if any.
    pub problems: Vec<Problem>,
    /// Set when `network.json` exists but could not be parsed.
    pub config_error: Option<String>,
    pub interfaces: Vec<InterfaceInfo>,
    pub status: NetworkStatus,
    pub certificates: Vec<CertInfo>,
    /// Present while a firewall change is still reversible.
    pub pending: Option<PendingInfo>,
}

#[derive(Serialize)]
struct ValidationError {
    error: String,
    problems: Vec<Problem>,
}

#[derive(Serialize)]
pub struct ConfirmResult {
    pub ok: bool,
    pub generation: u64,
}

#[derive(Serialize)]
pub struct OkResult {
    pub ok: bool,
}

#[derive(Deserialize)]
pub struct SelfSignedRequest {
    pub name: String,
    #[serde(default)]
    pub domains: Option<Vec<String>>,
}

pub async fn state(State(state): State<AppState>) -> Result<Json<NetworkState>, ApiError> {
    let proxy_path = std::path::PathBuf::from(&state.config.proxy_path);
    Ok(Json(collect(state.network.clone(), proxy_path).await?))
}

/// Persist the document. Rejects an invalid configuration before it can be
/// written, so a bad save can never become the file the next boot loads.
pub async fn update_config(
    State(state): State<AppState>,
    Json(mut config): Json<NetworkConfig>,
) -> Result<Response, ApiError> {
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid(problems));
    }

    let ctx = state.network.clone();
    // The adblock subscriptions and allowlist are owned by the blocklist
    // endpoints, not by the DNS form. Preserve the stored values so saving an
    // unrelated network change cannot revert a blocklist edit made in between.
    preserve_blocklists(&ctx, &mut config).await;
    persist(&ctx, &config).await?;
    ctx.invalidate_caches();
    let proxy_path = std::path::PathBuf::from(&state.config.proxy_path);
    Ok(Json(collect(ctx, proxy_path).await?).into_response())
}

/// Copy the stored `dns.blocklists`, `dns.allowlist` and `dns.blocked_domains`
/// onto an incoming document.
async fn preserve_blocklists(ctx: &NetworkContext, config: &mut NetworkConfig) {
    let path = ctx.config_path.clone();
    let Ok(stored) = tokio::task::spawn_blocking(move || store::load(&path).0).await else {
        return;
    };
    config.dns.blocklists = stored.dns.blocklists;
    config.dns.allowlist = stored.dns.allowlist;
    config.dns.blocked_domains = stored.dns.blocked_domains;
}

/// Render every subsystem's config without touching the system.
pub async fn preview(Json(config): Json<NetworkConfig>) -> Json<PreviewBundle> {
    Json(networking::preview(&config))
}

/// Persist, then push the configuration to the system.
pub async fn apply(
    State(state): State<AppState>,
    Json(config): Json<NetworkConfig>,
) -> Result<Response, ApiError> {
    // The generators emit absolute POSIX paths and drive nft/dnsmasq/unbound.
    // Applying anywhere else would splatter files into nonsense locations, so
    // refuse rather than half-succeed. Saving and previewing work anywhere.
    if !cfg!(unix) {
        return Err(ApiError::unavailable(
            "applying network configuration requires a unix host; save and preview are available everywhere",
        ));
    }

    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid(problems));
    }

    let ctx = state.network.clone();
    let cfg_path = ctx.config_path.clone();
    let prior_bytes = tokio::task::spawn_blocking(move || std::fs::read(&cfg_path).ok())
        .await
        .ok()
        .flatten();
    persist(&ctx, &config).await?;
    let report = ctx
        .apply
        .apply_with_config_backup(&config, Some((ctx.config_path.clone(), prior_bytes)))
        .await?;
    // The apply above already bound the filter from this same document; reload
    // here as well so a listener that was already running picks up a rewrite or
    // allowlist edit even if its own filter step was a no-op.
    ctx.dns_filter.reload(&ctx.config_path, &config.dns);
    ctx.invalidate_caches();
    Ok(Json(report).into_response())
}

/// Accept a firewall change, cancelling the automatic rollback.
pub async fn confirm(State(state): State<AppState>) -> Result<Json<ConfirmResult>, ApiError> {
    let generation = state.network.apply.confirm().await?;
    Ok(Json(ConfirmResult {
        ok: true,
        generation,
    }))
}

pub async fn certificate_list(
    State(state): State<AppState>,
) -> Result<Json<Vec<CertInfo>>, ApiError> {
    let ctx = state.network.clone();
    let proxy_path = std::path::PathBuf::from(&state.config.proxy_path);
    let certificates = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&ctx.config_path);
        let mut list = certs::list(&config, ctx.runner.as_ref());
        annotate_cert_usage(&mut list, &proxy_path);
        list
    })
    .await
    .map_err(|err| ApiError::internal(format!("certificate task failed: {err}")))?;
    Ok(Json(certificates))
}

pub async fn certificate_import(
    State(state): State<AppState>,
    Json(upload): Json<CertUpload>,
) -> Result<Json<CertInfo>, ApiError> {
    let ctx = state.network.clone();
    let info = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&ctx.config_path);
        certs::import(&config, ctx.runner.as_ref(), &upload)
    })
    .await
    .map_err(|err| ApiError::internal(format!("certificate task failed: {err}")))??;
    Ok(Json(info))
}

pub async fn certificate_generate(
    State(state): State<AppState>,
    Json(request): Json<SelfSignedRequest>,
) -> Result<Json<CertInfo>, ApiError> {
    let ctx = state.network.clone();
    let info = tokio::task::spawn_blocking(move || {
        let (mut config, _) = store::load(&ctx.config_path);
        if let Some(domains) = request.domains
            && !domains.is_empty()
        {
            config.certs.domains = domains;
        }
        certs::generate_self_signed(&config, ctx.runner.as_ref(), &request.name)
    })
    .await
    .map_err(|err| ApiError::internal(format!("certificate task failed: {err}")))??;
    Ok(Json(info))
}

pub async fn certificate_issue_acme(
    State(state): State<AppState>,
    Json(request): Json<certs::AcmeIssueRequest>,
) -> Result<Json<CertInfo>, ApiError> {
    let ctx = state.network.clone();
    let info = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&ctx.config_path);
        certs::issue_acme(&config, ctx.runner.as_ref(), &request)
    })
    .await
    .map_err(|err| ApiError::internal(format!("certificate task failed: {err}")))??;
    Ok(Json(info))
}

pub async fn certificate_remove(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<Json<OkResult>, ApiError> {
    let ctx = state.network.clone();
    tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&ctx.config_path);
        certs::remove(&config, &name)
    })
    .await
    .map_err(|err| ApiError::internal(format!("certificate task failed: {err}")))??;
    Ok(Json(OkResult { ok: true }))
}

// ---------------------------------------------------------------------------
// Adblock (blocklist subscriptions compiled into unbound local zones)
// ---------------------------------------------------------------------------

/// One subscription as the UI table needs it: the stored entry plus whatever the
/// last fetch recorded.
#[derive(Debug, Clone, Serialize)]
pub struct BlocklistRow {
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub builtin: bool,
    pub status: Option<String>,
    pub error: Option<String>,
    pub domains: Option<usize>,
    pub fetched_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlocklistState {
    pub sources: Vec<BlocklistRow>,
    pub allowlist: Vec<String>,
    pub blocked_domains: Vec<String>,
    pub total: usize,
    pub updated_at: Option<u64>,
    /// Path of the compiled packed rule set.
    pub compiled_file: String,
    /// False when DNS is disabled, so the UI can say the lists are inert.
    pub filter_enabled: bool,
    /// True when the built-in Rust filter owns `:53` and answers blocked names.
    pub builtin_filter: bool,
    /// Live heap held by the filter's rule snapshot, when this host has one.
    pub memory_bytes: Option<usize>,
}

#[derive(Serialize)]
pub struct BlocklistUpdateResult {
    pub ok: bool,
    pub message: String,
    pub state: BlocklistState,
}

#[derive(Deserialize)]
pub struct SourcesRequest {
    pub sources: Vec<BlocklistSource>,
}

#[derive(Deserialize)]
pub struct AllowlistRequest {
    pub allowlist: Vec<String>,
}

#[derive(Deserialize)]
pub struct BlockedDomainsRequest {
    pub domains: Vec<String>,
}

#[derive(Deserialize)]
pub struct LookupQuery {
    pub domain: Option<String>,
}

#[derive(Serialize)]
pub struct LookupResult {
    pub domain: String,
    pub blocked: bool,
    pub allowed: bool,
    /// The name is in the list itself, as opposed to blocked via a parent.
    pub exact: bool,
}

/// Merge the stored subscriptions with the last fetch's per-source outcomes.
fn blocklist_state(
    config: &NetworkConfig,
    config_path: &std::path::Path,
    filter: &crate::networking::dns_filter::DnsFilter,
) -> BlocklistState {
    let stats = BlocklistStats::load(config_path);
    let sources = config
        .dns
        .blocklists
        .iter()
        .map(|source| {
            let recorded = stats
                .sources
                .iter()
                .find(|recorded| recorded.url == source.url);
            BlocklistRow {
                name: source.name.clone(),
                url: source.url.clone(),
                enabled: source.enabled,
                builtin: source.builtin,
                status: recorded.map(|entry| entry.status.clone()),
                error: recorded.and_then(|entry| entry.error.clone()),
                domains: recorded.map(|entry| entry.domains),
                fetched_at: recorded.and_then(|entry| entry.fetched_at),
            }
        })
        .collect();
    BlocklistState {
        sources,
        allowlist: config.dns.allowlist.clone(),
        blocked_domains: config.dns.blocked_domains.clone(),
        total: stats.total,
        updated_at: stats.updated_at,
        compiled_file: blocklists::compiled_path(config_path)
            .to_string_lossy()
            .into_owned(),
        filter_enabled: config.dns.enabled,
        builtin_filter: config.dns.filter_active(),
        memory_bytes: filter.is_listening().then(|| filter.rules_bytes()),
    }
}

pub async fn blocklists_state(
    State(state): State<AppState>,
) -> Result<Json<BlocklistState>, ApiError> {
    let path = state.network.config_path.clone();
    let filter = state.network.dns_filter.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&path);
        blocklist_state(&config, &path, &filter)
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))?;
    Ok(Json(result))
}

/// Replace the subscription list. Every URL is validated before it is stored, so
/// a saved source can never become a `file://` read or an option to curl.
pub async fn blocklists_sources(
    State(state): State<AppState>,
    Json(request): Json<SourcesRequest>,
) -> Result<Json<BlocklistState>, ApiError> {
    if request.sources.len() > 64 {
        return Err(ApiError::bad_request("at most 64 blocklist sources"));
    }
    let mut sources = Vec::with_capacity(request.sources.len());
    for source in request.sources {
        blocklists::validate_url(&source.url).map_err(ApiError::bad_request)?;
        let name = source.name.trim();
        if name.is_empty() {
            return Err(ApiError::bad_request("every source needs a name"));
        }
        sources.push(BlocklistSource {
            name: name.chars().take(80).collect(),
            url: source.url.trim().to_string(),
            enabled: source.enabled,
            builtin: source.builtin,
        });
    }

    let ctx = state.network.clone();
    let path = ctx.config_path.clone();
    let filter = ctx.dns_filter.clone();
    let saved = sources.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (mut config, _) = store::load(&path);
        config.dns.blocklists = saved;
        store::save(&path, &config)?;
        Ok::<_, ApiError>(blocklist_state(&config, &path, &filter))
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))??;
    Ok(Json(result))
}

/// Replace the allowlist. Entries are normalised here so the stored document
/// only ever holds names that `compile` can match against.
pub async fn blocklists_allowlist(
    State(state): State<AppState>,
    Json(request): Json<AllowlistRequest>,
) -> Result<Json<BlocklistState>, ApiError> {
    if request.allowlist.len() > 4096 {
        return Err(ApiError::bad_request("at most 4096 allowlist entries"));
    }
    let mut cleaned = Vec::with_capacity(request.allowlist.len());
    for entry in request.allowlist {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let domain = blocklists::normalize_domain(entry).ok_or_else(|| {
            ApiError::bad_request(format!("{entry:?} is not a valid domain name"))
        })?;
        cleaned.push(domain);
    }
    cleaned.sort();
    cleaned.dedup();

    let path = state.network.config_path.clone();
    let filter = state.network.dns_filter.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (mut config, _) = store::load(&path);
        config.dns.allowlist = cleaned;
        store::save(&path, &config)?;
        // Checked at query time, so the new list takes effect on the next
        // packet without recompiling or restarting anything.
        filter.reload(&path, &config.dns);
        Ok::<_, ApiError>(blocklist_state(&config, &path, &filter))
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))??;
    Ok(Json(result))
}

/// Replace custom blocked domains (`always_nxdomain` in Unbound) and reload DNS
/// when Unbound is active on Unix.
pub async fn blocklists_blocked(
    State(state): State<AppState>,
    Json(request): Json<BlockedDomainsRequest>,
) -> Result<Json<BlocklistState>, ApiError> {
    if request.domains.len() > 4096 {
        return Err(ApiError::bad_request("at most 4096 custom blocked domains"));
    }
    let mut cleaned = Vec::with_capacity(request.domains.len());
    for entry in request.domains {
        if let Some(domain) =
            blocklists::parse_custom_rule_line(&entry).map_err(ApiError::bad_request)?
        {
            cleaned.push(domain);
        }
    }
    cleaned.sort();
    cleaned.dedup();

    let path = state.network.config_path.clone();
    let filter = state.network.dns_filter.clone();
    let (blocklist, config) = tokio::task::spawn_blocking(move || {
        let (mut config, _) = store::load(&path);
        config.dns.blocked_domains = cleaned;
        store::save(&path, &config)?;
        Ok::<_, ApiError>((blocklist_state(&config, &path, &filter), config))
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))??;

    if config.dns.filter_active() {
        // The built-in filter folds hand-managed domains into its snapshot, so
        // this is a swap, not a recompile.
        state
            .network
            .dns_filter
            .reload(&state.network.config_path, &config.dns);
    } else if cfg!(unix) && config.dns.enabled {
        let _ = state.network.apply.apply_dns(&config).await;
    }

    Ok(Json(blocklist))
}

/// Fetch every enabled list, compile the packed rule set, and publish it to the
/// live filter.
pub async fn blocklists_update(
    State(state): State<AppState>,
) -> Result<Json<BlocklistUpdateResult>, ApiError> {
    let (total, failed, config) = refresh_blocklists_now(&state).await?;
    let message = if failed == 0 {
        format!("{total} domains compiled")
    } else {
        format!("{total} domains compiled, {failed} list(s) failed")
    };
    let blocklist = blocklist_state(
        &config,
        &state.network.config_path,
        &state.network.dns_filter,
    );

    // In legacy mode the list lives in Unbound's own config, so it still needs
    // a re-render and restart. In filter mode the swap inside the helper was
    // the whole update, and restarting Unbound here would be a pointless outage.
    let message = if config.dns.filter_active() {
        format!("{message} (in-memory filter updated)")
    } else {
        match state.network.apply.apply_dns(&config).await {
            Ok(step) if step.ok => message,
            Ok(step) => format!("{message} (unbound: {})", step.detail),
            Err(err) => format!("{message} (unbound apply failed: {err})"),
        }
    };

    state.audit("dns.blocklist_update", "unbound", &message);
    Ok(Json(BlocklistUpdateResult {
        ok: true,
        message,
        state: blocklist,
    }))
}

/// Is one domain in the compiled blocklist?
pub async fn blocklists_lookup(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<LookupQuery>,
) -> Result<Json<LookupResult>, ApiError> {
    let domain = query.domain.unwrap_or_default();
    let path = state.network.config_path.clone();
    let filter = state.network.dns_filter.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&path);
        let normalized = blocklists::normalize_domain(&domain).unwrap_or_default();
        let allowed =
            normalized.is_empty() || blocklists::is_allowed(&normalized, &config.dns.allowlist);
        // Use the live in-memory snapshot when serving so UI lookups do not
        // re-read `dns-filter.bin` off disk on every query.
        let exact = match filter.contains_exact(&normalized) {
            Some(found) => !normalized.is_empty() && found,
            None => {
                !normalized.is_empty()
                    && blocklists::load_filter_set(&path)
                        .map(|set| set.contains(&normalized))
                        .unwrap_or(false)
            }
        };
        let blocked = !normalized.is_empty()
            && !allowed
            && filter
                .is_blocked(&normalized)
                .unwrap_or_else(|| blocklists::is_blocked(&path, &config.dns.allowlist, &domain));
        LookupResult {
            domain: normalized,
            blocked,
            allowed,
            exact,
        }
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))?;
    Ok(Json(result))
}

/// Fire-and-forget refresh used by the boot path: fetch, compile, save the
/// stats and pack the result, without touching Unbound. The caller hot-swaps the
/// filter separately, so this is the same work `blocklists_update` does minus
/// the HTTP response.
pub async fn refresh_blocklists_now(
    state: &AppState,
) -> Result<(usize, usize, NetworkConfig), ApiError> {
    let ctx = state.network.clone();
    let path = ctx.config_path.clone();
    let filter = ctx.dns_filter.clone();
    tokio::task::spawn_blocking(move || {
        let (mut config, _) = store::load(&path);
        let stats = blocklists::update(&mut config, &path, ctx.runner.as_ref())?;
        store::save(&path, &config)?;
        // Swap the snapshot into the running listener. No restart: the filter
        // binds `:53` and stays up across a refresh.
        filter.reload(&path, &config.dns);
        let failed = stats
            .sources
            .iter()
            .filter(|source| source.status == "failed")
            .count();
        Ok::<_, ApiError>((stats.total, failed, config))
    })
    .await
    .map_err(|err| ApiError::internal(format!("blocklist task failed: {err}")))?
}

/// Daily refresh of the blocklists. Mirrors the SMART scheduler: one ticker for
/// the life of the process, waking often enough to hit the configured hour
/// without a cron dependency.
/// Periodically check that the declared VLANs, bridge members and addresses
/// still exist in the kernel, and heal drift (detached bridge members, a bridge
/// left down, a lost address). This survives unattended package upgrades that
/// restart hostapd/dnsmasq and transient driver resets without the operator
/// having to re-apply the network document.
#[cfg_attr(not(unix), allow(dead_code))]
pub fn spawn_interface_watchdog(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(30));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Boot restore already runs at startup; skip the immediate first tick.
        ticker.tick().await;
        let mut last_alert: Option<std::time::Instant> = None;
        loop {
            ticker.tick().await;
            let ctx = state.network.clone();
            let path = ctx.config_path.clone();
            let result = tokio::task::spawn_blocking(
                move || -> Option<(Vec<String>, Result<String, String>)> {
                    let (config, err) = store::load(&path);
                    // Only heal a valid, non-default document: an operator
                    // mid-edit must not see an unvalidated config enforced.
                    if err.is_some()
                        || config == NetworkConfig::default()
                        || !config.validate().is_empty()
                    {
                        return None;
                    }
                    let drift = networking::apply::interface_drift(&config, ctx.runner.as_ref());
                    if drift.is_empty() {
                        return None;
                    }
                    let healed = networking::apply::heal_interfaces(&config, ctx.runner.as_ref());
                    Some((drift, healed))
                },
            )
            .await;

            let Ok(Some((drift, healed))) = result else {
                continue;
            };
            match healed {
                Ok(detail) => {
                    tracing::warn!(
                        drift = ?drift,
                        detail = %detail,
                        "network interface drift detected and self-healed"
                    );
                    let now = std::time::Instant::now();
                    let recent =
                        last_alert.is_some_and(|at| now.duration_since(at).as_secs() < 600);
                    if !recent {
                        last_alert = Some(now);
                        state
                            .notify
                            .emit(crate::notify::NotificationRequest::warning(
                                "interface_drift",
                                "Network interfaces self-healed",
                                format!(
                                    "Detected drift ({}) and repaired it automatically: {detail}",
                                    drift.join("; ")
                                ),
                            ));
                    }
                }
                Err(err) => {
                    tracing::error!(
                        drift = ?drift,
                        %err,
                        "network interface drift could not be healed"
                    );
                }
            }
        }
    });
}

pub fn spawn_blocklist_scheduler(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(30 * 60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let ctx = state.network.clone();
            let path = ctx.config_path.clone();
            let result = tokio::task::spawn_blocking(
                move || -> Result<Option<(usize, crate::networking::model::NetworkConfig)>, ApiError> {
                    let (mut config, _) = store::load(&path);
                    let stats = BlocklistStats::load(&path);
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|duration| duration.as_secs())
                        .unwrap_or(0);
                    if !blocklists::refresh_due(stats.updated_at, now, blocklists::local_hour()) {
                        return Ok(None);
                    }
                    if !config.dns.blocklists.iter().any(|source| source.enabled) {
                        return Ok(None);
                    }
                    let stats = blocklists::update(&mut config, &path, ctx.runner.as_ref())?;
                    store::save(&path, &config)?;
                    ctx.dns_filter.reload(&path, &config.dns);
                    Ok(Some((stats.total, config)))
                },
            )
            .await;

            match result {
                Ok(Ok(Some((total, config)))) => {
                    // In filter mode the reload above was the whole update. In
                    // legacy mode the list is part of Unbound's config, so it
                    // still needs the re-render and restart.
                    if !config.dns.filter_active()
                        && let Ok(step) = state.network.apply.apply_dns(&config).await
                        && !step.ok
                    {
                        tracing::warn!(detail = %step.detail, "blocklist refreshed but unbound did not restart cleanly");
                    }
                    tracing::info!(domains = total, "scheduled blocklist refresh complete");
                }
                Ok(Ok(None)) => {}
                Ok(Err(err)) => tracing::warn!(%err, "scheduled blocklist refresh failed"),
                Err(err) => tracing::warn!(%err, "blocklist refresh task failed"),
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Connected devices, DNS query log, and live firewall connections
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct WolRequest {
    pub mac: String,
}

#[derive(Serialize)]
pub struct WolResult {
    pub ok: bool,
    pub mac: String,
}

#[derive(Deserialize)]
pub struct DnsQueriesParams {
    #[serde(default = "default_query_limit")]
    pub limit: usize,
}

fn default_query_limit() -> usize {
    200
}

#[derive(Serialize)]
pub struct EnrichedDnsQuery {
    #[serde(flatten)]
    pub entry: DnsQueryEntry,
    pub client_name: Option<String>,
}

#[derive(Serialize)]
pub struct DnsQueriesResponse {
    pub total_queries: u64,
    pub blocked_queries: u64,
    pub paused: bool,
    pub paused_until: u64,
    pub entries: Vec<EnrichedDnsQuery>,
}

#[derive(Deserialize)]
pub struct DnsPauseRequest {
    pub minutes: u64,
}

#[derive(Serialize)]
pub struct DnsPauseResponse {
    pub paused: bool,
    pub paused_until: u64,
}

pub async fn clients(
    State(state): State<AppState>,
) -> Result<Json<Vec<ConnectedClient>>, ApiError> {
    let ctx = state.network.clone();
    let list = tokio::task::spawn_blocking(move || {
        let (cfg, _) = store::load(&ctx.config_path);
        let mut discovered = ctx.discover_clients_cached(&cfg);
        let traffic = ctx
            .traffic_tracker
            .sample(&cfg.lan_networks(), &clients::router_ipv4_addrs(&cfg));
        clients::attach_traffic(&mut discovered, &traffic);
        discovered
    })
    .await
    .map_err(|err| ApiError::internal(format!("client discovery task failed: {err}")))?;
    Ok(Json(list))
}

pub async fn client_presets() -> Json<Vec<AppPresetInfo>> {
    Json(dns_filter::available_app_presets())
}

#[derive(Deserialize)]
pub struct DevicePolicyInput {
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub blocked: bool,
    #[serde(default)]
    pub adblock_mode: ClientAdblockMode,
    #[serde(default)]
    pub blocked_services: Vec<String>,
    #[serde(default)]
    pub custom_blocked_domains: Vec<String>,
    #[serde(default)]
    pub custom_allowed_domains: Vec<String>,
    #[serde(default)]
    pub curfew: CurfewWindow,
    #[serde(default)]
    pub download_kbps: Option<u32>,
    #[serde(default)]
    pub upload_kbps: Option<u32>,
}

#[derive(Serialize)]
pub struct PolicyUpdateResponse {
    pub ok: bool,
    pub mac: String,
    pub blocked_ips: Vec<String>,
    pub nft_synced: bool,
    pub nft_detail: Option<String>,
}

pub async fn update_client_policy(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Path(raw_mac): Path<String>,
    Json(input): Json<DevicePolicyInput>,
) -> Result<Response, ApiError> {
    let mac = MacAddr::parse(&raw_mac)
        .map_err(ApiError::bad_request)?
        .to_string();
    let policy = DevicePolicy {
        mac: mac.clone(),
        label: input.label.trim().to_string(),
        blocked: input.blocked,
        adblock_mode: input.adblock_mode,
        blocked_services: input
            .blocked_services
            .into_iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
        custom_blocked_domains: input
            .custom_blocked_domains
            .into_iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
        custom_allowed_domains: input
            .custom_allowed_domains
            .into_iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
        curfew: input.curfew,
        download_kbps: input.download_kbps.filter(|v| *v > 0),
        upload_kbps: input.upload_kbps.filter(|v| *v > 0),
    };

    let ctx = state.network.clone();
    let audit_path = state.config.audit_path.clone();
    let user = caller.username.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let (mut config, _) = store::load(&ctx.config_path);
        config.device_policies.retain(|existing| {
            MacAddr::parse(&existing.mac)
                .map(|m| m.to_string())
                .unwrap_or_else(|_| existing.mac.to_ascii_lowercase())
                != mac
        });
        if !policy.is_neutral() {
            config.device_policies.push(policy.clone());
        }
        let problems = config.validate();
        if !problems.is_empty() {
            return Ok(invalid(problems));
        }
        store::save(&ctx.config_path, &config)?;

        let discovered = clients::discover(&config, ctx.runner.as_ref());
        let client_rules = clients::build_dns_client_rules(&config, &discovered);
        ctx.dns_filter.set_client_rules(client_rules);
        ctx.invalidate_caches();

        let blocked_ips = clients::blocked_client_ips(&config, &discovered);
        #[cfg_attr(not(unix), allow(unused_variables))]
        let device_caps = clients::device_bandwidth_caps(&config, &discovered);
        #[cfg(unix)]
        let (nft_synced, nft_detail) =
            match clients::sync_blocked_clients(&blocked_ips, ctx.runner.as_ref()) {
                Ok(()) => match clients::sync_device_caps(&device_caps, ctx.runner.as_ref()) {
                    Ok(()) => (true, None),
                    Err(err) => (false, Some(err)),
                },
                Err(err) => (false, Some(err)),
            };
        #[cfg(not(unix))]
        let (nft_synced, nft_detail): (bool, Option<String>) = (true, None);

        let detail = format!(
            "blocked={} mode={:?} services={} curfew={}",
            policy.blocked,
            policy.adblock_mode,
            policy.blocked_services.join(","),
            policy.curfew.enabled
        );
        crate::audit::record(&audit_path, &user, "network.client_policy", &mac, &detail);

        Ok(Json(PolicyUpdateResponse {
            ok: true,
            mac,
            blocked_ips: blocked_ips.into_iter().map(|ip| ip.to_string()).collect(),
            nft_synced,
            nft_detail,
        })
        .into_response())
    })
    .await
    .map_err(|err| ApiError::internal(format!("policy task failed: {err}")))??;

    Ok(outcome)
}

#[derive(Serialize)]
pub struct SqmApplyResponse {
    pub ok: bool,
    pub detail: String,
    pub stats: crate::networking::sqm::SqmLiveStats,
}

/// Live CAKE qdisc stats (`tc -s -j qdisc show`) for WAN egress and IFB ingress.
pub async fn sqm_stats(
    State(state): State<AppState>,
) -> Result<Json<crate::networking::sqm::SqmLiveStats>, ApiError> {
    let ctx = state.network.clone();
    let stats = tokio::task::spawn_blocking(move || {
        let (config, _) = store::load(&ctx.config_path);
        crate::networking::sqm::probe_stats(&config, ctx.runner.as_ref())
    })
    .await
    .map_err(|err| ApiError::internal(format!("sqm stats task failed: {err}")))?;
    Ok(Json(stats))
}

/// Persist SQM QoS settings and apply CAKE + DSCP rules live without triggering firewall rollback.
pub async fn sqm_apply(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Json(sqm): Json<crate::networking::model::SqmConfig>,
) -> Result<Response, ApiError> {
    let ctx = state.network.clone();
    let audit_path = state.config.audit_path.clone();
    let user = caller.username.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let (mut config, _) = store::load(&ctx.config_path);
        config.sqm = sqm;
        let problems = config.validate();
        if !problems.is_empty() {
            return Ok(invalid(problems));
        }
        store::save(&ctx.config_path, &config)?;
        let detail = crate::networking::apply::apply_sqm_live(&config, ctx.runner.as_ref())?;
        ctx.invalidate_caches();
        crate::audit::record(
            &audit_path,
            &user,
            "network.sqm_apply",
            &config.sqm.interface,
            &detail,
        );
        let stats = crate::networking::sqm::probe_stats(&config, ctx.runner.as_ref());
        Ok(Json(SqmApplyResponse {
            ok: true,
            detail,
            stats,
        })
        .into_response())
    })
    .await
    .map_err(|err| ApiError::internal(format!("sqm apply task failed: {err}")))??;

    Ok(outcome)
}

/// Evaluate device curfews and refresh IP-bound DNS/nftables client policies every 60s.
pub fn spawn_curfew_scheduler(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_blocked: Option<Vec<std::net::Ipv4Addr>> = None;
        loop {
            ticker.tick().await;
            let ctx = state.network.clone();
            let prev = last_blocked.clone();
            let result = tokio::task::spawn_blocking(move || {
                let (config, _) = store::load(&ctx.config_path);
                if config.device_policies.is_empty() && prev.as_ref().is_none_or(Vec::is_empty) {
                    return prev;
                }
                let discovered = clients::discover(&config, ctx.runner.as_ref());
                let client_rules = clients::build_dns_client_rules(&config, &discovered);
                ctx.dns_filter.set_client_rules(client_rules);

                let blocked_ips = clients::blocked_client_ips(&config, &discovered);
                if prev.as_ref() != Some(&blocked_ips) {
                    #[cfg(unix)]
                    if let Err(err) =
                        clients::sync_blocked_clients(&blocked_ips, ctx.runner.as_ref())
                    {
                        tracing::warn!(%err, "failed to sync @blocked_clients curfew set");
                    }
                }
                Some(blocked_ips)
            })
            .await;

            if let Ok(next) = result {
                last_blocked = next;
            }
        }
    });
}

pub async fn wake_on_lan(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Json(body): Json<WolRequest>,
) -> Result<Json<WolResult>, ApiError> {
    let mac_input = body.mac;
    let mac = tokio::task::spawn_blocking(move || clients::send_wol(&mac_input))
        .await
        .map_err(|err| ApiError::internal(format!("wol task failed: {err}")))??;
    crate::audit::record(
        &state.config.audit_path,
        &caller.username,
        "network.wol",
        &mac,
        "sent Wake-on-LAN magic packet",
    );
    Ok(Json(WolResult { ok: true, mac }))
}

pub async fn dns_queries(
    State(state): State<AppState>,
    Query(params): Query<DnsQueriesParams>,
) -> Result<Json<DnsQueriesResponse>, ApiError> {
    let snap = state.network.dns_filter.query_snapshot(params.limit);
    let ctx = state.network.clone();
    let client_list = tokio::task::spawn_blocking(move || {
        let (cfg, _) = store::load(&ctx.config_path);
        clients::discover(&cfg, ctx.runner.as_ref())
    })
    .await
    .unwrap_or_default();

    let ip_names: std::collections::HashMap<String, String> = client_list
        .into_iter()
        .filter(|c| !c.ip.is_empty())
        .filter_map(|c| {
            let name = c
                .pinned_name
                .filter(|n| !n.is_empty())
                .or_else(|| (!c.hostname.is_empty()).then_some(c.hostname))?;
            Some((c.ip, name))
        })
        .collect();

    let entries = snap
        .entries
        .into_iter()
        .map(|entry| {
            let client_name = ip_names.get(&entry.client_ip).cloned();
            EnrichedDnsQuery { entry, client_name }
        })
        .collect();

    Ok(Json(DnsQueriesResponse {
        total_queries: snap.total_queries,
        blocked_queries: snap.blocked_queries,
        paused: snap.paused,
        paused_until: snap.paused_until,
        entries,
    }))
}

pub async fn dns_pause(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Json(body): Json<DnsPauseRequest>,
) -> Json<DnsPauseResponse> {
    let mins = body.minutes.min(24 * 60);
    let paused_until = state.network.dns_filter.pause_for(mins.saturating_mul(60));
    crate::audit::record(
        &state.config.audit_path,
        &caller.username,
        "network.dns_pause",
        if mins == 0 { "resume" } else { "pause" },
        &format!("{mins}m"),
    );
    Json(DnsPauseResponse {
        paused: paused_until > 0,
        paused_until,
    })
}

pub async fn firewall_connections(
    State(state): State<AppState>,
) -> Result<Json<FirewallConnectionsReport>, ApiError> {
    let runner = state.network.runner.clone();
    let report = tokio::task::spawn_blocking(move || conntrack::probe(runner.as_ref()))
        .await
        .map_err(|err| ApiError::internal(format!("conntrack probe task failed: {err}")))?;
    Ok(Json(report))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Store the document, then gather the fresh state around it.
async fn persist(ctx: &NetworkContext, config: &NetworkConfig) -> Result<(), ApiError> {
    let path = ctx.config_path.clone();
    let config = config.clone();
    tokio::task::spawn_blocking(move || store::save(&path, &config))
        .await
        .map_err(|err| ApiError::internal(format!("config save task failed: {err}")))?
}

fn annotate_cert_usage(certificates: &mut [CertInfo], proxy_path: &std::path::Path) {
    let (proxy_cfg, _) = crate::proxy::load(proxy_path);
    for cert in certificates.iter_mut() {
        cert.used_by_routes = proxy_cfg
            .routes
            .iter()
            .filter(|r| {
                r.enabled
                    && r.tls == crate::proxy::ProxyTls::Cert
                    && r.tls_cert.as_deref().map(str::trim) == Some(cert.name.as_str())
            })
            .map(|r| r.hostname.clone())
            .collect();
    }
}

async fn collect(
    ctx: NetworkContext,
    proxy_path: std::path::PathBuf,
) -> Result<NetworkState, ApiError> {
    // Take the pending firewall window before moving the context into the task.
    let pending = ctx.apply.pending().await;

    tokio::task::spawn_blocking(move || {
        let (config, config_error) = store::load(&ctx.config_path);
        let problems = config.validate();
        let (interfaces, status) = ctx.probe_cached(&config);
        let mut certificates = certs::list(&config, ctx.runner.as_ref());
        annotate_cert_usage(&mut certificates, &proxy_path);
        NetworkState {
            config,
            problems,
            config_error,
            interfaces,
            status,
            certificates,
            pending,
        }
    })
    .await
    .map_err(|err| ApiError::internal(format!("network probe failed: {err}")))
}

fn invalid(problems: Vec<Problem>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ValidationError {
            error: "configuration is not valid".to_string(),
            problems,
        }),
    )
        .into_response()
}
