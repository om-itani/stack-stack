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

use config::Config;
use state::AppState;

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
    web::updates::spawn_scheduler(app_state.clone());
    web::tasks::spawn_scheduler(app_state.clone());

    #[cfg(unix)]
    services::ssh_guard::spawn_ssh_guard();

    // Self-heal Unbound if an earlier blocklist path or stopped daemon left DNS down,
    // and retry any failed/uncompiled enabled blocklist subscriptions on boot.
    #[cfg(unix)]
    {
        let heal_state = app_state.clone();
        tokio::spawn(async move {
            let path = heal_state.network.config_path.clone();
            let (net_cfg, err) =
                tokio::task::spawn_blocking(move || networking::store::load(&path))
                    .await
                    .unwrap_or_default();
            if err.is_none() && net_cfg.dns.enabled {
                let conf_text =
                    std::fs::read_to_string("/etc/unbound/unbound.conf.d/stack-stack.conf")
                        .unwrap_or_default();
                let stale_include = conf_text.contains("/etc/stack-stack/unbound-blocklist.conf");
                let runner = heal_state.network.runner.clone();
                let active = tokio::task::spawn_blocking(move || {
                    runner
                        .call("systemctl", &["is-active", "unbound"])
                        .map(|o| o.success())
                        .unwrap_or(false)
                })
                .await
                .unwrap_or(false);
                if stale_include || !active {
                    match heal_state.network.apply.apply_dns(&net_cfg).await {
                        Ok(step) => tracing::info!(ok = step.ok, detail = %step.detail, "repaired unbound DNS on boot"),
                        Err(err) => tracing::warn!(%err, "failed to repair unbound DNS on boot"),
                    }
                }

                let stats_path = heal_state.network.config_path.clone();
                let retry_blocklists = tokio::task::spawn_blocking(move || {
                    let stats = networking::blocklists::BlocklistStats::load(&stats_path);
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

                if retry_blocklists {
                    let update_path = heal_state.network.config_path.clone();
                    let update_runner = heal_state.network.runner.clone();
                    let updated = tokio::task::spawn_blocking(move || {
                        let (mut cfg, _) = networking::store::load(&update_path);
                        let stats = networking::blocklists::update(
                            &mut cfg,
                            &update_path,
                            update_runner.as_ref(),
                        )?;
                        networking::store::save(&update_path, &cfg)?;
                        Ok::<_, error::ApiError>((stats.total, cfg))
                    })
                    .await;
                    match updated {
                        Ok(Ok((total, cfg))) => {
                            match heal_state.network.apply.apply_dns(&cfg).await {
                                Ok(step) => tracing::info!(
                                    domains = total,
                                    ok = step.ok,
                                    detail = %step.detail,
                                    "auto-refreshed DNS blocklists on boot"
                                ),
                                Err(err) => tracing::warn!(%err, "failed to apply DNS after boot blocklist refresh"),
                            }
                        }
                        Ok(Err(err)) => tracing::warn!(%err, "failed to refresh DNS blocklists on boot"),
                        Err(err) => tracing::warn!(%err, "boot blocklist refresh task panicked"),
                    }
                }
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

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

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
