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

/// The tunnel container name every routed workload joins in per-container mode.
pub const SIDECAR_NAME: &str = "stack-stack-vpn";
/// Image pinned deliberately: a moving tag would silently change behaviour.
pub const SIDECAR_IMAGE: &str = "qmcgaw/gluetun:v3.40.0";
/// Host-wide WireGuard client interface used when `scope == "server"`.
pub const HOST_WG_IFACE: &str = "wg-out";
/// Dedicated routing table & fwmark used by `wg-out`.
pub const HOST_WG_TABLE: u32 = 51821;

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

/// Parsed manual WireGuard client parameters (e.g. from PureVPN's `wg0.conf` export).
///
/// The private key itself stays solely in `secrets.json` (`CUSTOM_WG_KEY`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct WireGuardClientFields {
    pub addresses: String,
    pub public_key: String,
    pub endpoint_host: String,
    pub endpoint_port: u16,
    pub endpoint_ip: Option<String>,
    pub dns: String,
    pub persistent_keepalive_s: Option<u16>,
    /// Indicates that a peer preshared key is stored separately as a secret.
    pub preshared_key_configured: bool,
}

fn default_scope() -> String {
    "containers".to_string()
}

/// The saved configuration for the outbound tunnel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OutboundConfig {
    /// Whether the outbound VPN tunnel should be active.
    pub enabled: bool,
    /// Routing scope: `"containers"` (selected Docker apps) or `"server"` (entire server + LAN).
    #[serde(default = "default_scope")]
    pub scope: String,
    /// Provider id from `PROVIDERS`.
    pub provider: String,
    /// Preferred server countries, in order. Empty means "let the provider pick".
    pub countries: Vec<String>,
    /// Workloads routed through the tunnel: Docker container names.
    pub routed: Vec<String>,
    /// Optional manual WireGuard parameters imported from `.conf`.
    #[serde(default)]
    pub wireguard: Option<WireGuardClientFields>,
}

impl Default for OutboundConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            scope: default_scope(),
            provider: String::new(),
            countries: Vec::new(),
            routed: Vec::new(),
            wireguard: None,
        }
    }
}

impl OutboundConfig {
    pub fn effective_scope(&self) -> &str {
        if self.scope == "server" {
            "server"
        } else {
            "containers"
        }
    }
}

/// Parse a `wg-quick` `.conf` snippet (`[Interface]` / `[Peer]`) such as PureVPN's
/// Linux WireGuard download. Returns both optional keys separately from the
/// sanitized fields so callers can store them without serializing key material.
pub fn parse_wireguard_conf(
    raw: &str,
) -> Result<(Option<String>, Option<String>, WireGuardClientFields), ApiError> {
    let mut section = "";
    let mut private_key: Option<String> = None;
    let mut preshared_key: Option<String> = None;
    let mut addresses = Vec::new();
    let mut dns_list = Vec::new();
    let mut public_key = String::new();
    let mut endpoint_raw = String::new();
    let mut keepalive: Option<u16> = None;

    for line in raw.lines() {
        let trimmed = line.split('#').next().unwrap_or("").trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].trim();
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match (section.to_ascii_lowercase().as_str(), key.as_str()) {
            ("interface", "privatekey") if !val.is_empty() => {
                private_key = Some(val.to_string());
            }
            ("peer", "presharedkey") if !val.is_empty() => {
                preshared_key = Some(val.to_string());
            }
            ("interface", "address") => {
                for part in val.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if let Ok(v4) = part.parse::<std::net::Ipv4Addr>() {
                        addresses.push(format!("{v4}/32"));
                    } else if let Some((ip_part, mask)) = part.split_once('/')
                        && ip_part.trim().parse::<std::net::Ipv4Addr>().is_ok()
                        && mask.trim().parse::<u8>().is_ok_and(|m| m <= 32)
                    {
                        addresses.push(format!("{}/{}", ip_part.trim(), mask.trim()));
                    }
                }
            }
            ("interface", "dns") => {
                for part in val.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if part.parse::<std::net::Ipv4Addr>().is_ok() {
                        dns_list.push(part.to_string());
                    }
                }
            }
            ("peer", "publickey") if !val.is_empty() => {
                public_key = val.to_string();
            }
            ("peer", "endpoint") if !val.is_empty() => {
                endpoint_raw = val.to_string();
            }
            ("peer", "persistentkeepalive") => {
                if let Ok(secs) = val.parse::<u16>()
                    && secs > 0
                {
                    keepalive = Some(secs);
                }
            }
            _ => {}
        }
    }

    if public_key.is_empty() {
        return Err(ApiError::bad_request(
            "WireGuard .conf is missing Peer PublicKey",
        ));
    }
    if endpoint_raw.is_empty() {
        return Err(ApiError::bad_request(
            "WireGuard .conf is missing Peer Endpoint",
        ));
    }
    let (endpoint_host, port_str) = endpoint_raw.rsplit_once(':').ok_or_else(|| {
        ApiError::bad_request("Endpoint must be host:port (e.g. vpn.example.com:51820)")
    })?;
    let host_clean = endpoint_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let endpoint_port: u16 = port_str
        .trim()
        .parse()
        .map_err(|_| ApiError::bad_request("Endpoint port must be a valid UDP port"))?;
    if host_clean.is_empty() {
        return Err(ApiError::bad_request("Endpoint host cannot be empty"));
    }

    let endpoint_ip = if host_clean.parse::<std::net::Ipv4Addr>().is_ok() {
        Some(host_clean.clone())
    } else {
        use std::net::ToSocketAddrs;
        (host_clean.as_str(), endpoint_port)
            .to_socket_addrs()
            .ok()
            .and_then(|mut addrs| addrs.find(|a| a.is_ipv4()))
            .map(|addr| addr.ip().to_string())
    };

    Ok((
        private_key,
        preshared_key.clone(),
        WireGuardClientFields {
            addresses: if addresses.is_empty() {
                String::new()
            } else {
                addresses.join(",")
            },
            public_key,
            endpoint_host: host_clean,
            endpoint_port,
            endpoint_ip,
            dns: dns_list.into_iter().next().unwrap_or_default(),
            persistent_keepalive_s: keepalive,
            preshared_key_configured: preshared_key.is_some(),
        },
    ))
}

/// Validate a config against the provider catalogue and the value rules Gluetun
/// enforces, so a bad value fails here rather than as a container restart loop.
pub fn validate(config: &OutboundConfig) -> Vec<crate::networking::model::Problem> {
    let mut problems = Vec::new();

    if !config.scope.is_empty() && config.scope != "containers" && config.scope != "server" {
        problems.push(problem("scope", "scope must be containers or server"));
    }

    if config.enabled {
        let Some(provider) = provider(&config.provider) else {
            problems.push(problem("provider", "choose a VPN provider"));
            return problems;
        };
        if provider.service.is_empty() {
            problems.push(problem("provider", "provider is missing a service name"));
        }
        if config.effective_scope() == "server" {
            if config.provider != "custom" {
                problems.push(problem(
                    "scope",
                    "whole-server mode uses Custom WireGuard (.conf) so host routing stays exact",
                ));
            } else {
                match &config.wireguard {
                    None => problems.push(problem(
                        "wireguard",
                        "import or fill WireGuard fields first",
                    )),
                    Some(wg) => {
                        if wg.addresses.trim().is_empty() {
                            problems.push(problem("wireguard", "Interface Address is required"));
                        }
                        if wg.public_key.trim().is_empty() {
                            problems.push(problem("wireguard", "Peer PublicKey is required"));
                        }
                        if wg.endpoint_host.trim().is_empty() || wg.endpoint_port == 0 {
                            problems
                                .push(problem("wireguard", "Peer Endpoint host:port is required"));
                        }
                    }
                }
            }
        }
    }

    for name in &config.routed {
        if name.trim().is_empty() {
            problems.push(problem("routed", "a routed workload has an empty name"));
        }
        if name == SIDECAR_NAME {
            problems.push(problem(
                "routed",
                "a workload cannot be routed through itself",
            ));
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
        (
            "VPN_SERVICE_PROVIDER".to_string(),
            provider_service(&config.provider),
        ),
        ("VPN_TYPE".to_string(), "wireguard".to_string()),
        (
            "FIREWALL_OUTBOUND_SUBNETS".to_string(),
            "10.0.0.0/24,10.0.10.0/24,172.16.0.0/12".to_string(),
        ),
        // Gluetun's own control server, used by the status probe.
        (
            "HTTP_CONTROL_SERVER_ADDRESS".to_string(),
            ":8000".to_string(),
        ),
    ];

    if let Some(provider) = provider(&config.provider) {
        for field in provider.fields {
            env.push((
                field.env.to_string(),
                format!("{{{{secret.{}}}}}", field.secret_hint),
            ));
        }
        if provider.countries && !config.countries.is_empty() {
            env.push(("SERVER_COUNTRIES".to_string(), config.countries.join(",")));
        }
    }

    if config.provider == "custom"
        && let Some(wg) = &config.wireguard
    {
        if !wg.addresses.trim().is_empty() {
            env.push((
                "WIREGUARD_ADDRESSES".to_string(),
                wg.addresses.trim().to_string(),
            ));
        }
        if !wg.public_key.trim().is_empty() {
            env.push((
                "WIREGUARD_PUBLIC_KEY".to_string(),
                wg.public_key.trim().to_string(),
            ));
        }
        if wg.preshared_key_configured {
            env.push((
                "WIREGUARD_PRESHARED_KEY".to_string(),
                "{{secret.CUSTOM_WG_PSK}}".to_string(),
            ));
        }
        let endpoint_ip = wg
            .endpoint_ip
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| wg.endpoint_host.trim());
        if !endpoint_ip.is_empty() {
            env.push(("WIREGUARD_ENDPOINT_IP".to_string(), endpoint_ip.to_string()));
        }
        if wg.endpoint_port > 0 {
            env.push((
                "WIREGUARD_ENDPOINT_PORT".to_string(),
                wg.endpoint_port.to_string(),
            ));
        }
        if let Some(keepalive) = wg.persistent_keepalive_s.filter(|v| *v > 0) {
            env.push((
                "WIREGUARD_PERSISTENT_KEEPALIVE_INTERVAL".to_string(),
                format!("{keepalive}s"),
            ));
        }
        if !wg.dns.trim().is_empty() {
            env.push(("DNS_ADDRESS".to_string(), wg.dns.trim().to_string()));
        }
    }

    env
}

/// Standalone Gluetun tunnel compose document safe for direct `deploy_stack`
/// execution (external workloads join via `network_mode: "container:stack-stack-vpn"`).
#[allow(dead_code)]
pub fn render_sidecar_only_compose(
    config: &OutboundConfig,
    exposed_ports: &[(u16, u16)],
) -> String {
    render_sidecar_only_compose_with_networks(config, exposed_ports, &[])
}

pub fn render_sidecar_only_compose_with_networks(
    config: &OutboundConfig,
    exposed_ports: &[(u16, u16)],
    extra_networks: &[&str],
) -> String {
    let mut out = String::new();
    if !extra_networks.is_empty() {
        // Gluetun's tunnel policy routes are designed around one Docker
        // uplink. Use the media network as its default instead of adding a
        // second interface, which can conflict with its subnet routes.
        out.push_str("networks:\n  default:\n    external: true\n");
        out.push_str(&format!("    name: {}\n", extra_networks[0]));
        out.push('\n');
    }
    out.push_str("services:\n");
    out.push_str(&format!("  {SIDECAR_NAME}:\n"));
    out.push_str(&format!("    image: {SIDECAR_IMAGE}\n"));
    out.push_str("    container_name: stack-stack-vpn\n");
    out.push_str("    restart: unless-stopped\n");
    out.push_str("    cap_add:\n      - NET_ADMIN\n");
    out.push_str("    devices:\n      - /dev/net/tun:/dev/net/tun\n");
    out.push_str("    ports:\n");
    out.push_str("      - \"127.0.0.1:8000:8000\"\n");
    for (host, container) in exposed_ports {
        out.push_str(&format!("      - \"{host}:{container}\"\n"));
    }
    out.push_str("    environment:\n");
    let input_ports: Vec<String> = exposed_ports
        .iter()
        .map(|(_, container)| container.to_string())
        .collect();
    for (key, value) in render_sidecar_env(config) {
        let escaped = value.replace('"', "\\\"");
        out.push_str(&format!("      {key}: \"{escaped}\"\n"));
    }
    if !input_ports.is_empty() {
        out.push_str(&format!(
            "      FIREWALL_INPUT_PORTS: \"{}\"\n",
            input_ports.join(",")
        ));
    }
    out
}

/// Render `/etc/wireguard/wg-out.conf` for whole-server + LAN outbound routing.
///
/// Uses a dedicated routing table + `suppress_prefixlength 0` so local LAN
/// (`10.0.0.0/24`), upstream WAN (`192.168.0.0/24`), Docker bridge subnets
/// (`172.16.0.0/12`), and router WebUI/SSH access keep using direct routes, while
/// all internet egress routes through `wg-out` with NAT masquerade and MSS clamp.
pub fn render_host_wg_conf(
    config: &OutboundConfig,
    private_key: &str,
    preshared_key: Option<&str>,
) -> Result<String, ApiError> {
    if config.provider != "custom" {
        return Err(ApiError::bad_request(
            "whole-server VPN requires Custom WireGuard (.conf) settings",
        ));
    }
    let wg = config
        .wireguard
        .as_ref()
        .ok_or_else(|| ApiError::bad_request("WireGuard endpoint details are missing"))?;
    let key = private_key.trim();
    if key.is_empty() {
        return Err(ApiError::bad_request("WireGuard PrivateKey is missing"));
    }
    let addr = wg.addresses.trim();
    let pub_key = wg.public_key.trim();
    let endpoint = wg
        .endpoint_ip
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| wg.endpoint_host.trim());
    if addr.is_empty() || pub_key.is_empty() || endpoint.is_empty() || wg.endpoint_port == 0 {
        return Err(ApiError::bad_request(
            "WireGuard Address, PublicKey, and Endpoint are required",
        ));
    }
    let keepalive = wg.persistent_keepalive_s.unwrap_or(21).max(1);
    let psk_line = if wg.preshared_key_configured {
        let psk = preshared_key.unwrap_or("").trim();
        if psk.is_empty() {
            return Err(ApiError::bad_request("WireGuard PresharedKey is missing"));
        }
        format!("PresharedKey = {psk}\n")
    } else {
        String::new()
    };
    let post_up = format!(
        "ip rule del not fwmark {t} table {t} priority 100 2>/dev/null || true; \
ip rule del table main suppress_prefixlength 0 priority 90 2>/dev/null || true; \
ip rule add table main suppress_prefixlength 0 priority 90; \
ip rule add not fwmark {t} table {t} priority 100; \
nft delete table inet wg_out_nat 2>/dev/null || true; \
nft add table inet wg_out_nat; \
nft add chain inet wg_out_nat postrouting '{{ type nat hook postrouting priority srcnat; policy accept; }}'; \
nft add rule inet wg_out_nat postrouting oifname \"{iface}\" masquerade; \
nft add chain inet wg_out_nat forward '{{ type filter hook forward priority mangle; policy accept; }}'; \
nft add rule inet wg_out_nat forward oifname \"{iface}\" tcp flags syn tcp option maxseg size set rt mtu; \
iptables -C FORWARD -o {iface} -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -o {iface} -j ACCEPT; \
iptables -C FORWARD -i {iface} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i {iface} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT",
        t = HOST_WG_TABLE,
        iface = HOST_WG_IFACE,
    );
    let post_down = format!(
        "ip rule del not fwmark {t} table {t} priority 100 2>/dev/null || true; \
ip rule del table main suppress_prefixlength 0 priority 90 2>/dev/null || true; \
nft delete table inet wg_out_nat 2>/dev/null || true; \
iptables -D FORWARD -o {iface} -j ACCEPT 2>/dev/null || true; \
iptables -D FORWARD -i {iface} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || true",
        t = HOST_WG_TABLE,
        iface = HOST_WG_IFACE,
    );
    Ok(format!(
        "[Interface]\n\
PrivateKey = {key}\n\
Address = {addr}\n\
Table = {t}\n\
FwMark = {t}\n\
PostUp = {post_up}\n\
PostDown = {post_down}\n\n\
[Peer]\n\
PublicKey = {pub_key}\n\
{psk_line}\
AllowedIPs = 0.0.0.0/0\n\
Endpoint = {endpoint}:{port}\n\
PersistentKeepalive = {keepalive}\n",
        t = HOST_WG_TABLE,
        port = wg.endpoint_port,
        psk_line = psk_line,
    ))
}

fn provider_service(id: &str) -> String {
    provider(id)
        .map(|p| p.service.to_string())
        .unwrap_or_default()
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
    let input_ports: Vec<String> = workloads
        .iter()
        .flat_map(|workload| {
            workload
                .ports
                .iter()
                .map(|(_, container)| container.to_string())
        })
        .collect();
    if !input_ports.is_empty() {
        out.push_str(&format!(
            "      FIREWALL_INPUT_PORTS: \"{}\"\n",
            input_ports.join(",")
        ));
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
    let body = serde_json::to_string_pretty(config).map_err(|err| {
        ApiError::internal(format!("cannot serialise outbound VPN config: {err}"))
    })?;
    write_atomic(path, format!("{body}\n").as_bytes())
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_providers_are_listed() {
        for id in [
            "mullvad",
            "protonvpn",
            "surfshark",
            "purevpn",
            "ivpn",
            "airvpn",
            "windscribe",
            "custom",
        ] {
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
            ..Default::default()
        };
        save(&path, &config).expect("save");
        assert_eq!(load(&path), config);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn outbound_scope_defaults_to_containers() {
        let cfg: OutboundConfig = serde_json::from_str("{}").expect("parse empty json");
        assert_eq!(cfg.scope, "containers");
        assert_eq!(cfg.effective_scope(), "containers");
    }

    #[test]
    fn host_wg_conf_routes_lan_and_docker_safely() {
        let cfg = OutboundConfig {
            enabled: true,
            scope: "server".to_string(),
            provider: "custom".to_string(),
            wireguard: Some(WireGuardClientFields {
                addresses: "172.21.52.20/32".to_string(),
                public_key: "LjX3360agN8ZZv4GhS8pUahQa95wvWJZ9yeAvrDLbww=".to_string(),
                endpoint_host: "nl.example.com".to_string(),
                endpoint_port: 51820,
                endpoint_ip: Some("194.127.173.18".to_string()),
                dns: "194.127.173.17".to_string(),
                persistent_keepalive_s: Some(21),
                preshared_key_configured: false,
            }),
            ..Default::default()
        };
        assert!(validate(&cfg).is_empty());
        let conf = render_host_wg_conf(&cfg, "PRIVKEY==", None).expect("render wg-out");
        assert!(conf.contains("Table = 51821"));
        assert!(conf.contains("suppress_prefixlength 0"));
        assert!(conf.contains("oifname \"wg-out\" masquerade"));
        assert!(conf.contains("Endpoint = 194.127.173.18:51820"));
    }

    #[test]
    fn parses_purevpn_wireguard_conf_and_normalizes_address() {
        let conf = "\
[Interface]
PrivateKey=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCDEFG=
Address=172.21.164.227
DNS=10.6.4.3,10.6.4.5
[Peer]
PublicKey=HubQ87Tuc96GbyeQpTfb1htN3puclHI1mrUmMjvriEk=
PresharedKey=SecretPeerKeyExample=
AllowedIPs=0.0.0.0/0
Endpoint=198.51.100.42:51820
PersistentKeepalive=21
";
        let (priv_key, psk, parsed) = parse_wireguard_conf(conf).expect("parse conf");
        assert_eq!(psk.as_deref(), Some("SecretPeerKeyExample="));
        assert_eq!(
            priv_key.as_deref(),
            Some("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCDEFG=")
        );
        assert_eq!(parsed.addresses, "172.21.164.227/32");
        assert_eq!(parsed.dns, "10.6.4.3");
        assert_eq!(
            parsed.public_key,
            "HubQ87Tuc96GbyeQpTfb1htN3puclHI1mrUmMjvriEk="
        );
        assert_eq!(parsed.endpoint_host, "198.51.100.42");
        assert_eq!(parsed.endpoint_port, 51820);
        assert_eq!(parsed.endpoint_ip.as_deref(), Some("198.51.100.42"));
        assert_eq!(parsed.persistent_keepalive_s, Some(21));
        assert!(parsed.preshared_key_configured);

        let cfg = OutboundConfig {
            enabled: true,
            provider: "custom".to_string(),
            wireguard: Some(parsed),
            ..Default::default()
        };
        let env = render_sidecar_env(&cfg);
        assert!(
            env.iter()
                .any(|(k, v)| k == "WIREGUARD_ADDRESSES" && v == "172.21.164.227/32")
        );
        assert!(
            env.iter()
                .any(|(k, v)| k == "WIREGUARD_ENDPOINT_IP" && v == "198.51.100.42")
        );
        assert!(
            env.iter()
                .any(|(k, v)| k == "WIREGUARD_ENDPOINT_PORT" && v == "51820")
        );
        assert!(
            env.iter()
                .any(|(k, v)| k == "WIREGUARD_PERSISTENT_KEEPALIVE_INTERVAL" && v == "21s")
        );
        assert!(
            env.iter().any(|(k, v)| {
                k == "WIREGUARD_PRESHARED_KEY" && v == "{{secret.CUSTOM_WG_PSK}}"
            })
        );
        assert!(
            env.iter()
                .any(|(k, v)| k == "DNS_ADDRESS" && v == "10.6.4.3")
        );
    }
}
