//! HTTP surface for the admin gate: setup, login, logout, session, password.
//!
//! The session token travels in an `HttpOnly`, `SameSite=Lax` cookie so it is
//! never readable from JavaScript and never sent cross-site. `Secure` is
//! deliberately **not** set: the same session has to work over the plain
//! `:8553` listener as well as the `:443` TLS front door, and a `Secure` cookie
//! would simply be dropped on the former.
//!
//! The middleware [`gate`] is the single choke point: every `/api/*` route
//! except health and the auth bootstrap endpoints requires a live session.

use axum::Json;
use axum::extract::{Request, State};
use axum::http::header::{COOKIE, HOST, ORIGIN, SET_COOKIE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

const X_FORWARDED_HOST: HeaderName = HeaderName::from_static("x-forwarded-host");

use crate::auth::{AuthContext, COOKIE_NAME};
use crate::error::{ApiError, ErrorResponse};
use crate::state::AppState;

/// Authenticated user identity and assigned role.
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub username: String,
    #[allow(dead_code)]
    pub role: crate::auth::Role,
}

tokio::task_local! {
    /// The authenticated username for the request currently being handled.
    /// Scoped by the gate so `AppState::audit` can attribute an action without
    /// every handler having to thread an `AuthUser` through.
    static ACTOR: String;
}

/// The authenticated username for the current request, if the gate ran for it.
pub fn current_actor() -> Option<String> {
    ACTOR.try_with(|actor| actor.clone()).ok()
}

/// Routes reachable without a session. Everything else under `/api/` is gated.
fn is_exempt(path: &str) -> bool {
    matches!(
        path,
        "/api/health" | "/api/auth/setup" | "/api/auth/login" | "/api/auth/session"
    )
}

fn authority_matches(origin_authority: &str, scheme: &str, candidate_host: &str) -> bool {
    let host = candidate_host.trim();
    if host.is_empty() {
        return false;
    }
    if origin_authority.eq_ignore_ascii_case(host) {
        return true;
    }
    let default_port = if scheme == "https" { ":443" } else { ":80" };
    let norm_origin = origin_authority
        .strip_suffix(default_port)
        .unwrap_or(origin_authority);
    let norm_host = host.strip_suffix(default_port).unwrap_or(host);
    norm_origin.eq_ignore_ascii_case(norm_host)
}

/// Reject cross-origin WebSocket upgrades or state-mutating browser requests
/// (blocks sibling-subdomain CSWSH/CSRF such as an untrusted `*.example.dev` app
/// targeting `stack.example.dev` with a `SameSite=Lax` cookie).
///
/// Requests arriving from our own loopback TLS front-door (`127.0.0.1` / `::1`)
/// carry a stripped+rewritten `X-Forwarded-Host` while `Host` points at the
/// local upstream socket (`127.0.0.1:8553`), so `X-Forwarded-Host` is accepted
/// only on loopback connections.
fn origin_matches_host(headers: &HeaderMap, trusted_loopback: bool) -> bool {
    let Some(raw_origin) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let origin = raw_origin.trim();
    let Some((scheme, rest)) = origin
        .strip_prefix("https://")
        .map(|r| ("https", r))
        .or_else(|| origin.strip_prefix("http://").map(|r| ("http", r)))
    else {
        return false;
    };
    let origin_authority = rest.trim_end_matches('/');
    if origin_authority.is_empty() || origin_authority.contains('/') {
        return false;
    }
    if let Some(raw_host) = headers.get(HOST).and_then(|v| v.to_str().ok())
        && authority_matches(origin_authority, scheme, raw_host)
    {
        return true;
    }
    if trusted_loopback
        && let Some(forwarded) = headers.get(&X_FORWARDED_HOST).and_then(|v| v.to_str().ok())
    {
        return authority_matches(origin_authority, scheme, forwarded);
    }
    false
}

/// The login gate. Non-`/api/` paths (the embedded SPA) pass through so the
/// login screen itself can load; the API is what is protected.
pub async fn gate(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let is_upgrade = request.headers().get("upgrade").is_some();
    if !path.starts_with("/api/") || is_exempt(&path) {
        if is_upgrade {
            tracing::debug!(path, "websocket upgrade exempt from auth gate");
        }
        return next.run(request).await;
    }

    let method = request.method().clone();
    let is_mutating = matches!(
        method,
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::DELETE
            | axum::http::Method::PATCH
    );

    let trusted_loopback = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .is_some_and(|info| info.0.ip().is_loopback());

    if (is_upgrade || is_mutating) && !origin_matches_host(request.headers(), trusted_loopback) {
        return (
            StatusCode::FORBIDDEN,
            Json(ErrorResponse::new(
                "Forbidden",
                "cross-origin request rejected",
            )),
        )
            .into_response();
    }

    let token = cookie_value(request.headers(), COOKIE_NAME).or_else(|| {
        request
            .headers()
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "))
            .map(str::trim)
            .map(str::to_string)
    });

    if let Some(token) = token
        && let Some((username, role)) = state.auth.validate_token_rbac(&token)
    {
        // Enforce RBAC
        if is_mutating && role == crate::auth::Role::Viewer {
            return (
                StatusCode::FORBIDDEN,
                Json(ErrorResponse::new("Forbidden", "viewer role is read-only")),
            )
                .into_response();
        }

        if path.starts_with("/api/users") && role != crate::auth::Role::Admin {
            return (
                StatusCode::FORBIDDEN,
                Json(ErrorResponse::new(
                    "Forbidden",
                    "admin role is required to manage users",
                )),
            )
                .into_response();
        }

        if (path == "/api/shell/ws" || path.starts_with("/api/mcp"))
            && role != crate::auth::Role::Admin
        {
            return (
                StatusCode::FORBIDDEN,
                Json(ErrorResponse::new(
                    "Forbidden",
                    "admin role is required for this endpoint",
                )),
            )
                .into_response();
        }

        let is_interactive_console = (path.starts_with("/api/containers/")
            && path.ends_with("/exec/ws"))
            || (path.starts_with("/api/virt/") && path.ends_with("/console/ws"));
        if is_interactive_console && role == crate::auth::Role::Viewer {
            return (
                StatusCode::FORBIDDEN,
                Json(ErrorResponse::new(
                    "Forbidden",
                    "viewer role cannot open interactive consoles",
                )),
            )
                .into_response();
        }

        if is_mutating
            && role == crate::auth::Role::Operator
            && (path == "/api/auth/password"
                || path == "/api/backup/system/import"
                || path.starts_with("/api/system/services")
                || path == "/api/system/hardening"
                || path == "/api/system/reboot"
                || path == "/api/system/shutdown"
                || path.contains("/format")
                || path.starts_with("/api/network")
                || path.starts_with("/api/proxy")
                || path.starts_with("/api/ca")
                || path.starts_with("/api/wireguard")
                || path.starts_with("/api/samba")
                || path.starts_with("/api/nfs")
                || path.starts_with("/api/vpn/outbound")
                || path.starts_with("/api/remote-access")
                || path.starts_with("/api/ddns")
                || path.starts_with("/api/tasks")
                || path == "/api/files/config"
                || path.starts_with("/api/containers/stacks")
                || path.starts_with("/api/secrets"))
        {
            return (
                StatusCode::FORBIDDEN,
                Json(ErrorResponse::new(
                    "Forbidden",
                    "operator role lacks permission for this action",
                )),
            )
                .into_response();
        }

        if is_upgrade {
            tracing::debug!(path, "websocket upgrade authenticated via session");
        }
        request.extensions_mut().insert(AuthUser {
            username: username.clone(),
            role,
        });
        // Scope the actor task-local to the rest of this request so
        // `AppState::audit` records who did it.
        return ACTOR
            .scope(username, next.run(request))
            .await;
    }

    if is_upgrade {
        tracing::warn!(
            path,
            "websocket upgrade rejected by auth gate (no valid session cookie)"
        );
    }
    let status = state.auth.status(false);
    let message = if status.setup_required {
        "setup required"
    } else if status.error.is_some() {
        "the admin credential document is unusable"
    } else {
        "authentication required"
    };
    (
        StatusCode::UNAUTHORIZED,
        Json(ErrorResponse::new("Unauthorized", message)),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct PasswordRequest {
    pub password: String,
}

#[derive(Deserialize)]
pub struct LoginRequest {
    #[serde(default)]
    pub username: Option<String>,
    pub password: String,
}

#[derive(Deserialize)]
pub struct ChangeRequest {
    pub current: String,
    pub new_password: String,
}

/// First-run credential creation. On success the operator is logged straight in.
pub async fn setup(
    State(state): State<AppState>,
    Json(request): Json<PasswordRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let password = request.password;
    tokio::task::spawn_blocking(move || auth.setup(&password))
        .await
        .map_err(|err| ApiError::internal(format!("auth task failed: {err}")))??;

    Ok(logged_in(&state.auth, state.auth.issue_session()))
}

pub async fn login(
    State(state): State<AppState>,
    Json(request): Json<LoginRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let username = request.username;
    let password = request.password;
    let (token, u, role) =
        tokio::task::spawn_blocking(move || auth.login_user(username.as_deref(), &password))
            .await
            .map_err(|err| ApiError::internal(format!("auth task failed: {err}")))??;

    Ok(logged_in_user(&state.auth, token, u, role))
}

pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(token) = cookie_value(&headers, COOKIE_NAME) {
        state.auth.logout(&token);
    }
    let mut response = Json(state.auth.status(false)).into_response();
    response.headers_mut().insert(SET_COOKIE, clear_cookie());
    response
}

/// Boot check for the SPA. Exempt from the gate, but reports the real session
/// state when a cookie is present.
pub async fn session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Json<crate::auth::AuthStatus> {
    let session_info = cookie_value(&headers, COOKIE_NAME)
        .and_then(|token| state.auth.validate_token_rbac(&token));
    match session_info {
        Some((username, role)) => Json(state.auth.status_with_user(
            true,
            Some(username),
            Some(role),
        )),
        None => Json(state.auth.status(false)),
    }
}

/// Change the admin password. Drops every session, then re-issues one for the
/// caller so the current tab stays logged in.
pub async fn change_password(
    State(state): State<AppState>,
    Json(request): Json<ChangeRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let current = request.current;
    let new_password = request.new_password;
    tokio::task::spawn_blocking(move || auth.change_password(&current, &new_password))
        .await
        .map_err(|err| ApiError::internal(format!("auth task failed: {err}")))??;

    Ok(logged_in(&state.auth, state.auth.issue_session()))
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

/// Read one cookie value out of the `Cookie` header.
fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(COOKIE)?.to_str().ok()?;
    for pair in raw.split(';') {
        let pair = pair.trim();
        if let Some((key, value)) = pair.split_once('=')
            && key.trim() == name
        {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn session_cookie(auth: &AuthContext, token: String) -> HeaderValue {
    let max_age = auth.ttl.as_secs();
    let value = format!("{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}");
    HeaderValue::from_str(&value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn clear_cookie() -> HeaderValue {
    HeaderValue::from_str(&format!(
        "{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// A successful auth response with user identity: fresh cookie plus the current status.
fn logged_in_user(
    auth: &AuthContext,
    token: String,
    username: String,
    role: crate::auth::Role,
) -> Response {
    let mut response =
        Json(auth.status_with_user(true, Some(username), Some(role))).into_response();
    response
        .headers_mut()
        .insert(SET_COOKIE, session_cookie(auth, token));
    response
}

/// A successful auth response: fresh cookie plus the current status.
fn logged_in(auth: &AuthContext, token: String) -> Response {
    logged_in_user(auth, token, "admin".to_string(), crate::auth::Role::Admin)
}

/// Drop expired sessions on a timer so the in-memory map cannot grow without
/// bound between accesses. Runs for the life of the process.
pub fn spawn_session_sweeper(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(600));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await; // consume the immediate first tick
        loop {
            ticker.tick().await;
            let removed = state.auth.sessions.sweep();
            if removed > 0 {
                tracing::debug!(removed, "swept expired admin sessions");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header::IntoHeaderName;

    fn header(name: impl IntoHeaderName, value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(name, HeaderValue::from_str(value).expect("header"));
        headers
    }

    #[test]
    fn exempt_paths_are_exactly_the_bootstrap_set() {
        assert!(is_exempt("/api/health"));
        assert!(is_exempt("/api/auth/setup"));
        assert!(is_exempt("/api/auth/login"));
        assert!(is_exempt("/api/auth/session"));
        assert!(!is_exempt("/api/mcp"));
        assert!(!is_exempt("/api/auth/logout"));
        assert!(!is_exempt("/api/auth/password"));        assert!(!is_exempt("/api/containers"));
    }

    #[test]
    fn cookie_parsing_picks_the_right_pair() {
        let headers = header(COOKIE, "other=1; stack_stack_session=abc123; theme=dark");
        assert_eq!(
            cookie_value(&headers, COOKIE_NAME).as_deref(),
            Some("abc123")
        );
        assert_eq!(cookie_value(&headers, "theme").as_deref(), Some("dark"));
        assert_eq!(cookie_value(&headers, "missing"), None);
        // An empty value is treated as absent.
        assert_eq!(
            cookie_value(&header(COOKIE, "stack_stack_session="), COOKIE_NAME),
            None
        );
    }

    #[test]
    fn cookie_attributes_are_pinned() {
        let auth = AuthContext::new(
            std::path::PathBuf::from("/tmp/x"),
            std::sync::Arc::new(crate::runner::fake::FakeRunner::new()),
            std::time::Duration::from_secs(3600),
        );
        let value = session_cookie(&auth, "tok".to_string());
        let rendered = value.to_str().expect("ascii");
        assert!(rendered.contains("HttpOnly"));
        assert!(rendered.contains("SameSite=Lax"));
        assert!(rendered.contains("Max-Age=3600"));
        assert!(rendered.contains("Path=/"));
        assert!(!rendered.contains("Secure"), "must work on plain :8553 too");

        assert!(
            clear_cookie()
                .to_str()
                .expect("ascii")
                .contains("Max-Age=0")
        );
    }

    #[test]
    fn origin_check_blocks_sibling_subdomains_and_allows_same_host() {
        let mut h = HeaderMap::new();
        h.insert(HOST, HeaderValue::from_static("stack.omaritani.dev"));
        h.insert(ORIGIN, HeaderValue::from_static("https://stack.omaritani.dev"));
        assert!(origin_matches_host(&h, false));

        h.insert(ORIGIN, HeaderValue::from_static("https://seerr.omaritani.dev"));
        assert!(!origin_matches_host(&h, false));

        h.insert(ORIGIN, HeaderValue::from_static("null"));
        assert!(!origin_matches_host(&h, false));

        let mut local = HeaderMap::new();
        local.insert(HOST, HeaderValue::from_static("192.168.0.3:8553"));
        local.insert(ORIGIN, HeaderValue::from_static("http://192.168.0.3:8553"));
        assert!(origin_matches_host(&local, false));

        let mut proxied = HeaderMap::new();
        proxied.insert(HOST, HeaderValue::from_static("127.0.0.1:8553"));
        proxied.insert(
            X_FORWARDED_HOST,
            HeaderValue::from_static("stack.omaritani.dev"),
        );
        proxied.insert(ORIGIN, HeaderValue::from_static("https://stack.omaritani.dev"));
        assert!(origin_matches_host(&proxied, true));
        assert!(!origin_matches_host(&proxied, false));
    }

    #[tokio::test]
    async fn actor_task_local_is_scoped_per_request() {
        // Outside any request, there is no actor.
        assert!(current_actor().is_none());
        // Inside a scoped future, the gate's username is visible.
        let seen = ACTOR.scope("omar".to_string(), async { current_actor() }).await;
        assert_eq!(seen.as_deref(), Some("omar"));
        // And it does not leak back out.
        assert!(current_actor().is_none());
    }
}
