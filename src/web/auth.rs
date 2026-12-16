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
use axum::extract::{ConnectInfo, Extension, Path, Request, State};
use axum::http::header::{COOKIE, HOST, ORIGIN, SET_COOKIE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

const X_FORWARDED_HOST: HeaderName = HeaderName::from_static("x-forwarded-host");

use crate::auth::{AuthContext, COOKIE_NAME, LoginOutcome, PasskeySummary, Role};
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
        "/api/health"
            | "/api/auth/setup"
            | "/api/auth/login"
            | "/api/auth/totp/verify"
            | "/api/auth/passkey/begin"
            | "/api/auth/passkey/finish"
            | "/api/auth/session"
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
fn origin_matches_request(
    headers: &HeaderMap,
    uri_authority: Option<&str>,
    trusted_loopback: bool,
) -> bool {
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
    if let Some(authority) = uri_authority
        && authority_matches(origin_authority, scheme, authority)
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

#[cfg(test)]
fn origin_matches_host(headers: &HeaderMap, trusted_loopback: bool) -> bool {
    origin_matches_request(headers, None, trusted_loopback)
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

    let uri_authority = request.uri().authority().map(|a| a.as_str().to_string());
    if (is_upgrade || is_mutating)
        && !origin_matches_request(
            request.headers(),
            uri_authority.as_deref(),
            trusted_loopback,
        )
    {
        return (
            StatusCode::FORBIDDEN,
            Json(ErrorResponse::new(
                "Forbidden",
                "cross-origin request rejected",
            )),
        )
            .into_response();
    }

    // A stale cookie must not shadow a valid Bearer credential: try each
    // candidate in turn and take the first that authenticates.
    let mut candidates = Vec::with_capacity(2);
    if let Some(cookie) = cookie_value(request.headers(), COOKIE_NAME) {
        candidates.push(cookie);
    }
    if let Some(bearer) = bearer_token(request.headers()) {
        candidates.push(bearer);
    }
    let validated = candidates.into_iter().find_map(|token| {
        state
            .auth
            .validate_token_rbac(&token)
            .or_else(|| state.auth.validate_api_key(&token))
    });

    if let Some((username, role)) = validated {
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
            || (path.starts_with("/api/virt/")
                && (path.ends_with("/console/ws") || path.ends_with("/vnc/ws")));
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
        return ACTOR.scope(username, next.run(request)).await;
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
    #[serde(default)]
    pub totp_code: Option<String>,
}

#[derive(Serialize)]
struct TotpChallengeResponse {
    totp_required: bool,
    challenge: String,
    username: String,
}

#[derive(Deserialize)]
pub struct TotpVerifyRequest {
    pub challenge: String,
    pub code: String,
}

#[derive(Deserialize)]
pub struct TotpCodeRequest {
    pub code: String,
}

#[derive(Deserialize)]
pub struct TotpDisableRequest {
    pub password: String,
}

#[derive(Serialize)]
pub struct SecurityStateResponse {
    pub username: String,
    pub role: Role,
    pub totp_enabled: bool,
    pub passkeys: Vec<PasskeySummary>,
}

#[derive(Serialize)]
pub struct TotpBeginResponse {
    pub secret: String,
    pub uri: String,
    pub qr_svg: Option<String>,
}

#[derive(Serialize)]
pub struct TotpConfirmResponse {
    pub ok: bool,
    pub recovery_codes: Vec<String>,
}

#[derive(Deserialize)]
pub struct PasskeyBeginRequest {
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Serialize)]
pub struct PasskeyRegisterBeginResponse {
    pub challenge_id: String,
    pub challenge: String,
    pub rp_id: String,
    pub rp_name: String,
    pub user_id: String,
    pub user_name: String,
    pub exclude_credentials: Vec<String>,
}

#[derive(Deserialize)]
pub struct PasskeyRegisterFinishRequest {
    pub challenge_id: String,
    #[serde(default)]
    pub label: Option<String>,
    pub client_data_json: String,
    pub attestation_object: String,
}

#[derive(Serialize)]
pub struct PasskeyLoginBeginResponse {
    pub challenge_id: String,
    pub challenge: String,
    pub rp_id: String,
    pub allow_credentials: Vec<String>,
}

#[derive(Deserialize)]
pub struct PasskeyLoginFinishRequest {
    pub challenge_id: String,
    pub credential_id: String,
    pub client_data_json: String,
    pub authenticator_data: String,
    pub signature: String,
}

#[derive(Deserialize)]
pub struct CreateApiKeyRequest {
    pub name: String,
    #[serde(default)]
    pub role: Role,
    #[serde(default)]
    pub ttl_days: Option<u32>,
}

#[derive(Serialize)]
pub struct CreateApiKeyResponse {
    pub key: crate::auth::ApiKeySummary,
    pub token: String,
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
    let totp_code = request.totp_code;
    let outcome = tokio::task::spawn_blocking(move || {
        auth.login_with_totp(username.as_deref(), &password, totp_code.as_deref())
    })
    .await
    .map_err(|err| ApiError::internal(format!("auth task failed: {err}")))??;

    match outcome {
        LoginOutcome::Authenticated {
            token,
            username,
            role,
        } => Ok(logged_in_user(&state.auth, token, username, role)),
        LoginOutcome::TotpRequired {
            challenge,
            username,
        } => Ok(Json(TotpChallengeResponse {
            totp_required: true,
            challenge,
            username,
        })
        .into_response()),
    }
}

pub async fn verify_totp_login(
    State(state): State<AppState>,
    Json(request): Json<TotpVerifyRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let (token, u, role) = tokio::task::spawn_blocking(move || {
        auth.verify_pending_totp(&request.challenge, &request.code)
    })
    .await
    .map_err(|err| ApiError::internal(format!("totp verify task failed: {err}")))??;
    Ok(logged_in_user(&state.auth, token, u, role))
}

fn rp_and_origins(
    headers: &HeaderMap,
    trusted_loopback: bool,
) -> Result<(String, Vec<String>), ApiError> {
    let raw_host = if trusted_loopback {
        headers
            .get(&X_FORWARDED_HOST)
            .or_else(|| headers.get(HOST))
            .and_then(|v| v.to_str().ok())
    } else {
        headers.get(HOST).and_then(|v| v.to_str().ok())
    }
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .ok_or_else(|| ApiError::bad_request("missing Host header for WebAuthn"))?;

    let rp_id = raw_host
        .split(':')
        .next()
        .unwrap_or(raw_host)
        .trim()
        .to_ascii_lowercase();
    if rp_id.is_empty() {
        return Err(ApiError::bad_request("invalid Host header"));
    }
    let mut origins = vec![format!("https://{raw_host}"), format!("http://{raw_host}")];
    if let Some(portless) = raw_host.split(':').next()
        && portless != raw_host
    {
        origins.push(format!("https://{portless}"));
        origins.push(format!("http://{portless}"));
    }
    Ok((rp_id, origins))
}

pub async fn security_state(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> Result<Json<SecurityStateResponse>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username.clone();
    let (totp_enabled, passkeys) =
        tokio::task::spawn_blocking(move || auth.security_summary(&uname))
            .await
            .map_err(|err| ApiError::internal(format!("security read failed: {err}")))??;
    Ok(Json(SecurityStateResponse {
        username: user.username,
        role: user.role,
        totp_enabled,
        passkeys,
    }))
}

pub async fn totp_begin(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> Result<Json<TotpBeginResponse>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username;
    let (secret, uri, qr_svg) = tokio::task::spawn_blocking(move || auth.totp_begin(&uname))
        .await
        .map_err(|err| ApiError::internal(format!("totp begin failed: {err}")))??;
    Ok(Json(TotpBeginResponse {
        secret,
        uri,
        qr_svg,
    }))
}

pub async fn totp_confirm(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(req): Json<TotpCodeRequest>,
) -> Result<Json<TotpConfirmResponse>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username;
    let recovery_codes = tokio::task::spawn_blocking(move || auth.totp_confirm(&uname, &req.code))
        .await
        .map_err(|err| ApiError::internal(format!("totp confirm failed: {err}")))??;
    Ok(Json(TotpConfirmResponse {
        ok: true,
        recovery_codes,
    }))
}

pub async fn totp_disable(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(req): Json<TotpDisableRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username;
    tokio::task::spawn_blocking(move || auth.totp_disable(&uname, Some(&req.password), false))
        .await
        .map_err(|err| ApiError::internal(format!("totp disable failed: {err}")))??;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn passkey_register_begin(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    Json(req): Json<PasskeyBeginRequest>,
) -> Result<Json<PasskeyRegisterBeginResponse>, ApiError> {
    let trusted = peer.is_some_and(|p| p.0.0.ip().is_loopback());
    let (rp_id, origins) = rp_and_origins(&headers, trusted)?;
    let auth = state.auth.clone();
    let uname = user.username.clone();
    let label = req.label.unwrap_or_else(|| "Passkey".to_string());
    let rp_clone = rp_id.clone();
    let (challenge_id, challenge, user_id, exclude_credentials) =
        tokio::task::spawn_blocking(move || {
            auth.passkey_register_begin(&uname, &label, &rp_clone, origins)
        })
        .await
        .map_err(|err| ApiError::internal(format!("passkey register begin failed: {err}")))??;

    Ok(Json(PasskeyRegisterBeginResponse {
        challenge_id,
        challenge,
        rp_id,
        rp_name: "stack·stack".to_string(),
        user_id,
        user_name: user.username,
        exclude_credentials,
    }))
}

pub async fn passkey_register_finish(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(req): Json<PasskeyRegisterFinishRequest>,
) -> Result<Json<PasskeySummary>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username;
    let summary = tokio::task::spawn_blocking(move || {
        auth.passkey_register_finish(
            &uname,
            &req.challenge_id,
            &req.client_data_json,
            &req.attestation_object,
            req.label.as_deref(),
        )
    })
    .await
    .map_err(|err| ApiError::internal(format!("passkey register finish failed: {err}")))??;
    Ok(Json(summary))
}

pub async fn passkey_delete(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let auth = state.auth.clone();
    let uname = user.username;
    tokio::task::spawn_blocking(move || auth.delete_passkey(&uname, &id))
        .await
        .map_err(|err| ApiError::internal(format!("passkey delete failed: {err}")))??;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn passkey_login_begin(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    Json(req): Json<PasskeyBeginRequest>,
) -> Result<Json<PasskeyLoginBeginResponse>, ApiError> {
    let trusted = peer.is_some_and(|p| p.0.0.ip().is_loopback());
    let (rp_id, origins) = rp_and_origins(&headers, trusted)?;
    let auth = state.auth.clone();
    let rp_clone = rp_id.clone();
    let (challenge_id, challenge, allow_credentials) = tokio::task::spawn_blocking(move || {
        auth.passkey_login_begin(req.username.as_deref(), &rp_clone, origins)
    })
    .await
    .map_err(|err| ApiError::internal(format!("passkey login begin failed: {err}")))??;
    Ok(Json(PasskeyLoginBeginResponse {
        challenge_id,
        challenge,
        rp_id,
        allow_credentials,
    }))
}

pub async fn passkey_login_finish(
    State(state): State<AppState>,
    Json(req): Json<PasskeyLoginFinishRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let (token, u, role) = tokio::task::spawn_blocking(move || {
        auth.passkey_login_finish(
            &req.challenge_id,
            &req.credential_id,
            &req.client_data_json,
            &req.authenticator_data,
            &req.signature,
        )
    })
    .await
    .map_err(|err| ApiError::internal(format!("passkey login finish failed: {err}")))??;
    Ok(logged_in_user(&state.auth, token, u, role))
}

pub async fn list_api_keys(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> Result<Json<Vec<crate::auth::ApiKeySummary>>, ApiError> {
    let auth = state.auth.clone();
    let filter = if user.role == Role::Admin {
        None
    } else {
        Some(user.username)
    };
    let keys = tokio::task::spawn_blocking(move || auth.list_api_keys(filter.as_deref()))
        .await
        .map_err(|err| ApiError::internal(format!("api key list failed: {err}")))??;
    Ok(Json(keys))
}

pub async fn create_api_key(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(req): Json<CreateApiKeyRequest>,
) -> Result<Json<CreateApiKeyResponse>, ApiError> {
    let auth = state.auth.clone();
    let (key, token) = tokio::task::spawn_blocking(move || {
        auth.create_api_key(&user.username, user.role, &req.name, req.role, req.ttl_days)
    })
    .await
    .map_err(|err| ApiError::internal(format!("api key create failed: {err}")))??;
    Ok(Json(CreateApiKeyResponse { key, token }))
}

pub async fn revoke_api_key(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let auth = state.auth.clone();
    tokio::task::spawn_blocking(move || auth.revoke_api_key(&id, &user.username, user.role))
        .await
        .map_err(|err| ApiError::internal(format!("api key revoke failed: {err}")))??;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    // Drop whichever credential was presented: the cookie, or a Bearer session
    // token (API keys are revoked through the keys endpoint, not here).
    if let Some(token) = cookie_value(&headers, COOKIE_NAME) {
        state.auth.logout(&token);
    }
    if let Some(token) = bearer_token(&headers) {
        state.auth.logout(&token);
    }
    let mut response = Json(state.auth.status(false)).into_response();
    response.headers_mut().insert(SET_COOKIE, clear_cookie());
    response
}

/// Extract an `Authorization: Bearer <token>` credential, if present.
fn bearer_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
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

/// Change the authenticated user's password. Drops every session, then
/// re-issues one for the caller so the current tab stays logged in.
pub async fn change_password(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(request): Json<ChangeRequest>,
) -> Result<Response, ApiError> {
    let auth = state.auth.clone();
    let username = user.username.clone();
    let current = request.current;
    let new_password = request.new_password;
    tokio::task::spawn_blocking(move || {
        auth.change_password_for(&username, &current, &new_password)
    })
    .await
    .map_err(|err| ApiError::internal(format!("auth task failed: {err}")))??;

    // The role can only come from the current record; re-read via login status
    // so a demotion applied mid-request is honoured.
    let role = state
        .auth
        .list_users()
        .unwrap_or_default()
        .into_iter()
        .find(|u| u.username.eq_ignore_ascii_case(&user.username))
        .map(|u| u.role)
        .unwrap_or(user.role);
    let token = state.auth.issue_session_for(&user.username, role);
    Ok(logged_in_user(&state.auth, token, user.username, role))
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

/// Read one cookie value across all `Cookie` headers (HTTP/2 and HTTP/3 may
/// emit multiple `cookie:` header fields per RFC 9113 / RFC 9114).
fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for header_val in headers.get_all(COOKIE) {
        let Ok(raw) = header_val.to_str() else {
            continue;
        };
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
        assert!(!is_exempt("/api/auth/password"));
        assert!(!is_exempt("/api/containers"));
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
        h.insert(
            ORIGIN,
            HeaderValue::from_static("https://stack.omaritani.dev"),
        );
        assert!(origin_matches_host(&h, false));

        h.insert(
            ORIGIN,
            HeaderValue::from_static("https://seerr.omaritani.dev"),
        );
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
        proxied.insert(
            ORIGIN,
            HeaderValue::from_static("https://stack.omaritani.dev"),
        );
        assert!(origin_matches_host(&proxied, true));
        assert!(!origin_matches_host(&proxied, false));
    }

    #[test]
    fn cookie_parsing_checks_all_http2_cookie_headers() {
        let mut headers = HeaderMap::new();
        headers.append(COOKIE, HeaderValue::from_static("cf_clearance=xyz"));
        headers.append(
            COOKIE,
            HeaderValue::from_static("stack_stack_session=tok-h2-999"),
        );
        assert_eq!(
            cookie_value(&headers, COOKIE_NAME).as_deref(),
            Some("tok-h2-999")
        );
        assert_eq!(
            cookie_value(&headers, "cf_clearance").as_deref(),
            Some("xyz")
        );

        let mut h2_headers = HeaderMap::new();
        h2_headers.insert(
            ORIGIN,
            HeaderValue::from_static("https://stack.omaritani.dev"),
        );
        assert!(origin_matches_request(
            &h2_headers,
            Some("stack.omaritani.dev"),
            false
        ));
        assert!(!origin_matches_request(
            &h2_headers,
            Some("other.omaritani.dev"),
            false
        ));
    }

    #[tokio::test]
    async fn actor_task_local_is_scoped_per_request() {
        // Outside any request, there is no actor.
        assert!(current_actor().is_none());
        // Inside a scoped future, the gate's username is visible.
        let seen = ACTOR
            .scope("omar".to_string(), async { current_actor() })
            .await;
        assert_eq!(seen.as_deref(), Some("omar"));
        // And it does not leak back out.
        assert!(current_actor().is_none());
    }
}
