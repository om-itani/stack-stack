//! Outbound VPN: route selected containers through a commercial provider.
//!
//! Unlike the road-home WireGuard service (which terminates *inbound* peers on
//! this machine), this connects *out* to a VPN provider and sends chosen
//! workloads through it. The mechanism is the well-established sidecar pattern:
//! a Gluetun container holds the tunnel, and each routed workload joins that
//! container's network namespace with `network_mode: "service:<vpn>"`. The
//! workload then has no network path of its own — if the tunnel drops, its
//! traffic stops rather than leaking onto the host's connection.
//!
//! This module owns the provider catalogue, the rendered Gluetun environment,
//! and the assignment document. It deliberately does not implement WireGuard
//! cryptography: the Gluetun image does that, and provider credentials arrive as
//! `{{secret.*}}` references resolved by the existing secrets store.
//!
//! Scope note: only Docker workloads are routable. An LXC guest shares the host
//! kernel and has its own network namespace, so `network_mode: service:` cannot
//! capture it; that would need policy routing in nftables and is not attempted
//! here. The UI states this rather than offering a control that cannot work.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::error::ApiError;
use crate::networking::store::write_atomic;

/// The sidecar container name every routed workload joins.
pub const SIDECAR_NAME: &str = "stack-stack-vpn";
/// Image pinned deliberately: a moving tag would silently change behaviour.
pub const SIDECAR_IMAGE: &str = "qmcgaw/gluetun:v3.40.0";

/// A commercial provider and the environment variables it needs.
///
/// `env_key` is the Gluetun variable that carries the credential. Providers that
/// take a WireGuard private key use `VPN_TYPE=wireguard`; the older OpenVPN ones
/// take a username and password instead. Only WireGuard providers are offered
/// because the key is a single value that survives being stored and pasted,
/// while OpenVPN needs certificate bundles.
#[derive(Debug, Clone, Serialize)]
pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    /// The Gluetun `VPN_SERVICE_PROVIDER` value.
    pub service: &'static str,
    pub vpn_type: &'static str,
    /// Credential slots the provider needs; each maps to a secret name.
    pub fields: &'static [ProviderField],
    /// Whether the provider supports server selection by country.
    pub countries: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderField {
    /// Environment variable name Gluetun reads.
    pub env: &'static str,
    /// Plain-language label for the form.
    pub label: &'static str,
    /// Suggested secret name, so the UI can prefill it.
    pub secret_hint: &'static str,
    pub secret: bool,
}

/// The providers stack-stack knows how to configure.
///
/// Every entry here is a WireGuard-style provider whose credentials are a single
/// private key (plus an optional address pair). Providers needing certificate
/// bundles are out of scope; see the module note.
pub const PROVIDERS: &[Provider] = &[
    Provider {
        id: "mullvad",
        name: "Mullvad",
        service: "mullvad",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "MULLVAD_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "protonvpn",
        name: "Proton VPN",
        service: "protonvpn",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "PROTON_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "surfshark",
        name: "Surfshark",
        service: "surfshark",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "SURFSHARK_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "purevpn",
        name: "PureVPN",
        service: "purevpn",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "PUREVPN_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "ivpn",
        name: "IVPN",
        service: "ivpn",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "IVPN_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "airvpn",
        name: "AirVPN",
        service: "airvpn",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "AIRVPN_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "windscribe",
        name: "Windscribe",
        service: "windscribe",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "WINDSCRIBE_WG_KEY",
            secret: true,
        }],
        countries: true,
    },
    Provider {
        id: "custom",
        name: "Custom WireGuard",
        service: "custom",
        vpn_type: "wireguard",
        fields: &[ProviderField {
            env: "WIREGUARD_PRIVATE_KEY",
            label: "WireGuard private key",
            secret_hint: "CUSTOM_WG_KEY",
            secret: true,
        }],
        countries: false,
    },
];

pub fn provider(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

/// The saved configuration for the outbound tunnel.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OutboundConfig {
    /// Whether the sidecar should be running.
    pub enabled: bool,
    /// Provider id from `PROVIDERS`.
    pub provider: String,
    /// Preferred server countries, in order. Empty means "let the provider pick".
    pub countries: Vec<String>,
    /// Workloads routed through the tunnel: Docker container names.
    pub routed: Vec<String>,
}

/// Validate a config against the provider catalogue and the value rules Gluetun
/// enforces, so a bad value fails here rather than as a container restart loop.
pub fn validate(config: &OutboundConfig) -> Vec<crate::networking::model::Problem> {
    let mut problems = Vec::new();

    if config.enabled {
        let Some(provider) = provider(&config.provider) else {
            problems.push(problem("provider", "choose a VPN provider"));
            return problems;
        };
        if provider.service.is_empty() {
            problems.push(problem("provider", "provider is missing a service name"));
        }
    }

    for name in &config.routed {
        if name.trim().is_empty() {
            problems.push(problem("routed", "a routed workload has an empty name"));
        }
        if name == SIDECAR_NAME {
            problems.push(problem("routed", "a workload cannot be routed through itself"));
        }
    }

    problems
}

fn problem(field: &str, message: &str) -> crate::networking::model::Problem {
    crate::networking::model::Problem {
        field: field.to_string(),
        message: message.to_string(),
    }
}

/// Render the sidecar's environment block.
///
/// Credentials are emitted as `{{secret.NAME}}` references rather than values:
/// the compose file is written to disk and re-read on every deploy, and a
/// literal private key there would persist long after it left the secrets store.
/// The interpolation step substitutes them at deploy time into a 0600 temporary
/// file that is deleted immediately after.
pub fn render_sidecar_env(config: &OutboundConfig) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = vec![
        ("VPN_SERVICE_PROVIDER".to_string(), provider_service(&config.provider)),
        ("VPN_TYPE".to_string(), "wireguard".to_string()),
        ("FIREWALL_OUTBOUND_SUBNETS".to_string(), "172.16.0.0/12".to_string()),
        // Gluetun's own control server, used by the status probe.
        ("HTTP_CONTROL_SERVER_ADDRESS".to_string(), ":8000".to_string()),
    ];

    if let Some(provider) = provider(&config.provider) {
        for field in provider.fields {
            env.push((
                field.env.to_string(),
                format!("{{{{secret.{}}}}}", field.secret_hint),
            ));
        }
        if provider.countries && !config.countries.is_empty() {
            env.push((
                "SERVER_COUNTRIES".to_string(),
                config.countries.join(","),
            ));
        }
    }

    env
}

fn provider_service(id: &str) -> String {
    provider(id).map(|p| p.service.to_string()).unwrap_or_default()
}

/// The compose document for the sidecar plus every routed workload.
///
/// Routed workloads keep their own `services:` entry but lose their `ports:`
/// block — a container with `network_mode: service:<sidecar>` cannot publish
/// ports itself, because it has no network stack of its own. The sidecar
/// publishes them instead, which is why the port list is passed in.
pub struct RoutedWorkload {
    pub name: String,
    pub ports: Vec<(u16, u16)>,
}

pub fn render_compose(config: &OutboundConfig, workloads: &[RoutedWorkload]) -> String {
    let mut out = String::new();
    out.push_str("services:\n");

    // The sidecar.
    out.push_str(&format!("  {SIDECAR_NAME}:\n"));
    out.push_str(&format!("    image: {SIDECAR_IMAGE}\n"));
    out.push_str("    container_name: stack-stack-vpn\n");
    out.push_str("    restart: unless-stopped\n");
    out.push_str("    cap_add:\n      - NET_ADMIN\n");
    out.push_str("    devices:\n      - /dev/net/tun:/dev/net/tun\n");
    if !workloads.is_empty() {
        out.push_str("    ports:\n");
        for workload in workloads {
            for (host, container) in &workload.ports {
                out.push_str(&format!("      - \"{host}:{container}\"\n"));
            }
        }
    }
    out.push_str("    environment:\n");
    for (key, value) in render_sidecar_env(config) {
        out.push_str(&format!("      {key}: \"{value}\"\n"));
    }

    // Routed workloads.
    for workload in workloads {
        out.push_str(&format!("  {}:\n", workload.name));
        out.push_str(&format!("    # routed through {SIDECAR_NAME}\n"));
        out.push_str(&format!("    network_mode: \"service:{SIDECAR_NAME}\"\n"));
        out.push_str("    depends_on:\n");
        out.push_str(&format!("      - {SIDECAR_NAME}\n"));
    }

    out
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

pub fn load(path: &Path) -> OutboundConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, config: &OutboundConfig) -> Result<(), ApiError> {
    let body = serde_json::to_string_pretty(config)
        .map_err(|err| ApiError::internal(format!("cannot serialise outbound VPN config: {err}")))?;
    write_atomic(path, format!("{body}\n").as_bytes())
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_providers_are_listed() {
        for id in ["mullvad", "protonvpn", "surfshark", "purevpn", "ivpn", "airvpn", "windscribe", "custom"] {
            assert!(provider(id).is_some(), "{id} should be a known provider");
        }
    }

    #[test]
    fn credentials_are_rendered_as_secret_references_never_values() {
        let config = OutboundConfig {
            enabled: true,
            provider: "mullvad".to_string(),
            ..Default::default()
        };
        let env = render_sidecar_env(&config);
        let key = env
            .iter()
            .find(|(k, _)| k == "WIREGUARD_PRIVATE_KEY")
            .expect("private key env should exist");
        assert_eq!(key.1, "{{secret.MULLVAD_WG_KEY}}");
    }

    #[test]
    fn countries_are_joined_for_the_provider() {
        let config = OutboundConfig {
            enabled: true,
            provider: "purevpn".to_string(),
            countries: vec!["Sweden".to_string(), "Netherlands".to_string()],
            ..Default::default()
        };
        let env = render_sidecar_env(&config);
        let entry = env
            .iter()
            .find(|(k, _)| k == "SERVER_COUNTRIES")
            .expect("countries should be set");
        assert_eq!(entry.1, "Sweden,Netherlands");
    }

    #[test]
    fn routed_workloads_lose_their_own_ports_and_join_the_sidecar() {
        let config = OutboundConfig {
            enabled: true,
            provider: "mullvad".to_string(),
            routed: vec!["qbittorrent".to_string()],
            ..Default::default()
        };
        let workloads = vec![RoutedWorkload {
            name: "qbittorrent".to_string(),
            ports: vec![(8080, 8080)],
        }];
        let compose = render_compose(&config, &workloads);
        // The workload joins the sidecar's namespace...
        assert!(compose.contains("network_mode: \"service:stack-stack-vpn\""));
        // ...and the port is published by the sidecar, not the workload.
        let workload_block = compose.split("  qbittorrent:").nth(1).unwrap_or("");
        assert!(!workload_block.contains("\"8080:8080\""));
    }

    #[test]
    fn unknown_provider_is_rejected_when_enabled() {
        let config = OutboundConfig {
            enabled: true,
            provider: "nope".to_string(),
            ..Default::default()
        };
        assert!(!validate(&config).is_empty());
    }

    #[test]
    fn a_workload_cannot_route_through_itself() {
        let config = OutboundConfig {
            enabled: true,
            provider: "mullvad".to_string(),
            routed: vec![SIDECAR_NAME.to_string()],
            ..Default::default()
        };
        assert!(!validate(&config).is_empty());
    }

    #[test]
    fn saving_and_loading_round_trips() {
        let dir = std::env::temp_dir().join(format!("ss-vpn-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("outbound.json");
        let config = OutboundConfig {
            enabled: true,
            provider: "ivpn".to_string(),
            countries: vec!["Iceland".to_string()],
            routed: vec!["qbittorrent".to_string()],
        };
        save(&path, &config).expect("save");
        assert_eq!(load(&path), config);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
