//! HTTP surface for the outbound VPN.
//!
//! Read and write the provider document, list what can be routed, and hand back
//! the generated compose. Nothing here starts or stops a container: the caller
//! gets a compose document and deploys it through the existing stack path, so a
//! tunnel failure can never leave stack-stack itself unreachable.

use std::path::Path;

use axum::Json;
use axum::extract::State;
use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};

use crate::containers::host;
use crate::error::ApiError;
use crate::services::vpn_outbound::{self, OutboundConfig, Provider, RoutedWorkload};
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
            "Per-container mode can route any Docker container. An LXC guest has its own network namespace, so use Whole server + LAN mode when you want LXC guests or LAN devices covered too.".to_string(),
            "A routed container in Per-container mode loses its own published ports; the VPN tunnel publishes them on its behalf.".to_string(),
            "WireGuard credentials stay in the 0600 secrets store ({{secret.CUSTOM_WG_KEY}}) and are never written in plaintext to compose files.".to_string(),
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
        .map(|p| p.fields.iter().map(|f| f.secret_hint.to_string()).collect())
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
    pub preshared_key_stored: bool,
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
    let (private_key_stored, preshared_key_stored, fields) =
        tokio::task::spawn_blocking(move || {
            let (priv_key, psk, fields) = vpn_outbound::parse_wireguard_conf(&raw)?;
            let mut secrets = crate::services::secrets::load_secrets(&secrets_path);
            let mut stored_key = false;
            if let Some(key) = priv_key {
                secrets.secrets.insert("CUSTOM_WG_KEY".to_string(), key);
                stored_key = true;
            }
            let stored_psk = if let Some(key) = psk {
                secrets.secrets.insert("CUSTOM_WG_PSK".to_string(), key);
                true
            } else {
                secrets.secrets.remove("CUSTOM_WG_PSK");
                false
            };
            crate::services::secrets::save_secrets(&secrets_path, &secrets)?;
            Ok::<_, ApiError>((stored_key, stored_psk, fields))
        })
        .await
        .map_err(|err| ApiError::internal(format!("parse-conf task failed: {err}")))??;

    Ok(Json(ParseConfResponse {
        ok: true,
        private_key_stored,
        preshared_key_stored,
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

/// Start or stop the outbound VPN tunnel (`containers` Gluetun or `server` `wg-out`).
pub async fn deploy(
    State(state): State<AppState>,
    Json(req): Json<DeploySidecarRequest>,
) -> Result<Json<DeploySidecarResponse>, ApiError> {
    let action = req.action.trim().to_ascii_lowercase();
    if action == "down" || action == "stop" {
        let mut out_parts = Vec::new();
        let _ = stop_host_wg().await;
        if let Ok(output) =
            crate::containers::store::remove_stack(&state.config, vpn_outbound::SIDECAR_NAME, false)
                .await
            && !output.trim().is_empty()
        {
            out_parts.push(output);
        }
        let mut cfg = vpn_outbound::load(&state.vpn_outbound_path);
        cfg.enabled = false;
        let _ = vpn_outbound::save(&state.vpn_outbound_path, &cfg);
        return Ok(Json(DeploySidecarResponse {
            ok: true,
            output: if out_parts.is_empty() {
                "Outbound VPN stopped".to_string()
            } else {
                out_parts.join("\n")
            },
        }));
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

    let secrets = crate::services::secrets::load_secrets(std::path::Path::new(
        &state.config.app_secrets_path,
    ));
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
    if config.provider == "custom"
        && config
            .wireguard
            .as_ref()
            .is_some_and(|wg| wg.preshared_key_configured)
        && !secrets.secrets.contains_key("CUSTOM_WG_PSK")
    {
        return Err(ApiError::bad_request(
            "missing credential secret CUSTOM_WG_PSK; import the WireGuard .conf again",
        ));
    }

    if config.effective_scope() == "server" {
        // Avoid two active WireGuard sessions with the same client key/address.
        let _ = crate::containers::store::remove_stack(
            &state.config,
            vpn_outbound::SIDECAR_NAME,
            false,
        )
        .await;
        let priv_key = secrets
            .secrets
            .get("CUSTOM_WG_KEY")
            .map(String::as_str)
            .unwrap_or("");
        let psk = secrets.secrets.get("CUSTOM_WG_PSK").map(String::as_str);
        let conf_text = vpn_outbound::render_host_wg_conf(&config, priv_key, psk)?;
        let output = start_host_wg(conf_text).await?;
        vpn_outbound::save(&state.vpn_outbound_path, &config)?;
        return Ok(Json(DeploySidecarResponse { ok: true, output }));
    }

    // Per-container mode: bring down host-wide wg-out if it was active so
    // the container tunnel owns the WireGuard peer cleanly.
    let _ = stop_host_wg().await;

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
    // Preserve ONLY actually published ports (`p.public`) already on
    // `stack-stack-vpn`, ignoring Gluetun's unmapped EXPOSE proxy ports
    // (8888, 8388) and loopback control server (8000).
    if let Some(sc) = containers
        .iter()
        .find(|c| c.name.trim_start_matches('/') == vpn_outbound::SIDECAR_NAME)
    {
        for p in &sc.ports {
            if let Some(host_p) = p.public
                && host_p != 8000
                && host_p != 8888
                && host_p != 8388
                && !ports.contains(&(host_p, p.private))
            {
                ports.push((host_p, p.private));
            }
        }
    }
    let existing_compose = std::path::Path::new(&state.config.stacks_dir)
        .join(vpn_outbound::SIDECAR_NAME)
        .join("docker-compose.yml");
    if let Ok(raw) = std::fs::read_to_string(&existing_compose) {
        for (hp, cp) in parse_compose_ports(&raw) {
            if hp != 8000 && hp != 8888 && hp != 8388 && !ports.contains(&(hp, cp)) {
                ports.push((hp, cp));
            }
        }
    }
    let dependent_stacks =
        find_vpn_dependent_stacks(std::path::Path::new(&state.config.stacks_dir));
    for (_, _, webui_ports) in &dependent_stacks {
        for p in webui_ports {
            if !ports.contains(&(*p, *p)) {
                ports.push((*p, *p));
            }
        }
    }

    let has_media_net = tokio::task::spawn_blocking(|| {
        std::process::Command::new("docker")
            .args(["network", "inspect", "media_media"])
            .output()
            .is_ok_and(|o| o.status.success())
    })
    .await
    .unwrap_or(false);
    let extra_nets: Vec<&str> = if has_media_net {
        vec!["media_media"]
    } else {
        Vec::new()
    };

    let yaml =
        vpn_outbound::render_sidecar_only_compose_with_networks(&config, &ports, &extra_nets);
    let mut output =
        crate::containers::store::deploy_stack(&state.config, vpn_outbound::SIDECAR_NAME, &yaml)
            .await?;

    // Any container using `network_mode: "container:stack-stack-vpn"` binds to
    // the old container UUID; recreate those services onto the fresh container.
    for (stack_name, services, _) in dependent_stacks {
        if let Ok(msg) = recreate_dependent_services(
            std::path::Path::new(&state.config.stacks_dir),
            &stack_name,
            &services,
        )
        .await
            && !msg.is_empty()
        {
            output.push('\n');
            output.push_str(&msg);
        }
    }

    vpn_outbound::save(&state.vpn_outbound_path, &config)?;
    Ok(Json(DeploySidecarResponse { ok: true, output }))
}

/// Find compose stacks with services using `network_mode: "container:stack-stack-vpn"`,
/// returning `(stack_name, service_names, discovered_webui_ports)`.
fn find_vpn_dependent_stacks(stacks_dir: &Path) -> Vec<(String, Vec<String>, Vec<u16>)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(stacks_dir) else {
        return out;
    };
    let needle = format!("container:{}", vpn_outbound::SIDECAR_NAME);
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !path.is_dir() || name == vpn_outbound::SIDECAR_NAME {
            continue;
        }
        let compose = path.join("docker-compose.yml");
        let Ok(raw) = std::fs::read_to_string(&compose) else {
            continue;
        };
        if !raw.contains(&needle) {
            continue;
        }
        let mut services = Vec::new();
        let mut webui_ports = Vec::new();
        let mut in_services = false;
        let mut current_svc: Option<String> = None;
        let mut current_uses_vpn = false;
        let mut current_ports: Vec<u16> = Vec::new();

        let flush = |svc: Option<String>,
                     uses_vpn: bool,
                     svc_ports: &mut Vec<u16>,
                     out_svcs: &mut Vec<String>,
                     out_ports: &mut Vec<u16>| {
            if uses_vpn {
                if let Some(s) = svc {
                    out_svcs.push(s);
                }
                for p in svc_ports.drain(..) {
                    if !out_ports.contains(&p) {
                        out_ports.push(p);
                    }
                }
            } else {
                svc_ports.clear();
            }
        };

        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if indent == 0 {
                in_services = trimmed == "services:";
                if !in_services {
                    flush(
                        current_svc.take(),
                        current_uses_vpn,
                        &mut current_ports,
                        &mut services,
                        &mut webui_ports,
                    );
                    current_uses_vpn = false;
                }
                continue;
            }
            if !in_services {
                continue;
            }
            if indent == 2 && trimmed.ends_with(':') {
                flush(
                    current_svc.take(),
                    current_uses_vpn,
                    &mut current_ports,
                    &mut services,
                    &mut webui_ports,
                );
                current_svc = Some(trimmed.trim_end_matches(':').trim().to_string());
                current_uses_vpn = false;
                continue;
            }
            if trimmed.contains(&needle) {
                current_uses_vpn = true;
            }
            if let Some((k, v)) = trimmed.split_once(':')
                && k.trim() == "WEBUI_PORT"
                && let Ok(port) = v.trim().trim_matches('"').trim_matches('\'').parse::<u16>()
            {
                current_ports.push(port);
            }
        }
        flush(
            current_svc.take(),
            current_uses_vpn,
            &mut current_ports,
            &mut services,
            &mut webui_ports,
        );
        if !services.is_empty() {
            out.push((name, services, webui_ports));
        }
    }
    out
}

async fn recreate_dependent_services(
    stacks_dir: &Path,
    stack_name: &str,
    services: &[String],
) -> Result<String, ApiError> {
    let dir = stacks_dir.join(stack_name);
    let svcs = services.to_vec();
    let name = stack_name.to_string();
    tokio::task::spawn_blocking(move || {
        let mut args = vec![
            "compose".to_string(),
            "-p".to_string(),
            name.clone(),
            "-f".to_string(),
            "docker-compose.yml".to_string(),
            "up".to_string(),
            "-d".to_string(),
            "--force-recreate".to_string(),
        ];
        args.extend(svcs);
        let out = std::process::Command::new("docker")
            .args(&args)
            .current_dir(&dir)
            .output()
            .map_err(|e| ApiError::internal(format!("failed to reattach {name}: {e}")))?;
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        if !out.status.success() {
            return Err(ApiError::internal(format!(
                "reattach {name} failed: {}",
                text.trim()
            )));
        }
        Ok(text.trim().to_string())
    })
    .await
    .map_err(|e| ApiError::internal(format!("reattach task failed: {e}")))?
}

fn parse_compose_ports(yaml: &str) -> Vec<(u16, u16)> {
    let mut out = Vec::new();
    for line in yaml.lines() {
        let trimmed = line
            .trim()
            .trim_start_matches('-')
            .trim()
            .trim_matches('"')
            .trim_matches('\'');
        if trimmed.starts_with("127.0.0.1:") {
            continue;
        }
        if let Some((a, b)) = trimmed.split_once(':')
            && let (Ok(hp), Ok(cp)) = (a.trim().parse::<u16>(), b.trim().parse::<u16>())
        {
            out.push((hp, cp));
        }
    }
    out
}

async fn start_host_wg(conf_text: String) -> Result<String, ApiError> {
    tokio::task::spawn_blocking(move || {
        let dir = std::path::Path::new("/etc/wireguard");
        std::fs::create_dir_all(dir)
            .map_err(|e| ApiError::internal(format!("cannot create /etc/wireguard: {e}")))?;
        let conf_path = dir.join(format!("{}.conf", vpn_outbound::HOST_WG_IFACE));
        crate::networking::store::write_atomic(&conf_path, conf_text.as_bytes()).map_err(|e| {
            ApiError::internal(format!("cannot write {}: {e}", conf_path.display()))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&conf_path, std::fs::Permissions::from_mode(0o600));
        }
        let _ = std::process::Command::new("wg-quick")
            .args(["down", vpn_outbound::HOST_WG_IFACE])
            .output();
        let out = std::process::Command::new("wg-quick")
            .args(["up", vpn_outbound::HOST_WG_IFACE])
            .output()
            .map_err(|e| ApiError::internal(format!("failed to run wg-quick up: {e}")))?;
        if !out.status.success() {
            let err_msg = String::from_utf8_lossy(&out.stderr);
            return Err(ApiError::internal(format!(
                "wg-quick up wg-out failed: {}",
                err_msg.trim()
            )));
        }
        Ok("Whole-server WireGuard tunnel (wg-out) started".to_string())
    })
    .await
    .map_err(|e| ApiError::internal(format!("wg-out start task failed: {e}")))?
}

async fn stop_host_wg() -> Result<(), ApiError> {
    tokio::task::spawn_blocking(|| {
        let _ = std::process::Command::new("wg-quick")
            .args(["down", vpn_outbound::HOST_WG_IFACE])
            .output();
        let conf_path = std::path::Path::new("/etc/wireguard")
            .join(format!("{}.conf", vpn_outbound::HOST_WG_IFACE));
        let _ = std::fs::remove_file(conf_path);
    })
    .await
    .map_err(|e| ApiError::internal(format!("wg-out stop task failed: {e}")))
}

#[derive(Debug, Serialize)]
pub struct SidecarStatusResponse {
    pub container_running: bool,
    pub tunnel_status: Option<String>,
    pub public_ip: Option<String>,
    pub country: Option<String>,
    pub city: Option<String>,
}

/// Probe either whole-server `wg-out` or `stack-stack-vpn` container + `:8000` status.
pub async fn sidecar_status(State(state): State<AppState>) -> Json<SidecarStatusResponse> {
    let cfg = vpn_outbound::load(&state.vpn_outbound_path);
    if cfg.effective_scope() == "server" {
        let probe = tokio::task::spawn_blocking(probe_host_wg_status).await.ok();
        return Json(probe.unwrap_or(SidecarStatusResponse {
            container_running: false,
            tunnel_status: None,
            public_ip: None,
            country: None,
            city: None,
        }));
    }

    let container_running = state
        .docker
        .list("", &[], &[])
        .await
        .map(|list| {
            list.into_iter().any(|c| {
                c.name.trim_start_matches('/') == vpn_outbound::SIDECAR_NAME && c.state == "running"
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
    let public_ip = ip_json.as_ref().and_then(|v| {
        v.get("public_ip")
            .and_then(|s| s.as_str())
            .map(str::to_string)
    });
    let country = ip_json.as_ref().and_then(|v| {
        v.get("country")
            .and_then(|s| s.as_str())
            .map(str::to_string)
    });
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

fn probe_host_wg_status() -> SidecarStatusResponse {
    let link_up = std::process::Command::new("ip")
        .args(["link", "show", "dev", vpn_outbound::HOST_WG_IFACE])
        .output()
        .is_ok_and(|o| o.status.success());
    if !link_up {
        return SidecarStatusResponse {
            container_running: false,
            tunnel_status: None,
            public_ip: None,
            country: None,
            city: None,
        };
    }
    let rx_nonzero = std::process::Command::new("wg")
        .args(["show", vpn_outbound::HOST_WG_IFACE, "transfer"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .is_some_and(|o| {
            String::from_utf8_lossy(&o.stdout).lines().any(|line| {
                line.split_whitespace()
                    .nth(1)
                    .and_then(|v| v.parse::<u64>().ok())
                    .is_some_and(|rx| rx > 0)
            })
        });
    let ip_json = std::process::Command::new("curl")
        .args([
            "-s",
            "--interface",
            vpn_outbound::HOST_WG_IFACE,
            "--max-time",
            "3",
            "https://ipinfo.io/json",
        ])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok());

    let public_ip = ip_json
        .as_ref()
        .and_then(|v| v.get("ip").and_then(|s| s.as_str()).map(str::to_string));
    let country = ip_json.as_ref().and_then(|v| {
        v.get("country")
            .and_then(|s| s.as_str())
            .map(str::to_string)
    });
    let city = ip_json
        .as_ref()
        .and_then(|v| v.get("city").and_then(|s| s.as_str()).map(str::to_string));
    let tunnel_status = Some(
        if public_ip.is_some() || rx_nonzero {
            "running"
        } else {
            "connecting"
        }
        .to_string(),
    );
    SidecarStatusResponse {
        container_running: true,
        tunnel_status,
        public_ip,
        country,
        city,
    }
}

/// Re-apply whole-server `wg-out` at startup if committed config has it enabled.
#[cfg(unix)]
pub(crate) async fn restore_outbound_on_boot(state: &AppState) {
    let config = vpn_outbound::load(&state.vpn_outbound_path);
    if !config.enabled || config.effective_scope() != "server" {
        return;
    }
    let secrets = crate::services::secrets::load_secrets(std::path::Path::new(
        &state.config.app_secrets_path,
    ));
    let priv_key = secrets
        .secrets
        .get("CUSTOM_WG_KEY")
        .map(String::as_str)
        .unwrap_or("");
    let psk = secrets.secrets.get("CUSTOM_WG_PSK").map(String::as_str);
    match vpn_outbound::render_host_wg_conf(&config, priv_key, psk) {
        Ok(conf_text) => match start_host_wg(conf_text).await {
            Ok(msg) => tracing::info!(detail = %msg, "restored whole-server VPN on boot"),
            Err(err) => tracing::warn!(?err, "failed to restore whole-server VPN on boot"),
        },
        Err(err) => tracing::warn!(?err, "whole-server VPN config invalid on boot"),
    }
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
