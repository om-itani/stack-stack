//! HTTP surface. Everything the browser talks to lives behind `/api`; the
//! fallback serves the embedded frontend.

pub mod alerts;
pub mod apps;
pub mod assets;
pub mod auth;
pub mod backup;
pub mod containers;
pub mod ddns;
pub mod debug;
pub mod files;
pub mod healthchecks;
pub mod jobs;
pub mod layers;
pub mod logs;
pub mod mcp;
pub mod metrics;
pub mod network;
pub mod notify;
pub mod proxy;
pub mod remote_access;
pub mod secrets;
pub mod shares;
pub mod shell_ws;
pub mod smart;
pub mod storage;
pub mod system_backup;
pub mod systemd;
pub mod tasks;
pub mod updates;
pub mod users;
pub mod virtualization;
pub mod vpn_outbound;
pub mod wireguard;
pub mod ws;

use std::sync::Arc;

use axum::extract::State;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router, middleware};
use serde::Serialize;

use crate::containers::host;
use crate::containers::model::HostIp;
use crate::state::AppState;
use crate::system::metrics::Snapshot;

/// Maximum accepted size of a pasted compose document (1 MiB).
const STACK_BODY_LIMIT: usize = 1024 * 1024;

pub fn router(state: AppState) -> Router {
    // Embedded UI assets already ship compile-time .br / .gz variants in `frontend/dist`,
    // served zero-copy directly by `assets::serve` with zero runtime gzip CPU.
    let assets_router = Router::<AppState>::new().fallback(assets::serve);

    Router::new()
        .route("/api/auth/setup", post(auth::setup))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/totp/verify", post(auth::verify_totp_login))
        .route("/api/auth/passkey/begin", post(auth::passkey_login_begin))
        .route("/api/auth/passkey/finish", post(auth::passkey_login_finish))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/session", get(auth::session))
        .route("/api/auth/password", post(auth::change_password))
        .route("/api/auth/security", get(auth::security_state))
        .route("/api/auth/totp/begin", post(auth::totp_begin))
        .route("/api/auth/totp/confirm", post(auth::totp_confirm))
        .route("/api/auth/totp/disable", post(auth::totp_disable))
        .route(
            "/api/auth/passkeys/register/begin",
            post(auth::passkey_register_begin),
        )
        .route(
            "/api/auth/passkeys/register/finish",
            post(auth::passkey_register_finish),
        )
        .route("/api/auth/passkeys/{id}", delete(auth::passkey_delete))
        .route(
            "/api/auth/keys",
            get(auth::list_api_keys).post(auth::create_api_key),
        )
        .route("/api/auth/keys/{id}", delete(auth::revoke_api_key))
        .route(
            "/api/users",
            get(users::list_users).post(users::create_user),
        )
        .route("/api/users/{username}/role", put(users::update_user_role))
        .route(
            "/api/users/{username}/password",
            put(users::set_user_password),
        )
        .route(
            "/api/users/{username}/totp",
            delete(users::admin_disable_totp),
        )
        .route(
            "/api/users/{username}/passkeys",
            delete(users::admin_clear_passkeys),
        )
        .route("/api/users/{username}", delete(users::delete_user))
        .route("/api/notifications", get(notify::feed))
        .route("/api/notify", get(notify::feed))
        .route("/api/notifications/clear", post(notify::clear))
        .route("/api/notifications/config", put(notify::update_config))
        .route("/api/notify/config", put(notify::update_config))
        .route("/api/notifications/providers", get(notify::list_providers))
        .route("/api/notify/providers", get(notify::list_providers))
        .route("/api/notifications/providers/{id}/test", post(alerts::test))
        .route("/api/notify/providers/{id}/test", post(alerts::test))
        .route("/api/notifications/test", post(notify::test))
        .route("/api/notify/test", post(notify::test))
        .route("/api/notifications/ws", get(notify::ws))
        .route("/api/metrics/history", get(metrics::history))
        .route("/api/jobs", get(jobs::list))
        .route("/api/jobs/ws", get(jobs::ws))
        .route("/api/jobs/{id}", delete(jobs::remove))
        .route("/api/debug/routes", get(debug::routes))
        .route("/api/debug/ping", get(debug::ping))
        .route("/api/debug/force-error", post(debug::force_error))
        .route("/api/debug/configs", get(debug::configs))
        .route("/api/debug/config", get(debug::config))
        .route("/api/alerts", get(alerts::state).put(alerts::save))
        .route("/api/alerts/test/{id}", post(alerts::test))
        .route(
            "/api/healthchecks",
            get(healthchecks::state).put(healthchecks::save),
        )
        .route("/api/health", get(health))
        .route("/api/system/snapshot", get(system_snapshot))
        .route(
            "/api/system/services",
            get(systemd::list).post(systemd::create),
        )
        .route("/api/system/services/{unit}/action", post(systemd::action))
        .route("/api/ws/telemetry", get(ws::telemetry_ws))
        .route("/api/host/ip", get(host_ip))
        .route("/api/containers", get(containers::list))
        .route("/api/containers/{id}/start", post(containers::start))
        .route("/api/containers/{id}/stop", post(containers::stop))
        .route("/api/containers/{id}/stats", get(containers::stats))
        .route("/api/containers/{id}/restart", post(containers::restart))
        .route("/api/containers/{id}", delete(containers::remove))
        .route("/api/containers/{id}/logs/ws", get(containers::logs_ws))
        .route("/api/containers/{id}/exec/ws", get(containers::exec_ws))
        // Static `stacks` wins over the `{id}` parameter route above in matchit,
        // so both can coexist.
        .route(
            "/api/containers/stacks",
            get(containers::list_stacks)
                .post(containers::create_stack)
                // A pasted compose file is the only user body that can be large;
                // cap it so an accidental multi-megabyte paste is refused early.
                .layer(axum::extract::DefaultBodyLimit::max(STACK_BODY_LIMIT)),
        )
        .route(
            "/api/containers/stacks/validate",
            post(containers::validate_stack)
                .layer(axum::extract::DefaultBodyLimit::max(STACK_BODY_LIMIT)),
        )
        .route(
            "/api/containers/stacks/{name}",
            delete(containers::delete_stack),
        )
        .route("/api/secrets", get(secrets::list).post(secrets::set))
        .route("/api/secrets/{name}", delete(secrets::remove))
        .route("/api/apps/catalog", get(apps::catalog))
        .route("/api/apps/hub-search", get(apps::hub_search))
        .route("/api/apps/{app}/install", post(apps::install))
        .route("/api/apps/{app}/reset", post(apps::reset))
        .route("/api/apps/{app}", delete(apps::remove))
        .route(
            "/api/network",
            get(network::state).put(network::update_config),
        )
        .route("/api/network/preview", post(network::preview))
        .route("/api/network/blocklists", get(network::blocklists_state))
        .route(
            "/api/network/blocklists/sources",
            post(network::blocklists_sources),
        )
        .route(
            "/api/network/blocklists/allowlist",
            post(network::blocklists_allowlist),
        )
        .route(
            "/api/network/blocklists/blocked",
            post(network::blocklists_blocked),
        )
        .route(
            "/api/network/blocklists/update",
            post(network::blocklists_update),
        )
        .route(
            "/api/network/blocklists/lookup",
            get(network::blocklists_lookup),
        )
        .route("/api/network/apply", post(network::apply))
        .route("/api/network/sqm/stats", get(network::sqm_stats))
        .route("/api/network/sqm/apply", post(network::sqm_apply))
        .route("/api/network/confirm", post(network::confirm))
        .route("/api/network/clients", get(network::clients))
        .route("/api/network/clients/presets", get(network::client_presets))
        .route(
            "/api/network/clients/{mac}/policy",
            put(network::update_client_policy),
        )
        .route("/api/network/wol", post(network::wake_on_lan))
        .route("/api/network/dns/queries", get(network::dns_queries))
        .route("/api/network/dns/pause", post(network::dns_pause))
        .route(
            "/api/network/firewall/connections",
            get(network::firewall_connections),
        )
        .route(
            "/api/network/certificates",
            get(network::certificate_list).post(network::certificate_import),
        )
        .route(
            "/api/network/certificates/self-signed",
            post(network::certificate_generate),
        )
        .route(
            "/api/network/certificates/acme",
            post(network::certificate_issue_acme),
        )
        .route(
            "/api/network/certificates/{name}",
            delete(network::certificate_remove),
        )
        .route("/api/proxy", get(proxy::state).put(proxy::save))
        .route("/api/proxy/routes", post(proxy::create_route))
        .route(
            "/api/proxy/routes/{id}",
            put(proxy::update_route).delete(proxy::delete_route),
        )
        .route("/api/proxy/preflight", post(proxy::preflight))
        .route("/api/proxy/enable", post(proxy::enable))
        .route("/api/ca", get(proxy::ca_state))
        .route("/api/ca/init", post(proxy::ca_init))
        .route("/api/ca/download", get(proxy::ca_download))
        .route("/api/ca/issue", post(proxy::ca_issue))
        .route("/api/ca/leaves/{name}", delete(proxy::ca_remove))
        .route("/api/files", get(files::state))
        .route("/api/files/config", put(files::save_config))
        .route("/api/files/read", get(files::read))
        .route("/api/files/download", get(files::download))
        .route(
            "/api/files/archive",
            get(files::archive).post(files::create_archive),
        )
        .route("/api/files/accounts", get(files::accounts))
        .route("/api/files/mkdir", post(files::mkdir))
        .route("/api/files/file", post(files::create_file))
        .route("/api/files/save", post(files::save))
        .route("/api/files/rename", post(files::rename))
        .route("/api/files/delete", post(files::delete))
        .route("/api/files/chmod", post(files::chmod))
        .route("/api/files/chown", post(files::chown))
        .route("/api/files/extract", post(files::extract))
        .route("/api/files/upload", post(files::upload))
        .route("/api/samba", get(shares::samba_state))
        .route("/api/samba/config", put(shares::samba_save))
        .route("/api/samba/apply", post(shares::samba_apply))
        .route("/api/samba/firewall", post(shares::samba_ensure_firewall))
        .route("/api/samba/users", post(shares::samba_set_user))
        .route("/api/samba/users/{name}", delete(shares::samba_remove_user))
        .route("/api/mcp", get(mcp::mcp_info).post(mcp::mcp_handler))
        .route("/api/nfs", get(shares::nfs_state))
        .route("/api/nfs/config", put(shares::nfs_save))
        .route("/api/nfs/apply", post(shares::nfs_apply))
        .route("/api/backup", get(backup::state))
        .route("/api/backup/config", put(backup::save_config))
        .route("/api/backup/test", post(backup::test))
        .route("/api/backup/jobs/{id}/run", post(backup::run_job))
        .route("/api/backup/jobs/{id}/verify", post(backup::verify))
        .route("/api/backup/jobs/{id}/secrets", post(backup::save_secrets))
        .route("/api/backup/jobs/{id}/snapshots", get(backup::snapshots))
        .route(
            "/api/backup/jobs/{id}/snapshots/{snapshot}/ls",
            get(backup::browse),
        )
        .route("/api/backup/jobs/{id}/restore", post(backup::restore))
        .route("/api/backup/jobs/{id}/download", get(backup::download))
        .route("/api/backup/system/export", get(system_backup::export))
        .route(
            "/api/backup/system/import",
            post(system_backup::import)
                .layer(axum::extract::DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/api/vpn/outbound", get(vpn_outbound::state))
        .route("/api/vpn/outbound/config", post(vpn_outbound::save))
        .route(
            "/api/vpn/outbound/credentials",
            get(vpn_outbound::credential_status),
        )
        .route("/api/vpn/outbound/compose", get(vpn_outbound::compose))
        .route("/api/vpn/outbound/endpoint", get(vpn_outbound::endpoint))
        .route(
            "/api/vpn/outbound/parse-conf",
            post(vpn_outbound::parse_conf),
        )
        .route("/api/vpn/outbound/deploy", post(vpn_outbound::deploy))
        .route(
            "/api/vpn/outbound/status",
            get(vpn_outbound::sidecar_status),
        )
        .route("/api/wireguard", get(wireguard::state))
        .route(
            "/api/wireguard/config",
            put(wireguard::save).delete(wireguard::reset_config),
        )
        .route("/api/wireguard/apply", post(wireguard::apply))
        .route("/api/wireguard/key", post(wireguard::generate_key))
        .route("/api/wireguard/key/server", post(wireguard::set_server_key))
        .route("/api/wireguard/export", post(wireguard::export_client))
        .route("/api/wireguard/peers", post(wireguard::add_peer))
        .route(
            "/api/wireguard/peers/{name}",
            delete(wireguard::remove_peer),
        )
        .route("/api/remote-access", get(remote_access::status))
        .route(
            "/api/remote-access/tailscale/install",
            post(remote_access::tailscale_install),
        )
        .route(
            "/api/remote-access/tailscale/up",
            post(remote_access::tailscale_up),
        )
        .route(
            "/api/remote-access/tailscale/down",
            post(remote_access::tailscale_down),
        )
        .route(
            "/api/remote-access/netbird/install",
            post(remote_access::netbird_install),
        )
        .route(
            "/api/remote-access/netbird/up",
            post(remote_access::netbird_up),
        )
        .route(
            "/api/remote-access/netbird/down",
            post(remote_access::netbird_down),
        )
        .route("/api/shell/ws", get(shell_ws::shell_ws))
        .route("/api/tasks", get(tasks::list).post(tasks::upsert))
        .route("/api/tasks/{id}", delete(tasks::remove))
        .route("/api/tasks/{id}/run", post(tasks::run))
        .route("/api/updates", get(updates::state))
        .route("/api/updates/{id}", post(updates::configure))
        .route("/api/updates/{id}/check", post(updates::check))
        .route("/api/updates/{id}/apply", post(updates::apply))
        .route("/api/updates/{id}/rollback", post(updates::rollback))
        .route("/api/storage", get(storage::state))
        .route("/api/storage/format", post(storage::format))
        .route("/api/storage/mount", post(storage::mount))
        .route("/api/storage/unmount", post(storage::unmount))
        .route("/api/storage/spindown", post(storage::spindown))
        .route("/api/storage/standby", post(storage::standby))
        .route("/api/storage/power", get(storage::power_status))
        .route(
            "/api/system/power-profile",
            get(metrics::get_power_profile).post(metrics::set_power_profile),
        )
        .route(
            "/api/system/power-schedule",
            get(metrics::get_power_schedule).post(metrics::set_power_schedule),
        )
        .route(
            "/api/system/hardening",
            get(metrics::get_hardening_status).post(metrics::apply_hardening),
        )
        .route("/api/smart", get(smart::state))
        .route("/api/smart/config", put(smart::save_config))
        .route("/api/smart/{device}", post(smart::start))
        .route("/api/smart/progress", get(smart::progress))
        .route("/api/smart/selftest", get(smart::selftest))
        .route("/api/smart/selftest/abort", post(smart::abort))
        .route("/api/logs", get(logs::state))
        .route("/api/logs/audit", get(logs::audit))
        .route("/api/logs/system", get(logs::system))
        .route("/api/logs/ws", get(logs::ws))
        .route("/api/ddns", get(ddns::state))
        .route("/api/ddns/config", put(ddns::save_config))
        .route("/api/ddns/token", post(ddns::save_token))
        .route("/api/ddns/update", post(ddns::update))
        .route(
            "/api/virt",
            get(virtualization::state).put(virtualization::update_config),
        )
        .route("/api/virt/preview/vm", post(virtualization::preview_vm))
        .route("/api/virt/preview/ct", post(virtualization::preview_ct))
        .route("/api/virt/images", get(virtualization::image_list))
        .route("/api/virt/images/fetch", post(virtualization::image_fetch))
        .route(
            "/api/virt/images/import",
            post(virtualization::image_import),
        )
        .route(
            "/api/virt/images/upload",
            post(virtualization::image_upload)
                // Images are large; the streaming handler enforces the exact
                // byte budget, this only stops an absurd single request body.
                .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024 * 1024)),
        )
        .route(
            "/api/virt/images/{name}",
            delete(virtualization::image_delete),
        )
        .route("/api/virt/host/usb", get(virtualization::host_usb))
        .route("/api/virt/vms", post(virtualization::create_vm))
        .route("/api/virt/vms/{id}/start", post(virtualization::vm_start))
        .route("/api/virt/vms/{id}/stop", post(virtualization::vm_stop))
        .route(
            "/api/virt/vms/{id}/shutdown",
            post(virtualization::vm_shutdown),
        )
        .route("/api/virt/vms/{id}/reboot", post(virtualization::vm_reboot))
        .route(
            "/api/virt/vms/{id}/destroy",
            post(virtualization::vm_destroy),
        )
        .route(
            "/api/virt/vms/{id}/snapshot",
            post(virtualization::vm_snapshot),
        )
        .route(
            "/api/virt/vms/{id}/snapshots",
            get(virtualization::vm_snapshots_list),
        )
        .route(
            "/api/virt/vms/{id}/snapshot-schedule",
            put(virtualization::vm_snapshot_schedule),
        )
        .route("/api/virt/vms/{id}/resize", post(virtualization::vm_resize))
        .route("/api/virt/vms/{id}/clone", post(virtualization::vm_clone))
        .route(
            "/api/virt/vms/{id}/usb",
            post(virtualization::vm_usb_attach),
        )
        .route(
            "/api/virt/vms/{id}/usb/{vp}",
            delete(virtualization::vm_usb_detach),
        )
        .route(
            "/api/virt/vms/{id}/screenshot",
            get(virtualization::vm_screenshot),
        )
        .route("/api/virt/vms/{id}", delete(virtualization::vm_delete))
        .route(
            "/api/virt/vms/{id}/console/ws",
            get(virtualization::vm_console_ws),
        )
        .route("/api/virt/vms/{id}/vnc/ws", get(virtualization::vm_vnc_ws))
        .route(
            "/api/virt/community-scripts",
            get(virtualization::community_scripts_list),
        )
        .route(
            "/api/virt/community-scripts/sync",
            post(virtualization::community_scripts_sync),
        )
        .route(
            "/api/virt/community-scripts/{slug}/deploy",
            post(virtualization::community_scripts_deploy),
        )
        .route("/api/virt/cts", post(virtualization::create_ct))
        .route("/api/virt/cts/{id}/start", post(virtualization::ct_start))
        .route("/api/virt/cts/{id}/stop", post(virtualization::ct_stop))
        .route("/api/virt/cts/{id}/kill", post(virtualization::ct_kill))
        .route(
            "/api/virt/cts/{id}/password",
            post(virtualization::ct_password),
        )
        .route("/api/virt/cts/{id}/clone", post(virtualization::ct_clone))
        .route("/api/virt/cts/{id}", delete(virtualization::ct_delete))
        .route(
            "/api/virt/cts/{id}/console/ws",
            get(virtualization::ct_console_ws),
        )
        // The asset sub-router owns the final fallback so its compression layer
        // cannot reach the API routes.
        .merge(assets_router)
        // The login gate wraps the whole router: non-`/api/` paths (the SPA)
        // pass straight through, everything else is checked against a session.
        .layer(middleware::from_fn_with_state(state.clone(), auth::gate))
        // Deadline is inside tracing so a timeout is still logged.
        .layer(middleware::from_fn(layers::timeout_requests))
        .layer(middleware::from_fn(layers::catch_panics))
        .layer(middleware::from_fn(layers::trace_requests))
        .with_state(state)
}

/// Best-effort primary IPv4 of this host, used by the UI to build links.
async fn host_ip() -> Json<HostIp> {
    // Routes are cheap but the fallback reads /proc, so keep it off the workers.
    match tokio::task::spawn_blocking(host::detect).await {
        Ok(host) => Json(host),
        Err(err) => {
            tracing::warn!(%err, "host ip detection failed");
            Json(HostIp {
                ip: "0.0.0.0".to_string(),
            })
        }
    }
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    version: &'static str,
    uptime_s: u64,
    /// Connected telemetry sockets; a quick "is the fan-out alive" signal.
    subscribers: usize,
    has_snapshot: bool,
    /// Live admin sessions; never more than one or two by design.
    sessions: usize,
}

/// Liveness probe. Used by the deploy script and by `systemctl` smoke tests:
/// `curl -fsS http://127.0.0.1:8553/api/health`. Deliberately exempt from the
/// auth gate so the deploy health check needs no credentials.
async fn health(State(state): State<AppState>) -> Json<Health> {
    Json(Health {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        uptime_s: state.uptime_s(),
        subscribers: state.telemetry.receiver_count(),
        has_snapshot: state.latest_snapshot().is_some(),
        sessions: state.auth.sessions.len(),
    })
}

/// Latest sample as plain JSON, for the frontend's first paint and for curl.
/// Null until the first tick has completed. Returns the shared `Arc` rather than
/// deep-cloning the snapshot: `Arc<Snapshot>` serialises transparently.
async fn system_snapshot(State(state): State<AppState>) -> Json<Option<Arc<Snapshot>>> {
    state.telemetry_wake.notify_one();
    Json(state.latest_snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    /// Building the router registers every path with `matchit`, which panics on
    /// a conflicting route (e.g. a static segment colliding with a parameter at
    /// the same position). This test fails loudly if that ever happens, instead
    /// of the process aborting on boot.
    #[test]
    fn router_registers_all_routes_without_conflict() {
        let _router = router(AppState::new(Config::default()));
    }
}
