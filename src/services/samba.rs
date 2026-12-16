//! Samba (SMB/CIFS) shares.
//!
//! `smb.conf` is rendered in full from the document — never patched in place —
//! so the file on disk is always exactly what the UI shows. `testparm -s`
//! validates it before `smbd` is restarted, and Samba passwords reach
//! `smbpasswd` over stdin, never argv (the same rule the guest passwords use).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::networking::apply::StepResult;
use crate::networking::model::Problem;
use crate::networking::store::write_atomic;
use crate::runner::Runner;
use crate::services::{parse_octal, step, trimmed};

pub const SMB_CONF: &str = "/etc/samba/smb.conf";
pub const WORKGROUP_MAX: usize = 15;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SmbShare {
    pub name: String,
    pub path: String,
    pub browsable: bool,
    pub read_only: bool,
    pub guest_ok: bool,
    /// Samba usernames allowed to connect; empty means "any authenticated user".
    pub valid_users: Vec<String>,
    /// Force all file operations to this user.
    pub force_user: Option<String>,
    pub create_mask: String,
    pub dir_mask: String,
    pub comment: String,
    /// Optional allowed client IPs/subnets for this share (e.g. "192.168.0.0/24 10.0.0.5").
    #[serde(default)]
    pub hosts_allow: Option<String>,
}

impl Default for SmbShare {
    fn default() -> Self {
        Self {
            name: String::new(),
            path: String::new(),
            browsable: true,
            read_only: false,
            guest_ok: false,
            valid_users: Vec::new(),
            force_user: None,
            create_mask: "0664".to_string(),
            dir_mask: "0775".to_string(),
            comment: String::new(),
            hosts_allow: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SmbUser {
    pub username: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SmbConfig {
    pub enabled: bool,
    pub workgroup: String,
    pub server_string: String,
    /// Custom allowed hosts/subnets for global smb.conf (e.g. "192.168.0.0/16 10.0.0.0/8").
    #[serde(default)]
    pub hosts_allow: Option<String>,
    /// Network interfaces / adapters to bind to (e.g. ["eth0", "enp3s0"]).
    #[serde(default)]
    pub interfaces: Vec<String>,
    pub shares: Vec<SmbShare>,
    /// Samba accounts this app manages. A username here must also exist as a
    /// Unix account; the UI surfaces the `useradd` hint when it does not.
    pub users: Vec<SmbUser>,
}

impl Default for SmbConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            workgroup: "WORKGROUP".to_string(),
            server_string: "stack-stack".to_string(),
            hosts_allow: None,
            interfaces: Vec::new(),
            shares: Vec::new(),
            users: Vec::new(),
        }
    }
}

fn has_ctrl(value: &str) -> bool {
    value.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
}

fn validate_samba_username(raw: &str) -> Result<String, ApiError> {
    let username = raw.trim();
    let valid = !username.is_empty()
        && username.len() <= 31
        && !username.starts_with('-')
        && username
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if !valid {
        return Err(ApiError::bad_request(
            "username must match [a-z0-9_-], max 31 chars, and not start with '-'",
        ));
    }
    Ok(username.to_string())
}

impl SmbConfig {
    pub fn validate(&self) -> Vec<Problem> {
        let mut problems = Vec::new();

        if has_ctrl(&self.server_string) {
            problems.push(Problem {
                field: "server_string".to_string(),
                message: "server name cannot contain newline or control characters".to_string(),
            });
        }
        if self.hosts_allow.as_deref().is_some_and(has_ctrl) {
            problems.push(Problem {
                field: "hosts_allow".to_string(),
                message: "hosts allow cannot contain newline or control characters".to_string(),
            });
        }
        // `interfaces` is written verbatim into smb.conf; a newline there would
        // inject arbitrary directives, so each entry must be a plain token.
        for interface in &self.interfaces {
            if has_ctrl(interface) || interface.chars().any(char::is_whitespace) {
                problems.push(Problem {
                    field: "interfaces".to_string(),
                    message: format!(
                        "{interface:?} must be a single interface token with no whitespace or control characters"
                    ),
                });
            }
        }
        for user in &self.users {
            if let Err(err) = validate_samba_username(&user.username) {
                problems.push(Problem {
                    field: "users".to_string(),
                    message: format!("{:?}: {err}", user.username),
                });
            }
        }

        if self.enabled {
            let workgroup = self.workgroup.trim();
            if workgroup.is_empty() || workgroup.len() > WORKGROUP_MAX {
                problems.push(Problem {
                    field: "workgroup".to_string(),
                    message: format!("workgroup must be 1-{WORKGROUP_MAX} characters"),
                });
            } else if !workgroup
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                problems.push(Problem {
                    field: "workgroup".to_string(),
                    message: "workgroup may only contain letters, digits, - and _".to_string(),
                });
            }
        }

        let usernames: Vec<&str> = self
            .users
            .iter()
            .map(|user| user.username.as_str())
            .collect();
        let mut seen_names: Vec<String> = Vec::new();

        for (index, share) in self.shares.iter().enumerate() {
            let field = format!("shares[{index}]");
            let name = share.name.trim();
            if name.is_empty()
                || !name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            {
                problems.push(Problem {
                    field: format!("{field}.name"),
                    message: "share name may only contain letters, digits, . _ -".to_string(),
                });
            } else if seen_names
                .iter()
                .any(|seen| seen.eq_ignore_ascii_case(name))
            {
                problems.push(Problem {
                    field: format!("{field}.name"),
                    message: format!("share {name:?} is defined twice"),
                });
            }
            seen_names.push(name.to_string());

            if share.path.trim().is_empty()
                || !share.path.trim().starts_with('/')
                || has_ctrl(&share.path)
            {
                problems.push(Problem {
                    field: format!("{field}.path"),
                    message: "share path must be an absolute path without control characters"
                        .to_string(),
                });
            }
            if has_ctrl(&share.comment) {
                problems.push(Problem {
                    field: format!("{field}.comment"),
                    message: "comment cannot contain newline or control characters".to_string(),
                });
            }
            if share.hosts_allow.as_deref().is_some_and(has_ctrl) {
                problems.push(Problem {
                    field: format!("{field}.hosts_allow"),
                    message: "hosts allow cannot contain newline or control characters".to_string(),
                });
            }
            if share.force_user.as_deref().is_some_and(has_ctrl) {
                problems.push(Problem {
                    field: format!("{field}.force_user"),
                    message: "force user cannot contain newline or control characters".to_string(),
                });
            }
            if share.valid_users.iter().any(|u| has_ctrl(u)) {
                problems.push(Problem {
                    field: format!("{field}.valid_users"),
                    message: "valid users cannot contain newline or control characters".to_string(),
                });
            }
            if parse_octal(&share.create_mask).is_none() {
                problems.push(Problem {
                    field: format!("{field}.create_mask"),
                    message: "create mask must be octal (e.g. 0664)".to_string(),
                });
            }
            if parse_octal(&share.dir_mask).is_none() {
                problems.push(Problem {
                    field: format!("{field}.dir_mask"),
                    message: "directory mask must be octal (e.g. 0775)".to_string(),
                });
            }
            for user in &share.valid_users {
                if !usernames.is_empty() && !usernames.contains(&user.as_str()) {
                    problems.push(Problem {
                        field: format!("{field}.valid_users"),
                        message: format!("{user:?} is not one of the configured Samba users"),
                    });
                }
            }
            if let Some(force) = share.force_user.as_deref()
                && !force.trim().is_empty()
                && !usernames.is_empty()
                && !usernames.contains(&force)
            {
                problems.push(Problem {
                    field: format!("{field}.force_user"),
                    message: format!("{force:?} is not one of the configured Samba users"),
                });
            }
        }

        problems
    }
}

/// Render a complete `smb.conf`.
pub fn render(config: &SmbConfig, lan_cidr: Option<&str>) -> String {
    let mut out = String::new();
    out.push_str("# Managed by stack-stack. Edits are overwritten on the next apply.\n");
    out.push_str("[global]\n");
    let _ = writeln!(out, "   workgroup = {}", config.workgroup.trim());
    let _ = writeln!(out, "   server string = {}", config.server_string.trim());
    out.push_str("   server role = standalone server\n");
    out.push_str("   log file = /var/log/samba/log.%m\n");
    out.push_str("   map to guest = Bad User\n");
    out.push_str("   dns proxy = no\n");
    out.push_str("   load printers = no\n");
    out.push_str("   printing = bsd\n");
    out.push_str("   printcap name = /dev/null\n");
    out.push_str("   disable spoolss = yes\n");
    let ifaces: Vec<&str> = config
        .interfaces
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if !ifaces.is_empty() {
        let joined = ifaces.join(" ");
        let _ = writeln!(out, "   interfaces = 127.0.0.1/8 {joined}");
        out.push_str("   bind interfaces only = yes\n");
    }

    let global_hosts = config
        .hosts_allow
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(lan_cidr.map(str::trim).filter(|cidr| !cidr.is_empty()));
    if let Some(cidr) = global_hosts {
        let _ = writeln!(out, "   hosts allow = {cidr}");
    }

    for share in &config.shares {
        out.push('\n');
        let _ = writeln!(out, "[{}]", share.name.trim());
        if !share.comment.trim().is_empty() {
            let _ = writeln!(out, "   comment = {}", share.comment.trim());
        }
        let _ = writeln!(out, "   path = {}", share.path.trim());
        let _ = writeln!(out, "   browseable = {}", yes_no(share.browsable));
        let _ = writeln!(out, "   read only = {}", yes_no(share.read_only));
        let _ = writeln!(out, "   guest ok = {}", yes_no(share.guest_ok));
        if !share.valid_users.is_empty() {
            let _ = writeln!(out, "   valid users = {}", share.valid_users.join(", "));
        }
        if let Some(force) = share
            .force_user
            .as_deref()
            .map(str::trim)
            .filter(|f| !f.is_empty())
        {
            let _ = writeln!(out, "   force user = {force}");
        }
        if let Some(hosts) = share
            .hosts_allow
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let _ = writeln!(out, "   hosts allow = {hosts}");
        }
        let create = parse_octal(&share.create_mask).unwrap_or(0o664);
        let dir = parse_octal(&share.dir_mask).unwrap_or(0o775);
        let _ = writeln!(out, "   create mask = {create:04o}");
        let _ = writeln!(out, "   directory mask = {dir:04o}");
    }
    out
}

fn yes_no(value: bool) -> &'static str {
    if value { "yes" } else { "no" }
}

use std::fmt::Write as _;
fn default_true() -> bool {
    true
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct SambaContext {
    pub config_path: PathBuf,
    pub runner: Arc<dyn Runner>,
    /// Where the generated `smb.conf` is written.
    pub smb_conf: PathBuf,
}

impl SambaContext {
    pub fn new(config_path: PathBuf, smb_conf: PathBuf, runner: Arc<dyn Runner>) -> Self {
        Self {
            config_path,
            runner,
            smb_conf,
        }
    }
}

/// A row of `pdbedit -L` output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SmbUserStatus {
    pub username: String,
    pub uid: Option<u32>,
    pub full_name: String,
}

/// Parse `pdbedit -L` (`user:uid:full name`).
pub fn parse_pdbedit(output: &str) -> Vec<SmbUserStatus> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(3, ':');
            let username = fields.next()?.trim();
            if username.is_empty() {
                return None;
            }
            let uid = fields.next().and_then(|uid| uid.trim().parse::<u32>().ok());
            let full_name = fields.next().unwrap_or("").trim().to_string();
            Some(SmbUserStatus {
                username: username.to_string(),
                uid,
                full_name,
            })
        })
        .collect()
}

/// Read the Samba account list; a missing tool or uninitialized passdb is reported, not fatal.
pub fn list_users(runner: &dyn Runner) -> Result<Vec<SmbUserStatus>, String> {
    let output = runner
        .run_timeout("pdbedit", &["-L".to_string()], Duration::from_secs(15))
        .map_err(|err| format!("pdbedit is not available: {err}"))?;
    if !output.success() {
        let combined = trimmed(&output.combined());
        if combined.contains("passdb.tdb")
            || combined.contains("Failed to open/create TDB")
            || combined.contains("No such file or directory")
        {
            return Ok(Vec::new());
        }
        return Err(format!("pdbedit failed: {combined}"));
    }
    Ok(parse_pdbedit(&output.stdout))
}

/// Ensure a matching Unix system account exists so Samba (pdbedit / smbpasswd)
/// can associate a UID. If the account does not exist, create a non-login user.
pub fn ensure_system_user(runner: &dyn Runner, username: &str) -> Result<(), ApiError> {
    let check = runner.run_timeout("id", &[username.to_string()], Duration::from_secs(5));
    if let Ok(res) = check
        && res.success()
    {
        return Ok(());
    }

    // Do NOT delete `/etc/*.lock` here. Those files are held by whatever
    // process is mid-write (useradd, passwd, dpkg); removing a live lock lets
    // two writers corrupt `/etc/passwd` at once. A stale lock left by a crashed
    // tool is the operator's to clear, and `useradd` reports the problem.
    let binaries = ["useradd", "/usr/sbin/useradd", "/sbin/useradd"];
    let shells = ["/usr/sbin/nologin", "/bin/false", "/sbin/nologin"];
    let mut last_err = String::new();

    for bin in binaries {
        for shell in shells {
            // Standard useradd
            let add = runner.run_timeout(
                bin,
                &[
                    "-M".to_string(),
                    "-s".to_string(),
                    shell.to_string(),
                    username.to_string(),
                ],
                Duration::from_secs(10),
            );
            if let Ok(res) = &add
                && res.success()
            {
                return Ok(());
            }

            // Debian/Ubuntu useradd with --badname for usernames with underscores or custom characters
            let add_badname = runner.run_timeout(
                bin,
                &[
                    "--badname".to_string(),
                    "-M".to_string(),
                    "-s".to_string(),
                    shell.to_string(),
                    username.to_string(),
                ],
                Duration::from_secs(10),
            );
            if let Ok(res) = &add_badname
                && res.success()
            {
                return Ok(());
            }

            if let Ok(res) = add {
                let msg = trimmed(&res.combined()).to_string();
                if !msg.is_empty() {
                    last_err = msg;
                }
            }
        }
    }

    // Fallback: try adduser (Debian / Ubuntu standard tool)
    let adduser_bins = ["adduser", "/usr/sbin/adduser", "/sbin/adduser"];
    for bin in adduser_bins {
        let add = runner.run_timeout(
            bin,
            &[
                "--system".to_string(),
                "--no-create-home".to_string(),
                "--shell".to_string(),
                "/bin/false".to_string(),
                username.to_string(),
            ],
            Duration::from_secs(10),
        );
        if let Ok(res) = &add
            && res.success()
        {
            return Ok(());
        }

        let add_disabled = runner.run_timeout(
            bin,
            &[
                "--disabled-password".to_string(),
                "--gecos".to_string(),
                "".to_string(),
                "--no-create-home".to_string(),
                username.to_string(),
            ],
            Duration::from_secs(10),
        );
        if let Ok(res) = &add_disabled
            && res.success()
        {
            return Ok(());
        }
    }

    // Verify if the user now exists anyway
    let check_after = runner.run_timeout("id", &[username.to_string()], Duration::from_secs(5));
    if let Ok(res) = check_after
        && res.success()
    {
        return Ok(());
    }

    Err(ApiError::internal(format!(
        "could not create system user for '{username}': {last_err}"
    )))
}

/// Set (or create) a Samba password. The password is written twice on stdin,
/// exactly as `smbpasswd -s` expects, and never appears on the command line.
pub fn set_password(runner: &dyn Runner, username: &str, password: &str) -> Result<(), ApiError> {
    let username = validate_samba_username(username)?;
    if password.len() < 8 {
        return Err(ApiError::bad_request(
            "a Samba password must be at least 8 characters",
        ));
    }

    // Ensure Unix system user exists so Samba can assign a UID
    ensure_system_user(runner, &username)?;

    let input = format!("{password}\n{password}\n");
    let mut output = runner
        .run_with_input(
            "smbpasswd",
            &["-a".to_string(), "-s".to_string(), username.to_string()],
            Duration::from_secs(20),
            input.as_bytes(),
        )
        .map_err(|err| ApiError::unavailable(format!("smbpasswd is not available: {err}")))?;

    if !output.success() {
        // If -a failed (e.g. user already existed in passdb), retry without -a to update password
        if let Ok(retry) = runner.run_with_input(
            "smbpasswd",
            &["-s".to_string(), username.to_string()],
            Duration::from_secs(20),
            input.as_bytes(),
        ) && retry.success()
        {
            output = retry;
        }
    }

    if output.timed_out || !output.success() {
        return Err(ApiError::internal(format!(
            "could not set the Samba password for {username}: {}",
            trimmed(&output.combined())
        )));
    }
    Ok(())
}

pub fn set_enabled(runner: &dyn Runner, username: &str, enabled: bool) -> Result<(), ApiError> {
    let username = validate_samba_username(username)?;
    let flag = if enabled { "-e" } else { "-d" };
    let output = runner
        .run_timeout(
            "smbpasswd",
            &[flag.to_string(), username.to_string()],
            Duration::from_secs(15),
        )
        .map_err(|err| ApiError::unavailable(format!("smbpasswd is not available: {err}")))?;
    if !output.success() {
        return Err(ApiError::internal(format!(
            "could not update {username}: {}",
            trimmed(&output.combined())
        )));
    }
    Ok(())
}

pub fn delete_user(runner: &dyn Runner, username: &str) -> Result<(), ApiError> {
    let output = runner
        .run_timeout(
            "smbpasswd",
            &["-x".to_string(), username.trim().to_string()],
            Duration::from_secs(15),
        )
        .map_err(|err| ApiError::unavailable(format!("smbpasswd is not available: {err}")))?;
    if !output.success() {
        return Err(ApiError::internal(format!(
            "could not remove {username}: {}",
            trimmed(&output.combined())
        )));
    }
    Ok(())
}

/// Render, check and (if the document is enabled) restart Samba.
pub async fn apply(
    context: &SambaContext,
    config: &SmbConfig,
    lan_cidr: Option<String>,
) -> Vec<StepResult> {
    let context = context.clone();
    let config = config.clone();
    let result = tokio::task::spawn_blocking(move || apply_sync(&context, &config, lan_cidr)).await;
    match result {
        Ok(steps) => steps,
        Err(err) => vec![StepResult {
            subsystem: "samba".to_string(),
            ok: false,
            detail: format!("samba apply task failed: {err}"),
        }],
    }
}

fn apply_sync(
    context: &SambaContext,
    config: &SmbConfig,
    lan_cidr: Option<String>,
) -> Vec<StepResult> {
    let mut steps = Vec::new();

    let rendered = render(config, lan_cidr.as_deref());
    let write = (|| -> Result<String, String> {
        write_atomic(&context.smb_conf, rendered.as_bytes())
            .map_err(|err| format!("cannot write {}: {err}", context.smb_conf.display()))?;
        // Validate with Samba's own parser before the daemon ever reads it.
        let check = context
            .runner
            .run_timeout(
                "testparm",
                &[
                    "-s".to_string(),
                    context.smb_conf.to_string_lossy().to_string(),
                ],
                Duration::from_secs(15),
            )
            .map_err(|err| format!("testparm is not available: {err}"))?;
        if !check.success() {
            return Err(format!(
                "testparm rejected the config: {}",
                trimmed(&check.combined())
            ));
        }
        Ok(format!(
            "{} bytes, {} share(s)",
            rendered.len(),
            config.shares.len()
        ))
    })();
    let config_ok = write.is_ok();
    steps.push(step("config", write));

    if !config_ok {
        steps.push(StepResult {
            subsystem: "smbd".to_string(),
            ok: false,
            detail: "skipped restart because smb.conf validation failed".to_string(),
        });
        return steps;
    }

    if !config.enabled {
        // Best effort: stopping services that are already stopped is fine.
        let _ = context.runner.run_timeout(
            "systemctl",
            &["stop".to_string(), "smbd".to_string()],
            Duration::from_secs(30),
        );
        let _ = context.runner.run_timeout(
            "systemctl",
            &["stop".to_string(), "nmbd".to_string()],
            Duration::from_secs(30),
        );
        let fw = close_firewall(context.runner.as_ref());
        steps.push(step("smbd", Ok("Samba disabled".to_string())));
        steps.push(step("firewall", fw));
        return steps;
    }

    let smbd = (|| -> Result<String, String> {
        let output = context
            .runner
            .run_timeout(
                "systemctl",
                &["restart".to_string(), "smbd".to_string()],
                Duration::from_secs(60),
            )
            .map_err(|err| format!("systemctl is not available: {err}"))?;
        if !output.success() {
            return Err(format!(
                "systemctl restart smbd: {}",
                trimmed(&output.combined())
            ));
        }
        Ok("smbd restarted".to_string())
    })();
    steps.push(step("smbd", smbd));

    // nmbd (NetBIOS name service) is not installed everywhere, so a failure to
    // restart it is reported as informational rather than as an apply failure.
    let nmbd: Result<String, String> = match context.runner.run_timeout(
        "systemctl",
        &["restart".to_string(), "nmbd".to_string()],
        Duration::from_secs(30),
    ) {
        Ok(output) if output.success() => Ok("nmbd restarted".to_string()),
        Ok(_) => Ok("nmbd is not present".to_string()),
        Err(_) => Ok("nmbd is not present".to_string()),
    };
    steps.push(step("nmbd", nmbd));

    // Open firewall ports (TCP 139, 445; UDP 137, 138) across nftables, ufw, and iptables
    let fw = open_firewall(context.runner.as_ref());
    steps.push(step("firewall", fw));

    steps
}

/// Ensure Samba ports are allowed across nftables, ufw, and iptables without accumulating duplicates.
pub fn open_firewall(runner: &dyn Runner) -> Result<String, String> {
    let mut opened = Vec::new();
    let existing_nft = runner
        .run_timeout(
            "nft",
            &[
                "list".to_string(),
                "chain".to_string(),
                "inet".to_string(),
                "stackstack".to_string(),
                "input".to_string(),
            ],
            Duration::from_secs(5),
        )
        .ok()
        .filter(|r| r.success())
        .map(|r| r.stdout)
        .unwrap_or_default();

    let has_nft_tcp = existing_nft.contains("dport { 139, 445 } accept");
    let has_nft_udp = existing_nft.contains("dport { 137, 138 } accept");

    let nft_ok = if has_nft_tcp {
        true
    } else {
        runner
            .run_timeout(
                "nft",
                &[
                    "insert".to_string(),
                    "rule".to_string(),
                    "inet".to_string(),
                    "stackstack".to_string(),
                    "input".to_string(),
                    "tcp".to_string(),
                    "dport".to_string(),
                    "{".to_string(),
                    "139,".to_string(),
                    "445".to_string(),
                    "}".to_string(),
                    "accept".to_string(),
                ],
                Duration::from_secs(5),
            )
            .is_ok_and(|res| res.success())
    };
    if nft_ok {
        if !has_nft_udp {
            let _ = runner.run_timeout(
                "nft",
                &[
                    "insert".to_string(),
                    "rule".to_string(),
                    "inet".to_string(),
                    "stackstack".to_string(),
                    "input".to_string(),
                    "udp".to_string(),
                    "dport".to_string(),
                    "{".to_string(),
                    "137,".to_string(),
                    "138".to_string(),
                    "}".to_string(),
                    "accept".to_string(),
                ],
                Duration::from_secs(5),
            );
        }
        opened.push("nftables");
    }

    let ufw_res = runner.run_timeout(
        "ufw",
        &["allow".to_string(), "445/tcp".to_string()],
        Duration::from_secs(5),
    );
    if let Ok(res) = &ufw_res
        && res.success()
    {
        let _ = runner.run_timeout(
            "ufw",
            &["allow".to_string(), "139/tcp".to_string()],
            Duration::from_secs(5),
        );
        let _ = runner.run_timeout(
            "ufw",
            &["allow".to_string(), "137/udp".to_string()],
            Duration::from_secs(5),
        );
        let _ = runner.run_timeout(
            "ufw",
            &["allow".to_string(), "138/udp".to_string()],
            Duration::from_secs(5),
        );
        opened.push("ufw");
    }

    let tcp_check = runner.run_timeout(
        "iptables",
        &[
            "-C".to_string(),
            "INPUT".to_string(),
            "-p".to_string(),
            "tcp".to_string(),
            "-m".to_string(),
            "multiport".to_string(),
            "--dports".to_string(),
            "139,445".to_string(),
            "-j".to_string(),
            "ACCEPT".to_string(),
        ],
        Duration::from_secs(5),
    );
    let ipt_added = tcp_check.is_ok_and(|res| res.success())
        || runner
            .run_timeout(
                "iptables",
                &[
                    "-I".to_string(),
                    "INPUT".to_string(),
                    "-p".to_string(),
                    "tcp".to_string(),
                    "-m".to_string(),
                    "multiport".to_string(),
                    "--dports".to_string(),
                    "139,445".to_string(),
                    "-j".to_string(),
                    "ACCEPT".to_string(),
                ],
                Duration::from_secs(5),
            )
            .is_ok_and(|res| res.success());
    if ipt_added {
        let udp_present = runner
            .run_timeout(
                "iptables",
                &[
                    "-C".to_string(),
                    "INPUT".to_string(),
                    "-p".to_string(),
                    "udp".to_string(),
                    "-m".to_string(),
                    "multiport".to_string(),
                    "--dports".to_string(),
                    "137,138".to_string(),
                    "-j".to_string(),
                    "ACCEPT".to_string(),
                ],
                Duration::from_secs(5),
            )
            .is_ok_and(|res| res.success());
        if !udp_present {
            let _ = runner.run_timeout(
                "iptables",
                &[
                    "-I".to_string(),
                    "INPUT".to_string(),
                    "-p".to_string(),
                    "udp".to_string(),
                    "-m".to_string(),
                    "multiport".to_string(),
                    "--dports".to_string(),
                    "137,138".to_string(),
                    "-j".to_string(),
                    "ACCEPT".to_string(),
                ],
                Duration::from_secs(5),
            );
        }
        opened.push("iptables");
    }

    if opened.is_empty() {
        Ok("firewall rules checked".to_string())
    } else {
        Ok(format!("ports 139, 445 opened via {}", opened.join(", ")))
    }
}

/// Ensure Samba ports are closed across nftables, ufw, and iptables.
pub fn close_firewall(runner: &dyn Runner) -> Result<String, String> {
    let mut closed = Vec::new();

    // 1. nftables: Find rule handles in table inet stackstack input matching ports 139, 445, 137, 138
    if let Ok(output) = runner.run_timeout(
        "nft",
        &[
            "-a".to_string(),
            "list".to_string(),
            "chain".to_string(),
            "inet".to_string(),
            "stackstack".to_string(),
            "input".to_string(),
        ],
        Duration::from_secs(5),
    ) && output.success()
    {
        for line in output.stdout.lines() {
            let is_smb_rule =
                line.contains("tcp dport { 139, 445 }") || line.contains("udp dport { 137, 138 }");
            if is_smb_rule && let Some(idx) = line.rfind("handle ") {
                let handle_str = line[idx + 7..].trim();
                let handle_digits: String = handle_str
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if !handle_digits.is_empty() {
                    let _ = runner.run_timeout(
                        "nft",
                        &[
                            "delete".to_string(),
                            "rule".to_string(),
                            "inet".to_string(),
                            "stackstack".to_string(),
                            "input".to_string(),
                            "handle".to_string(),
                            handle_digits,
                        ],
                        Duration::from_secs(5),
                    );
                }
            }
        }
        closed.push("nftables");
    }

    // 2. ufw
    let ufw_res = runner.run_timeout(
        "ufw",
        &[
            "delete".to_string(),
            "allow".to_string(),
            "445/tcp".to_string(),
        ],
        Duration::from_secs(5),
    );
    if let Ok(res) = &ufw_res
        && res.success()
    {
        let _ = runner.run_timeout(
            "ufw",
            &[
                "delete".to_string(),
                "allow".to_string(),
                "139/tcp".to_string(),
            ],
            Duration::from_secs(5),
        );
        let _ = runner.run_timeout(
            "ufw",
            &[
                "delete".to_string(),
                "allow".to_string(),
                "137/udp".to_string(),
            ],
            Duration::from_secs(5),
        );
        let _ = runner.run_timeout(
            "ufw",
            &[
                "delete".to_string(),
                "allow".to_string(),
                "138/udp".to_string(),
            ],
            Duration::from_secs(5),
        );
        closed.push("ufw");
    }

    // 3. iptables
    let ipt = runner.run_timeout(
        "iptables",
        &[
            "-D".to_string(),
            "INPUT".to_string(),
            "-p".to_string(),
            "tcp".to_string(),
            "-m".to_string(),
            "multiport".to_string(),
            "--dports".to_string(),
            "139,445".to_string(),
            "-j".to_string(),
            "ACCEPT".to_string(),
        ],
        Duration::from_secs(5),
    );
    if let Ok(res) = &ipt
        && res.success()
    {
        let _ = runner.run_timeout(
            "iptables",
            &[
                "-D".to_string(),
                "INPUT".to_string(),
                "-p".to_string(),
                "udp".to_string(),
                "-m".to_string(),
                "multiport".to_string(),
                "--dports".to_string(),
                "137,138".to_string(),
                "-j".to_string(),
                "ACCEPT".to_string(),
            ],
            Duration::from_secs(5),
        );
        closed.push("iptables");
    }

    if closed.is_empty() {
        Ok("firewall rules checked".to_string())
    } else {
        Ok(format!("ports 139, 445 closed via {}", closed.join(", ")))
    }
}

pub fn load(path: &std::path::Path) -> (SmbConfig, Option<String>) {
    match std::fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<SmbConfig>(&raw) {
            Ok(config) => (config, None),
            Err(err) => (
                SmbConfig::default(),
                Some(format!("{} is not valid samba JSON: {err}", path.display())),
            ),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (SmbConfig::default(), None),
        Err(err) => (
            SmbConfig::default(),
            Some(format!("cannot read {}: {err}", path.display())),
        ),
    }
}

pub fn save(path: &std::path::Path, config: &SmbConfig) -> Result<(), ApiError> {
    let mut body = serde_json::to_vec_pretty(config)
        .map_err(|err| ApiError::internal(format!("cannot serialise samba config: {err}")))?;
    body.push(b'\n');
    write_atomic(path, &body)
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::fake::FakeRunner;

    fn share(name: &str) -> SmbShare {
        SmbShare {
            name: name.to_string(),
            path: format!("/srv/{name}"),
            ..SmbShare::default()
        }
    }

    #[test]
    fn default_config_validates_clean() {
        assert!(SmbConfig::default().validate().is_empty());
    }

    #[test]
    fn duplicate_share_names_and_bad_paths_are_rejected() {
        let config = SmbConfig {
            enabled: true,
            shares: vec![
                share("media"),
                share("MEDIA"),
                SmbShare {
                    name: "bad name".to_string(),
                    path: "relative".to_string(),
                    create_mask: "999".to_string(),
                    ..SmbShare::default()
                },
            ],
            ..SmbConfig::default()
        };
        let problems = config.validate();
        let fields: Vec<&str> = problems.iter().map(|p| p.field.as_str()).collect();
        assert!(fields.iter().any(|f| f.ends_with("name")));
        assert!(fields.iter().any(|f| f.ends_with("path")));
        assert!(fields.iter().any(|f| f.ends_with("create_mask")));
    }

    #[test]
    fn valid_users_must_exist_as_samba_users() {
        let config = SmbConfig {
            enabled: true,
            users: vec![SmbUser {
                username: "alice".to_string(),
                enabled: true,
            }],
            shares: vec![SmbShare {
                valid_users: vec!["alice".to_string(), "bob".to_string()],
                ..share("media")
            }],
            ..SmbConfig::default()
        };
        let problems = config.validate();
        assert_eq!(problems.len(), 1);
        assert!(problems[0].message.contains("bob"));
    }

    #[test]
    fn valid_users_allowed_when_empty_user_list() {
        let config = SmbConfig {
            enabled: true,
            users: vec![],
            shares: vec![SmbShare {
                valid_users: vec!["alice".to_string()],
                ..share("media")
            }],
            ..SmbConfig::default()
        };
        let problems = config.validate();
        assert!(problems.is_empty());
    }

    #[test]
    fn render_contains_the_global_and_share_sections() {
        let config = SmbConfig {
            enabled: true,
            shares: vec![SmbShare {
                name: "media".to_string(),
                path: "/srv/media".to_string(),
                read_only: true,
                guest_ok: true,
                valid_users: vec!["alice".to_string()],
                force_user: Some("alice".to_string()),
                comment: "Films".to_string(),
                ..SmbShare::default()
            }],
            ..SmbConfig::default()
        };
        let rendered = render(&config, Some("192.168.1.0/24"));
        assert!(rendered.contains("[global]"));
        assert!(rendered.contains("workgroup = WORKGROUP"));
        assert!(rendered.contains("hosts allow = 192.168.1.0/24"));
        assert!(rendered.contains("[media]"));
        assert!(rendered.contains("path = /srv/media"));
        assert!(rendered.contains("read only = yes"));
        assert!(rendered.contains("guest ok = yes"));
        assert!(rendered.contains("valid users = alice"));
        assert!(rendered.contains("force user = alice"));
        assert!(rendered.contains("create mask = 0664"));
        assert!(rendered.contains("comment = Films"));
    }

    #[test]
    fn pdbedit_output_is_parsed() {
        let users = parse_pdbedit("alice:1000:Alice Smith\nbob:1001:\n\n");
        assert_eq!(users.len(), 2);
        assert_eq!(users[0].username, "alice");
        assert_eq!(users[0].uid, Some(1000));
        assert_eq!(users[0].full_name, "Alice Smith");
        assert_eq!(users[1].full_name, "");
    }

    #[test]
    fn passwords_go_in_on_stdin_and_are_length_checked() {
        let runner = FakeRunner::new().respond("smbpasswd", Some(0), "", "");
        assert!(set_password(&runner, "alice", "short").is_err());
        set_password(&runner, "alice", "longenough").expect("set");
        assert!(runner.ran_with("smbpasswd", &["-a", "-s", "alice"]));
    }

    #[test]
    fn apply_writes_and_checks_then_restarts() {
        let dir = std::env::temp_dir().join(format!("ss-samba-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let conf = dir.join("smb.conf");
        let runner = FakeRunner::new()
            .respond("testparm", Some(0), "Loaded services file OK.", "")
            .respond("systemctl", Some(0), "", "");
        let context = SambaContext::new(dir.join("samba.json"), conf.clone(), Arc::new(runner));

        let config = SmbConfig {
            enabled: true,
            shares: vec![share("media")],
            ..SmbConfig::default()
        };
        let steps = apply_sync(&context, &config, None);
        assert!(steps.iter().all(|s| s.ok), "{steps:?}");
        assert!(conf.is_file());
        assert!(steps.iter().any(|s| s.subsystem == "smbd"));
    }

    #[test]
    fn disabled_config_does_not_restart_smbd() {
        let dir = std::env::temp_dir().join(format!("ss-samba-off-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let runner = Arc::new(
            FakeRunner::new()
                .respond("testparm", Some(0), "OK", "")
                .respond("systemctl", Some(0), "", ""),
        );
        let context = SambaContext::new(
            dir.join("samba.json"),
            dir.join("smb.conf"),
            runner.clone() as Arc<dyn Runner>,
        );

        let steps = apply_sync(&context, &SmbConfig::default(), None);
        assert!(steps.iter().all(|s| s.ok), "{steps:?}");
        assert!(!runner.ran_with("systemctl", &["restart", "smbd"]));
    }

    #[test]
    fn uninitialized_passdb_returns_empty_user_list() {
        let runner = FakeRunner::new().respond(
            "pdbedit",
            Some(1),
            "",
            "Failed to open/create TDB passwd [/var/lib/samba/private/passdb.tdb]",
        );
        let users = list_users(&runner).expect("empty users");
        assert!(users.is_empty());
    }

    #[test]
    fn config_testparm_failure_skips_smbd_restart() {
        let dir = std::env::temp_dir().join(format!("ss-samba-err-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let runner = Arc::new(
            FakeRunner::new()
                .respond("testparm", Some(1), "", "ERROR: syntax error in smb.conf")
                .respond("systemctl", Some(0), "", ""),
        );
        let context = SambaContext::new(
            dir.join("samba.json"),
            dir.join("smb.conf"),
            runner.clone() as Arc<dyn Runner>,
        );

        let config = SmbConfig {
            enabled: true,
            shares: vec![share("media")],
            ..SmbConfig::default()
        };
        let steps = apply_sync(&context, &config, None);
        assert!(!steps[0].ok);
        assert!(steps[0].detail.contains("syntax error"));
        assert!(!steps[1].ok);
        assert!(steps[1].detail.contains("skipped restart"));
        assert!(!runner.ran_with("systemctl", &["restart", "smbd"]));
    }
}
