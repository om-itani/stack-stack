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
