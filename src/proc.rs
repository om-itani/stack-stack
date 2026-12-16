//! Process execution helper shared by every subsystem that shells out.
//!
//! Two properties matter here and they are the reason this is not just
//! `Command::output()`:
//!
//! * **No pipe deadlock.** stdout and stderr are drained on their own threads,
//!   so a chatty child cannot fill a pipe buffer and wedge forever.
//! * **A wall-clock deadline.** A wedged `docker compose` or `nft` is killed
//!   rather than hanging a request until the process is restarted.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use std::{io, thread};

/// How often the child is polled while waiting for it to exit.
const POLL_INTERVAL: Duration = Duration::from_millis(40);
/// Cap captured stdout/stderr per stream so a noisy child cannot exhaust RAM.
const MAX_CAPTURE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    /// Exit code, or `None` when the child was killed or died on a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    /// stdout then stderr, for error messages. Empty lines are not trimmed so
    /// caller-side formatting stays predictable.
    pub fn combined(&self) -> String {
        match (self.stdout.is_empty(), self.stderr.is_empty()) {
            (true, true) => String::new(),
            (false, true) => self.stdout.clone(),
            (true, false) => self.stderr.clone(),
            (false, false) => format!("{}\n{}", self.stdout.trim_end(), self.stderr),
        }
    }
}

/// Run `program` to completion, killing it past `timeout`.
///
/// Returns `Err` only when the process could not be spawned at all (not found,
/// permission denied); a non-zero exit or a timeout is an `Ok(Output)`.
pub fn run(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
) -> io::Result<Output> {
    run_inner(program, args, cwd, &[], timeout, None)
}

/// Like [`run`], but with extra environment variables set on the child.
///
/// This is how restic receives `RESTIC_PASSWORD` and backend credentials: an
/// environment variable is not visible in `ps` the way an argument is.
pub fn run_env(
    program: &str,
    args: &[String],
    env: &[(String, String)],
    timeout: Duration,
) -> io::Result<Output> {
    run_inner(program, args, None, env, timeout, None)
}

/// Like [`run_env`], but also sets a working directory.
pub fn run_env_cwd(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    env: &[(String, String)],
    timeout: Duration,
) -> io::Result<Output> {
    run_inner(program, args, cwd, env, timeout, None)
}

/// Like [`run`], but writes `input` to the child's stdin before closing it.
///
/// This is how a secret is handed to `chpasswd` without ever appearing in the
/// process argument list.
pub fn run_with_input(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
    input: &[u8],
) -> io::Result<Output> {
    run_inner(program, args, cwd, &[], timeout, Some(input))
}

fn run_inner(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    env: &[(String, String)],
    timeout: Duration,
    input: Option<&[u8]>,
) -> io::Result<Output> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    for (key, value) in env {
        command.env(key, value);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let mut child = command.spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (wait_result, stdout_str, stderr_str, timed_out) = thread::scope(|scope| {
        // Write stdin and drain stdout/stderr concurrently so pipe buffers never deadlock.
        if let Some(bytes) = input
            && let Some(mut pipe) = stdin
        {
            scope.spawn(move || {
                let _ = pipe.write_all(bytes);
            });
        }
        let stdout_reader = scope.spawn(move || drain(stdout));
        let stderr_reader = scope.spawn(move || drain(stderr));

        let deadline = Instant::now() + timeout;
        let mut timed_out = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(Some(status)),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        terminate_child(&mut child);
                        timed_out = true;
                        break Ok(None);
                    }
                    thread::sleep(POLL_INTERVAL);
                }
                Err(err) => {
                    terminate_child(&mut child);
                    break Err(err);
                }
            }
        };

        let stdout_str = stdout_reader.join().unwrap_or_default();
        let stderr_str = stderr_reader.join().unwrap_or_default();
        (status, stdout_str, stderr_str, timed_out)
    });

    let status = wait_result?;
    Ok(Output {
        code: status.and_then(|status| status.code()),
        stdout: stdout_str,
        stderr: stderr_str,
        timed_out,
    })
}

fn terminate_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // Send SIGKILL to the whole process group we started via process_group(0).
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn drain(pipe: Option<impl Read>) -> String {
    let Some(pipe) = pipe else {
        return String::new();
    };
    let mut buffer = Vec::new();
    // A read error here means the child died mid-write; whatever was read so
    // far is still the most useful thing to report. Cap reads to bound memory.
    let _ = pipe
        .take((MAX_CAPTURE_BYTES + 1) as u64)
        .read_to_end(&mut buffer);
    let truncated = buffer.len() > MAX_CAPTURE_BYTES;
    if truncated {
        buffer.truncate(MAX_CAPTURE_BYTES);
    }
    let mut text = String::from_utf8_lossy(&buffer).into_owned();
    if truncated {
        text.push_str("\n...[output truncated at 64 MiB]");
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn echo_command() -> (&'static str, Vec<String>) {
        #[cfg(windows)]
        {
            ("cmd", vec!["/C".to_string(), "echo hi".to_string()])
        }
        #[cfg(not(windows))]
        {
            ("echo", vec!["hi".to_string()])
        }
    }

    #[test]
    fn captures_stdout_and_reports_success() {
        let (program, args) = echo_command();
        let output = run(program, &args, None, Duration::from_secs(10)).expect("spawn");
        assert!(output.success(), "{output:?}");
        assert!(output.stdout.contains("hi"), "{output:?}");
        assert!(!output.timed_out);
    }

    #[test]
    fn missing_program_is_a_spawn_error() {
        let err = run(
            "stack-stack-definitely-not-a-real-binary",
            &[],
            None,
            Duration::from_secs(2),
        );
        assert!(err.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn hangs_are_killed_at_the_deadline() {
        let output = run(
            "sleep",
            &["30".to_string()],
            None,
            Duration::from_millis(300),
        )
        .expect("spawn");
        assert!(output.timed_out, "{output:?}");
        assert!(!output.success());
    }

    #[cfg(unix)]
    #[test]
    fn non_zero_exit_is_reported_not_returned_as_err() {
        let output = run("false", &[], None, Duration::from_secs(5)).expect("spawn");
        assert!(!output.success());
        assert!(!output.timed_out);
        assert_eq!(output.code, Some(1));
    }

    #[test]
    fn combined_prefers_both_streams() {
        let output = Output {
            code: Some(0),
            stdout: "out\n".to_string(),
            stderr: "err\n".to_string(),
            timed_out: false,
        };
        assert_eq!(output.combined(), "out\nerr\n");
    }

    #[cfg(unix)]
    #[test]
    fn input_is_written_to_stdin() {
        let output =
            run_with_input("cat", &[], None, Duration::from_secs(5), b"secret\n").expect("spawn");
        assert!(output.success(), "{output:?}");
        assert_eq!(output.stdout, "secret\n");
    }
}
