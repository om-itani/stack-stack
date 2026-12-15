//! HTTP surface for the outbound VPN.
//!
//! Read and write the provider document, list what can be routed, and hand back
//! the generated compose. Nothing here starts or stops a container: the caller
//! gets a compose document and deploys it through the existing stack path, so a
//! tunnel failure can never leave stack-stack itself unreachable.

use axum::Json;
use axum::extract::State;
use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};

use crate::containers::host;
use crate::error::ApiError;
use crate::services::vpn_outbound::{
    self, OutboundConfig, Provider, RoutedWorkload,
};
use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct OutboundState {
    pub config: OutboundConfig,
    pub problems: Vec<crate::networking::model::Problem>,
    /// Providers that can be chosen, with the credential fields each needs.
    pub providers: &'static [Provider],
    /// Docker containers that could be routed, with the ports the sidecar should
    /// publish on their behalf.
    pub candidates: Vec<Candidate>,
    /// The compose document the current config would deploy.
    pub compose: String,
    /// Plain explanation of what is not routable, so the UI can say it once.
    pub limitations: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Candidate {
    pub name: String,
    pub running: bool,
    pub ports: Vec<u16>,
}

pub async fn state(State(state): State<AppState>) -> Json<OutboundState> {
    let config = vpn_outbound::load(&state.vpn_outbound_path);
    let problems = vpn_outbound::validate(&config);

    // An empty host/installed/apps triple is enough: this only needs the
    // container names and published ports, not app-store metadata.
    let candidates = match state.docker.list("", &[], &[]).await {
        Ok(containers) => containers
            .into_iter()
            .map(|c| {
                let name = c.name.trim_start_matches('/').to_string();
                let ports = c
                    .ports
                    .iter()
                    .filter_map(|p| p.public.or(Some(p.private)))
                    .collect();
                Candidate {
                    name,
                    running: c.state == "running",
                    ports,
                }
            })
            .filter(|c| c.name != vpn_outbound::SIDECAR_NAME)
            .collect(),
        // Docker being unavailable must not make the page fail; an empty
        // candidate list with the reason is more useful than an error.
        Err(_) => Vec::new(),
    };

    let workloads: Vec<RoutedWorkload> = config
        .routed
        .iter()
        .map(|name| {
            let ports = candidates
                .iter()
                .find(|c| &c.name == name)
                .map(|c| c.ports.iter().map(|p| (*p, *p)).collect())
                .unwrap_or_default();
            RoutedWorkload {
                name: name.clone(),
                ports,
            }
        })
        .collect();
    let compose = vpn_outbound::render_compose(&config, &workloads);

    Json(OutboundState {
        config,
        problems,
        providers: vpn_outbound::PROVIDERS,
        candidates,
        compose,
        limitations: vec![
            "Only Docker containers can be routed. An LXC guest has its own network namespace, so it cannot be joined to the tunnel this way.".to_string(),
            "A routed container loses its own published ports; the tunnel publishes them instead.".to_string(),
            "WireGuard credentials are stored in the secrets store and referenced as {{secret.NAME}}, never written into the compose file.".to_string(),
        ],
    })
}

#[derive(Debug, Deserialize)]
pub struct SaveRequest {
    pub config: OutboundConfig,
}

pub async fn save(
    State(state): State<AppState>,
    Json(request): Json<SaveRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let problems = vpn_outbound::validate(&request.config);
    if !problems.is_empty() {
        return Err(ApiError::bad_request(
            problems
                .iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("; "),
        ));
    }
    vpn_outbound::save(&state.vpn_outbound_path, &request.config)?;
    tracing::info!(
        provider = %request.config.provider,
        routed = request.config.routed.len(),
        "outbound VPN configuration saved"
    );
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Serialize)]
pub struct SecretStatus {
    pub name: String,
    pub present: bool,
}

/// Which of the chosen provider's credentials are already in the secrets store.
///
/// Only names and a boolean — the values never leave the server, and the page
/// needs to know whether to prompt for a key without ever seeing it.
pub async fn credential_status(State(state): State<AppState>) -> Json<Vec<SecretStatus>> {
    let config = vpn_outbound::load(&state.vpn_outbound_path);
    let stored = crate::services::secrets::load_secrets(std::path::Path::new(
        &state.config.app_secrets_path,
    ));

    let names: Vec<String> = vpn_outbound::provider(&config.provider)
        .map(|p| {
            p.fields
                .iter()
                .map(|f| f.secret_hint.to_string())
                .collect()
        })
        .unwrap_or_default();

    Json(
        names
            .into_iter()
            .map(|name| SecretStatus {
                present: stored.secrets.contains_key(&name),
                name,
            })
            .collect(),
    )
}

/// The compose document alone, for a client that wants to deploy it elsewhere.
pub async fn compose(State(state): State<AppState>) -> impl IntoResponse {
    let config = vpn_outbound::load(&state.vpn_outbound_path);
    let yaml = vpn_outbound::render_compose(&config, &[]);
    (
        [(axum::http::header::CONTENT_TYPE, "text/yaml; charset=utf-8")],
        yaml,
    )
}

/// Convenience so the page can show the endpoint this machine would be reached
/// on, which is what a provider's allow-list usually needs.
pub async fn endpoint() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "public_ip_hint": host::detect().ip }))
}

#[derive(Debug, Deserialize)]
pub struct ParseConfRequest {
    pub conf: String,
}

#[derive(Debug, Serialize)]
pub struct ParseConfResponse {
    pub ok: bool,
    pub private_key_stored: bool,
    pub wireguard: vpn_outbound::WireGuardClientFields,
}

/// Parse a pasted WireGuard `.conf` (`[Interface]`/`[Peer]`), save any `PrivateKey`
/// directly into `secrets.json` (`CUSTOM_WG_KEY`), and return sanitized fields.
pub async fn parse_conf(
    State(state): State<AppState>,
    Json(req): Json<ParseConfRequest>,
) -> Result<Json<ParseConfResponse>, ApiError> {
    let raw = req.conf;
    let secrets_path = std::path::PathBuf::from(&state.config.app_secrets_path);
    let (private_key_stored, fields) = tokio::task::spawn_blocking(move || {
        let (priv_key, fields) = vpn_outbound::parse_wireguard_conf(&raw)?;
        let mut stored_key = false;
        if let Some(key) = priv_key {
            let mut secrets = crate::services::secrets::load_secrets(&secrets_path);
            secrets.secrets.insert("CUSTOM_WG_KEY".to_string(), key);
            crate::services::secrets::save_secrets(&secrets_path, &secrets)?;
            stored_key = true;
        }
        Ok::<_, ApiError>((stored_key, fields))
    })
    .await
    .map_err(|err| ApiError::internal(format!("parse-conf task failed: {err}")))??;

    Ok(Json(ParseConfResponse {
        ok: true,
        private_key_stored,
        wireguard: fields,
    }))
}

#[derive(Debug, Deserialize)]
pub struct DeploySidecarRequest {
    pub action: String,
}

#[derive(Debug, Serialize)]
pub struct DeploySidecarResponse {
    pub ok: bool,
    pub output: String,
}

/// Deploy or tear down the isolated `stack-stack-vpn` Gluetun Docker sidecar.
pub async fn deploy(
    State(state): State<AppState>,
    Json(req): Json<DeploySidecarRequest>,
) -> Result<Json<DeploySidecarResponse>, ApiError> {
    let action = req.action.trim().to_ascii_lowercase();
    if action == "down" || action == "stop" {
        let output =
            crate::containers::store::remove_stack(&state.config, vpn_outbound::SIDECAR_NAME, false)
                .await?;
        let mut cfg = vpn_outbound::load(&state.vpn_outbound_path);
        cfg.enabled = false;
        let _ = vpn_outbound::save(&state.vpn_outbound_path, &cfg);
        return Ok(Json(DeploySidecarResponse { ok: true, output }));
    }

    let mut config = vpn_outbound::load(&state.vpn_outbound_path);
    config.enabled = true;
    let problems = vpn_outbound::validate(&config);
    if !problems.is_empty() {
        return Err(ApiError::bad_request(
            problems
                .iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("; "),
        ));
    }

    let secrets =
        crate::services::secrets::load_secrets(std::path::Path::new(&state.config.app_secrets_path));
    if let Some(prov) = vpn_outbound::provider(&config.provider) {
        for field in prov.fields {
            if !secrets.secrets.contains_key(field.secret_hint) {
                return Err(ApiError::bad_request(format!(
                    "missing credential secret {}; import a .conf or save credentials first",
                    field.secret_hint
                )));
            }
        }
    }

    let containers = state.docker.list("", &[], &[]).await.unwrap_or_default();
    let mut ports: Vec<(u16, u16)> = Vec::new();
    for name in &config.routed {
        if let Some(c) = containers
            .iter()
            .find(|c| c.name.trim_start_matches('/') == name)
        {
            for p in &c.ports {
                let host_p = p.public.unwrap_or(p.private);
                if host_p != 8000 && !ports.contains(&(host_p, p.private)) {
                    ports.push((host_p, p.private));
                }
            }
        }
    }

    let yaml = vpn_outbound::render_sidecar_only_compose(&config, &ports);
    let output =
        crate::containers::store::deploy_stack(&state.config, vpn_outbound::SIDECAR_NAME, &yaml)
            .await?;
    vpn_outbound::save(&state.vpn_outbound_path, &config)?;
    Ok(Json(DeploySidecarResponse { ok: true, output }))
}

#[derive(Debug, Serialize)]
pub struct SidecarStatusResponse {
    pub container_running: bool,
    pub tunnel_status: Option<String>,
    pub public_ip: Option<String>,
    pub country: Option<String>,
    pub city: Option<String>,
}

/// Probe `stack-stack-vpn` container state and Gluetun's loopback control endpoint (`:8000`).
pub async fn sidecar_status(State(state): State<AppState>) -> Json<SidecarStatusResponse> {
    let container_running = state
        .docker
        .list("", &[], &[])
        .await
        .map(|list| {
            list.into_iter().any(|c| {
                c.name.trim_start_matches('/') == vpn_outbound::SIDECAR_NAME
                    && c.state == "running"
            })
        })
        .unwrap_or(false);

    if !container_running {
        return Json(SidecarStatusResponse {
            container_running: false,
            tunnel_status: None,
            public_ip: None,
            country: None,
            city: None,
        });
    }

    let probe = tokio::task::spawn_blocking(|| {
        let ip_json = probe_gluetun_json("http://127.0.0.1:8000/v1/publicip/ip");
        let vpn_json = probe_gluetun_json("http://127.0.0.1:8000/v1/vpn/status");
        (ip_json, vpn_json)
    })
    .await
    .ok();

    let (ip_json, vpn_json) = probe.unwrap_or((None, None));
    let tunnel_status = vpn_json
        .as_ref()
        .and_then(|v| v.get("status").and_then(|s| s.as_str()).map(str::to_string));
    let public_ip = ip_json
        .as_ref()
        .and_then(|v| v.get("public_ip").and_then(|s| s.as_str()).map(str::to_string));
    let country = ip_json
        .as_ref()
        .and_then(|v| v.get("country").and_then(|s| s.as_str()).map(str::to_string));
    let city = ip_json
        .as_ref()
        .and_then(|v| v.get("city").and_then(|s| s.as_str()).map(str::to_string));

    Json(SidecarStatusResponse {
        container_running: true,
        tunnel_status,
        public_ip,
        country,
        city,
    })
}

fn probe_gluetun_json(url: &str) -> Option<serde_json::Value> {
    let out = std::process::Command::new("curl")
        .args(["-s", "--max-time", "2", url])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice(&out.stdout).ok()
}
