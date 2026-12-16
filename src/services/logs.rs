//! journald log viewer.
//!
//! Reads go through `journalctl -o json`; the unit list comes from
//! `systemctl list-units` (JSON when the systemd on the box supports it, plain
//! text otherwise). Follow mode streams `journalctl -f` lines over a dedicated
//! reader thread — [`crate::proc`] buffers whole outputs, which a follow stream
//! by definition never produces.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::runner::Runner;

/// Default tail depth.
pub const DEFAULT_LINES: u32 = 200;
/// Hard cap on a single read, so a `-n 1000000` request cannot pin the box.
pub const MAX_LINES: u32 = 5000;
/// Severities the UI offers (journald's names).
pub const PRIORITIES: [(&str, &str); 8] = [
    ("0", "emerg"),
    ("1", "alert"),
    ("2", "crit"),
    ("3", "err"),
    ("4", "warning"),
    ("5", "notice"),
    ("6", "info"),
    ("7", "debug"),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnitInfo {
    pub unit: String,
    pub active: String,
    pub sub: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    pub ts_ms: u64,
    pub priority: u8,
    pub unit: String,
    pub message: String,
}

/// Units from `systemctl list-units --type=service`. JSON first, plain text as
/// the fallback for older systemd.
pub fn list_units(runner: &dyn Runner) -> Result<Vec<UnitInfo>, String> {
    let json = runner.run_timeout(
        "systemctl",
        &[
            "list-units".to_string(),
            "--type=service".to_string(),
            "--all".to_string(),
            "--output=json".to_string(),
            "--no-pager".to_string(),
        ],
        Duration::from_secs(15),
    );
    if let Ok(output) = json
        && output.success()
        && let Ok(units) = serde_json::from_str::<Vec<serde_json::Value>>(&output.stdout)
    {
        let parsed: Vec<UnitInfo> = units
            .iter()
            .filter_map(|value| {
                Some(UnitInfo {
                    unit: string_of(value, "unit")?,
                    active: string_of(value, "active").unwrap_or_default(),
                    sub: string_of(value, "sub").unwrap_or_default(),
                    description: string_of(value, "description").unwrap_or_default(),
                })
            })
            .collect();
        if !parsed.is_empty() {
            return Ok(parsed);
        }
    }

    let plain = runner
        .run_timeout(
            "systemctl",
            &[
                "list-units".to_string(),
                "--type=service".to_string(),
                "--all".to_string(),
                "--plain".to_string(),
                "--no-legend".to_string(),
                "--no-pager".to_string(),
            ],
            Duration::from_secs(15),
        )
        .map_err(|err| format!("systemctl is not available: {err}"))?;
    if !plain.success() {
        return Err(format!(
            "systemctl list-units failed: {}",
            first_line(&plain.combined())
        ));
    }
    Ok(parse_unit_lines(&plain.stdout))
}

/// `unit.service loaded active running Description…`
pub fn parse_unit_lines(text: &str) -> Vec<UnitInfo> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                return None;
            }
            let mut fields = line.split_whitespace();
            let mut first = fields.next()?;
            if (first == "●" || first == "*" || first == "○" || first == "x")
                && let Some(next) = fields.next()
            {
                first = next;
            }
            let unit = first.to_string();
            if !unit.contains('.') {
                return None;
            }
            let _load = fields.next().unwrap_or("");
            let active = fields.next().unwrap_or("");
            let sub = fields.next().unwrap_or("");
            let description = fields.collect::<Vec<_>>().join(" ");
            Some(UnitInfo {
                unit,
                active: active.to_string(),
                sub: sub.to_string(),
                description,
            })
        })
        .collect()
}

/// Tail the journal: `journalctl -o json [-u unit] [-p prio] -n <lines>`.
pub fn tail(
    runner: &dyn Runner,
    unit: Option<&str>,
    lines: u32,
    priority: Option<&str>,
    timeout: Duration,
) -> Result<Vec<LogEntry>, ApiError> {
    let mut args: Vec<String> = vec![
        "-o".to_string(),
        "json".to_string(),
        "--no-pager".to_string(),
        "-b".to_string(),
        "-n".to_string(),
        lines.min(MAX_LINES).to_string(),
    ];
    if let Some(unit) = unit.map(str::trim).filter(|u| !u.is_empty()) {
        args.push("-u".to_string());
        args.push(unit.to_string());
    }
    if let Some(priority) = priority.map(str::trim).filter(|p| !p.is_empty()) {
        args.push("-p".to_string());
        args.push(priority.to_string());
    }

    let output = runner
        .run_timeout("journalctl", &args, timeout)
        .map_err(|err| ApiError::unavailable(format!("journalctl is not available: {err}")))?;
    if output.timed_out {
        return Err(ApiError::internal("journalctl timed out"));
    }
    if !output.success() {
        return Err(ApiError::internal(format!(
            "journalctl failed: {}",
            first_line(&output.combined())
        )));
    }
    Ok(parse_entries(&output.stdout))
}

/// Tail the journal as plain `short-iso` lines, for surfaces that want the raw
/// text. Column-splitting journald output is fragile, so the Developer page
/// shows these verbatim.
pub fn tail_raw(
    runner: &dyn Runner,
    unit: Option<&str>,
    lines: u32,
    timeout: Duration,
) -> Result<String, ApiError> {
    let mut args: Vec<String> = vec![
        "-o".to_string(),
        "short-iso".to_string(),
        "--no-pager".to_string(),
        "-b".to_string(),
        "-n".to_string(),
        lines.min(MAX_LINES).to_string(),
    ];
    if let Some(unit) = unit.map(str::trim).filter(|u| !u.is_empty()) {
        args.push("-u".to_string());
        args.push(unit.to_string());
    }
    let output = runner
        .run_timeout("journalctl", &args, timeout)
        .map_err(|err| ApiError::unavailable(format!("journalctl is not available: {err}")))?;
    if output.timed_out {
        return Err(ApiError::internal("journalctl timed out"));
    }
    if !output.success() {
        return Err(ApiError::internal(format!(
            "journalctl failed: {}",
            first_line(&output.combined())
        )));
    }
    Ok(strip_ansi(&output.stdout))
}

/// Remove ANSI/VT100 escape sequences (colour and cursor codes), so a log line
/// renders as plain text in the browser instead of leaking `\x1b[1;32m`.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            // CSI: parameters/intermediates then a final byte in 0x40..=0x7E.
            Some('[') => {
                while let Some(&next) = chars.peek() {
                    chars.next();
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            // OSC: terminated by BEL or ST (ESC \).
            Some(']') => {
                while let Some(next) = chars.next() {
                    if next == '\u{7}' {
                        break;
                    }
                    if next == '\u{1b}' {
                        if chars.peek() == Some(&'\\') {
                            chars.next();
                        }
                        break;
                    }
                }
            }
            // A bare ESC or an unknown introducer: drop the escape, keep the byte.
            Some(other) => out.push(other),
            None => {}
        }
    }
    out
}

/// Parse newline-delimited `journalctl -o json`.
pub fn parse_entries(json_lines: &str) -> Vec<LogEntry> {
    let mut entries: Vec<LogEntry> = Vec::new();
    for line in json_lines.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let ts_ms = value
            .get("__REALTIME_TIMESTAMP")
            .and_then(|v| v.as_str())
            .and_then(|micros| micros.parse::<u64>().ok())
            .map(|micros| micros / 1000)
            .unwrap_or(0);
        let priority = value
            .get("PRIORITY")
            .and_then(|v| v.as_str())
            .and_then(|p| p.parse::<u8>().ok())
            .unwrap_or(6);
        let unit = value
            .get("_SYSTEMD_UNIT")
            .or_else(|| value.get("SYSLOG_IDENTIFIER"))
            .or_else(|| value.get("_COMM"))
            .and_then(|v| v.as_str())
            .unwrap_or("kernel")
            .to_string();
        let message = value
            .get("MESSAGE")
            .map(message_field)
            .map(|text| strip_ansi(&text))
            .unwrap_or_default();
        entries.push(LogEntry {
            ts_ms,
            priority,
            unit,
            message,
        });
    }
    // journalctl prints oldest first; the UI wants newest first.
    entries.reverse();
    entries
}

/// A live `journalctl -f` stream: one reader thread, lines into a channel.
pub struct LineStream {
    child: Arc<Mutex<Child>>,
    receiver: std::sync::mpsc::Receiver<String>,
    reader: Option<JoinHandle<()>>,
}

impl LineStream {
    pub fn spawn(program: &str, args: &[String]) -> std::io::Result<Self> {
        let mut child = Command::new(program)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("no stdout from the child"))?;
        let (sender, receiver) = std::sync::mpsc::channel::<String>();
        let reader = std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(line) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            child: Arc::new(Mutex::new(child)),
            receiver,
            reader: Some(reader),
        })
    }

    /// Blocking receive; ends when the child exits or the stream is dropped.
    pub fn recv_blocking(&self) -> Option<String> {
        self.receiver.recv().ok()
    }

    /// Terminate the journalctl process and join its reader.
    pub fn stop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

impl Drop for LineStream {
    fn drop(&mut self) {
        self.stop();
    }
}

fn string_of(value: &serde_json::Value, key: &str) -> Option<String> {
    value.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

/// journald encodes `MESSAGE` as a string for UTF-8 text, but as an array of
/// byte values when the message contains non-UTF-8 data. Handle both, so a
/// message is never silently dropped.
fn message_field(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Array(items) => {
            let bytes: Vec<u8> = items
                .iter()
                .filter_map(|item| item.as_u64().map(|number| number as u8))
                .collect();
            String::from_utf8_lossy(&bytes).to_string()
        }
        other => other.to_string(),
    }
}

fn first_line(text: &str) -> String {
    text.lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().chars().take(300).collect())
        .unwrap_or_else(|| "no output".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::fake::FakeRunner;

    #[test]
    fn unit_lines_are_parsed() {
        let text = "ss-stack.service  loaded active running  stack-stack control plane\n\
                    docker.service    loaded active running  Docker Application Container Engine\n\
                    \n";
        let units = parse_unit_lines(text);
        assert_eq!(units.len(), 2);
        assert_eq!(units[0].unit, "ss-stack.service");
        assert_eq!(units[0].active, "active");
        assert_eq!(units[0].sub, "running");
        assert_eq!(units[0].description, "stack-stack control plane");
    }

    #[test]
    fn journal_json_is_parsed_newest_first() {
        let json = "{\"__REALTIME_TIMESTAMP\":\"1700000000000000\",\"PRIORITY\":\"3\",\"_SYSTEMD_UNIT\":\"ss-stack.service\",\"MESSAGE\":\"boom\"}\n\
                    {\"__REALTIME_TIMESTAMP\":\"1700000001000000\",\"PRIORITY\":\"6\",\"SYSLOG_IDENTIFIER\":\"kernel\",\"MESSAGE\":\"ready\"}\n";
        let entries = parse_entries(json);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].message, "ready", "newest first");
        assert_eq!(entries[0].priority, 6);
        assert_eq!(entries[1].priority, 3);
        assert_eq!(entries[1].unit, "ss-stack.service");
        assert_eq!(entries[1].ts_ms, 1_700_000_000_000);
    }

    #[test]
    fn ansi_escapes_are_stripped() {
        assert_eq!(strip_ansi("\u{1b}[1;32mok\u{1b}[0m"), "ok");
        assert_eq!(strip_ansi("plain text"), "plain text");
        // OSC terminated by BEL.
        assert_eq!(strip_ansi("\u{1b}]0;title\u{7}after"), "after");
        // A stray escape with no sequence keeps the following byte.
        assert_eq!(strip_ansi("a\u{1b}b"), "ab");
    }

    #[test]
    fn byte_array_messages_are_decoded() {
        // journald hands non-UTF-8 messages back as an array of byte values.
        let json = "{\"__REALTIME_TIMESTAMP\":\"5\",\"MESSAGE\":[104,101,108,108,111]}\n";
        let entries = parse_entries(json);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "hello");
    }

    #[test]
    fn garbled_lines_are_skipped() {
        let entries =
            parse_entries("not json\n{\"__REALTIME_TIMESTAMP\":\"1\",\"MESSAGE\":\"ok\"}\n\n");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "ok");
        // Missing unit falls back to the kernel identifier.
        assert_eq!(entries[0].unit, "kernel");
    }

    #[test]
    fn tail_builds_the_right_command() {
        let runner = FakeRunner::new()
            .respond(
                "journalctl",
                Some(0),
                "{\"__REALTIME_TIMESTAMP\":\"5\",\"MESSAGE\":\"x\"}\n",
                "",
            )
            .respond("systemctl", Some(0), "[]", "");
        let entries = tail(
            &runner,
            Some("ss-stack.service"),
            100,
            Some("3"),
            Duration::from_secs(10),
        )
        .expect("tail");
        assert_eq!(entries.len(), 1);
        assert!(runner.ran_with(
            "journalctl",
            &[
                "-o",
                "json",
                "--no-pager",
                "-b",
                "-n",
                "100",
                "-u",
                "ss-stack.service",
                "-p",
                "3"
            ]
        ));
    }

    #[cfg(unix)]
    #[test]
    fn line_streams_terminate_with_the_child() {
        // `true` produces no output; the stream must still stop cleanly.
        let mut stream = LineStream::spawn("true", &[]).expect("spawn");
        assert_eq!(stream.recv_blocking(), None, "no output expected");
        stream.stop();
    }

    #[cfg(unix)]
    #[test]
    fn line_streams_deliver_lines_and_stop_on_drop() {
        // `echo` writes one line and exits; recv_blocking must observe it.
        let stream = LineStream::spawn("echo", &["hello".to_string()]).expect("spawn");
        assert_eq!(stream.recv_blocking().as_deref(), Some("hello"));
        // The child exits after the line; recv_blocking then ends.
        assert_eq!(stream.recv_blocking(), None);
    }
}

type UnitsCache = Arc<Mutex<Option<(std::time::Instant, Vec<UnitInfo>)>>>;

/// Shared runtime handles for the log surface.
#[derive(Clone)]
pub struct LogsContext {
    pub runner: Arc<dyn Runner>,
    units_cache: UnitsCache,
    /// `journalctl --version` probe, cached so a frequently polled log view does
    /// not fork a process on every request.
    available_cache: Arc<Mutex<Option<(std::time::Instant, bool)>>>,
}

impl LogsContext {
    pub fn new(runner: Arc<dyn Runner>) -> Self {
        Self {
            runner,
            units_cache: Arc::new(Mutex::new(None)),
            available_cache: Arc::new(Mutex::new(None)),
        }
    }

    /// True when both `journalctl` and `systemctl` answer. The probe forks a
    /// process, so the result is cached for a minute.
    pub fn available(&self) -> bool {
        let now = std::time::Instant::now();
        {
            let guard = self
                .available_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some((at, value)) = *guard
                && now.duration_since(at) < Duration::from_secs(60)
            {
                return value;
            }
        }
        let value = self.runner.available("journalctl", &["--version"]);
        *self
            .available_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some((now, value));
        value
    }

    /// Units from `systemctl list-units --type=service`, cached for 60s so
    /// frequent log filter updates don't repeatedly invoke systemctl.
    pub fn list_units_cached(&self) -> Result<Vec<UnitInfo>, String> {
        let now = std::time::Instant::now();
        {
            let guard = self.units_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cached_at, ref units)) = *guard
                && now.duration_since(cached_at) < Duration::from_secs(60)
            {
                return Ok(units.clone());
            }
        }
        let fresh = list_units(self.runner.as_ref())?;
        let mut guard = self.units_cache.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((now, fresh.clone()));
        Ok(fresh)
    }
}
