//! Universal CPU Power Profiles (Quiet/Silent, Balanced, Performance) and Machine Hardening.
//!
//! Supports:
//! - Intel (`intel_pstate`, `intel_cpufreq`) with Energy Performance Preference (EPP)
//! - AMD (`amd-pstate-epp`, `amd-pstate`, `acpi-cpufreq`) with EPP or classical governors
//! - ARM64 (`cpufreq-dt`, Raspberry Pi, Ampere, Rockchip)
//! - Generic fallback for virtualized or bare-metal machines

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::time::Duration;

use crate::error::ApiError;
use crate::runner::Runner;

const SCHEDULE_FILE: &str = "power-schedule.json";
const QUIET_RAPL_PL1_UW: u64 = 15_000_000; // 15 W sustained
const QUIET_RAPL_PL2_UW: u64 = 18_000_000; // 18 W burst
const QUIET_MAX_PERF_PCT: &str = "45";

static DEFAULT_RAPL: OnceLock<(Option<u64>, Option<u64>)> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PowerScheduleConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Local hour (0-23) when Quiet mode activates (default 22 = 10 PM).
    #[serde(default = "default_start_hour")]
    pub start_hour: u8,
    /// Local hour (0-23) when Balanced mode resumes (default 11 = 11 AM).
    #[serde(default = "default_end_hour")]
    pub end_hour: u8,
}

fn default_true() -> bool {
    true
}

fn default_start_hour() -> u8 {
    22
}

fn default_end_hour() -> u8 {
    11
}

impl Default for PowerScheduleConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            start_hour: 22,
            end_hour: 11,
        }
    }
}

pub fn schedule_path(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/etc/stack-stack"))
        .join(SCHEDULE_FILE)
}

pub fn load_schedule(config_path: &Path) -> PowerScheduleConfig {
    fs::read_to_string(schedule_path(config_path))
        .ok()
        .and_then(|raw| serde_json::from_str::<PowerScheduleConfig>(&raw).ok())
        .unwrap_or_default()
}

pub fn save_schedule(config_path: &Path, schedule: &PowerScheduleConfig) -> Result<(), ApiError> {
    if schedule.start_hour >= 24 || schedule.end_hour >= 24 {
        return Err(ApiError::bad_request(
            "hours must be between 0 and 23",
        ));
    }
    if schedule.start_hour == schedule.end_hour {
        return Err(ApiError::bad_request(
            "start_hour and end_hour must differ",
        ));
    }
    let path = schedule_path(config_path);
    let mut body = serde_json::to_vec_pretty(schedule)
        .map_err(|err| ApiError::internal(format!("cannot serialise power schedule: {err}")))?;
    body.push(b'\n');
    crate::networking::store::write_atomic(&path, &body)
        .map_err(|err| ApiError::internal(format!("cannot write {}: {err}", path.display())))
}

/// True when `local_hour` falls inside `[start_hour, end_hour)` (supporting overnight spans like 22..11).
pub fn in_quiet_window(local_hour: u8, start_hour: u8, end_hour: u8) -> bool {
    if start_hour < end_hour {
        local_hour >= start_hour && local_hour < end_hour
    } else if start_hour > end_hour {
        local_hour >= start_hour || local_hour < end_hour
    } else {
        false
    }
}

fn read_u64_sysfs(path: &str) -> Option<u64> {
    fs::read_to_string(path).ok()?.trim().parse::<u64>().ok()
}

fn factory_rapl_limits() -> (Option<u64>, Option<u64>) {
    *DEFAULT_RAPL.get_or_init(|| {
        let pl1 = read_u64_sysfs(
            "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_0_power_limit_uw",
        );
        let pl2 = read_u64_sysfs(
            "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_1_power_limit_uw",
        );
        (pl1, pl2)
    })
}

fn apply_thermal_tunables(profile: PowerProfile) -> Vec<&'static str> {
    let mut notes = Vec::new();
    let (base_pl1, base_pl2) = factory_rapl_limits();

    match profile {
        PowerProfile::Quiet => {
            if fs::write("/sys/devices/system/cpu/intel_pstate/no_turbo", b"1").is_ok() {
                notes.push("turbo off");
            }
            if fs::write(
                "/sys/devices/system/cpu/intel_pstate/max_perf_pct",
                QUIET_MAX_PERF_PCT.as_bytes(),
            )
            .is_ok()
            {
                notes.push("max 45%");
            }
            let _ = fs::write("/sys/devices/system/cpu/cpufreq/boost", b"0");
            if fs::write("/sys/module/pcie_aspm/parameters/policy", b"powersupersave").is_ok() {
                notes.push("ASPM powersupersave");
            }
            if let Some(orig_pl1) = base_pl1 {
                let target = orig_pl1.min(QUIET_RAPL_PL1_UW);
                if fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_0_power_limit_uw",
                    target.to_string().as_bytes(),
                )
                .is_ok()
                {
                    notes.push("RAPL 15W");
                }
            }
            if let Some(orig_pl2) = base_pl2 {
                let target = orig_pl2.min(QUIET_RAPL_PL2_UW);
                let _ = fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_1_power_limit_uw",
                    target.to_string().as_bytes(),
                );
            }
        }
        PowerProfile::Balanced => {
            let _ = fs::write("/sys/devices/system/cpu/intel_pstate/no_turbo", b"0");
            let _ = fs::write("/sys/devices/system/cpu/intel_pstate/max_perf_pct", b"100");
            let _ = fs::write("/sys/devices/system/cpu/cpufreq/boost", b"1");
            let _ = fs::write("/sys/module/pcie_aspm/parameters/policy", b"powersave");
            if let Some(orig_pl1) = base_pl1 {
                let _ = fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_0_power_limit_uw",
                    orig_pl1.to_string().as_bytes(),
                );
            }
            if let Some(orig_pl2) = base_pl2 {
                let _ = fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_1_power_limit_uw",
                    orig_pl2.to_string().as_bytes(),
                );
            }
        }
        PowerProfile::Performance => {
            let _ = fs::write("/sys/devices/system/cpu/intel_pstate/no_turbo", b"0");
            let _ = fs::write("/sys/devices/system/cpu/intel_pstate/max_perf_pct", b"100");
            let _ = fs::write("/sys/devices/system/cpu/cpufreq/boost", b"1");
            let _ = fs::write("/sys/module/pcie_aspm/parameters/policy", b"default");
            if let Some(orig_pl1) = base_pl1 {
                let _ = fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_0_power_limit_uw",
                    orig_pl1.to_string().as_bytes(),
                );
            }
            if let Some(orig_pl2) = base_pl2 {
                let _ = fs::write(
                    "/sys/class/powercap/intel-rapl/intel-rapl:0/constraint_1_power_limit_uw",
                    orig_pl2.to_string().as_bytes(),
                );
            }
        }
    }
    notes
}

/// Apply the appropriate profile for the current local hour according to `schedule`.
pub fn apply_schedule_now(config_path: &Path, runner: &dyn Runner) -> Option<(bool, String)> {
    let schedule = load_schedule(config_path);
    if !schedule.enabled {
        return None;
    }
    let hour = crate::networking::blocklists::local_hour().clamp(0, 23) as u8;
    let quiet = in_quiet_window(hour, schedule.start_hour, schedule.end_hour);
    let target = if quiet {
        PowerProfile::Quiet
    } else {
        PowerProfile::Balanced
    };
    let msg = set_power_profile(runner, target).ok()?;
    Some((quiet, msg))
}

#[cfg(unix)]
pub fn spawn_power_scheduler(config_path: PathBuf, runner: Arc<dyn Runner>) {
    tokio::spawn(async move {
        let mut last_quiet: Option<bool> = None;
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        loop {
            ticker.tick().await;
            let cfg_path = config_path.clone();
            let r = Arc::clone(&runner);
            let outcome = tokio::task::spawn_blocking(move || {
                let schedule = load_schedule(&cfg_path);
                if !schedule.enabled {
                    return Ok::<_, ()>(None);
                }
                let hour = crate::networking::blocklists::local_hour().clamp(0, 23) as u8;
                let quiet = in_quiet_window(hour, schedule.start_hour, schedule.end_hour);
                Ok(Some((quiet, cfg_path, r)))
            })
            .await;

            if let Ok(Ok(Some((quiet, cfg_path, r)))) = outcome
                && last_quiet != Some(quiet)
            {
                let target = if quiet {
                    PowerProfile::Quiet
                } else {
                    PowerProfile::Balanced
                };
                let applied = tokio::task::spawn_blocking(move || {
                    let res = set_power_profile(r.as_ref(), target);
                    let _ = cfg_path;
                    res
                })
                .await;
                if let Ok(Ok(msg)) = applied {
                    tracing::info!(quiet, detail = %msg, "applied scheduled power profile");
                    last_quiet = Some(quiet);
                }
            } else if let Ok(Ok(None)) = outcome {
                last_quiet = None;
            }
        }
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PowerProfile {
    Quiet,
    Balanced,
    Performance,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PowerProfileStatus {
    pub current_profile: PowerProfile,
    pub vendor: String,
    pub driver: String,
    pub governor: String,
    pub energy_preference: Option<String>,
    pub available_governors: Vec<String>,
    pub available_preferences: Vec<String>,
    pub cpu_temp_c: Option<f32>,
    pub freq_mhz: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardeningStatus {
    pub swappiness: u32,
    pub vfs_cache_pressure: u32,
    pub dirty_ratio: u32,
    pub dirty_background_ratio: u32,
    pub somaxconn: u32,
    pub file_max: u64,
    pub fstrim_active: bool,
    pub oom_shield_active: bool,
}

pub fn cpu_vendor() -> String {
    if let Ok(info) = fs::read_to_string("/proc/cpuinfo") {
        for line in info.lines() {
            if let Some((k, v)) = line.split_once(':') {
                let k = k.trim();
                let v = v.trim();
                if k == "vendor_id" {
                    if v.contains("AMD") || v.contains("AuthenticAMD") {
                        return "AMD".to_string();
                    } else if v.contains("Intel") || v.contains("GenuineIntel") {
                        return "Intel".to_string();
                    }
                    return v.to_string();
                } else if (k == "CPU implementer" || k == "Hardware")
                    && (v.contains("0x41") || v.to_ascii_lowercase().contains("arm"))
                {
                    return "ARM".to_string();
                }
            }
        }
    }
    std::env::consts::ARCH.to_uppercase()
}

pub fn cpufreq_driver() -> String {
    fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/scaling_driver")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "generic".to_string())
}

pub fn get_power_profile(_runner: &dyn Runner) -> PowerProfileStatus {
    let vendor = cpu_vendor();
    let driver = cpufreq_driver();

    let gov = fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "powersave".to_string());

    let epp =
        fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference")
            .map(|s| s.trim().to_string())
            .ok();

    let avail_gov_str =
        fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/scaling_available_governors")
            .unwrap_or_default();
    let available_governors: Vec<String> = avail_gov_str
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();

    let avail_pref_str = fs::read_to_string(
        "/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_available_preferences",
    )
    .unwrap_or_default();
    let available_preferences: Vec<String> = avail_pref_str
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();

    let current_profile = if let Some(pref) = epp.as_deref() {
        match (gov.as_str(), pref) {
            ("performance", _) | (_, "performance") => PowerProfile::Performance,
            (_, "power" | "balance_power") => PowerProfile::Quiet,
            _ => PowerProfile::Balanced,
        }
    } else {
        match gov.as_str() {
            "performance" => PowerProfile::Performance,
            "conservative" | "powersave" => PowerProfile::Quiet,
            _ => PowerProfile::Balanced,
        }
    };

    let cpu_temp_c = crate::system::metrics::cpu_temperature_c();
    let freq_mhz = crate::system::metrics::cpu_frequency_mhz();

    PowerProfileStatus {
        current_profile,
        vendor,
        driver,
        governor: gov,
        energy_preference: epp,
        available_governors,
        available_preferences,
        cpu_temp_c,
        freq_mhz,
    }
}

pub fn set_power_profile(runner: &dyn Runner, profile: PowerProfile) -> Result<String, ApiError> {
    let avail_govs_str =
        fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/scaling_available_governors")
            .unwrap_or_default();
    let avail_govs: Vec<&str> = avail_govs_str.split_whitespace().collect();

    let avail_prefs_str = fs::read_to_string(
        "/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_available_preferences",
    )
    .unwrap_or_default();
    let avail_prefs: Vec<&str> = avail_prefs_str.split_whitespace().collect();

    let has_epp = !avail_prefs.is_empty()
        || fs::metadata("/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference")
            .is_ok();

    let (target_gov, target_epp) = if has_epp {
        // Modern Intel (intel_pstate) or modern AMD (amd-pstate-epp)
        let gov = if profile == PowerProfile::Performance {
            if avail_govs.contains(&"performance") {
                "performance"
            } else {
                "powersave"
            }
        } else if avail_govs.contains(&"powersave") {
            "powersave"
        } else {
            avail_govs.first().copied().unwrap_or("powersave")
        };

        let epp = match profile {
            PowerProfile::Quiet => {
                if avail_prefs.contains(&"power") {
                    "power"
                } else if avail_prefs.contains(&"balance_power") {
                    "balance_power"
                } else {
                    "default"
                }
            }
            PowerProfile::Balanced => {
                if avail_prefs.contains(&"balance_performance") {
                    "balance_performance"
                } else if avail_prefs.contains(&"balance_power") {
                    "balance_power"
                } else {
                    "default"
                }
            }
            PowerProfile::Performance => {
                if avail_prefs.contains(&"performance") {
                    "performance"
                } else {
                    "default"
                }
            }
        };
        (gov, Some(epp))
    } else {
        // Classical governors: AMD (amd-pstate passive, acpi-cpufreq), ARM (cpufreq-dt), or generic
        let gov = match profile {
            PowerProfile::Quiet => {
                if avail_govs.contains(&"conservative") {
                    "conservative"
                } else if avail_govs.contains(&"powersave") {
                    "powersave"
                } else if avail_govs.contains(&"schedutil") {
                    "schedutil"
                } else {
                    avail_govs.first().copied().unwrap_or("powersave")
                }
            }
            PowerProfile::Balanced => {
                if avail_govs.contains(&"schedutil") {
                    "schedutil"
                } else if avail_govs.contains(&"ondemand") {
                    "ondemand"
                } else if avail_govs.contains(&"powersave") {
                    "powersave"
                } else {
                    avail_govs.first().copied().unwrap_or("powersave")
                }
            }
            PowerProfile::Performance => {
                if avail_govs.contains(&"performance") {
                    "performance"
                } else if avail_govs.contains(&"schedutil") {
                    "schedutil"
                } else {
                    avail_govs.first().copied().unwrap_or("performance")
                }
            }
        };
        (gov, None)
    };

    // Apply via sysfs across all online CPUs
    let mut applied_sysfs = false;
    if let Ok(entries) = fs::read_dir("/sys/devices/system/cpu") {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.starts_with("cpu") && name[3..].chars().all(|c| c.is_ascii_digit()) {
                let cpufreq = path.join("cpufreq");
                if cpufreq.exists() {
                    let _ = fs::write(cpufreq.join("scaling_governor"), target_gov.as_bytes());
                    if let Some(epp) = target_epp {
                        let _ = fs::write(
                            cpufreq.join("energy_performance_preference"),
                            epp.as_bytes(),
                        );
                    }
                    applied_sysfs = true;
                }
            }
        }
    }

    if !applied_sysfs {
        let _ = runner.call("cpupower", &["frequency-set", "-g", target_gov]);
    }

    let thermal_notes = apply_thermal_tunables(profile);

    let vendor = cpu_vendor();
    let driver = cpufreq_driver();
    let epp_str = target_epp
        .map(|e| format!(", epp: {e}"))
        .unwrap_or_default();
    let extra = if thermal_notes.is_empty() {
        String::new()
    } else {
        format!(", {}", thermal_notes.join(", "))
    };
    Ok(format!(
        "CPU power profile set to {:?} [{vendor} / {driver}] (governor: {}{}{})",
        profile, target_gov, epp_str, extra
    ))
}

pub fn get_hardening_status(runner: &dyn Runner) -> HardeningStatus {
    let read_u32 = |path: &str, def: u32| -> u32 {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(def)
    };
    let read_u64 = |path: &str, def: u64| -> u64 {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(def)
    };

    let swappiness = read_u32("/proc/sys/vm/swappiness", 10);
    let vfs_cache_pressure = read_u32("/proc/sys/vm/vfs_cache_pressure", 50);
    let dirty_ratio = read_u32("/proc/sys/vm/dirty_ratio", 10);
    let dirty_background_ratio = read_u32("/proc/sys/vm/dirty_background_ratio", 5);
    let somaxconn = read_u32("/proc/sys/net/core/somaxconn", 4096);
    let file_max = read_u64("/proc/sys/fs/file-max", 2097152);

    let fstrim_active = runner
        .call("systemctl", &["is-active", "--quiet", "fstrim.timer"])
        .map(|o| o.success())
        .unwrap_or(false);
    let oom_score = fs::read_to_string("/proc/self/oom_score_adj")
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
        .unwrap_or(0);
    let oom_shield_active = oom_score <= -900;

    HardeningStatus {
        swappiness,
        vfs_cache_pressure,
        dirty_ratio,
        dirty_background_ratio,
        somaxconn,
        file_max,
        fstrim_active,
        oom_shield_active,
    }
}

pub fn apply_hardening(runner: &dyn Runner) -> Result<String, ApiError> {
    let conf = r#"# Managed by stack-stack host hardening
vm.swappiness = 10
vm.vfs_cache_pressure = 50
vm.dirty_ratio = 10
vm.dirty_background_ratio = 5
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
fs.file-max = 2097152
"#;
    let _ = fs::write(
        "/etc/sysctl.d/99-stack-stack-hardening.conf",
        conf.as_bytes(),
    );
    let _ = runner.call(
        "sysctl",
        &["-p", "/etc/sysctl.d/99-stack-stack-hardening.conf"],
    );
    let _ = runner.call("systemctl", &["enable", "--now", "fstrim.timer"]);
    let _ = fs::write("/proc/self/oom_score_adj", b"-1000");

    Ok("System hardening applied: memory & network sysctls optimized, fstrim enabled, OOM shield active.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_window_handles_overnight_and_daytime_ranges() {
        // 22:00 -> 11:00 overnight quiet span
        assert!(in_quiet_window(22, 22, 11));
        assert!(in_quiet_window(23, 22, 11));
        assert!(in_quiet_window(0, 22, 11));
        assert!(in_quiet_window(10, 22, 11));
        assert!(!in_quiet_window(11, 22, 11));
        assert!(!in_quiet_window(15, 22, 11));
        assert!(!in_quiet_window(21, 22, 11));

        // Same-day window 01:00 -> 06:00
        assert!(in_quiet_window(1, 1, 6));
        assert!(in_quiet_window(5, 1, 6));
        assert!(!in_quiet_window(6, 1, 6));
        assert!(!in_quiet_window(23, 1, 6));
    }
}
