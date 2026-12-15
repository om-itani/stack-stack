//! stack-stack — single-binary homelab control plane.
//!
//! Phase 1 surface: host metrics collected straight from `/proc`, fanned out
//! over a WebSocket, plus the embedded frontend shell.

mod alerts;
mod audit;
mod auth;
mod bootstrap;
mod ca;
mod config;
mod containers;
mod error;
mod files;
mod jobs;
mod networking;
mod notifications;
mod notify;
mod proc;
mod proxy;
mod rand;
mod relay;
mod runner;
mod services;
mod state;
mod system;
mod tls;
mod virtualization;
mod web;
mod webauthn;

use config::Config;
use state::AppState;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();

    if matches!(std::env::args().nth(1).as_deref(), Some("relay")) {
        let target = std::env::args().nth(2);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(8)
            .thread_stack_size(1024 * 1024)
            .thread_name("stack-relay")
            .enable_all()
            .build()?;
        return runtime.block_on(relay::run_cli(target.as_deref()));
    }

    // Explicit runtime sizing. Async workers are capped at 4 (more than enough for
    // an async control plane) with 1 MiB stack size to avoid glibc's 8 MiB per-thread
    // virtual allocation. The blocking pool is bounded at 64.
    let workers = std::thread::available_parallelism()
        .map(std::num::NonZero::get)
        .unwrap_or(4)
        .clamp(2, 4);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .max_blocking_threads(64)
        .thread_stack_size(1024 * 1024)
        .thread_name("stack-stack")
        .enable_all()
        .build()?;

    tracing::info!(workers, blocking_threads = 64, "tokio runtime started");
    runtime.block_on(run())
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let cfg = Config::load();
    let addr = cfg.addr();

    // Create the audit trail (mode 0600) and record this boot, so `tail -f` works
    // before the first destructive action.
    audit::init(&cfg.audit_path);

    // Seed any missing configuration document before the state is built, so a
    // fresh box has a complete /etc/stack-stack tree and the Developer page
    // never reports a document as missing. Best effort: a read-only box must
    // still boot, it just logs.
    match bootstrap::ensure_config_files(&cfg) {
        Ok(written) if !written.is_empty() => {
            tracing::info!(documents = ?written, "seeded default configuration documents");
        }
        Ok(_) => {}
        Err(err) => tracing::warn!(%err, "could not seed default configuration documents"),
    }

    let app_state = AppState::new(cfg.clone());
    web::ws::spawn_sampler(app_state.clone(), cfg.clone());
    web::auth::spawn_session_sweeper(app_state.clone());
    notify::spawn_threshold_watcher(app_state.notify.clone(), app_state.telemetry.subscribe());
    web::alerts::spawn_evaluator(app_state.clone());
    web::healthchecks::spawn_evaluator(app_state.clone());
    web::backup::spawn_scheduler(app_state.clone());
    web::smart::spawn_scheduler(app_state.clone());
    web::ddns::spawn_scheduler(app_state.clone());
    web::network::spawn_blocklist_scheduler(app_state.clone());
    web::network::spawn_curfew_scheduler(app_state.clone());
    web::updates::spawn_scheduler(app_state.clone());
    web::tasks::spawn_scheduler(app_state.clone());
    web::virtualization::spawn_snapshot_scheduler(app_state.clone());

    #[cfg(unix)]
    services::ssh_guard::spawn_ssh_guard();

    #[cfg(unix)]
    {
        if let Err(err) = std::fs::write("/proc/sys/net/netfilter/nf_conntrack_acct", b"1") {
            tracing::debug!(%err, "could not enable net.netfilter.nf_conntrack_acct");
        }
        // Raise UDP socket buffer limits to 7.5 MiB for HTTP/3 (QUIC), WireGuard, and DNS bursts.
        for path in [
            "/proc/sys/net/core/rmem_max",
            "/proc/sys/net/core/wmem_max",
        ] {
            if let Err(err) = std::fs::write(path, b"7500000") {
                tracing::debug!(path, %err, "could not raise UDP socket buffer max");
            }
        }
        system::power::spawn_power_scheduler(
            app_state.network.config_path.clone(),
            app_state.samba.runner.clone(),
        );
    }

    // Adopt the compiled blocklist and, when the built-in filter is configured,
    // bring it up on `:53`. This is the steady-state resume path: the data file
    // already exists, so the filter is serving within one boot with no fetch.
    {
        let boot_state = app_state.clone();
        tokio::spawn(async move {
            let path = boot_state.network.config_path.clone();
            let (net_cfg, err) =
                tokio::task::spawn_blocking(move || networking::store::load(&path))
                    .await
                    .unwrap_or_default();
            if err.is_some() || !net_cfg.dns.enabled {
                return;
            }
            boot_state
                .network
                .dns_filter
                .reload(&boot_state.network.config_path, &net_cfg.dns);
            if !net_cfg.device_policies.is_empty() {
                let runner = boot_state.network.runner.clone();
                let cfg_clone = net_cfg.clone();
                let filter = boot_state.network.dns_filter.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let discovered = networking::clients::discover(&cfg_clone, runner.as_ref());
                    let client_rules =
                        networking::clients::build_dns_client_rules(&cfg_clone, &discovered);
                    filter.set_client_rules(client_rules);
                })
                .await;
            }

            #[cfg(unix)]
            if net_cfg.dns.filter_active() {
                let runner = boot_state.network.runner.clone();
                let addrs = networking::dns_filter::listen_addrs(&net_cfg.dns);
                // Unbound may still be on `:53` from a previous legacy run, so
                // repair it first; that moves it to the internal port and then
                // the filter can bind `:53`.
                let internal = net_cfg.dns.internal_port;
                let stale = tokio::task::spawn_blocking(move || {
                    let conf =
                        std::fs::read_to_string("/etc/unbound/unbound.conf.d/stack-stack.conf")
                            .unwrap_or_default();
                    // Unbound is only in the right shape when it is on the
                    // internal port and carries no blocklist include.
                    let wrong_port = !conf.contains(&format!("port: {internal}"));
                    let stale_include = conf.contains("unbound-blocklist");
                    let active = runner
                        .call("systemctl", &["is-active", "unbound"])
                        .map(|o| o.success())
                        .unwrap_or(false);
                    wrong_port || stale_include || !active
                })
                .await
                .unwrap_or(true);
                if stale {
                    if let Ok(step) = boot_state.network.apply.apply_dns(&net_cfg).await {
                        tracing::info!(ok = step.ok, detail = %step.detail, "repaired unbound DNS on boot");
                    }
                }
                match boot_state
                    .network
                    .dns_filter
                    .ensure_listening(&addrs)
                    .await
                {
                    Ok(bound) => tracing::info!(
                        addrs = ?bound,
                        rules = %boot_state.network.dns_filter.summary(),
                        "built-in DNS filter resumed on boot"
                    ),
                    Err(err) => tracing::warn!(%err, "could not resume the built-in DNS filter on boot"),
                }
            } else {
                // Legacy mode: keep Unbound honest about the include and
                // self-heal a stopped daemon.
                #[cfg(unix)]
                {
                    let runner = boot_state.network.runner.clone();
                    let active = tokio::task::spawn_blocking(move || {
                        runner
                            .call("systemctl", &["is-active", "unbound"])
                            .map(|o| o.success())
                            .unwrap_or(false)
                    })
                    .await
                    .unwrap_or(false);
                    if !active
                        && let Ok(step) = boot_state.network.apply.apply_dns(&net_cfg).await
                    {
                        tracing::info!(ok = step.ok, detail = %step.detail, "repaired unbound DNS on boot");
                    }
                }
            }
        });
    }

    #[cfg(unix)]
    {
        let heal_state = app_state.clone();
        tokio::spawn(async move {
            let stats_path = heal_state.network.config_path.clone();
            let retry_blocklists = tokio::task::spawn_blocking(move || {
                let stats = networking::blocklists::BlocklistStats::load(&stats_path);
                let (net_cfg, _) = networking::store::load(&stats_path);
                if !net_cfg.dns.enabled {
                    return false;
                }
                net_cfg.dns.blocklists.iter().any(|src| {
                    src.enabled
                        && stats
                            .sources
                            .iter()
                            .find(|s| s.name == src.name && s.url == src.url)
                            .map(|s| s.status == "failed")
                            .unwrap_or(true)
                })
            })
            .await
            .unwrap_or(false);

            if !retry_blocklists {
                return;
            }
            // Fetch through the shared helper so the boot path and the API
            // endpoint cannot drift; it also hot-swaps the live filter.
            match web::network::refresh_blocklists_now(&heal_state).await {
                Ok((total, failed, _)) => {
                    tracing::info!(domains = total, failed, "auto-refreshed DNS blocklists on boot")
                }
                Err(err) => tracing::warn!(%err, "failed to refresh DNS blocklists on boot"),
            }
        });
    }

    if cfg.tls_enabled {
        // The admin hostname needs a certificate before the first handshake, and
        // the resolver map must be populated before the listener accepts. Any
        // CA-managed leaf inside the renewal window is re-issued here too.
        if let Err(err) = tls::ensure_admin_cert(&app_state) {
            tracing::warn!(%err, "could not issue the admin certificate; HTTPS will use whatever is available");
        }
        let renewed = tls::renew_due_routes(&app_state);
        if !renewed.is_empty() {
            tracing::info!(?renewed, "renewed CA-managed certificates");
        }
        if let Err(err) = tls::refresh(&app_state) {
            tracing::warn!(%err, "could not build the TLS certificate map");
        }
        match app_state.tls.supervisor.start(app_state.clone()).await {
            Ok(()) => tracing::info!(
                http = cfg.tls_http_port,
                https = cfg.tls_https_port,
                admin_host = %cfg.tls_admin_hostname,
                "TLS front door listening"
            ),
            Err(err) => tracing::warn!(%err, "TLS front door could not start"),
        }
    }
    if !app_state.auth.configured() {
        tracing::warn!(
            path = %cfg.auth_path,
            "no admin password is configured; the UI is in first-run setup mode"
        );
    }

    // Kept past the router construction so the DNS front door can be closed on
    // the way out.
    let dns_filter = app_state.network.dns_filter.clone();
    let app = web::router(app_state);
    let listener = tokio::net::TcpListener::bind(&addr).await?;

    tracing::info!(
        %addr,
        version = env!("CARGO_PKG_VERSION"),
        profile = env!("STACK_STACK_BUILD_PROFILE"),
        assets = web::assets::FINGERPRINT,
        sample_ms = cfg.sample_interval_ms,
        "stack-stack listening"
    );

    // Release `:53` immediately when shutdown is requested rather than waiting
    // for long-lived browser WebSockets to drain.
    let stop_filter = dns_filter.clone();
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            stop_filter.stop();
        })
        .await?;

    dns_filter.stop();

    tracing::info!("stack-stack stopped");
    Ok(())
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();
}

/// systemd stops us with SIGTERM; ctrl-c covers local runs.
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(err) => {
                tracing::warn!(%err, "cannot install SIGTERM handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => tracing::info!("ctrl-c received, shutting down"),
        _ = terminate => tracing::info!("SIGTERM received, shutting down"),
    }
}
