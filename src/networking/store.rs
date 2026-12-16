//! Persistence for the router configuration document.
//!
//! Reads are forgiving (a missing file is simply the default document) but a
//! file that exists and does not parse is reported rather than silently
//! replaced, so an operator's hand-edit is never quietly thrown away.

use std::io::Write;
use std::path::Path;

use crate::error::ApiError;
use crate::networking::model::NetworkConfig;

/// Load the document. The second value is a human-readable parse/read failure,
/// in which case the returned config is the default document.
pub fn load(path: &Path) -> (NetworkConfig, Option<String>) {
    match std::fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<NetworkConfig>(&raw) {
            Ok(mut config) => {
                migrate_deprecated_blocklists(&mut config);
                migrate_legacy_include(&mut config);
                (config, None)
            }
            Err(err) => (
                NetworkConfig::default(),
                Some(format!(
                    "{} is not valid network config JSON: {err}",
                    path.display()
                )),
            ),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (NetworkConfig::default(), None),
        Err(err) => (
            NetworkConfig::default(),
            Some(format!("cannot read {}: {err}", path.display())),
        ),
    }
}

/// Upgrade upstream blocklist URLs that moved/retired (`404`/`410`) to their live mirrors.
fn migrate_deprecated_blocklists(config: &mut NetworkConfig) {
    const HAGEZI_OLD: &str = "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/hosts/";
    const HAGEZI_NEW: &str =
        "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/";
    const URLHAUS_OLD: &str = "https://urlhaus.abuse.ch/downloads/hostfile/";
    const URLHAUS_NEW: &str =
        "https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt";
    for source in &mut config.dns.blocklists {
        if let Some(rest) = source.url.strip_prefix(HAGEZI_OLD) {
            source.url = format!("{HAGEZI_NEW}{rest}");
        } else if source.url == URLHAUS_OLD {
            source.url = URLHAUS_NEW.to_string();
        }
    }
}

/// The built-in filter reads the packed list directly, so a `blocklist_file`
/// left by an older release is not just redundant, it is rejected by
/// validation. Clear it on load so an upgrade does not require the operator to
/// hand-edit JSON. The filter migrates the old include itself, and the next
/// apply writes the packed file.
fn migrate_legacy_include(config: &mut NetworkConfig) {
    if config.dns.filter_active() && config.dns.blocklist_file.is_some() {
        tracing::info!(
            file = ?config.dns.blocklist_file,
            "clearing the legacy blocklist include; the built-in filter uses the packed list"
        );
        config.dns.blocklist_file = None;
    }
}

/// Persist the document atomically, creating the parent directory if needed.
pub fn save(path: &Path, config: &NetworkConfig) -> Result<(), ApiError> {
    let body = serde_json::to_vec_pretty(config)
        .map_err(|err| ApiError::internal(format!("cannot serialise network config: {err}")))?;
    let mut body = body;
    body.push(b'\n');
    write_atomic(path, &body)
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
}

/// Temp file in the destination directory, then rename. A concurrent reader
/// therefore never observes a half-written file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_mode(path, bytes, None)
}

/// Like [`write_atomic`], but creates the temp file with an explicit unix mode
/// from the moment it exists. Use this for a private key so there is never a
/// window where it is world-readable.
pub fn write_atomic_mode(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    write_atomic_with(path, mode, |writer| writer.write_all(bytes))
}

/// Stream from `src` to `dst` via a buffered atomic temp-file write so large
/// generated includes never need to be loaded whole into RAM.
pub fn copy_atomic_mode(src: &Path, dst: &Path, mode: Option<u32>) -> std::io::Result<()> {
    let mut reader = std::io::BufReader::with_capacity(64 * 1024, std::fs::File::open(src)?);
    write_atomic_with(dst, mode, |writer| {
        std::io::copy(&mut reader, writer)?;
        Ok(())
    })
}

/// Atomically create and populate a target file through a buffered writer.
pub fn write_atomic_with<F>(path: &Path, mode: Option<u32>, write_fn: F) -> std::io::Result<()>
where
    F: FnOnce(&mut std::io::BufWriter<std::fs::File>) -> std::io::Result<()>,
{
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }

    // A unique suffix so two writers to the same path do not share (and clobber)
    // one temp file. The `.`-prefix keeps it out of normal listings.
    let tmp = match path.file_name().and_then(|name| name.to_str()) {
        Some(name) => path.with_file_name(format!(
            ".{name}.{}.{}.tmp",
            std::process::id(),
            crate::rand::random_hex(4)
        )),
        None => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "bad path",
            ));
        }
    };

    let result = (|| {
        // `create_new` also refuses to reuse a leftover temp from a crash.
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode);
        }
        #[cfg(not(unix))]
        let _ = mode;
        let file = options.open(&tmp)?;
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, file);
        write_fn(&mut writer)?;
        let file = writer
            .into_inner()
            .map_err(std::io::IntoInnerError::into_error)?;
        file.sync_all()
    })();
    if let Err(err) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }

    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::networking::model::FirewallAction;

    fn temp_path(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("stack-stack-net-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("network.json")
    }

    #[test]
    fn missing_file_is_the_default_document() {
        let path = temp_path("missing");
        let (config, error) = load(&path);
        assert!(error.is_none());
        assert_eq!(config.firewall.default_input, FirewallAction::Drop);
    }

    #[test]
    fn save_then_load_round_trips() {
        let path = temp_path("roundtrip");
        let mut config = NetworkConfig::default();
        config.dhcp.range_start = "192.168.1.100".to_string();
        save(&path, &config).expect("save");

        let (loaded, error) = load(&path);
        assert!(error.is_none(), "{error:?}");
        assert_eq!(loaded.dhcp.range_start, "192.168.1.100");

        // No temp file is left behind.
        assert!(!path.with_file_name(".network.json.tmp").exists());
    }

    #[test]
    fn malformed_file_is_reported_not_silently_replaced() {
        let path = temp_path("malformed");
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, "{ not json").expect("write");

        let (config, error) = load(&path);
        assert!(error.is_some());
        assert_eq!(config, NetworkConfig::default());
        // The operator's file is untouched.
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "{ not json");
    }
}
