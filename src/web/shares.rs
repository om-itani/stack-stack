//! HTTP surface for Samba and NFS shares.
//!
//! One page, two documents. Each GET returns the document, its live validation,
//! the rendered config (so the operator sees exactly what will be written) and
//! the service's own reported state. Applying validates, writes, checks with the
//! tool's parser and restarts — reporting a step for each.

use std::path::{Path, PathBuf};

use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::networking::apply::StepResult;
use crate::networking::ipmath::Ipv4Net;
use crate::networking::model::Problem;
use crate::networking::store;
use crate::services::nfs::{self, ActiveExport, NfsConfig};
use crate::services::samba::{self, SmbConfig, SmbUserStatus};
use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct SambaState {
    pub config: SmbConfig,
    pub problems: Vec<Problem>,
    pub config_error: Option<String>,
    /// Exactly what `smb.conf` will contain.
    pub preview: String,
    pub lan_cidr: Option<String>,
    pub available_interfaces: Vec<String>,
    pub users: Vec<SmbUserStatus>,
    /// Set when `pdbedit` could not be run (Samba not installed).
    pub users_error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct NfsState {
    pub config: NfsConfig,
    pub problems: Vec<Problem>,
    pub config_error: Option<String>,
    pub preview: String,
    pub active: Vec<ActiveExport>,
    pub active_error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SharesReport<T> {
    pub state: T,
    pub steps: Vec<StepResult>,
}

#[derive(Deserialize)]
pub struct UserRequest {
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Serialize)]
pub struct OkResult {
    pub ok: bool,
}

#[derive(Serialize)]
struct ValidationError {
    error: String,
    problems: Vec<Problem>,
}

// ---------------------------------------------------------------------------
// Samba
// ---------------------------------------------------------------------------

async fn collect_samba_async(state: &AppState) -> Result<SambaState, ApiError> {
    let owned = state.clone();
    tokio::task::spawn_blocking(move || collect_samba(&owned))
        .await
        .map_err(|err| ApiError::internal(format!("samba probe failed: {err}")))
}

async fn collect_nfs_async(state: &AppState) -> Result<NfsState, ApiError> {
    let owned = state.clone();
    tokio::task::spawn_blocking(move || collect_nfs(&owned))
        .await
        .map_err(|err| ApiError::internal(format!("nfs probe failed: {err}")))
}

pub async fn samba_state(State(state): State<AppState>) -> Result<Json<SambaState>, ApiError> {
    Ok(Json(collect_samba_async(&state).await?))
}

pub async fn samba_save(
    State(state): State<AppState>,
    Json(mut config): Json<SmbConfig>,
) -> Result<Response, ApiError> {
    sync_samba_users(&state, &mut config);
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid("samba configuration is not valid", problems));
    }
    let path = state.samba.config_path.clone();
    let runner = state.samba.runner.clone();
    let enabled = config.enabled;
    let for_write = config.clone();
    tokio::task::spawn_blocking(move || {
        samba::save(&path, &for_write)?;
        if enabled {
            let _ = samba::open_firewall(runner.as_ref());
        } else {
            let _ = samba::close_firewall(runner.as_ref());
        }
        Ok::<(), ApiError>(())
    })
    .await
    .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;
    Ok(Json(collect_samba_async(&state).await?).into_response())
}

pub async fn samba_apply(
    State(state): State<AppState>,
    Json(mut config): Json<SmbConfig>,
) -> Result<Response, ApiError> {
    sync_samba_users(&state, &mut config);
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid("samba configuration is not valid", problems));
    }
    let path = state.samba.config_path.clone();
    let for_write = config.clone();
    tokio::task::spawn_blocking(move || samba::save(&path, &for_write))
        .await
        .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;

    let lan_cidr = lan_cidr(&state);
    let steps = samba::apply(&state.samba, &config, lan_cidr).await;
    Ok(Json(SharesReport {
        state: collect_samba_async(&state).await?,
        steps,
    })
    .into_response())
}

pub async fn samba_set_user(
    State(state): State<AppState>,
    Json(request): Json<UserRequest>,
) -> Result<Json<OkResult>, ApiError> {
    let runner = state.samba.runner.clone();
    let username = request.username.trim().to_string();
    if username.is_empty() {
        return Err(ApiError::bad_request("a username is required"));
    }
    let password = request.password;
    let enabled = request.enabled;

    tokio::task::spawn_blocking(move || {
        if let Some(password) = password.as_deref().filter(|value| !value.is_empty()) {
            samba::set_password(runner.as_ref(), &username, password)?;
        }
        if let Some(enabled) = enabled {
            samba::set_enabled(runner.as_ref(), &username, enabled)?;
        }
        Ok::<(), ApiError>(())
    })
    .await
    .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;

    let path = state.samba.config_path.clone();
    let uname = request.username.trim().to_string();
    tokio::task::spawn_blocking(move || {
        let (mut config, _) = samba::load(Path::new(&path));
        if !config.users.iter().any(|u| u.username == uname) {
            config.users.push(samba::SmbUser {
                username: uname,
                enabled: true,
            });
            // Surface a write failure: the account exists in Samba's passdb but
            // would silently not appear in the managed document.
            samba::save(&path, &config)?;
        }
        Ok::<(), ApiError>(())
    })
    .await
    .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;

    Ok(Json(OkResult { ok: true }))
}

pub async fn samba_remove_user(
    State(state): State<AppState>,
    AxumPath(username): AxumPath<String>,
) -> Result<Json<OkResult>, ApiError> {
    let runner = state.samba.runner.clone();
    let uname_for_delete = username.clone();
    tokio::task::spawn_blocking(move || samba::delete_user(runner.as_ref(), &uname_for_delete))
        .await
        .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;

    let path = state.samba.config_path.clone();
    let uname = username.clone();
    tokio::task::spawn_blocking(move || {
        let (mut config, _) = samba::load(Path::new(&path));
        let had_user = config.users.iter().any(|u| u.username == uname);
        if had_user {
            config.users.retain(|u| u.username != uname);
            for share in &mut config.shares {
                share.valid_users.retain(|u| u != &uname);
                if share.force_user.as_deref() == Some(&uname) {
                    share.force_user = None;
                }
            }
            samba::save(&path, &config)?;
        }
        Ok::<(), ApiError>(())
    })
    .await
    .map_err(|err| ApiError::internal(format!("samba task failed: {err}")))??;

    Ok(Json(OkResult { ok: true }))
}

pub async fn samba_ensure_firewall(
    State(state): State<AppState>,
) -> Result<Json<OkResult>, ApiError> {
    let runner = state.samba.runner.clone();
    tokio::task::spawn_blocking(move || {
        let _ = samba::open_firewall(runner.as_ref());
        Ok::<(), ApiError>(())
    })
    .await
    .map_err(|err| ApiError::internal(format!("firewall task failed: {err}")))??;

    Ok(Json(OkResult { ok: true }))
}

pub async fn nfs_state(State(state): State<AppState>) -> Result<Json<NfsState>, ApiError> {
    Ok(Json(collect_nfs_async(&state).await?))
}

pub async fn nfs_save(
    State(state): State<AppState>,
    Json(config): Json<NfsConfig>,
) -> Result<Response, ApiError> {
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid("nfs configuration is not valid", problems));
    }
    let path = state.nfs.config_path.clone();
    let for_write = config.clone();
    tokio::task::spawn_blocking(move || nfs::save(&path, &for_write))
        .await
        .map_err(|err| ApiError::internal(format!("nfs task failed: {err}")))??;
    Ok(Json(collect_nfs_async(&state).await?).into_response())
}

pub async fn nfs_apply(
    State(state): State<AppState>,
    Json(config): Json<NfsConfig>,
) -> Result<Response, ApiError> {
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid("nfs configuration is not valid", problems));
    }
    let path = state.nfs.config_path.clone();
    let for_write = config.clone();
    tokio::task::spawn_blocking(move || nfs::save(&path, &for_write))
        .await
        .map_err(|err| ApiError::internal(format!("nfs task failed: {err}")))??;

    let steps = nfs::apply(&state.nfs, &config).await;
    Ok(Json(SharesReport {
        state: collect_nfs_async(&state).await?,
        steps,
    })
    .into_response())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn sync_samba_users(state: &AppState, config: &mut SmbConfig) {
    if let Ok(users) = samba::list_users(state.samba.runner.as_ref()) {
        for u in users {
            if !config
                .users
                .iter()
                .any(|existing| existing.username == u.username)
            {
                config.users.push(samba::SmbUser {
                    username: u.username,
                    enabled: true,
                });
            }
        }
    }
    for share in &config.shares {
        for vu in &share.valid_users {
            if !config.users.iter().any(|existing| &existing.username == vu) {
                config.users.push(samba::SmbUser {
                    username: vu.clone(),
                    enabled: true,
                });
            }
        }
        if let Some(fu) = &share.force_user
            && !fu.trim().is_empty()
            && !config.users.iter().any(|existing| &existing.username == fu)
        {
            config.users.push(samba::SmbUser {
                username: fu.clone(),
                enabled: true,
            });
        }
    }
}

fn collect_samba(state: &AppState) -> SambaState {
    let path = Path::new(&state.samba.config_path);
    let (mut config, config_error) = samba::load(path);
    sync_samba_users(state, &mut config);
    let problems = config.validate();
    let lan = lan_cidr(state);
    let preview = samba::render(&config, lan.as_deref());
    let (users, users_error) = match samba::list_users(state.samba.runner.as_ref()) {
        Ok(users) => (users, None),
        Err(err) => (Vec::new(), Some(err)),
    };
    let ifaces = crate::networking::interfaces::discover(state.samba.runner.as_ref());
    let available_interfaces = ifaces
        .into_iter()
        .filter(|i| {
            i.kind != crate::networking::interfaces::InterfaceKind::Loopback
                && !i.name.starts_with("veth")
                && !i.name.starts_with("virbr")
        })
        .map(|i| i.name)
        .collect();

    SambaState {
        config,
        problems,
        config_error,
        preview,
        lan_cidr: lan,
        available_interfaces,
        users,
        users_error,
    }
}

fn collect_nfs(state: &AppState) -> NfsState {
    let path = Path::new(&state.nfs.config_path);
    let (config, config_error) = nfs::load(path);
    let problems = config.validate();
    let preview = config.render();
    let (active, active_error) = match nfs::active_exports(state.nfs.runner.as_ref()) {
        Ok(active) => (active, None),
        Err(err) => (Vec::new(), Some(err)),
    };
    NfsState {
        config,
        problems,
        config_error,
        preview,
        active,
        active_error,
    }
}

/// The LAN network in CIDR form, from the router document or the host's primary
/// private network interface. Used for Samba's `hosts allow`.
fn lan_cidr(state: &AppState) -> Option<String> {
    let mut cidrs = Vec::new();
    let path = PathBuf::from(&state.config.network_path);
    let (config, _) = store::load(&path);
    for bridge in &config.bridges {
        if let Some(address) = bridge.address.as_deref()
            && let Ok(net) = Ipv4Net::parse(address)
        {
            let cidr = net.network_cidr();
            if !cidrs.contains(&cidr) {
                cidrs.push(cidr);
            }
        }
    }
    for iface in &config.interfaces {
        if let Some(address) = iface.address.as_deref()
            && let Ok(net) = Ipv4Net::parse(address)
        {
            let cidr = net.network_cidr();
            if !cidrs.contains(&cidr) {
                cidrs.push(cidr);
            }
        }
    }
    let interfaces = crate::networking::interfaces::discover(state.samba.runner.as_ref());
    for iface in interfaces {
        if iface.kind == crate::networking::interfaces::InterfaceKind::Loopback
            || iface.name.starts_with("br-")
            || iface.name.starts_with("docker")
            || iface.name.starts_with("veth")
            || iface.name.starts_with("virbr")
        {
            continue;
        }
        for addr in iface.addresses {
            if (addr.scope == "global" || addr.scope.is_empty())
                && let Ok(net) = Ipv4Net::parse(&addr.cidr)
            {
                let octets = net.addr().octets();
                if octets[0] == 10
                    || (octets[0] == 172 && (16..=31).contains(&octets[1]))
                    || (octets[0] == 192 && octets[1] == 168)
                {
                    let cidr = net.network_cidr();
                    if !cidrs.contains(&cidr) {
                        cidrs.push(cidr);
                    }
                }
            }
        }
    }
    for private in ["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "127.0.0.1"] {
        if !cidrs.iter().any(|c| c == private) {
            cidrs.push(private.to_string());
        }
    }
    Some(cidrs.join(" "))
}

fn invalid(error: &str, problems: Vec<Problem>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ValidationError {
            error: error.to_string(),
            problems,
        }),
    )
        .into_response()
}
