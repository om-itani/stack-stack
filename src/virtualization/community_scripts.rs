//! Proxmox Community Scripts catalog sync, parser, and LXC compatibility runner.
//!
//! Fetches the upstream `community-scripts/ProxmoxVE` archive as a single
//! tarball (avoiding GitHub API rate limits), indexes all `ct/*.sh` and
//! `vm/*.sh` recipes alongside `install/*-install.sh`, maps OS/version metadata
//! to `stack-stack` LXC templates, and runs `lxc-ready` recipes inside a
//! freshly created LXC container via `lxc-attach`.

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::error::ApiError;

pub const UPSTREAM_REPO: &str = "community-scripts/ProxmoxVE";
pub const UPSTREAM_TARBALL_URL: &str =
    "https://github.com/community-scripts/ProxmoxVE/archive/refs/heads/main.tar.gz";
pub const UPSTREAM_RAW_BASE: &str =
    "https://raw.githubusercontent.com/community-scripts/ProxmoxVE/main";
pub const UPSTREAM_CORE_URL: &str = "https://raw.githubusercontent.com/community-scripts/core/main";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommunityScriptKind {
    Ct,
    Vm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScriptCompatibility {
    LxcReady,
    VmOnly,
    ProxmoxHost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommunityScriptEntry {
    pub slug: String,
    pub name: String,
    pub kind: CommunityScriptKind,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub template_id: Option<String>,
    pub cpu: u32,
    pub ram_mb: u32,
    pub disk_gb: u32,
    pub unprivileged: bool,
    pub nesting: bool,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub github_url: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub has_install_script: bool,
    pub compat: ScriptCompatibility,
    #[serde(default)]
    pub compat_note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CommunityScriptsCatalog {
    pub synced_unix: u64,
    pub source_repo: String,
    pub total: usize,
    pub lxc_ready: usize,
    pub scripts: Vec<CommunityScriptEntry>,
}

pub fn catalog_path(cfg: &Config) -> PathBuf {
    let parent = Path::new(&cfg.guest_catalog_path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/etc/stack-stack"));
    parent.join("community-scripts.json")
}

pub fn install_cache_dir(cfg: &Config) -> PathBuf {
    Path::new(&cfg.images_dir)
        .join("community-scripts")
        .join("install")
}

/// Load the locally cached Community Scripts catalog, or empty catalog if never synced.
pub fn load_catalog(cfg: &Config) -> CommunityScriptsCatalog {
    let path = catalog_path(cfg);
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|err| {
            tracing::warn!(%err, path = %path.display(), "corrupt community-scripts cache");
            CommunityScriptsCatalog {
                source_repo: UPSTREAM_REPO.to_string(),
                ..Default::default()
            }
        }),
        Err(_) => CommunityScriptsCatalog {
            source_repo: UPSTREAM_REPO.to_string(),
            ..Default::default()
        },
    }
}

pub fn save_catalog(cfg: &Config, catalog: &CommunityScriptsCatalog) -> Result<(), ApiError> {
    let path = catalog_path(cfg);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            ApiError::internal(format!("cannot create {}: {err}", parent.display()))
        })?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(catalog).map_err(|err| {
        ApiError::internal(format!("cannot encode community-scripts catalog: {err}"))
    })?;
    fs::write(&tmp, body)
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", tmp.display())))?;
    fs::rename(&tmp, &path)
        .map_err(|err| ApiError::internal(format!("cannot commit {}: {err}", path.display())))?;
    Ok(())
}

/// Map upstream `var_os` and `var_version` to a stack-stack LXC template id from `catalog.json`.
pub fn map_template_id(os: &str, version: &str) -> Option<&'static str> {
    let os = os.trim().to_ascii_lowercase();
    let ver = version.trim().to_ascii_lowercase();
    match os.as_str() {
        "debian" => {
            if ver.starts_with("13") || ver == "trixie" {
                Some("debian-trixie")
            } else if ver.starts_with("11") || ver == "bullseye" {
                Some("debian-bullseye")
            } else {
                Some("debian")
            }
        }
        "ubuntu" => {
            if ver.starts_with("22") || ver == "jammy" {
                Some("ubuntu-jammy")
            } else if ver.starts_with("20") || ver == "focal" {
                Some("ubuntu-focal")
            } else {
                Some("ubuntu")
            }
        }
        "alpine" => {
            if ver == "edge" {
                Some("alpine-edge")
            } else {
                Some("alpine")
            }
        }
        "fedora" => Some("fedora"),
        "rocky" | "rockylinux" => Some("rockylinux"),
        "alma" | "almalinux" => Some("almalinux"),
        "arch" | "archlinux" => Some("archlinux"),
        "opensuse" => Some("opensuse-leap"),
        "kali" => Some("kali"),
        "devuan" => Some("devuan"),
        "oracle" | "oraclelinux" => Some("oraclelinux"),
        _ => None,
    }
}

fn extract_shell_var(raw: &str, key: &str) -> Option<String> {
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix(&format!("{key}=")) {
            let unquoted = rest.trim().trim_matches('"').trim_matches('\'').trim();
            // Handle `${var_cpu:-2}` syntax.
            if let Some(inner) = unquoted
                .strip_prefix("${")
                .and_then(|s| s.strip_suffix('}'))
                && let Some((_, default_val)) = inner.split_once(":-")
            {
                return Some(
                    default_val
                        .trim()
                        .trim_matches('"')
                        .trim_matches('\'')
                        .to_string(),
                );
            }
            return Some(unquoted.to_string());
        }
    }
    None
}

fn extract_header_meta(raw: &str) -> (Option<String>, Option<String>) {
    let mut source_url = None;
    let mut github_url = None;
    for line in raw.lines().take(40) {
        let trimmed = line.trim().trim_start_matches('#').trim();
        for part in trimmed.split('|') {
            let part = part.trim();
            if let Some(val) = part.strip_prefix("Source:") {
                let v = val.trim();
                if v.starts_with("http") {
                    source_url = Some(v.to_string());
                }
            } else if let Some(val) = part.strip_prefix("Github:") {
                let v = val.trim();
                if v.starts_with("http") {
                    github_url = Some(v.to_string());
                }
            }
        }
    }
    (source_url, github_url)
}

fn extract_port_hint(raw: &str) -> Option<u16> {
    // Look for `${IP}:PORT` or `listen PORT;` or `Port: PORT` hints.
    for line in raw.lines() {
        for marker in ["${IP}:", "$IP:", "localhost:", "127.0.0.1:", "0.0.0.0:"] {
            if let Some(idx) = line.find(marker) {
                let after = &line[idx + marker.len()..];
                let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(port) = digits.parse::<u16>()
                    && port > 0
                {
                    return Some(port);
                }
            }
        }
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("listen ") {
            let digits: String = rest
                .trim()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(port) = digits.parse::<u16>()
                && port > 0
            {
                return Some(port);
            }
        }
    }
    None
}

fn prettify_slug(slug: &str) -> String {
    slug.split(['-', '_'])
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Parse a `ct/*.sh` or `vm/*.sh` script alongside optional `install/<slug>-install.sh` source.
pub fn parse_script(
    slug: &str,
    kind: CommunityScriptKind,
    raw_recipe: &str,
    raw_install: Option<&str>,
) -> CommunityScriptEntry {
    let name = extract_shell_var(raw_recipe, "APP")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prettify_slug(slug));
    let categories = extract_shell_var(raw_recipe, "var_tags")
        .unwrap_or_default()
        .split([';', ','])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let os = extract_shell_var(raw_recipe, "var_os")
        .unwrap_or_else(|| "debian".to_string())
        .to_ascii_lowercase();
    let version = extract_shell_var(raw_recipe, "var_version").unwrap_or_default();
    let cpu = extract_shell_var(raw_recipe, "var_cpu")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(2)
        .max(1);
    let ram_mb = extract_shell_var(raw_recipe, "var_ram")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(1024)
        .max(128);
    let disk_gb = extract_shell_var(raw_recipe, "var_disk")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(8)
        .max(1);
    let unprivileged = extract_shell_var(raw_recipe, "var_unprivileged")
        .map(|v| v != "0")
        .unwrap_or(true);
    let nesting = raw_recipe.contains("nesting=1")
        || categories.iter().any(|t| t == "docker" || t == "container")
        || slug.contains("docker");
    let (source_url, github_url) = extract_header_meta(raw_recipe);
    let has_install_script = raw_install.is_some();
    let port = extract_port_hint(raw_recipe).or_else(|| raw_install.and_then(extract_port_hint));

    let template_id = if kind == CommunityScriptKind::Ct {
        map_template_id(&os, &version).map(str::to_string)
    } else {
        None
    };

    let (compat, compat_note) = match kind {
        CommunityScriptKind::Vm => (
            ScriptCompatibility::VmOnly,
            Some("Proxmox qm VM script — create a KVM VM in Guests instead".to_string()),
        ),
        CommunityScriptKind::Ct => {
            if !has_install_script {
                (
                    ScriptCompatibility::ProxmoxHost,
                    Some("Host addon / Proxmox utility — no container install script".to_string()),
                )
            } else if template_id.is_none() {
                (
                    ScriptCompatibility::ProxmoxHost,
                    Some(format!(
                        "OS '{os}' has no mapped LXC base template in stack-stack"
                    )),
                )
            } else {
                let note = if !unprivileged {
                    Some("Requires privileged LXC container".to_string())
                } else if os == "alpine" && !version.is_empty() && version != "3.21" {
                    Some(format!(
                        "Runs on Alpine 3.21 LXC base (recipe targets {version})"
                    ))
                } else {
                    None
                };
                (ScriptCompatibility::LxcReady, note)
            }
        }
    };

    CommunityScriptEntry {
        slug: slug.to_string(),
        name,
        kind,
        categories,
        os,
        version,
        template_id,
        cpu,
        ram_mb,
        disk_gb,
        unprivileged,
        nesting,
        port,
        source_url,
        github_url,
        description: None,
        has_install_script,
        compat,
        compat_note,
    }
}

/// Download the upstream ProxmoxVE tarball, parse all scripts, and cache both the
/// catalog index and `install/*.sh` scripts locally.
pub fn sync_catalog(cfg: &Config) -> Result<CommunityScriptsCatalog, ApiError> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let tmp_dir =
        std::env::temp_dir().join(format!("stack-stack-cs-{}-{}", std::process::id(), ts));
    let _ = fs::remove_dir_all(&tmp_dir);
    fs::create_dir_all(&tmp_dir)
        .map_err(|err| ApiError::internal(format!("cannot create temp dir: {err}")))?;

    let res = (|| -> Result<CommunityScriptsCatalog, ApiError> {
        let tar_path = tmp_dir.join("proxmoxve.tar.gz");
        let curl_out = Command::new("curl")
            .args([
                "-fsSL",
                "--connect-timeout",
                "15",
                "--max-time",
                "90",
                "-o",
                &tar_path.display().to_string(),
                UPSTREAM_TARBALL_URL,
            ])
            .output()
            .map_err(|err| ApiError::internal(format!("failed to invoke curl: {err}")))?;
        if !curl_out.status.success() {
            return Err(ApiError::unavailable(format!(
                "Community Scripts archive download failed: {}",
                String::from_utf8_lossy(&curl_out.stderr).trim()
            )));
        }

        let extract_out = Command::new("tar")
            .args([
                "-xzf",
                &tar_path.display().to_string(),
                "-C",
                &tmp_dir.display().to_string(),
            ])
            .output()
            .map_err(|err| ApiError::internal(format!("failed to invoke tar: {err}")))?;
        if !extract_out.status.success() {
            return Err(ApiError::internal(format!(
                "tar extract failed: {}",
                String::from_utf8_lossy(&extract_out.stderr).trim()
            )));
        }

        // Find the top-level extracted directory (`ProxmoxVE-main`).
        let repo_root = fs::read_dir(&tmp_dir)
            .map_err(|err| ApiError::internal(format!("cannot read temp dir: {err}")))?
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .find(|p| p.is_dir())
            .ok_or_else(|| ApiError::internal("extracted tarball had no directory".to_string()))?;

        // Load and cache all `install/*-install.sh`.
        let install_src_dir = repo_root.join("install");
        let install_dst_dir = install_cache_dir(cfg);
        fs::create_dir_all(&install_dst_dir).map_err(|err| {
            ApiError::internal(format!(
                "cannot create {}: {err}",
                install_dst_dir.display()
            ))
        })?;
        let mut install_bodies: BTreeMap<String, String> = BTreeMap::new();
        if let Ok(entries) = fs::read_dir(&install_src_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) != Some("sh") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if let Some(slug) = stem.strip_suffix("-install")
                    && let Ok(body) = fs::read_to_string(&path)
                {
                    let _ = fs::write(install_dst_dir.join(format!("{slug}-install.sh")), &body);
                    install_bodies.insert(slug.to_string(), body);
                }
            }
        }

        let mut scripts = Vec::new();
        let mut seen = HashSet::new();

        for (dir_name, kind) in [
            ("ct", CommunityScriptKind::Ct),
            ("vm", CommunityScriptKind::Vm),
        ] {
            let dir = repo_root.join(dir_name);
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) != Some("sh") {
                    continue;
                }
                let Some(slug) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if !seen.insert((slug.to_string(), dir_name)) {
                    continue;
                }
                let Ok(raw_recipe) = fs::read_to_string(&path) else {
                    continue;
                };
                let raw_install = if kind == CommunityScriptKind::Ct {
                    install_bodies.get(slug).map(String::as_str)
                } else {
                    None
                };
                scripts.push(parse_script(slug, kind, &raw_recipe, raw_install));
            }
        }

        scripts.sort_by(|a, b| {
            let compat_rank = |c: ScriptCompatibility| match c {
                ScriptCompatibility::LxcReady => 0,
                ScriptCompatibility::VmOnly => 1,
                ScriptCompatibility::ProxmoxHost => 2,
            };
            compat_rank(a.compat)
                .cmp(&compat_rank(b.compat))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        let total = scripts.len();
        let lxc_ready = scripts
            .iter()
            .filter(|s| s.compat == ScriptCompatibility::LxcReady)
            .count();
        let catalog = CommunityScriptsCatalog {
            synced_unix: ts,
            source_repo: UPSTREAM_REPO.to_string(),
            total,
            lxc_ready,
            scripts,
        };
        save_catalog(cfg, &catalog)?;
        Ok(catalog)
    })();

    let _ = fs::remove_dir_all(&tmp_dir);
    res
}

/// Load a cached `install/<slug>-install.sh`, or download it on demand if missing.
pub fn load_install_script(cfg: &Config, slug: &str) -> Result<String, ApiError> {
    let cached = install_cache_dir(cfg).join(format!("{slug}-install.sh"));
    if let Ok(body) = fs::read_to_string(&cached)
        && !body.trim().is_empty()
    {
        return Ok(body);
    }
    let url = format!("{UPSTREAM_RAW_BASE}/install/{slug}-install.sh");
    let out = Command::new("curl")
        .args(["-fsSL", "--connect-timeout", "10", "--max-time", "30", &url])
        .output()
        .map_err(|err| ApiError::internal(format!("failed to fetch install script: {err}")))?;
    if !out.status.success() {
        return Err(ApiError::not_found(format!(
            "cannot download {slug}-install.sh: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let body = String::from_utf8_lossy(&out.stdout).into_owned();
    let _ = fs::create_dir_all(install_cache_dir(cfg));
    let _ = fs::write(&cached, &body);
    Ok(body)
}

/// Render an autonomous `/bin/sh` + `bash` compatibility runner executed inside the LXC
/// container via `lxc-attach -n <id> -- /bin/sh -s`.
///
/// Pre-bootstraps DHCP + DNS + `bash` + `curl` + `ca-certificates` on any Debian,
/// Ubuntu, Alpine, or RHEL rootfs before loading `community-scripts/core/lxc/install.func`
/// into `FUNCTIONS_FILE_PATH` and executing `<slug>-install.sh` cleanly unattended.
pub fn render_lxc_runner_script(
    entry: &CommunityScriptEntry,
    ct_id: &str,
    install_script: &str,
) -> String {
    let mut out = String::with_capacity(install_script.len() + 2048);
    let app_escaped = entry.name.replace('\'', "'\\''");
    let slug_escaped = entry.slug.replace('\'', "'\\''");
    let os_escaped = entry.os.replace('\'', "'\\''");
    let ver_escaped = entry.version.replace('\'', "'\\''");
    let id_escaped = ct_id.replace('\'', "'\\''");

    let _ = writeln!(out, "#!/bin/sh");
    let _ = writeln!(out, "set -eu");
    let _ = writeln!(out, "export DEBIAN_FRONTEND=noninteractive");
    let _ = writeln!(
        out,
        "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    );
    let _ = writeln!(
        out,
        r#"
echo "[stack-stack] waiting for container network & DNS..."
net_ok=0
for i in $(seq 1 30); do
  if ! ip -4 route 2>/dev/null | grep -q '^default'; then
    if command -v udhcpc >/dev/null 2>&1; then
      udhcpc -i eth0 -n -q >/dev/null 2>&1 || true
    elif command -v dhclient >/dev/null 2>&1; then
      dhclient -1 eth0 >/dev/null 2>&1 || true
    fi
  fi
  if [ ! -s /etc/resolv.conf ] && ip -4 route 2>/dev/null | grep -q '^default'; then
    gw="$(ip -4 route | awk '/^default/{{print $3; exit}}')"
    [ -n "$gw" ] && printf 'nameserver %s\n' "$gw" >/etc/resolv.conf
  fi
  if getent hosts raw.githubusercontent.com >/dev/null 2>&1 || nslookup raw.githubusercontent.com >/dev/null 2>&1; then
    net_ok=1
    break
  fi
  sleep 1
done
if [ "$net_ok" -ne 1 ]; then
  echo "[stack-stack] ERROR: container DNS/network not ready after 30s" >&2
  ip -4 addr show >&2 || true
  cat /etc/resolv.conf >&2 || true
  exit 1
fi

echo "[stack-stack] ensuring bash, curl, ca-certificates inside container..."
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq bash curl ca-certificates >/dev/null 2>&1
elif command -v apk >/dev/null 2>&1; then
  apk update >/dev/null 2>&1 || true
  apk add --no-cache bash curl ca-certificates >/dev/null 2>&1
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y -q bash curl ca-certificates >/dev/null 2>&1
elif command -v pacman >/dev/null 2>&1; then
  pacman -Sy --noconfirm bash curl ca-certificates >/dev/null 2>&1
fi
"#
    );

    let _ = writeln!(out, "export APP='{app_escaped}'");
    let _ = writeln!(out, "export APPLICATION='{app_escaped}'");
    let _ = writeln!(out, "export NSAPP='{slug_escaped}'");
    let _ = writeln!(out, "export app='{slug_escaped}'");
    let _ = writeln!(out, "export CTID='{id_escaped}'");
    let _ = writeln!(out, "export var_os='{os_escaped}'");
    let _ = writeln!(out, "export var_version='{ver_escaped}'");
    let _ = writeln!(out, "export DIAGNOSTICS='no'");
    let _ = writeln!(out, "export VERBOSE='yes'");
    let _ = writeln!(out, "export VERB='yes'");
    let _ = writeln!(out, "export STD=''");
    let _ = writeln!(out, "export DISABLEIPV6='no'");
    let _ = writeln!(out, "export SSH_ROOT='no'");
    let _ = writeln!(out, "export COMMUNITY_SCRIPTS_URL='{UPSTREAM_RAW_BASE}'");
    let _ = writeln!(
        out,
        "export COMMUNITY_SCRIPTS_CORE_URL='{UPSTREAM_CORE_URL}'"
    );
    let _ = writeln!(
        out,
        r#"
cat <<'CS_INSTALL_SCRIPT_EOF' >/tmp/cs-app-install.sh
{install_script}
CS_INSTALL_SCRIPT_EOF
chmod +x /tmp/cs-app-install.sh

exec bash -c '
  set -eo pipefail
  FUNCTIONS_FILE_PATH="$(curl -fsSL --connect-timeout 15 --max-time 60 "${{COMMUNITY_SCRIPTS_CORE_URL}}/lxc/install.func")"
  export FUNCTIONS_FILE_PATH
  bash /tmp/cs-app-install.sh </dev/null
'
"#
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ct_script_header_and_classifies_lxc_ready() {
        let ct = r#"#!/usr/bin/env bash
# Source: https://it-tools.tech/ | Github: https://github.com/CorentinTh/it-tools
APP="Alpine-IT-Tools"
var_tags="${var_tags:-alpine;development}"
var_cpu="${var_cpu:-1}"
var_ram="${var_ram:-256}"
var_disk="${var_disk:-1}"
var_os="${var_os:-alpine}"
var_version="${var_version:-3.24}"
var_unprivileged="${var_unprivileged:-1}"
"#;
        let install = r#"#!/usr/bin/env bash
source /dev/stdin <<<"$FUNCTIONS_FILE_PATH"
cat <<'EOF' >/etc/nginx/http.d/default.conf
server {
  listen 80;
}
EOF
"#;
        let entry = parse_script(
            "alpine-it-tools",
            CommunityScriptKind::Ct,
            ct,
            Some(install),
        );
        assert_eq!(entry.name, "Alpine-IT-Tools");
        assert_eq!(entry.os, "alpine");
        assert_eq!(entry.template_id.as_deref(), Some("alpine"));
        assert_eq!(entry.cpu, 1);
        assert_eq!(entry.ram_mb, 256);
        assert_eq!(entry.disk_gb, 1);
        assert!(entry.unprivileged);
        assert_eq!(entry.port, Some(80));
        assert_eq!(entry.compat, ScriptCompatibility::LxcReady);
        assert_eq!(entry.source_url.as_deref(), Some("https://it-tools.tech/"));
    }

    #[test]
    fn flags_unsupported_os_and_vm_scripts() {
        let vm_sh = r#"#!/usr/bin/env bash
APP="Home Assistant OS"
var_os="homeassistant"
"#;
        let vm_entry = parse_script("haos-vm", CommunityScriptKind::Vm, vm_sh, None);
        assert_eq!(vm_entry.compat, ScriptCompatibility::VmOnly);
        assert!(vm_entry.template_id.is_none());

        let addon_sh = r#"#!/usr/bin/env bash
APP="Tailscale LXC Addon"
var_os="debian"
"#;
        let addon_entry =
            parse_script("add-tailscale-lxc", CommunityScriptKind::Ct, addon_sh, None);
        assert_eq!(addon_entry.compat, ScriptCompatibility::ProxmoxHost);
    }

    #[test]
    fn renders_runner_with_clean_env_and_heredoc() {
        let entry = CommunityScriptEntry {
            slug: "alpine-it-tools".to_string(),
            name: "Alpine-IT-Tools".to_string(),
            kind: CommunityScriptKind::Ct,
            categories: vec!["alpine".to_string()],
            os: "alpine".to_string(),
            version: "3.24".to_string(),
            template_id: Some("alpine".to_string()),
            cpu: 1,
            ram_mb: 256,
            disk_gb: 1,
            unprivileged: true,
            nesting: false,
            port: Some(80),
            source_url: None,
            github_url: None,
            description: None,
            has_install_script: true,
            compat: ScriptCompatibility::LxcReady,
            compat_note: None,
        };
        let rendered = render_lxc_runner_script(&entry, "cs-it-tools", "echo installing");
        assert!(rendered.contains("export APP='Alpine-IT-Tools'"));
        assert!(rendered.contains("export DIAGNOSTICS='no'"));
        assert!(rendered.contains("CS_INSTALL_SCRIPT_EOF"));
        assert!(rendered.contains("echo installing"));
    }
}
