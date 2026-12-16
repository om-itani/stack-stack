//! Cross-cutting request layers: structured tracing and an API-wide deadline.
//!
//! Both are plain `axum::middleware::from_fn` middleware, so no `tower-http`
//! dependency is pulled in. The deadline deliberately skips WebSocket upgrades,
//! which are long-lived by design.

use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::Request;
use axum::http::{StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use futures_util::FutureExt;

use crate::error::ErrorResponse;

/// Deadline for one API request: long enough for a slow Docker or `compose` call,
/// short enough that a wedged dependency cannot hold a connection open.
const API_TIMEOUT: Duration = Duration::from_secs(30);

/// Applying a network config restarts several systemd units in sequence and
/// waits on each. That legitimately exceeds the general request deadline, and
/// cutting it off mid-apply returns a 504 to a client whose change is still in
/// flight — the worst of both outcomes. Routes that own a long, serial,
/// side-effecting operation get their own budget.
fn request_timeout(path: &str) -> Duration {
    if path.ends_with("/network/apply") || path.ends_with("/network/blocklists/update") {
        Duration::from_secs(180)
    } else if path.ends_with("/certificates/acme")
        || path.ends_with("/clone")
        || path.ends_with("/restore")
    {
        // ACME issuance, VM clone and restic restore can legitimately run for
        // minutes; the generic deadline would 504 a request still doing work.
        Duration::from_secs(1800)
    } else if path.starts_with("/api/backup/jobs/")
        && (path.ends_with("/run") || path.ends_with("/verify"))
    {
        Duration::from_secs(3600)
    } else {
        API_TIMEOUT
    }
}

/// True when the request is a WebSocket upgrade. Those outlive the request
/// deadline by design (terminals, logs, telemetry) and must be exempt.
fn is_websocket_upgrade(request: &Request) -> bool {
    request
        .headers()
        .get(header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

/// Log each API request with method, path, status and duration. Failures are
/// logged at `warn` so a single request can be traced through a multi-step
/// operation (create stack → pull → up) without raising the level globally.
pub async fn trace_requests(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let started = Instant::now();

    let response = next.run(request).await;

    let status = response.status();
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if status.is_server_error() {
        tracing::warn!(%method, %path, status = status.as_u16(), elapsed_ms, "request failed");
    } else if path.starts_with("/api/") {
        tracing::debug!(%method, %path, status = status.as_u16(), elapsed_ms, "request");
    }
    response
}

/// Fail an API request that runs past [`API_TIMEOUT`] with a 504, instead of
/// leaving the client waiting on a hung dependency.
pub async fn timeout_requests(request: Request, next: Next) -> Response {
    if is_websocket_upgrade(&request) {
        return next.run(request).await;
    }

    let path = request.uri().path().to_string();
    let budget = request_timeout(&path);
    match tokio::time::timeout(budget, next.run(request)).await {
        Ok(response) => response,
        Err(_) => {
            tracing::warn!(%path, timeout_s = budget.as_secs(), "api request timed out");
            (
                StatusCode::GATEWAY_TIMEOUT,
                Json(ErrorResponse::new("Timeout", "request timed out")),
            )
                .into_response()
        }
    }
}

/// Catch unexpected panics inside request handlers and return a graceful 500
/// response without dropping the client TCP socket.
pub async fn catch_panics(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    match std::panic::AssertUnwindSafe(next.run(request))
        .catch_unwind()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            let msg = if let Some(s) = err.downcast_ref::<&str>() {
                *s
            } else if let Some(s) = err.downcast_ref::<String>() {
                s.as_str()
            } else {
                "internal handler panic"
            };
            tracing::error!(%path, panic = %msg, "handler panicked; returning 500 panic boundary");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse::new(
                    "Panic",
                    "internal server error: handler panicked",
                )),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod timeout_tests {
    use super::*;

    #[test]
    fn network_apply_gets_a_longer_budget_than_other_routes() {
        assert_eq!(
            request_timeout("/api/network/apply"),
            Duration::from_secs(180)
        );
        assert_eq!(request_timeout("/api/containers"), API_TIMEOUT);
        assert_eq!(request_timeout("/api/network/preview"), API_TIMEOUT);
    }
}
