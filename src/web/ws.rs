//! Telemetry transport: one sampling task, one broadcast channel, N sockets.
//!
//! The sampler ticks on a fixed interval and pushes a JSON snapshot into a
//! `broadcast` channel. Socket handlers only *subscribe*, so a stalled browser
//! can never slow the sampler down: it falls behind, gets a `Lagged`, and picks
//! up on the next frame.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast;

use crate::config::Config;
use crate::state::AppState;
use crate::system::metrics::{Sampler, Snapshot};

/// Server-side keepalive. Browsers answer pings automatically, so this also
/// flushes dead connections whose TCP state the OS has not noticed yet.
const HEARTBEAT: Duration = Duration::from_secs(30);

/// Start the sampling loop. Never returns; the task lives as long as the process.
pub fn spawn_sampler(state: AppState, cfg: Config) {
    let telemetry = state.telemetry.clone();
    let latest = state.latest.clone();
    let history = state.history;
    let ws_clients = Arc::clone(&state.ws_clients);
    let wake = Arc::clone(&state.telemetry_wake);
    let dns_filter = state.network.dns_filter.clone();

    tokio::spawn(async move {
        let mut sampler = Sampler::new();
        let mut last_history_ms: u64 = 0;
        let active_interval = Duration::from_millis(cfg.sample_interval_ms.max(100));
        // When zero browser UI sockets are connected, sample every 15 s instead of 1 s
        // so threshold alerts and 1-minute history stay accurate with ~93% fewer idle wakeups.
        let idle_interval = Duration::from_secs(15);
        let mut first = true;

        loop {
            if !first {
                let wait = if ws_clients.load(Ordering::Relaxed) > 0 {
                    active_interval
                } else {
                    idle_interval
                };
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    _ = wake.notified() => {}
                }
            }
            first = false;

            // `/proc` reads are cheap and smartctl is cached, but the whole
            // collection is still a blocking fork+parse: keep it off the
            // async worker threads.
            let mut taken = std::mem::take(&mut sampler);
            let cfg = cfg.clone();
            let dns_filter = dns_filter.clone();
            let collected = tokio::task::spawn_blocking(move || {
                let mut snapshot = taken.sample(&cfg);
                snapshot.dns = Some(dns_filter.analytics_snapshot());
                // Pre-serialize into JSON on the blocking thread pool so connected
                // WebSocket clients can fan out in O(1) without repeated serialization.
                let _ = snapshot.serialized_json();
                (taken, Arc::new(snapshot))
            })
            .await;

            match collected {
                Ok((restored, snapshot)) => {
                    sampler = restored;
                    // Collapse the 1 Hz stream into one point per minute for the
                    // 1h/6h/24h graphs, so the ring buffer covers a full day.
                    if snapshot.ts_ms.saturating_sub(last_history_ms)
                        >= crate::system::history::INTERVAL_MS
                    {
                        last_history_ms = snapshot.ts_ms;
                        let (rx_bps, tx_bps) =
                            snapshot
                                .networks
                                .iter()
                                .fold((0u64, 0u64), |(rx, tx), net| {
                                    (rx.saturating_add(net.rx_bps), tx.saturating_add(net.tx_bps))
                                });
                        history.push(crate::system::history::HistoryPoint {
                            ts_ms: snapshot.ts_ms,
                            cpu_pct: snapshot.cpu.usage_pct,
                            mem_pct: snapshot.memory.used_pct,
                            rx_bps,
                            tx_bps,
                        });
                    }
                    // `latest` feeds the REST endpoint; `telemetry` feeds the sockets.
                    latest.send_replace(Some(snapshot.clone()));
                    // Err just means nobody is connected right now.
                    let _ = telemetry.send(snapshot);
                }
                // The runtime is going away, so there is nothing left to serve.
                Err(err) if err.is_cancelled() => {
                    tracing::debug!("sampler task cancelled, stopping telemetry loop");
                    break;
                }
                // A panic in one collection must not permanently kill telemetry
                // (the process is only abort-on-panic in release; in debug this
                // would otherwise silently stop every future frame). `sampler`
                // was already taken, so a fresh one starts cleanly next tick.
                Err(err) => {
                    tracing::error!(%err, "sampler panicked, restarting with a fresh sampler");
                    sampler = Sampler::new();
                }
            }
        }
    });
}

struct WsClientGuard(Arc<std::sync::atomic::AtomicUsize>);
impl Drop for WsClientGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn telemetry_ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    tracing::debug!("telemetry_ws upgrade request received");
    let stream = state.telemetry.subscribe();
    let jobs_stream = state.jobs.subscribe();
    let notify_stream = state.notify.subscribe();
    let initial = state.latest_snapshot();
    let ws_clients = Arc::clone(&state.ws_clients);
    let wake = Arc::clone(&state.telemetry_wake);
    ws.on_upgrade(move |socket| {
        ws_clients.fetch_add(1, Ordering::Relaxed);
        wake.notify_one();
        let guard = WsClientGuard(ws_clients);
        async move {
            let _guard = guard;
            handler(socket, stream, jobs_stream, notify_stream, initial).await;
        }
    })
}

async fn handler(
    socket: WebSocket,
    mut stream: broadcast::Receiver<Arc<Snapshot>>,
    mut jobs_stream: broadcast::Receiver<crate::jobs::Job>,
    mut notify_stream: broadcast::Receiver<crate::notify::Notification>,
    initial: Option<Arc<Snapshot>>,
) {
    // Splitting gives us independent send/receive halves, which is what lets the
    // loop below both push snapshots and answer an inbound Close in one
    // `select!` without aliasing the socket.
    let (mut sink, mut source) = socket.split();

    // Paint the UI immediately instead of waiting up to a full sample interval.
    if let Some(snapshot) = initial
        && send_snapshot(&mut sink, &snapshot).await.is_err()
    {
        return;
    }

    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await; // consume the immediate first tick

    loop {
        tokio::select! {
            received = stream.recv() => match received {
                Ok(snapshot) => {
                    if send_snapshot(&mut sink, &snapshot).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::debug!(missed, "telemetry subscriber lagged, resynchronising");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            job_event = jobs_stream.recv() => match job_event {
                Ok(job) => {
                    let frame = serde_json::json!({
                        "event": "job",
                        "data": job
                    }).to_string();
                    if sink.send(Message::Text(frame.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {}
            },
            notify_event = notify_stream.recv() => match notify_event {
                Ok(notification) => {
                    let frame = serde_json::json!({
                        "event": "notification",
                        "data": notification
                    }).to_string();
                    if sink.send(Message::Text(frame.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {}
            },
            _ = heartbeat.tick() => {
                if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            },
            incoming = source.next() => match incoming {
                // Stream ended or transport failed: the peer is gone.
                None | Some(Err(_)) => break,
                // Complete the closing handshake so a polite client (and our own
                // smoke test) is not left waiting for a reply that never comes.
                Some(Ok(Message::Close(_))) => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    if sink.send(Message::Pong(payload)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(_)) => {}
            },
        }
    }

    let _ = sink.close().await;
    tracing::debug!("consolidated telemetry socket closed");
}

async fn send_snapshot(
    sink: &mut SplitSink<WebSocket, Message>,
    snapshot: &Snapshot,
) -> Result<(), axum::Error> {
    let payload = snapshot.serialized_json();
    sink.send(Message::Text(payload.as_ref().into())).await
}
