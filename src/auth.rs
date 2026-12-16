//! Single-admin authentication.
//!
//! The control plane is a root-equivalent surface, so a login gate lands before
//! anything else in the services layer. The design is deliberately small and
//! dependency-free:
//!
//! * **Password hashing** shells out to `openssl passwd -6` (sha512-crypt). The
//!   password is written to stdin, never argv, so it cannot leak through `ps`.
//!   That keeps the binary free of a crypto stack.
//! * **Sessions** are 256-bit random tokens held in an in-memory map with a TTL.
//!   Tokens are never written to disk, so a restart logs everyone out — the
//!   correct default for a root surface.
//! * **A missing document is setup mode; a corrupt one is not.** If `auth.json`
//!   exists but cannot be parsed the box is *locked*, never reopened for setup,
//!   because "delete/corrupt the file to take over" must not be a path in.
//!
//! The HTTP wiring (cookies, the middleware gate) lives in [`crate::web::auth`];
//! this module is pure logic so it is unit-testable without a server.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::networking::store::write_atomic;
use crate::rand::random_hex;
use crate::runner::Runner;
use crate::webauthn;

/// Session cookie name. `HttpOnly` + `SameSite=Lax`; see `web::auth`.
pub const COOKIE_NAME: &str = "stack_stack_session";

/// Minimum accepted password length. A root-equivalent gate deserves better
/// than the usual eight characters.
pub const MIN_PASSWORD_LEN: usize = 12;

/// Upper bound, mostly so a pathological input cannot balloon the stdin write.
pub const MAX_PASSWORD_LEN: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Operator,
    #[default]
    Viewer,
}

impl Role {
    #[allow(dead_code)]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Operator => "operator",
            Self::Viewer => "viewer",
        }
    }

    pub fn rank(&self) -> u8 {
        match self {
            Self::Viewer => 0,
            Self::Operator => 1,
            Self::Admin => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TotpConfig {
    pub secret_b32: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub recovery_hashes: Vec<String>,
    /// Last accepted 30-second time step, persisted so a code (or an adjacent
    /// step's code) cannot be replayed inside the ±1 window.
    #[serde(default)]
    pub last_step: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PasskeyCredential {
    pub id: String,
    pub label: String,
    pub cred_id_b64: String,
    pub cose_alg: i64,
    pub public_key_b64: String,
    #[serde(default)]
    pub sign_count: u32,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PasskeySummary {
    pub id: String,
    pub label: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyEntry {
    pub id: String,
    pub name: String,
    pub prefix: String,
    pub token_hash: String,
    pub owner: String,
    #[serde(default)]
    pub role: Role,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiKeySummary {
    pub id: String,
    pub name: String,
    pub prefix: String,
    pub owner: String,
    pub role: Role,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
}

/// A registered user account in the system.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserEntry {
    pub username: String,
    pub password_hash: String,
    #[serde(default)]
    pub role: Role,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<TotpConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub passkeys: Vec<PasskeyCredential>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserSummary {
    pub username: String,
    pub role: Role,
    pub created_at: i64,
    #[serde(default)]
    pub totp_enabled: bool,
    #[serde(default)]
    pub passkey_count: usize,
}

pub fn validate_username(username: &str) -> Result<(), ApiError> {
    let u = username.trim();
    if u.len() < 2 || u.len() > 32 {
        return Err(ApiError::bad_request(
            "username must be between 2 and 32 characters",
        ));
    }
    if !u
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::bad_request(
            "username may only contain alphanumeric characters, hyphens, and underscores",
        ));
    }
    if u.starts_with('-') {
        return Err(ApiError::bad_request("username cannot start with a hyphen"));
    }
    Ok(())
}

/// The credential document, persisted 0600.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct AuthFile {
    /// Full sha512-crypt string, e.g. `$6$<salt>$<hash>` (legacy root admin password).
    #[serde(default)]
    pub password_hash: String,
    /// Unix seconds the credential was last set.
    #[serde(default)]
    pub created_at: i64,
    /// When true the UI should force a password change after login.
    #[serde(default)]
    pub must_change: bool,
    /// Multi-user RBAC table.
    #[serde(default)]
    pub users: Vec<UserEntry>,
    /// Scoped headless Bearer API keys (`stk_...`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub api_keys: Vec<ApiKeyEntry>,
}

impl AuthFile {
    fn is_configured(&self) -> bool {
        !self.password_hash.trim().is_empty() || !self.users.is_empty()
    }
}

/// The three states the credential document can be in.
#[derive(Debug, Clone)]
enum AuthState {
    /// No document (or an explicitly empty one): first-run setup is offered.
    Missing,
    /// A usable credential.
    Configured(Box<AuthFile>),
    /// The file exists but is unreadable/unparseable. The box is locked.
    Broken(String),
}

/// What the SPA needs on boot to choose between the setup screen, the login
/// screen and the app shell.
#[derive(Debug, Clone, Serialize)]
pub struct AuthStatus {
    pub setup_required: bool,
    pub authenticated: bool,
    pub must_change: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<Role>,
    /// Set when `auth.json` exists but cannot be used; surfaced so the operator
    /// can fix the file instead of staring at a login loop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub username: String,
    pub role: Role,
    pub expires: Instant,
}

/// In-memory session table: token -> (username, role, expiry). Sliding expiry,
/// so an active operator is not logged out mid-task.
pub struct Sessions {
    entries: Mutex<HashMap<String, SessionEntry>>,
    ttl: Duration,
}

impl Sessions {
    pub fn new(ttl: Duration) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            ttl,
        }
    }

    /// Insert a token with associated user and role and return its expiry.
    pub fn insert(&self, token: String, username: String, role: Role) -> Instant {
        let expires = Instant::now() + self.ttl;
        self.entries.lock().expect("session lock").insert(
            token,
            SessionEntry {
                username,
                role,
                expires,
            },
        );
        expires
    }

    /// True when the token is present and not expired; refreshes its expiry.
    #[allow(dead_code)]
    pub fn validate(&self, token: &str) -> bool {
        self.get(token).is_some()
    }

    /// Retrieve session info and refresh sliding expiry.
    pub fn get(&self, token: &str) -> Option<(String, Role)> {
        let mut guard = self.entries.lock().expect("session lock");
        match guard.get(token).cloned() {
            Some(entry) if entry.expires > Instant::now() => {
                let expires = Instant::now() + self.ttl;
                guard.insert(
                    token.to_string(),
                    SessionEntry {
                        username: entry.username.clone(),
                        role: entry.role,
                        expires,
                    },
                );
                Some((entry.username, entry.role))
            }
            Some(_) => {
                guard.remove(token);
                None
            }
            None => None,
        }
    }

    pub fn remove(&self, token: &str) {
        self.entries.lock().expect("session lock").remove(token);
    }

    /// Drop every session (used when passwords change).
    pub fn clear(&self) {
        self.entries.lock().expect("session lock").clear();
    }

    /// Drop all sessions belonging to `username` (case-insensitive). Used when
    /// that user's role, password, or 2FA state changes, or the user is deleted,
    /// so an already-issued cookie cannot outlive the revocation.
    pub fn remove_for_user(&self, username: &str) {
        let needle = username.trim();
        self.entries
            .lock()
            .expect("session lock")
            .retain(|_, entry| !entry.username.eq_ignore_ascii_case(needle));
    }

    /// Remove expired entries. Called periodically; also implicit on access.
    pub fn sweep(&self) -> usize {
        let now = Instant::now();
        let mut guard = self.entries.lock().expect("session lock");
        let before = guard.len();
        guard.retain(|_, entry| entry.expires > now);
        before - guard.len()
    }

    pub fn len(&self) -> usize {
        self.entries.lock().expect("session lock").len()
    }
}

/// In-memory brute-force limiter for `/api/auth/login`.
#[derive(Debug, Default)]
struct LoginLimiter {
    entries: Mutex<HashMap<String, FailRecord>>,
}

#[derive(Debug, Clone)]
struct FailRecord {
    count: u32,
    window_start: Instant,
    blocked_until: Option<Instant>,
}

impl LoginLimiter {
    fn check(&self, key: &str) -> Result<(), ApiError> {
        let now = Instant::now();
        let mut guard = self.entries.lock().expect("login limiter lock");
        if let Some(entry) = guard.get(key) {
            if entry.window_start.elapsed() > Duration::from_secs(300) {
                guard.remove(key);
                return Ok(());
            }
            if let Some(until) = entry.blocked_until
                && until > now
            {
                return Err(ApiError::too_many_requests(
                    "too many failed login attempts; wait before retrying",
                ));
            }
        }
        Ok(())
    }

    fn record_failure(&self, key: &str, threshold: u32, max_cooldown_s: u64) {
        let now = Instant::now();
        let mut guard = self.entries.lock().expect("login limiter lock");
        if guard.len() >= 256 {
            guard.retain(|k, v| {
                k == "__global__" || v.window_start.elapsed() <= Duration::from_secs(300)
            });
            if guard.len() >= 256 {
                guard.retain(|k, _| k == "__global__");
            }
        }
        let entry = guard.entry(key.to_string()).or_insert(FailRecord {
            count: 0,
            window_start: now,
            blocked_until: None,
        });
        if entry.window_start.elapsed() > Duration::from_secs(300) {
            entry.count = 0;
            entry.window_start = now;
            entry.blocked_until = None;
        }
        entry.count = entry.count.saturating_add(1);
        if entry.count >= threshold {
            let exp = (entry.count - threshold).min(6);
            let secs = 2u64.saturating_pow(exp).min(max_cooldown_s);
            entry.blocked_until = Some(now + Duration::from_secs(secs));
        }
    }

    fn record_success(&self, key: &str) {
        self.entries.lock().expect("login limiter lock").remove(key);
    }
}

#[derive(Debug, Clone)]
pub enum LoginOutcome {
    Authenticated {
        token: String,
        username: String,
        role: Role,
    },
    TotpRequired {
        challenge: String,
        username: String,
    },
}

#[derive(Debug, Clone)]
struct PendingTotp {
    username: String,
    role: Role,
    expires: Instant,
}

#[derive(Debug, Clone)]
struct PendingWebAuthn {
    kind: &'static str, // "register" | "login"
    challenge_b64: String,
    username: Option<String>,
    rp_id: String,
    allowed_origins: Vec<String>,
    label: String,
    expires: Instant,
}

/// Shared runtime handles for the auth surface.
#[derive(Clone)]
pub struct AuthContext {
    pub path: PathBuf,
    pub runner: Arc<dyn Runner>,
    pub sessions: Arc<Sessions>,
    pub ttl: Duration,
    limiter: Arc<LoginLimiter>,
    pending_totp: Arc<Mutex<HashMap<String, PendingTotp>>>,
    pending_webauthn: Arc<Mutex<HashMap<String, PendingWebAuthn>>>,
    key_last_used: Arc<Mutex<HashMap<String, i64>>>,
}

impl AuthContext {
    pub fn new(path: PathBuf, runner: Arc<dyn Runner>, ttl: Duration) -> Self {
        Self {
            path,
            runner,
            sessions: Arc::new(Sessions::new(ttl)),
            ttl,
            limiter: Arc::new(LoginLimiter::default()),
            pending_totp: Arc::new(Mutex::new(HashMap::new())),
            pending_webauthn: Arc::new(Mutex::new(HashMap::new())),
            key_last_used: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Read and classify the credential document.
    fn state(&self) -> AuthState {
        match std::fs::read_to_string(&self.path) {
            Ok(raw) => match serde_json::from_str::<AuthFile>(&raw) {
                Ok(mut file) if file.is_configured() => {
                    // Auto-migrate legacy single-admin instances
                    if file.users.is_empty() && !file.password_hash.is_empty() {
                        file.users.push(UserEntry {
                            username: "admin".to_string(),
                            password_hash: file.password_hash.clone(),
                            role: Role::Admin,
                            created_at: file.created_at,
                            totp: None,
                            passkeys: Vec::new(),
                        });
                        let _ = self.persist(&file);
                    }
                    AuthState::Configured(Box::new(file))
                }
                // A document with an empty hash is treated as "not set up yet",
                // which is what a hand-created stub should mean.
                Ok(_) => AuthState::Missing,
                Err(err) => AuthState::Broken(format!(
                    "{} is not valid auth JSON: {err}",
                    self.path.display()
                )),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => AuthState::Missing,
            Err(err) => AuthState::Broken(format!("cannot read {}: {err}", self.path.display())),
        }
    }

    pub fn status(&self, authenticated: bool) -> AuthStatus {
        self.status_with_user(authenticated, None, None)
    }

    pub fn status_with_user(
        &self,
        authenticated: bool,
        username: Option<String>,
        role: Option<Role>,
    ) -> AuthStatus {
        match self.state() {
            AuthState::Missing => AuthStatus {
                setup_required: true,
                authenticated,
                must_change: false,
                username: None,
                role: None,
                error: None,
            },
            AuthState::Configured(file) => AuthStatus {
                setup_required: false,
                authenticated,
                must_change: file.must_change,
                username,
                role,
                error: None,
            },
            AuthState::Broken(error) => AuthStatus {
                // Never advertise setup mode for a broken document.
                setup_required: false,
                authenticated: false,
                must_change: false,
                username: None,
                role: None,
                error: Some(error),
            },
        }
    }

    pub fn configured(&self) -> bool {
        matches!(self.state(), AuthState::Configured(_))
    }

    fn openssl_available(&self) -> bool {
        self.runner.available("openssl", &["version"])
    }

    /// First-run credential creation. Refuses once a credential exists so the
    /// setup endpoint can never be used to overwrite a live password.
    pub fn setup(&self, password: &str) -> Result<(), ApiError> {
        match self.state() {
            AuthState::Configured(_) => {
                return Err(ApiError::bad_request(
                    "a password is already configured; use the login screen",
                ));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
            AuthState::Missing => {}
        }

        validate_password(password)?;
        if !self.openssl_available() {
            return Err(ApiError::unavailable(
                "openssl is required to set the admin password and was not found",
            ));
        }

        let hash = hash_password(self.runner.as_ref(), password, &new_salt())?;
        self.persist(&AuthFile {
            password_hash: hash.clone(),
            created_at: now_unix(),
            must_change: false,
            users: vec![UserEntry {
                username: "admin".to_string(),
                password_hash: hash,
                role: Role::Admin,
                created_at: now_unix(),
                totp: None,
                passkeys: Vec::new(),
            }],
            api_keys: Vec::new(),
        })
    }

    /// Verify credentials and, on success, issue a fresh session token with username and role.
    pub fn login_user(
        &self,
        username: Option<&str>,
        password: &str,
    ) -> Result<(String, String, Role), ApiError> {
        let rate_key = username
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("admin")
            .to_ascii_lowercase();
        self.limiter.check(&rate_key)?;
        self.limiter.check("__global__")?;

        let record_fail = || {
            self.limiter.record_failure(&rate_key, 5, 60);
            self.limiter.record_failure("__global__", 25, 30);
        };

        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => {
                return Err(ApiError::unauthorized(
                    "no admin password is configured yet",
                ));
            }
            AuthState::Broken(error) => {
                return Err(ApiError::internal(format!(
                    "the admin credential document is unusable: {error}"
                )));
            }
        };

        if password.is_empty() || password.len() > MAX_PASSWORD_LEN {
            record_fail();
            return Err(ApiError::unauthorized("invalid password"));
        }
        if !self.openssl_available() {
            return Err(ApiError::unavailable(
                "openssl is required to verify the admin password and was not found",
            ));
        }

        // 1. If username is specified:
        if let Some(u) = username.filter(|s| !s.trim().is_empty()) {
            let u_trimmed = u.trim();
            if let Some(user) = file
                .users
                .iter()
                .find(|user| user.username.eq_ignore_ascii_case(u_trimmed))
            {
                if !verify_password(self.runner.as_ref(), &user.password_hash, password)? {
                    record_fail();
                    return Err(ApiError::unauthorized("invalid password"));
                }
                self.limiter.record_success(&rate_key);
                let token = self.issue_session_for(&user.username, user.role);
                return Ok((token, user.username.clone(), user.role));
            }

            // Fallback for "admin" when legacy password_hash is set
            if u_trimmed.eq_ignore_ascii_case("admin") && !file.password_hash.is_empty() {
                if !verify_password(self.runner.as_ref(), &file.password_hash, password)? {
                    record_fail();
                    return Err(ApiError::unauthorized("invalid password"));
                }
                self.limiter.record_success(&rate_key);
                let token = self.issue_session_for("admin", Role::Admin);
                return Ok((token, "admin".to_string(), Role::Admin));
            }

            record_fail();
            return Err(ApiError::unauthorized("user not found or invalid password"));
        }

        // 2. If username is not specified (legacy single-user login):
        if !file.password_hash.is_empty()
            && verify_password(self.runner.as_ref(), &file.password_hash, password)?
        {
            self.limiter.record_success(&rate_key);
            let role = file
                .users
                .iter()
                .find(|u| u.username == "admin")
                .map(|u| u.role)
                .unwrap_or(Role::Admin);
            let token = self.issue_session_for("admin", role);
            return Ok((token, "admin".to_string(), role));
        }

        if let Some(admin) = file
            .users
            .iter()
            .find(|u| u.username.eq_ignore_ascii_case("admin"))
            && verify_password(self.runner.as_ref(), &admin.password_hash, password)?
        {
            self.limiter.record_success(&rate_key);
            let token = self.issue_session_for(&admin.username, admin.role);
            return Ok((token, admin.username.clone(), admin.role));
        }

        if file.users.len() == 1 {
            let user = &file.users[0];
            if verify_password(self.runner.as_ref(), &user.password_hash, password)? {
                self.limiter.record_success(&rate_key);
                let token = self.issue_session_for(&user.username, user.role);
                return Ok((token, user.username.clone(), user.role));
            }
        }

        record_fail();
        Err(ApiError::unauthorized("invalid password"))
    }

    /// Verify a password and, on success, issue a fresh session token.
    #[allow(dead_code)]
    pub fn login(&self, password: &str) -> Result<String, ApiError> {
        let (token, _, _) = self.login_user(None, password)?;
        Ok(token)
    }

    /// Change the password. Verifies the current one; on success every existing
    /// session is dropped so a stolen cookie cannot survive the rotation.
    #[cfg(test)]
    pub fn change_password(&self, current: &str, new: &str) -> Result<(), ApiError> {
        self.change_password_for("admin", current, new)
    }

    /// Change the password of `username`, verifying the current one first. On
    /// success every existing session is dropped so a stolen cookie cannot
    /// survive the rotation.
    pub fn change_password_for(
        &self,
        username: &str,
        current: &str,
        new: &str,
    ) -> Result<(), ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => {
                return Err(ApiError::unauthorized(
                    "no admin password is configured yet",
                ));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        validate_password(new)?;
        if !self.openssl_available() {
            return Err(ApiError::unavailable(
                "openssl is required to change the password and was not found",
            ));
        }

        let trimmed = username.trim();
        let is_admin = trimmed.eq_ignore_ascii_case("admin");
        let user_hash = file
            .users
            .iter()
            .find(|u| u.username.eq_ignore_ascii_case(trimmed))
            .map(|u| u.password_hash.clone());
        let legacy_hash = if is_admin && !file.password_hash.is_empty() {
            Some(file.password_hash.clone())
        } else {
            None
        };

        let verified = match user_hash.as_deref().or(legacy_hash.as_deref()) {
            Some(hash) => verify_password(self.runner.as_ref(), hash, current)?,
            None => return Err(ApiError::not_found(format!("user '{trimmed}' not found"))),
        };
        if !verified {
            return Err(ApiError::unauthorized("current password is incorrect"));
        }

        let hash = hash_password(self.runner.as_ref(), new, &new_salt())?;
        let mut users = file.users.clone();
        if let Some(user) = users
            .iter_mut()
            .find(|u| u.username.eq_ignore_ascii_case(trimmed))
        {
            user.password_hash = hash.clone();
        }

        // Only the legacy `admin` row is mirrored into the top-level hash.
        let password_hash = if is_admin {
            hash
        } else {
            file.password_hash.clone()
        };

        self.persist(&AuthFile {
            password_hash,
            created_at: now_unix(),
            must_change: false,
            users,
            api_keys: file.api_keys,
        })?;
        self.sessions.clear();
        Ok(())
    }

    /// Mint and register a new session token for the default admin.
    pub fn issue_session(&self) -> String {
        self.issue_session_for("admin", Role::Admin)
    }

    /// Mint and register a new session token for a specific user and role.
    pub fn issue_session_for(&self, username: &str, role: Role) -> String {
        let token = random_hex(32);
        self.sessions
            .insert(token.clone(), username.to_string(), role);
        token
    }

    #[allow(dead_code)]
    pub fn validate_token(&self, token: &str) -> bool {
        // Tokens are 64 hex characters; anything wildly longer is bogus and is
        // rejected before it reaches the map.
        !token.is_empty() && token.len() <= 128 && self.sessions.validate(token)
    }

    pub fn validate_token_rbac(&self, token: &str) -> Option<(String, Role)> {
        if token.is_empty() || token.len() > 128 {
            return None;
        }
        self.sessions.get(token)
    }

    pub fn logout(&self, token: &str) {
        self.sessions.remove(token);
    }

    // -----------------------------------------------------------------------
    // User Management CRUD
    // -----------------------------------------------------------------------

    pub fn list_users(&self) -> Result<Vec<UserSummary>, ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => return Ok(Vec::new()),
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        if file.users.is_empty() && !file.password_hash.is_empty() {
            return Ok(vec![UserSummary {
                username: "admin".to_string(),
                role: Role::Admin,
                created_at: file.created_at,
                totp_enabled: false,
                passkey_count: 0,
            }]);
        }

        Ok(file
            .users
            .into_iter()
            .map(|u| UserSummary {
                username: u.username,
                role: u.role,
                created_at: u.created_at,
                totp_enabled: u.totp.as_ref().is_some_and(|t| t.enabled),
                passkey_count: u.passkeys.len(),
            })
            .collect())
    }

    pub fn add_user(&self, username: &str, password: &str, role: Role) -> Result<(), ApiError> {
        validate_username(username)?;
        validate_password(password)?;
        if !self.openssl_available() {
            return Err(ApiError::unavailable(
                "openssl is required to hash passwords and was not found",
            ));
        }

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => {
                return Err(ApiError::bad_request(
                    "system auth is not set up; complete setup first",
                ));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        let trimmed = username.trim();
        if file
            .users
            .iter()
            .any(|u| u.username.eq_ignore_ascii_case(trimmed))
            || (trimmed.eq_ignore_ascii_case("admin") && !file.password_hash.is_empty())
        {
            return Err(ApiError::bad_request(format!(
                "user '{trimmed}' already exists"
            )));
        }

        let hash = hash_password(self.runner.as_ref(), password, &new_salt())?;
        file.users.push(UserEntry {
            username: trimmed.to_string(),
            password_hash: hash,
            role,
            created_at: now_unix(),
            totp: None,
            passkeys: Vec::new(),
        });

        self.persist(&file)
    }

    pub fn update_user_role(&self, username: &str, new_role: Role) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => {
                return Err(ApiError::bad_request("auth is not configured"));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        let trimmed = username.trim();
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(trimmed))
            .ok_or_else(|| ApiError::not_found(format!("user '{trimmed}' not found")))?;

        // If demoting from admin, make sure at least one other admin remains
        if file.users[idx].role == Role::Admin && new_role != Role::Admin {
            let admin_count = file.users.iter().filter(|u| u.role == Role::Admin).count();
            if admin_count <= 1 {
                return Err(ApiError::bad_request(
                    "cannot demote the last remaining admin account",
                ));
            }
        }

        file.users[idx].role = new_role;
        self.persist(&file)?;
        self.sessions.remove_for_user(trimmed);
        Ok(())
    }

    pub fn set_user_password(&self, username: &str, new_password: &str) -> Result<(), ApiError> {
        validate_password(new_password)?;
        if !self.openssl_available() {
            return Err(ApiError::unavailable(
                "openssl is required to hash passwords and was not found",
            ));
        }

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => {
                return Err(ApiError::bad_request("auth is not configured"));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        let trimmed = username.trim();
        let hash = hash_password(self.runner.as_ref(), new_password, &new_salt())?;

        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(trimmed))
            .ok_or_else(|| ApiError::not_found(format!("user '{trimmed}' not found")))?;

        file.users[idx].password_hash = hash.clone();
        if trimmed.eq_ignore_ascii_case("admin") {
            file.password_hash = hash;
        }

        self.persist(&file)?;
        // A password reset must kill any session issued under the old password.
        self.sessions.remove_for_user(trimmed);
        Ok(())
    }

    pub fn delete_user(&self, username: &str, current_username: &str) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => {
                return Err(ApiError::bad_request("auth is not configured"));
            }
            AuthState::Broken(error) => return Err(ApiError::internal(error)),
        };

        let trimmed = username.trim();
        if trimmed.eq_ignore_ascii_case(current_username.trim()) {
            return Err(ApiError::bad_request(
                "cannot delete your own authenticated account",
            ));
        }

        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(trimmed))
            .ok_or_else(|| ApiError::not_found(format!("user '{trimmed}' not found")))?;

        if file.users[idx].role == Role::Admin {
            let admin_count = file.users.iter().filter(|u| u.role == Role::Admin).count();
            if admin_count <= 1 {
                return Err(ApiError::bad_request(
                    "cannot delete the last remaining admin account",
                ));
            }
        }

        file.users.remove(idx);
        file.api_keys
            .retain(|k| !k.owner.eq_ignore_ascii_case(trimmed));
        self.persist(&file)?;
        // Deleting a user must invalidate their live sessions immediately.
        self.sessions.remove_for_user(trimmed);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // 2FA (TOTP), Passkeys (WebAuthn), and Scoped API Keys
    // -----------------------------------------------------------------------

    /// Login that enforces TOTP 2FA if enabled on the matched user.
    pub fn login_with_totp(
        &self,
        username: Option<&str>,
        password: &str,
        totp_code: Option<&str>,
    ) -> Result<LoginOutcome, ApiError> {
        let (session_token, resolved_user, resolved_role) = self.login_user(username, password)?;
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            _ => {
                return Ok(LoginOutcome::Authenticated {
                    token: session_token,
                    username: resolved_user,
                    role: resolved_role,
                });
            }
        };

        let totp_enabled = file
            .users
            .iter()
            .find(|u| u.username.eq_ignore_ascii_case(&resolved_user))
            .and_then(|u| u.totp.as_ref())
            .is_some_and(|t| t.enabled);

        if !totp_enabled {
            return Ok(LoginOutcome::Authenticated {
                token: session_token,
                username: resolved_user,
                role: resolved_role,
            });
        }

        // Revoke the speculative session issued by `login_user` until TOTP clears.
        self.sessions.remove(&session_token);

        if let Some(code) = totp_code.map(str::trim).filter(|c| !c.is_empty()) {
            if self.consume_totp_or_recovery(&mut file, &resolved_user, code)? {
                let final_tok = self.issue_session_for(&resolved_user, resolved_role);
                return Ok(LoginOutcome::Authenticated {
                    token: final_tok,
                    username: resolved_user,
                    role: resolved_role,
                });
            }
            return Err(ApiError::unauthorized("invalid 2FA or recovery code"));
        }

        let challenge = random_hex(24);
        let mut guard = self.pending_totp.lock().expect("pending totp lock");
        let now = Instant::now();
        guard.retain(|_, v| v.expires > now);
        guard.insert(
            challenge.clone(),
            PendingTotp {
                username: resolved_user.clone(),
                role: resolved_role,
                expires: now + Duration::from_secs(300),
            },
        );
        Ok(LoginOutcome::TotpRequired {
            challenge,
            username: resolved_user,
        })
    }

    pub fn verify_pending_totp(
        &self,
        challenge: &str,
        code: &str,
    ) -> Result<(String, String, Role), ApiError> {
        let pending = {
            let mut guard = self.pending_totp.lock().expect("pending totp lock");
            guard.retain(|_, v| v.expires > Instant::now());
            guard.get(challenge.trim()).cloned()
        }
        .ok_or_else(|| ApiError::unauthorized("2FA challenge expired; sign in again"))?;

        let rate_key = format!("totp:{}", pending.username.to_ascii_lowercase());
        self.limiter.check(&rate_key)?;

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::unauthorized("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };

        if !self.consume_totp_or_recovery(&mut file, &pending.username, code)? {
            self.limiter.record_failure(&rate_key, 5, 60);
            return Err(ApiError::unauthorized("invalid 2FA or recovery code"));
        }

        self.limiter.record_success(&rate_key);
        self.pending_totp
            .lock()
            .expect("pending totp lock")
            .remove(challenge.trim());
        let tok = self.issue_session_for(&pending.username, pending.role);
        Ok((tok, pending.username, pending.role))
    }

    fn consume_totp_or_recovery(
        &self,
        file: &mut AuthFile,
        username: &str,
        code: &str,
    ) -> Result<bool, ApiError> {
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;

        let Some(totp) = file.users[idx].totp.as_mut() else {
            return Ok(false);
        };
        if !totp.enabled {
            return Ok(false);
        }

        if let Some(step) =
            webauthn::verify_totp_step(&totp.secret_b32, code, now_unix(), totp.last_step)
        {
            // Record the consumed step before returning so the same (or an
            // earlier) code cannot be replayed inside the ±1-step window.
            totp.last_step = Some(step);
            self.persist(file)?;
            return Ok(true);
        }

        let norm = code.trim().to_ascii_lowercase().replace('-', "");
        let norm_hash = webauthn::sha256_hex(norm.as_bytes());
        if let Some(pos) = totp
            .recovery_hashes
            .iter()
            .position(|h| webauthn::constant_time_eq(h.as_bytes(), norm_hash.as_bytes()))
        {
            totp.recovery_hashes.remove(pos);
            self.persist(file)?;
            return Ok(true);
        }

        Ok(false)
    }

    pub fn security_summary(
        &self,
        username: &str,
    ) -> Result<(bool, Vec<PasskeySummary>), ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let user = file
            .users
            .iter()
            .find(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        let totp_enabled = user.totp.as_ref().is_some_and(|t| t.enabled);
        let passkeys = user
            .passkeys
            .iter()
            .map(|p| PasskeySummary {
                id: p.id.clone(),
                label: p.label.clone(),
                created_at: p.created_at,
                last_used_at: p.last_used_at,
            })
            .collect();
        Ok((totp_enabled, passkeys))
    }

    pub fn totp_begin(&self, username: &str) -> Result<(String, String, Option<String>), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        if file.users[idx].totp.as_ref().is_some_and(|t| t.enabled) {
            return Err(ApiError::bad_request("TOTP 2FA is already enabled"));
        }

        let hex = random_hex(20);
        let secret_bytes: Vec<u8> = (0..20)
            .filter_map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok())
            .collect();
        let secret_b32 = webauthn::base32_encode(&secret_bytes);
        let uri = webauthn::totp_uri("stack-stack", &file.users[idx].username, &secret_b32);
        let qr = webauthn::qr_svg(&uri);

        file.users[idx].totp = Some(TotpConfig {
            secret_b32: secret_b32.clone(),
            enabled: false,
            recovery_hashes: Vec::new(),
            last_step: None,
        });
        self.persist(&file)?;
        Ok((secret_b32, uri, qr))
    }

    pub fn totp_confirm(&self, username: &str, code: &str) -> Result<Vec<String>, ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        let Some(totp) = file.users[idx].totp.as_mut() else {
            return Err(ApiError::bad_request("start TOTP setup first"));
        };
        let confirmed_step =
            match webauthn::verify_totp_step(&totp.secret_b32, code, now_unix(), totp.last_step) {
                Some(step) => step,
                None => {
                    return Err(ApiError::bad_request("verification code did not match"));
                }
            };

        let mut plain_codes = Vec::with_capacity(8);
        let mut hashes = Vec::with_capacity(8);
        for _ in 0..8 {
            let raw = random_hex(6);
            let display = format!("{}-{}-{}", &raw[0..4], &raw[4..8], &raw[8..12]);
            hashes.push(webauthn::sha256_hex(raw.as_bytes()));
            plain_codes.push(display);
        }
        totp.enabled = true;
        totp.recovery_hashes = hashes;
        totp.last_step = Some(confirmed_step);
        self.persist(&file)?;
        Ok(plain_codes)
    }

    pub fn totp_disable(
        &self,
        username: &str,
        password: Option<&str>,
        by_admin: bool,
    ) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;

        if !by_admin {
            let pass = password.ok_or_else(|| {
                ApiError::bad_request("enter your current password to disable 2FA")
            })?;
            if !verify_password(self.runner.as_ref(), &file.users[idx].password_hash, pass)? {
                return Err(ApiError::unauthorized("password is incorrect"));
            }
        }
        file.users[idx].totp = None;
        self.persist(&file)
    }

    pub fn passkey_register_begin(
        &self,
        username: &str,
        label: &str,
        rp_id: &str,
        allowed_origins: Vec<String>,
    ) -> Result<(String, String, String, Vec<String>), ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let user = file
            .users
            .iter()
            .find(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;

        let raw_ch = random_hex(32);
        let ch_bytes: Vec<u8> = (0..32)
            .filter_map(|i| u8::from_str_radix(&raw_ch[i * 2..i * 2 + 2], 16).ok())
            .collect();
        let challenge_b64 = webauthn::base64url_encode(&ch_bytes);
        let challenge_id = random_hex(16);
        let user_id_b64 = webauthn::base64url_encode(user.username.as_bytes());
        let existing: Vec<String> = user
            .passkeys
            .iter()
            .map(|p| p.cred_id_b64.clone())
            .collect();

        let mut guard = self.pending_webauthn.lock().expect("pending webauthn lock");
        let now = Instant::now();
        guard.retain(|_, v| v.expires > now);
        guard.insert(
            challenge_id.clone(),
            PendingWebAuthn {
                kind: "register",
                challenge_b64: challenge_b64.clone(),
                username: Some(user.username.clone()),
                rp_id: rp_id.to_string(),
                allowed_origins,
                label: if label.trim().is_empty() {
                    "Passkey".to_string()
                } else {
                    label.trim().chars().take(48).collect()
                },
                expires: now + Duration::from_secs(300),
            },
        );
        Ok((challenge_id, challenge_b64, user_id_b64, existing))
    }

    pub fn passkey_register_finish(
        &self,
        username: &str,
        challenge_id: &str,
        client_data_b64: &str,
        attestation_b64: &str,
        label_override: Option<&str>,
    ) -> Result<PasskeySummary, ApiError> {
        let pending = {
            let mut guard = self.pending_webauthn.lock().expect("pending webauthn lock");
            guard.retain(|_, v| v.expires > Instant::now());
            guard.remove(challenge_id.trim())
        }
        .ok_or_else(|| ApiError::bad_request("passkey registration challenge expired"))?;

        if pending.kind != "register"
            || !pending
                .username
                .as_deref()
                .is_some_and(|u| u.eq_ignore_ascii_case(username))
        {
            return Err(ApiError::forbidden(
                "challenge does not belong to this user",
            ));
        }

        let parsed = webauthn::verify_passkey_registration(
            client_data_b64,
            attestation_b64,
            &pending.challenge_b64,
            &pending.rp_id,
            &pending.allowed_origins,
        )
        .map_err(ApiError::bad_request)?;

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;

        if file.users[idx]
            .passkeys
            .iter()
            .any(|p| p.cred_id_b64 == parsed.credential_id_b64)
        {
            return Err(ApiError::bad_request(
                "passkey credential already registered",
            ));
        }

        let id = random_hex(8);
        let label = label_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(48).collect())
            .unwrap_or(pending.label);
        let created_at = now_unix();
        file.users[idx].passkeys.push(PasskeyCredential {
            id: id.clone(),
            label: label.clone(),
            cred_id_b64: parsed.credential_id_b64,
            cose_alg: parsed.cose_alg,
            public_key_b64: parsed.public_key_b64,
            sign_count: parsed.sign_count,
            created_at,
            last_used_at: None,
        });
        self.persist(&file)?;
        Ok(PasskeySummary {
            id,
            label,
            created_at,
            last_used_at: None,
        })
    }

    pub fn passkey_login_begin(
        &self,
        username: Option<&str>,
        rp_id: &str,
        allowed_origins: Vec<String>,
    ) -> Result<(String, String, Vec<String>), ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => return Err(ApiError::unauthorized("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };

        let allow_ids = if let Some(u) = username.map(str::trim).filter(|s| !s.is_empty()) {
            file.users
                .iter()
                .find(|user| user.username.eq_ignore_ascii_case(u))
                .map(|user| {
                    user.passkeys
                        .iter()
                        .map(|p| p.cred_id_b64.clone())
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let raw_ch = random_hex(32);
        let ch_bytes: Vec<u8> = (0..32)
            .filter_map(|i| u8::from_str_radix(&raw_ch[i * 2..i * 2 + 2], 16).ok())
            .collect();
        let challenge_b64 = webauthn::base64url_encode(&ch_bytes);
        let challenge_id = random_hex(16);

        let mut guard = self.pending_webauthn.lock().expect("pending webauthn lock");
        let now = Instant::now();
        guard.retain(|_, v| v.expires > now);
        guard.insert(
            challenge_id.clone(),
            PendingWebAuthn {
                kind: "login",
                challenge_b64: challenge_b64.clone(),
                username: username
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                rp_id: rp_id.to_string(),
                allowed_origins,
                label: String::new(),
                expires: now + Duration::from_secs(300),
            },
        );
        Ok((challenge_id, challenge_b64, allow_ids))
    }

    pub fn passkey_login_finish(
        &self,
        challenge_id: &str,
        cred_id_b64: &str,
        client_data_b64: &str,
        auth_data_b64: &str,
        sig_b64: &str,
    ) -> Result<(String, String, Role), ApiError> {
        let pending = {
            let mut guard = self.pending_webauthn.lock().expect("pending webauthn lock");
            guard.retain(|_, v| v.expires > Instant::now());
            guard.remove(challenge_id.trim())
        }
        .ok_or_else(|| ApiError::unauthorized("passkey login challenge expired"))?;
        if pending.kind != "login" {
            return Err(ApiError::bad_request("invalid passkey challenge type"));
        }

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::unauthorized("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };

        let norm_cred = cred_id_b64.trim().trim_end_matches('=');
        let mut matched: Option<(usize, usize)> = None;
        for (ui, user) in file.users.iter().enumerate() {
            if let Some(expected_u) = pending.username.as_deref()
                && !user.username.eq_ignore_ascii_case(expected_u)
            {
                continue;
            }
            if let Some(pi) = user
                .passkeys
                .iter()
                .position(|p| p.cred_id_b64.trim_end_matches('=') == norm_cred)
            {
                matched = Some((ui, pi));
                break;
            }
        }
        let (ui, pi) =
            matched.ok_or_else(|| ApiError::unauthorized("unrecognized passkey credential"))?;

        let new_count = {
            let pk = &file.users[ui].passkeys[pi];
            webauthn::verify_passkey_assertion(
                client_data_b64,
                auth_data_b64,
                sig_b64,
                &pending.challenge_b64,
                &pending.rp_id,
                &pending.allowed_origins,
                pk.cose_alg,
                &pk.public_key_b64,
                pk.sign_count,
            )
            .map_err(ApiError::unauthorized)?
        };

        file.users[ui].passkeys[pi].sign_count = new_count;
        file.users[ui].passkeys[pi].last_used_at = Some(now_unix());
        let username = file.users[ui].username.clone();
        let role = file.users[ui].role;
        self.persist(&file)?;
        let tok = self.issue_session_for(&username, role);
        Ok((tok, username, role))
    }

    pub fn delete_passkey(&self, username: &str, passkey_id: &str) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        let before = file.users[idx].passkeys.len();
        file.users[idx].passkeys.retain(|p| p.id != passkey_id);
        if file.users[idx].passkeys.len() == before {
            return Err(ApiError::not_found("passkey not found"));
        }
        self.persist(&file)
    }

    pub fn clear_user_passkeys(&self, username: &str) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .users
            .iter()
            .position(|u| u.username.eq_ignore_ascii_case(username))
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        file.users[idx].passkeys.clear();
        self.persist(&file)
    }

    pub fn list_api_keys(
        &self,
        owner_filter: Option<&str>,
    ) -> Result<Vec<ApiKeySummary>, ApiError> {
        let file = match self.state() {
            AuthState::Configured(file) => file,
            AuthState::Missing => return Ok(Vec::new()),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let used = self.key_last_used.lock().expect("key last_used lock");
        Ok(file
            .api_keys
            .iter()
            .filter(|k| owner_filter.is_none_or(|o| k.owner.eq_ignore_ascii_case(o)))
            .map(|k| ApiKeySummary {
                id: k.id.clone(),
                name: k.name.clone(),
                prefix: k.prefix.clone(),
                owner: k.owner.clone(),
                role: k.role,
                created_at: k.created_at,
                expires_at: k.expires_at,
                last_used_at: used.get(&k.id).copied().or(k.last_used_at),
            })
            .collect())
    }

    pub fn create_api_key(
        &self,
        owner: &str,
        caller_role: Role,
        name: &str,
        requested_role: Role,
        ttl_days: Option<u32>,
    ) -> Result<(ApiKeySummary, String), ApiError> {
        let clean_name = name.trim();
        if clean_name.is_empty() || clean_name.len() > 64 {
            return Err(ApiError::bad_request(
                "API key name must be 1-64 characters",
            ));
        }
        if requested_role.rank() > caller_role.rank() {
            return Err(ApiError::forbidden(
                "API key role cannot exceed your own account role",
            ));
        }

        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };

        let secret = format!("stk_{}", random_hex(24));
        let prefix = secret.chars().take(12).collect::<String>();
        let token_hash = webauthn::sha256_hex(secret.as_bytes());
        let id = random_hex(8);
        let created_at = now_unix();
        let expires_at = ttl_days
            .filter(|&d| d > 0)
            .map(|d| created_at + i64::from(d) * 86400);

        let entry = ApiKeyEntry {
            id: id.clone(),
            name: clean_name.to_string(),
            prefix: prefix.clone(),
            token_hash,
            owner: owner.to_string(),
            role: requested_role,
            created_at,
            expires_at,
            last_used_at: None,
        };
        file.api_keys.push(entry);
        self.persist(&file)?;

        Ok((
            ApiKeySummary {
                id,
                name: clean_name.to_string(),
                prefix,
                owner: owner.to_string(),
                role: requested_role,
                created_at,
                expires_at,
                last_used_at: None,
            },
            secret,
        ))
    }

    pub fn revoke_api_key(
        &self,
        id: &str,
        caller_username: &str,
        caller_role: Role,
    ) -> Result<(), ApiError> {
        let mut file = match self.state() {
            AuthState::Configured(file) => *file,
            AuthState::Missing => return Err(ApiError::bad_request("auth not configured")),
            AuthState::Broken(e) => return Err(ApiError::internal(e)),
        };
        let idx = file
            .api_keys
            .iter()
            .position(|k| k.id == id)
            .ok_or_else(|| ApiError::not_found("API key not found"))?;
        if caller_role != Role::Admin
            && !file.api_keys[idx]
                .owner
                .eq_ignore_ascii_case(caller_username)
        {
            return Err(ApiError::forbidden("cannot revoke another user's API key"));
        }
        file.api_keys.remove(idx);
        self.key_last_used
            .lock()
            .expect("key last_used lock")
            .remove(id);
        self.persist(&file)
    }

    pub fn validate_api_key(&self, token: &str) -> Option<(String, Role)> {
        if !token.starts_with("stk_") || token.len() < 16 || token.len() > 128 {
            return None;
        }
        let AuthState::Configured(file) = self.state() else {
            return None;
        };
        let hash = webauthn::sha256_hex(token.as_bytes());
        let now = now_unix();
        for key in &file.api_keys {
            if webauthn::constant_time_eq(key.token_hash.as_bytes(), hash.as_bytes()) {
                if let Some(exp) = key.expires_at
                    && now >= exp
                {
                    return None;
                }
                let user = file
                    .users
                    .iter()
                    .find(|u| u.username.eq_ignore_ascii_case(&key.owner))?;
                let effective = if key.role.rank() <= user.role.rank() {
                    key.role
                } else {
                    user.role
                };
                self.key_last_used
                    .lock()
                    .expect("key last_used lock")
                    .insert(key.id.clone(), now);
                return Some((user.username.clone(), effective));
            }
        }
        None
    }

    fn persist(&self, file: &AuthFile) -> Result<(), ApiError> {
        let body = serde_json::to_vec_pretty(file)
            .map_err(|err| ApiError::internal(format!("cannot serialise auth document: {err}")))?;
        let mut body = body;
        body.push(b'\n');
        write_atomic(&self.path, &body).map_err(|err| {
            ApiError::internal(format!("cannot write {}: {err}", self.path.display()))
        })?;
        restrict_permissions(&self.path);
        Ok(())
    }
}

/// Password policy. Rejecting control characters also means a password can never
/// smuggle a newline into the `openssl ... --stdin` hand-off.
pub fn validate_password(password: &str) -> Result<(), ApiError> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(ApiError::bad_request(format!(
            "password must be at least {MIN_PASSWORD_LEN} characters"
        )));
    }
    if password.len() > MAX_PASSWORD_LEN {
        return Err(ApiError::bad_request(format!(
            "password must be at most {MAX_PASSWORD_LEN} bytes"
        )));
    }
    if password.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "password must not contain control characters",
        ));
    }
    Ok(())
}

/// sha512-crypt hash via `openssl passwd -6`. `salt` is used verbatim; openssl
/// accepts up to 16 characters of it.
pub fn hash_password(runner: &dyn Runner, password: &str, salt: &str) -> Result<String, ApiError> {
    let mut input = Vec::with_capacity(password.len() + 1);
    input.extend_from_slice(password.as_bytes());
    input.push(b'\n');

    let output = runner
        .run_with_input(
            "openssl",
            &[
                "passwd".to_string(),
                "-6".to_string(),
                "-salt".to_string(),
                salt.to_string(),
                "--stdin".to_string(),
            ],
            Duration::from_secs(15),
            &input,
        )
        .map_err(|err| ApiError::unavailable(format!("cannot run openssl: {err}")))?;

    if output.timed_out || !output.success() {
        return Err(ApiError::internal(format!(
            "openssl could not hash the password: {}",
            output.combined().trim()
        )));
    }

    let hash = output.stdout.trim().to_string();
    crypt_salt(&hash)
        .ok_or_else(|| ApiError::internal("openssl returned an unexpected hash format"))?;
    Ok(hash)
}

/// Recompute the hash from the stored salt and compare in constant time.
pub fn verify_password(
    runner: &dyn Runner,
    stored: &str,
    password: &str,
) -> Result<bool, ApiError> {
    let Some(salt) = crypt_salt(stored) else {
        // A hash we do not understand can never be matched; refuse rather than
        // pretend it verified.
        return Ok(false);
    };
    let candidate = hash_password(runner, password, salt)?;
    Ok(constant_time_eq(candidate.as_bytes(), stored.as_bytes()))
}

/// Extract the salt from a `$6$<salt>$<hash>` string.
fn crypt_salt(stored: &str) -> Option<&str> {
    let rest = stored.trim().strip_prefix("$6$")?;
    let salt = rest.split('$').next()?;
    if salt.is_empty() || salt.len() > 16 {
        None
    } else {
        Some(salt)
    }
}

/// Length check plus a full scan; never short-circuits on the first mismatch.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// A 16-character lowercase-hex salt, the width `openssl passwd` accepts.
fn new_salt() -> String {
    random_hex(8)
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(unix)]
fn restrict_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::fake::FakeRunner;

    const SALT: &str = "abcdef0123456789";
    const STORED: &str = "$6$abcdef0123456789$Xy7Zq0longEnoughHashValue";

    /// A stdin-aware stand-in for `openssl passwd -6`: the hash body is the
    /// password itself, so a correct password recomputes the stored hash and a
    /// wrong one does not. `FakeRunner` cannot do this because it ignores stdin.
    struct CryptRunner;

    impl Runner for CryptRunner {
        fn run(&self, _program: &str, _args: &[String]) -> Result<crate::proc::Output, String> {
            Ok(crate::proc::Output {
                code: Some(0),
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
            })
        }

        fn run_with_input(
            &self,
            _program: &str,
            args: &[String],
            _timeout: Duration,
            input: &[u8],
        ) -> Result<crate::proc::Output, String> {
            let salt = args
                .iter()
                .position(|arg| arg == "-salt")
                .and_then(|index| args.get(index + 1))
                .cloned()
                .unwrap_or_default();
            let body = input.strip_suffix(b"\n").unwrap_or(input);
            let password = String::from_utf8_lossy(body);
            Ok(crate::proc::Output {
                code: Some(0),
                stdout: format!("$6${salt}${password}\n"),
                stderr: String::new(),
                timed_out: false,
            })
        }
    }

    fn temp_path(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("stack-stack-auth-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("auth.json")
    }

    fn context(name: &str, runner: FakeRunner) -> AuthContext {
        AuthContext::new(temp_path(name), Arc::new(runner), Duration::from_secs(3600))
    }

    #[test]
    fn missing_document_is_setup_mode() {
        let ctx = context(
            "missing",
            FakeRunner::new().respond("openssl", Some(0), "", ""),
        );
        let status = ctx.status(false);
        assert!(status.setup_required);
        assert!(!ctx.configured());
        assert!(status.error.is_none());
    }

    #[test]
    fn login_rate_limiter_blocks_after_repeated_failures() {
        let dir = temp_path("ratelimit").parent().expect("dir").to_path_buf();
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("auth.json");
        let ctx = AuthContext::new(path, Arc::new(CryptRunner), Duration::from_secs(3600));
        ctx.setup("correct-password-123").expect("setup");

        for _ in 0..5 {
            let err = ctx
                .login_user(Some("admin"), "wrong-password-1")
                .expect_err("fail");
            assert!(matches!(err, ApiError::Unauthorized(_)), "{err:?}");
        }
        let blocked = ctx
            .login_user(Some("admin"), "correct-password-123")
            .expect_err("rate limited");
        assert!(
            matches!(blocked, ApiError::TooManyRequests(_)),
            "{blocked:?}"
        );
    }

    #[test]
    fn corrupt_document_locks_instead_of_reopening_setup() {
        let path = temp_path("corrupt");
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, "{ not json").expect("write");
        let ctx = AuthContext::new(path, Arc::new(FakeRunner::new()), Duration::from_secs(3600));

        let status = ctx.status(false);
        assert!(
            !status.setup_required,
            "a broken file must never allow setup"
        );
        assert!(status.error.is_some());
        // setup is refused outright.
        assert!(ctx.setup("averylongpassword").is_err());
    }

    #[test]
    fn setup_writes_a_hashed_document_and_refuses_a_second_time() {
        let ctx = context(
            "setup",
            FakeRunner::new().respond("openssl", Some(0), &format!("{STORED}\n"), ""),
        );

        ctx.setup("correct horse battery").expect("setup");
        assert!(ctx.configured());

        let raw = std::fs::read_to_string(&ctx.path).expect("read");
        let file: AuthFile = serde_json::from_str(&raw).expect("parse");
        assert_eq!(file.password_hash, STORED);
        assert!(!file.must_change);

        // A second setup call must not overwrite the live credential.
        let err = ctx.setup("anotherlongpassword").expect_err("refuse");
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
    }

    #[test]
    fn setup_rejects_short_and_control_character_passwords() {
        let ctx = context(
            "policy",
            FakeRunner::new().respond("openssl", Some(0), "x\n", ""),
        );
        assert!(ctx.setup("short").is_err());
        assert!(ctx.setup("has\nnewline").is_err());
        assert!(validate_password("averylongpassword").is_ok());
    }

    /// The stored hash a [`CryptRunner`] would produce for `password`.
    fn stored_for(password: &str) -> String {
        format!("$6${SALT}${password}")
    }

    fn write_auth(path: &Path, hash: &str, must_change: bool) {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(
            path,
            format!(
                "{{\"password_hash\":\"{hash}\",\"created_at\":0,\"must_change\":{must_change}}}"
            ),
        )
        .expect("write");
    }

    #[test]
    fn login_issues_a_token_only_for_the_right_password() {
        let path = temp_path("login");
        write_auth(&path, &stored_for("correct horse battery"), false);
        let ctx = AuthContext::new(path, Arc::new(CryptRunner), Duration::from_secs(3600));

        let err = match ctx.login("wrong-password") {
            Ok(_) => panic!("wrong password must not log in"),
            Err(err) => err,
        };
        assert!(matches!(err, ApiError::Unauthorized(_)), "{err:?}");

        let token = ctx.login("correct horse battery").expect("login");
        assert_eq!(token.len(), 64, "256-bit token as hex");
        assert!(ctx.validate_token(&token));
        assert!(!ctx.validate_token("nope"));
        assert!(
            !ctx.validate_token(&"a".repeat(129)),
            "oversized tokens are rejected"
        );

        ctx.logout(&token);
        assert!(!ctx.validate_token(&token));
    }

    #[test]
    fn change_password_requires_the_current_one_and_clears_sessions() {
        let path = temp_path("change");
        write_auth(&path, &stored_for("correct horse battery"), true);
        let ctx = AuthContext::new(path, Arc::new(CryptRunner), Duration::from_secs(3600));

        let token = ctx.issue_session();
        assert!(ctx.validate_token(&token));

        let err = match ctx.change_password("wrong", "averylongpassword") {
            Ok(_) => panic!("wrong current password must be rejected"),
            Err(err) => err,
        };
        assert!(matches!(err, ApiError::Unauthorized(_)), "{err:?}");
        assert!(
            ctx.validate_token(&token),
            "a failed change keeps the session"
        );

        ctx.change_password("correct horse battery", "averylongpassword")
            .expect("change");
        assert!(!ctx.validate_token(&token), "rotation drops old sessions");

        let file: AuthFile =
            serde_json::from_str(&std::fs::read_to_string(&ctx.path).expect("read"))
                .expect("parse");
        assert!(!file.must_change);

        // The new password verifies against the freshly written document.
        assert!(ctx.login("averylongpassword").is_ok());
    }

    #[test]
    fn session_ttl_expires_and_sweeps() {
        let sessions = Sessions::new(Duration::from_millis(0));
        sessions.insert("a".to_string(), "admin".to_string(), Role::Admin);
        assert!(!sessions.validate("a"), "a zero TTL expires immediately");
        assert_eq!(sessions.len(), 0);
    }

    #[test]
    fn sweep_removes_only_expired_entries() {
        let sessions = Sessions::new(Duration::from_secs(3600));
        sessions.insert("keep".to_string(), "admin".to_string(), Role::Admin);
        // Insert an already-expired entry directly.
        sessions.entries.lock().expect("lock").insert(
            "gone".to_string(),
            SessionEntry {
                username: "admin".to_string(),
                role: Role::Admin,
                expires: Instant::now() - Duration::from_secs(1),
            },
        );
        assert_eq!(sessions.sweep(), 1);
        assert_eq!(sessions.len(), 1);
    }

    #[test]
    fn user_management_crud_and_rbac_flow() {
        let path = temp_path("rbac");
        let ctx = AuthContext::new(path, Arc::new(CryptRunner), Duration::from_secs(3600));
        ctx.setup("admin-initial-password").expect("setup");

        // List initial users
        let users = ctx.list_users().expect("list");
        assert_eq!(users.len(), 1);
        assert_eq!(users[0].username, "admin");
        assert_eq!(users[0].role, Role::Admin);

        // Add operator user
        ctx.add_user("ops-user", "operator-secret-pass", Role::Operator)
            .expect("add ops");
        // Add viewer user
        ctx.add_user("viewer-user", "viewer-secret-pass", Role::Viewer)
            .expect("add viewer");

        // Duplicate rejection
        assert!(
            ctx.add_user("ops-user", "another-password", Role::Operator)
                .is_err()
        );

        // Verify login for all users with their roles
        let (tok_admin, u_admin, role_admin) = ctx
            .login_user(Some("admin"), "admin-initial-password")
            .expect("admin login");
        assert_eq!(u_admin, "admin");
        assert_eq!(role_admin, Role::Admin);
        assert!(ctx.validate_token(&tok_admin));

        let (tok_ops, u_ops, role_ops) = ctx
            .login_user(Some("ops-user"), "operator-secret-pass")
            .expect("ops login");
        assert_eq!(u_ops, "ops-user");
        assert_eq!(role_ops, Role::Operator);
        assert!(ctx.validate_token(&tok_ops));

        let (tok_view, u_view, role_view) = ctx
            .login_user(Some("viewer-user"), "viewer-secret-pass")
            .expect("view login");
        assert_eq!(u_view, "viewer-user");
        assert_eq!(role_view, Role::Viewer);
        assert!(ctx.validate_token(&tok_view));

        // Update role
        ctx.update_user_role("ops-user", Role::Viewer)
            .expect("demote ops to viewer");
        // Cannot demote last admin
        assert!(ctx.update_user_role("admin", Role::Viewer).is_err());

        // Password reset
        ctx.set_user_password("viewer-user", "new-viewer-pass")
            .expect("set pass");
        assert!(
            ctx.login_user(Some("viewer-user"), "new-viewer-pass")
                .is_ok()
        );

        // Delete user
        assert!(
            ctx.delete_user("admin", "admin").is_err(),
            "cannot delete self"
        );
        ctx.delete_user("viewer-user", "admin")
            .expect("delete viewer");
        let users_after = ctx.list_users().expect("list after");
        assert_eq!(users_after.len(), 2);
    }

    #[test]
    fn salt_parsing_matches_the_crypt_format() {
        assert_eq!(crypt_salt(STORED), Some(SALT));
        assert_eq!(crypt_salt("$6$abc$def"), Some("abc"));
        assert_eq!(crypt_salt("plaintext"), None);
        assert_eq!(crypt_salt("$6$$empty"), None);
        assert_eq!(crypt_salt("$1$md5$hash"), None);
        assert_eq!(crypt_salt(&format!("$6${}$x", "a".repeat(17))), None);
    }

    #[test]
    fn constant_time_compare_is_exact() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn random_hex_is_the_requested_width_and_varies() {
        let a = random_hex(32);
        let b = random_hex(32);
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b, "two 256-bit draws must not collide");
        assert_eq!(random_hex(16).len(), 32);
    }

    #[test]
    fn totp_and_recovery_codes_gate_login_and_scoped_api_keys_respect_rbac() {
        let ctx = AuthContext::new(
            temp_path("phase2-sec"),
            Arc::new(CryptRunner),
            Duration::from_secs(3600),
        );
        ctx.setup("correct-horse-battery").expect("setup");
        ctx.add_user("ops", "operator-secret-pass", Role::Operator)
            .expect("add ops");

        let (secret_b32, uri, qr) = ctx.totp_begin("admin").expect("begin");
        assert!(uri.contains(&secret_b32));
        assert!(qr.is_some());

        let secret = webauthn::base32_decode(&secret_b32).expect("b32");
        let code = webauthn::totp_code(&secret, (now_unix() as u64) / 30);
        let recovery = ctx.totp_confirm("admin", &code).expect("confirm");
        assert_eq!(recovery.len(), 8);

        let challenge = match ctx
            .login_with_totp(Some("admin"), "correct-horse-battery", None)
            .expect("step 1")
        {
            LoginOutcome::TotpRequired { challenge, .. } => challenge,
            _ => panic!("expected TOTP challenge"),
        };

        let (tok, user, role) = ctx
            .verify_pending_totp(&challenge, &recovery[0])
            .expect("recovery ok");
        assert_eq!(user, "admin");
        assert_eq!(role, Role::Admin);
        assert!(ctx.validate_token(&tok));

        assert!(
            ctx.create_api_key("ops", Role::Operator, "bad-admin-key", Role::Admin, None)
                .is_err()
        );
        let (summary, plain) = ctx
            .create_api_key("ops", Role::Operator, "ci-reader", Role::Viewer, Some(30))
            .expect("create key");
        assert!(plain.starts_with("stk_"));
        assert_eq!(
            ctx.validate_api_key(&plain),
            Some(("ops".to_string(), Role::Viewer))
        );
        ctx.revoke_api_key(&summary.id, "ops", Role::Operator)
            .expect("revoke");
        assert_eq!(ctx.validate_api_key(&plain), None);
    }
}
