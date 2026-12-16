//! Native Rust WebSocket-to-UDP/TCP game relays.
//!
//! Replaces the Python `satisfactory-relay.py` and `hk_ws_relay.py` daemons with
//! zero-extra-crate async Tokio tasks inside the single `stack-stack` binary,
//! cutting memory footprint to ~1.5–2 MiB per relay process and avoiding Python
//! GC/GIL jitter on game packets.
//!
//! Invoked via:
//! - `stack-stack relay satisfactory`
//! - `stack-stack relay hk`

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::mpsc;

const WS_MAGIC: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME: usize = 65535;
const MAX_HTTP_HEADER: usize = 16384;

const KIND_UDP: u8 = 1;
const KIND_TCP: u8 = 2;
const KIND_CLOSE: u8 = 3;

type TcpConnMap = HashMap<(u8, u8), (u64, mpsc::Sender<Vec<u8>>)>;

pub async fn run_cli(target: Option<&str>) -> Result<(), Box<dyn std::error::Error>> {
    match target {
        Some("satisfactory") => run_satisfactory().await,
        Some("hk") => run_hk().await,
        other => {
            eprintln!("Usage: stack-stack relay <satisfactory|hk>");
            Err(format!("unknown relay mode: {}", other.unwrap_or("<none>")).into())
        }
    }
}

#[derive(Clone, Debug)]
struct SatisfactoryConfig {
    listen_addr: String,
    secret: String,
    stream1_port: u16,
    stream2_port: u16,
    idle_timeout: Duration,
    max_per_ip: usize,
    max_failures: usize,
    fail_window: Duration,
}

impl SatisfactoryConfig {
    fn from_env() -> Self {
        let host = env_str("SAT_LISTEN_HOST", "127.0.0.1");
        let port = env_parse("SAT_LISTEN_PORT", 9000u16);
        Self {
            listen_addr: format!("{host}:{port}"),
            secret: std::env::var("SAT_SECRET").unwrap_or_default(),
            stream1_port: env_parse("SAT_STREAM1_PORT", 7777u16),
            stream2_port: env_parse("SAT_STREAM2_PORT", 8888u16),
            idle_timeout: Duration::from_secs_f64(env_parse("SAT_IDLE_TIMEOUT", 300.0f64).max(1.0)),
            max_per_ip: env_parse("SAT_MAX_PER_IP", 8usize).max(1),
            max_failures: env_parse("SAT_MAX_FAILURES", 10usize),
            fail_window: Duration::from_secs_f64(env_parse("SAT_FAIL_WINDOW", 300.0f64).max(1.0)),
        }
    }

    fn stream_dest(&self, stream: u8) -> Option<(SocketAddr, bool, bool)> {
        match stream {
            1 => Some((
                SocketAddr::from(([127, 0, 0, 1], self.stream1_port)),
                true,
                true,
            )),
            2 => Some((
                SocketAddr::from(([127, 0, 0, 1], self.stream2_port)),
                false,
                true,
            )),
            _ => None,
        }
    }
}

fn env_str(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn env_parse<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<T>().ok())
        .unwrap_or(default)
}

#[derive(Debug)]
struct IpLimiter {
    max_sessions: usize,
    max_failures: usize,
    window: Duration,
    state: Mutex<LimiterState>,
}

#[derive(Debug, Default)]
struct LimiterState {
    sessions: HashMap<String, usize>,
    failures: HashMap<String, Vec<Instant>>,
}

impl IpLimiter {
    fn new(max_sessions: usize, max_failures: usize, window: Duration) -> Self {
        Self {
            max_sessions,
            max_failures,
            window,
            state: Mutex::new(LimiterState::default()),
        }
    }

    fn blocked(&self, ip: &str, now: Instant) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        prune_failures(&mut guard.failures, ip, now, self.window);
        guard
            .failures
            .get(ip)
            .is_some_and(|list| list.len() > self.max_failures)
    }

    fn note_failure(&self, ip: &str, now: Instant) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        prune_failures(&mut guard.failures, ip, now, self.window);
        let entry = guard.failures.entry(ip.to_string()).or_default();
        entry.push(now);
        entry.len() > self.max_failures
    }

    fn try_acquire(&self, ip: &str) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let count = guard.sessions.entry(ip.to_string()).or_insert(0);
        if *count >= self.max_sessions {
            return false;
        }
        *count += 1;
        true
    }

    fn release(&self, ip: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(count) = guard.sessions.get_mut(ip) {
            if *count <= 1 {
                guard.sessions.remove(ip);
            } else {
                *count -= 1;
            }
        }
    }
}

fn prune_failures(
    map: &mut HashMap<String, Vec<Instant>>,
    ip: &str,
    now: Instant,
    window: Duration,
) {
    if let Some(list) = map.get_mut(ip) {
        list.retain(|&t| now.saturating_duration_since(t) < window);
        if list.is_empty() {
            map.remove(ip);
        }
    }
}

struct SessionSlot {
    limiter: Arc<IpLimiter>,
    ip: String,
}

impl Drop for SessionSlot {
    fn drop(&mut self) {
        self.limiter.release(&self.ip);
    }
}

async fn run_satisfactory() -> Result<(), Box<dyn std::error::Error>> {
    let cfg = Arc::new(SatisfactoryConfig::from_env());
    if cfg.secret.is_empty() {
        tracing::warn!("SAT_SECRET is empty — any client reaching this port can join");
    }
    let listener = TcpListener::bind(&cfg.listen_addr).await?;
    let limiter = Arc::new(IpLimiter::new(
        cfg.max_per_ip,
        cfg.max_failures,
        cfg.fail_window,
    ));

    tracing::info!(
        listen = %cfg.listen_addr,
        stream1 = cfg.stream1_port,
        stream2 = cfg.stream2_port,
        "Satisfactory Rust WebSocket relay listening"
    );

    let (shutdown_tx, _) = tokio::sync::watch::channel(false);
    tokio::spawn({
        let tx = shutdown_tx.clone();
        async move {
            wait_shutdown_signal().await;
            let _ = tx.send(true);
        }
    });

    let mut shutdown_rx = shutdown_tx.subscribe();
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, peer)) => {
                        let cfg = cfg.clone();
                        let limiter = limiter.clone();
                        tokio::spawn(async move {
                            handle_satisfactory_conn(stream, peer, cfg, limiter).await;
                        });
                    }
                    Err(err) => {
                        tracing::warn!(%err, "satisfactory accept error");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
    Ok(())
}

async fn handle_satisfactory_conn(
    mut stream: TcpStream,
    peer: SocketAddr,
    cfg: Arc<SatisfactoryConfig>,
    limiter: Arc<IpLimiter>,
) {
    let _ = stream.set_nodelay(true);
    let Ok(req_bytes) =
        tokio::time::timeout(Duration::from_secs(15), read_http_request(&mut stream)).await
    else {
        return;
    };
    let Ok(Some(req_bytes)) = req_bytes else {
        return;
    };

    let Some(req) = parse_http_request(&req_bytes) else {
        return;
    };

    // Only trust `X-Forwarded-For` when the connection comes from a local
    // reverse proxy (cloudflared/tunnel on loopback) or when the operator has
    // explicitly opted in. Any other direct client could otherwise forge the
    // header to evade the per-IP cap and failure ban.
    let trusted_proxy = peer.ip().is_loopback()
        || std::env::var("SAT_TRUST_XFF").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let client_ip = if trusted_proxy {
        req.x_forwarded_for
            .clone()
            .filter(|ip| ip.parse::<std::net::IpAddr>().is_ok())
            .unwrap_or_else(|| peer.ip().to_string())
    } else {
        peer.ip().to_string()
    };

    if limiter.blocked(&client_ip, Instant::now()) {
        tracing::warn!(ip = %client_ip, "too many failed handshakes, dropping");
        return;
    }

    if req.method != "GET" {
        limiter.note_failure(&client_ip, Instant::now());
        return;
    }

    let path = req.target.split('?').next().unwrap_or("/");
    if !cfg.secret.is_empty() {
        let want = format!("/{}", cfg.secret);
        let trimmed = path.trim_end_matches('/');
        if !constant_time_eq(trimmed.as_bytes(), want.as_bytes()) {
            let _ = write_http_status(&mut stream, 403, "forbidden", "").await;
            if limiter.note_failure(&client_ip, Instant::now()) {
                tracing::warn!(ip = %client_ip, "too many failed handshakes, blocking");
            }
            return;
        }
    } else if path != "/" && path != "/data" {
        let _ = write_http_status(&mut stream, 404, "not found", "").await;
        return;
    }

    if !req.is_websocket {
        let _ = write_http_status(&mut stream, 200, "OK", "Satisfactory relay active\n").await;
        return;
    }

    let Some(ws_key) = req.ws_key else {
        return;
    };
    if !limiter.try_acquire(&client_ip) {
        tracing::warn!(ip = %client_ip, "too many concurrent sessions");
        return;
    }
    let _slot = SessionSlot {
        limiter,
        ip: client_ip.clone(),
    };

    if send_ws_accept(&mut stream, &ws_key).await.is_err() {
        return;
    }
    tracing::info!(%peer, ip = %client_ip, "upgraded Satisfactory WS session");

    let (mut reader, mut writer) = stream.into_split();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Vec<u8>>(512);

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = ws_rx.recv().await {
            if writer.write_all(&frame).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    // Dedicated upstream UDP socket per (stream, conn_id) so Satisfactory's
    // Game NetDriver and Server Manager Lightweight Query never overwrite one another.
    let udp_conns: Arc<Mutex<HashMap<u8, Arc<UdpSocket>>>> = Arc::new(Mutex::new(HashMap::new()));
    let udp_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));

    let tcp_conns: Arc<Mutex<TcpConnMap>> = Arc::new(Mutex::new(HashMap::new()));
    let conn_seq = AtomicU64::new(1);
    let mut read_buf = Vec::with_capacity(4096);

    loop {
        let frame_res =
            tokio::time::timeout(cfg.idle_timeout, read_ws_frame(&mut reader, &mut read_buf)).await;
        let Ok(Ok(Some((opcode, payload)))) = frame_res else {
            break;
        };

        match opcode {
            0x08 => {
                let _ = ws_tx.send(build_ws_frame(0x08, &payload)).await;
                break;
            }
            0x09 => {
                if ws_tx.send(build_ws_frame(0x0A, &payload)).await.is_err() {
                    break;
                }
            }
            0x01 | 0x02 => {
                let Some((kind, stream_id, conn_id, body)) = unpack_relay_packet(&payload) else {
                    continue;
                };
                let Some((dest, allow_udp, allow_tcp)) = cfg.stream_dest(stream_id) else {
                    continue;
                };

                if kind == KIND_UDP && allow_udp {
                    if let Some(udp_sock) =
                        get_or_spawn_udp(&udp_conns, &udp_tasks, stream_id, conn_id, &ws_tx).await
                    {
                        let _ = udp_sock.send_to(body, dest).await;
                    }
                } else if kind == KIND_TCP && allow_tcp {
                    let tx =
                        get_or_spawn_tcp(&tcp_conns, &conn_seq, stream_id, conn_id, dest, &ws_tx);
                    if let Some(tx) = tx
                        && tx.send(body.to_vec()).await.is_err()
                    {
                        tcp_conns
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&(stream_id, conn_id));
                    }
                } else if kind == KIND_CLOSE {
                    tcp_conns
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&(stream_id, conn_id));
                }
            }
            _ => {}
        }
    }

    tcp_conns.lock().unwrap_or_else(|p| p.into_inner()).clear();
    udp_conns.lock().unwrap_or_else(|p| p.into_inner()).clear();
    for handle in udp_tasks
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .drain(..)
    {
        handle.abort();
    }
    drop(ws_tx);
    let _ = writer_task.await;
    tracing::info!(%peer, "closed Satisfactory WS session");
}

async fn get_or_spawn_udp(
    udp_conns: &Arc<Mutex<HashMap<u8, Arc<UdpSocket>>>>,
    udp_tasks: &Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    stream_id: u8,
    conn_id: u8,
    ws_tx: &mpsc::Sender<Vec<u8>>,
) -> Option<Arc<UdpSocket>> {
    if let Some(existing) = udp_conns
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&conn_id)
        .cloned()
    {
        return Some(existing);
    }

    let bound = UdpSocket::bind("127.0.0.1:0").await.ok()?;
    let sock = Arc::new(bound);

    let inserted = {
        let mut map = udp_conns.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = map.get(&conn_id) {
            return Some(existing.clone());
        }
        if map.len() >= 32 {
            return None;
        }
        map.insert(conn_id, sock.clone());
        true
    };

    if inserted {
        let sock_reader = sock.clone();
        let ws_tx = ws_tx.clone();
        let handle = tokio::spawn(async move {
            let mut buf = vec![0u8; MAX_FRAME];
            loop {
                match sock_reader.recv(&mut buf).await {
                    Ok(n) if n > 0 => {
                        let frame = build_ws_frame(
                            0x02,
                            &pack_relay_packet(KIND_UDP, stream_id, conn_id, &buf[..n]),
                        );
                        if ws_tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
        });
        udp_tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(handle);
    }

    Some(sock)
}

fn get_or_spawn_tcp(
    tcp_conns: &Arc<Mutex<TcpConnMap>>,
    conn_seq: &AtomicU64,
    stream_id: u8,
    conn_id: u8,
    dest: SocketAddr,
    ws_tx: &mpsc::Sender<Vec<u8>>,
) -> Option<mpsc::Sender<Vec<u8>>> {
    let mut map = tcp_conns.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((_, existing)) = map.get(&(stream_id, conn_id)) {
        return Some(existing.clone());
    }
    let tag = conn_seq.fetch_add(1, Ordering::Relaxed);
    let (up_tx, mut up_rx) = mpsc::channel::<Vec<u8>>(64);
    map.insert((stream_id, conn_id), (tag, up_tx.clone()));
    drop(map);

    let tcp_conns = tcp_conns.clone();
    let ws_tx = ws_tx.clone();
    tokio::spawn(async move {
        let Ok(Ok(sock)) =
            tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(dest)).await
        else {
            remove_owned_tcp(&tcp_conns, stream_id, conn_id, tag);
            let _ = ws_tx
                .send(build_ws_frame(
                    0x02,
                    &pack_relay_packet(KIND_CLOSE, stream_id, conn_id, &[]),
                ))
                .await;
            return;
        };
        let _ = sock.set_nodelay(true);
        let (mut up_reader, mut up_writer) = sock.into_split();

        let mut buf = vec![0u8; 16384];
        loop {
            tokio::select! {
                msg = up_rx.recv() => {
                    match msg {
                        Some(chunk) => {
                            if up_writer.write_all(&chunk).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                res = up_reader.read(&mut buf) => {
                    match res {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let frame = build_ws_frame(
                                0x02,
                                &pack_relay_packet(KIND_TCP, stream_id, conn_id, &buf[..n]),
                            );
                            if ws_tx.send(frame).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }

        let _ = up_writer.shutdown().await;
        let was_owned = remove_owned_tcp(&tcp_conns, stream_id, conn_id, tag);
        if was_owned {
            let _ = ws_tx
                .send(build_ws_frame(
                    0x02,
                    &pack_relay_packet(KIND_CLOSE, stream_id, conn_id, &[]),
                ))
                .await;
        }
    });

    Some(up_tx)
}

fn remove_owned_tcp(
    tcp_conns: &Arc<Mutex<TcpConnMap>>,
    stream_id: u8,
    conn_id: u8,
    expected_tag: u64,
) -> bool {
    let mut map = tcp_conns.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((tag, _)) = map.get(&(stream_id, conn_id))
        && *tag == expected_tag
    {
        map.remove(&(stream_id, conn_id));
        return true;
    }
    false
}

async fn run_hk() -> Result<(), Box<dyn std::error::Error>> {
    let listen_host = env_str("HK_LISTEN_HOST", "0.0.0.0");
    let listen_port = env_parse("HK_LISTEN_PORT", 28889u16);
    let target_host = env_str("HK_TARGET_HOST", "127.0.0.1");
    let target_port = env_parse("HK_TARGET_PORT", 25565u16);

    let listen_addr = format!("{listen_host}:{listen_port}");
    let target_addr = format!("{target_host}:{target_port}");
    let listener = TcpListener::bind(&listen_addr).await?;

    tracing::info!(
        listen = %listen_addr,
        target = %target_addr,
        "HKMP Rust WebSocket-to-UDP relay listening"
    );

    let (shutdown_tx, _) = tokio::sync::watch::channel(false);
    tokio::spawn({
        let tx = shutdown_tx.clone();
        async move {
            wait_shutdown_signal().await;
            let _ = tx.send(true);
        }
    });

    let target_addr = Arc::new(target_addr);
    let mut shutdown_rx = shutdown_tx.subscribe();
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, peer)) => {
                        let target_addr = target_addr.clone();
                        tokio::spawn(async move {
                            handle_hk_conn(stream, peer, &target_addr).await;
                        });
                    }
                    Err(err) => {
                        tracing::warn!(%err, "hk accept error");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
    Ok(())
}

async fn handle_hk_conn(mut stream: TcpStream, peer: SocketAddr, target_addr: &str) {
    let _ = stream.set_nodelay(true);
    let Ok(Ok(Some(req_bytes))) =
        tokio::time::timeout(Duration::from_secs(15), read_http_request(&mut stream)).await
    else {
        return;
    };
    let Some(req) = parse_http_request(&req_bytes) else {
        return;
    };

    if !req.is_websocket {
        let body = format!(
            "HKMP Cloudflare WebSocket Relay is ACTIVE and READY!\nForwarding to HKMP dedicated server at {target_addr}\n"
        );
        let _ = write_http_status(&mut stream, 200, "OK", &body).await;
        return;
    }

    let Some(ws_key) = req.ws_key else {
        return;
    };
    if send_ws_accept(&mut stream, &ws_key).await.is_err() {
        return;
    }
    tracing::info!(%peer, "upgraded HKMP WS session");

    let Ok(udp) = UdpSocket::bind("127.0.0.1:0").await else {
        return;
    };
    if udp.connect(target_addr).await.is_err() {
        return;
    }
    let udp = Arc::new(udp);
    let (mut reader, mut writer) = stream.into_split();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Vec<u8>>(256);

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = ws_rx.recv().await {
            if writer.write_all(&frame).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    let udp_task = tokio::spawn({
        let udp = udp.clone();
        let ws_tx = ws_tx.clone();
        async move {
            let mut buf = vec![0u8; MAX_FRAME];
            loop {
                match udp.recv(&mut buf).await {
                    Ok(n) if n > 0 => {
                        if ws_tx.send(build_ws_frame(0x02, &buf[..n])).await.is_err() {
                            break;
                        }
                    }
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
        }
    });

    let mut read_buf = Vec::with_capacity(4096);
    while let Ok(Some((opcode, payload))) = read_ws_frame(&mut reader, &mut read_buf).await {
        match opcode {
            0x08 => {
                let _ = ws_tx.send(build_ws_frame(0x08, &payload)).await;
                break;
            }
            0x09 => {
                if ws_tx.send(build_ws_frame(0x0A, &payload)).await.is_err() {
                    break;
                }
            }
            0x01 | 0x02 => {
                let _ = udp.send(&payload).await;
            }
            _ => {}
        }
    }

    udp_task.abort();
    drop(ws_tx);
    let _ = writer_task.await;
    tracing::info!(%peer, "closed HKMP WS session");
}

struct HttpUpgradeReq {
    method: String,
    target: String,
    is_websocket: bool,
    ws_key: Option<String>,
    x_forwarded_for: Option<String>,
}

async fn read_http_request<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return Ok(Some(buf));
        }
        if buf.len() >= MAX_HTTP_HEADER {
            return Ok(None);
        }
    }
}

fn parse_http_request(raw: &[u8]) -> Option<HttpUpgradeReq> {
    let text = std::str::from_utf8(raw).ok()?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let target = parts.next()?.to_string();

    let mut is_websocket = false;
    let mut ws_key = None;
    let mut x_forwarded_for = None;

    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            let name = name.trim();
            let val = val.trim();
            if name.eq_ignore_ascii_case("upgrade") && val.eq_ignore_ascii_case("websocket") {
                is_websocket = true;
            } else if name.eq_ignore_ascii_case("sec-websocket-key") && !val.is_empty() {
                ws_key = Some(val.to_string());
            } else if name.eq_ignore_ascii_case("x-forwarded-for") {
                let first = val.split(',').next().unwrap_or("").trim();
                if !first.is_empty() {
                    x_forwarded_for = Some(first.to_string());
                }
            }
        }
    }

    Some(HttpUpgradeReq {
        method,
        target,
        is_websocket,
        ws_key,
        x_forwarded_for,
    })
}

async fn write_http_status<W: AsyncWrite + Unpin>(
    writer: &mut W,
    code: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    writer.write_all(header.as_bytes()).await?;
    writer.flush().await
}

async fn send_ws_accept<W: AsyncWrite + Unpin>(writer: &mut W, key: &str) -> std::io::Result<()> {
    let accept = compute_ws_accept(key);
    let resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

fn pack_relay_packet(kind: u8, stream: u8, conn_id: u8, payload: &[u8]) -> Vec<u8> {
    let len = payload.len().min(u16::MAX as usize) as u16;
    let mut out = Vec::with_capacity(5 + len as usize);
    out.push(kind);
    out.push(stream);
    out.push(conn_id);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&payload[..len as usize]);
    out
}

fn unpack_relay_packet(data: &[u8]) -> Option<(u8, u8, u8, &[u8])> {
    if data.len() < 5 {
        return None;
    }
    let kind = data[0];
    let stream = data[1];
    let conn_id = data[2];
    let len = u16::from_be_bytes([data[3], data[4]]) as usize;
    if data.len() < 5 + len {
        return None;
    }
    Some((kind, stream, conn_id, &data[5..5 + len]))
}

fn build_ws_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let n = payload.len();
    let extra = if n < 126 {
        2
    } else if n <= 0xFFFF {
        4
    } else {
        10
    };
    let mut out = Vec::with_capacity(extra + n);
    out.push(0x80 | (opcode & 0x0F));
    if n < 126 {
        out.push(n as u8);
    } else if n <= 0xFFFF {
        out.push(126);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(n as u64).to_be_bytes());
    }
    out.extend_from_slice(payload);
    out
}

async fn read_ws_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    scratch: &mut Vec<u8>,
) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 2];
    match reader.read_exact(&mut head).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }

    let opcode = head[0] & 0x0F;
    let masked = (head[1] & 0x80) != 0;
    let raw_len = head[1] & 0x7F;
    let length: usize = match raw_len {
        0..=125 => raw_len as usize,
        126 => {
            let mut ext = [0u8; 2];
            if reader.read_exact(&mut ext).await.is_err() {
                return Ok(None);
            }
            u16::from_be_bytes(ext) as usize
        }
        _ => {
            let mut ext = [0u8; 8];
            if reader.read_exact(&mut ext).await.is_err() {
                return Ok(None);
            }
            let len64 = u64::from_be_bytes(ext);
            if len64 > MAX_FRAME as u64 {
                return Ok(None);
            }
            len64 as usize
        }
    };

    if length > MAX_FRAME {
        return Ok(None);
    }

    let mut mask = [0u8; 4];
    if masked && reader.read_exact(&mut mask).await.is_err() {
        return Ok(None);
    }

    scratch.resize(length, 0);
    if length > 0 && reader.read_exact(scratch).await.is_err() {
        return Ok(None);
    }
    if masked {
        for (i, byte) in scratch.iter_mut().enumerate() {
            *byte ^= mask[i & 3];
        }
    }
    Ok(Some((opcode, std::mem::take(scratch))))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// RFC 6455 `Sec-WebSocket-Accept` computation using RFC 3174 SHA-1 and Base64.
fn compute_ws_accept(key: &str) -> String {
    let mut input = Vec::with_capacity(key.len() + WS_MAGIC.len());
    input.extend_from_slice(key.as_bytes());
    input.extend_from_slice(WS_MAGIC);
    let digest = sha1(&input);
    base64_encode(&digest)
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.as_chunks::<64>().0 {
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, word) in [h0, h1, h2, h3, h4].into_iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHA[((triple >> 18) & 0x3F) as usize] as char);
        out.push(ALPHA[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHA[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHA[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

async fn wait_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_accept_matches_rfc6455_example() {
        assert_eq!(
            compute_ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn relay_packet_pack_and_unpack_round_trip() {
        let raw = pack_relay_packet(KIND_TCP, 2, 19, b"hello factory");
        let (kind, stream, conn, body) = unpack_relay_packet(&raw).expect("valid packet");
        assert_eq!(kind, KIND_TCP);
        assert_eq!(stream, 2);
        assert_eq!(conn, 19);
        assert_eq!(body, b"hello factory");
    }

    #[test]
    fn ip_limiter_caps_concurrency_and_bad_handshakes() {
        let limiter = IpLimiter::new(2, 3, Duration::from_secs(60));
        let now = Instant::now();
        assert!(limiter.try_acquire("1.2.3.4"));
        assert!(limiter.try_acquire("1.2.3.4"));
        assert!(!limiter.try_acquire("1.2.3.4"));
        limiter.release("1.2.3.4");
        assert!(limiter.try_acquire("1.2.3.4"));

        for _ in 0..3 {
            assert!(!limiter.note_failure("5.6.7.8", now));
        }
        assert!(limiter.note_failure("5.6.7.8", now));
        assert!(limiter.blocked("5.6.7.8", now));
    }

    #[tokio::test]
    async fn satisfactory_relay_proxies_udp_and_tcp_over_loopback() {
        let udp_srv = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let udp_port = udp_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut buf = [0u8; 256];
            if let Ok((n, peer)) = udp_srv.recv_from(&mut buf).await {
                let mut reply = b"udp:".to_vec();
                reply.extend_from_slice(&buf[..n]);
                let _ = udp_srv.send_to(&reply, peer).await;
            }
        });

        let tcp_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tcp_port = tcp_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = tcp_srv.accept().await {
                let mut buf = [0u8; 256];
                if let Ok(n) = s.read(&mut buf).await {
                    let mut reply = b"tcp:".to_vec();
                    reply.extend_from_slice(&buf[..n]);
                    let _ = s.write_all(&reply).await;
                }
            }
        });

        let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_addr = relay_listener.local_addr().unwrap();
        let cfg = Arc::new(SatisfactoryConfig {
            listen_addr: relay_addr.to_string(),
            secret: "topsecret".to_string(),
            stream1_port: udp_port,
            stream2_port: tcp_port,
            idle_timeout: Duration::from_secs(10),
            max_per_ip: 4,
            max_failures: 5,
            fail_window: Duration::from_secs(60),
        });
        let limiter = Arc::new(IpLimiter::new(4, 5, Duration::from_secs(60)));
        tokio::spawn(async move {
            if let Ok((s, peer)) = relay_listener.accept().await {
                handle_satisfactory_conn(s, peer, cfg, limiter).await;
            }
        });

        let mut client = TcpStream::connect(relay_addr).await.unwrap();
        let upgrade = "GET /topsecret HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
        client.write_all(upgrade.as_bytes()).await.unwrap();
        let mut hdr = vec![0u8; 512];
        let n = client.read(&mut hdr).await.unwrap();
        assert!(
            std::str::from_utf8(&hdr[..n])
                .unwrap()
                .contains("101 Switching Protocols")
        );

        // Send masked client WS binary frames for UDP stream 1 and TCP stream 2.
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        for pkt in [
            pack_relay_packet(KIND_UDP, 1, 0, b"ping"),
            pack_relay_packet(KIND_TCP, 2, 1, b"api"),
        ] {
            let mut frame = vec![0x82, 0x80 | (pkt.len() as u8)];
            frame.extend_from_slice(&mask);
            for (i, b) in pkt.iter().enumerate() {
                frame.push(b ^ mask[i & 3]);
            }
            client.write_all(&frame).await.unwrap();
        }

        let mut scratch = Vec::new();
        let (_, f1) = read_ws_frame(&mut client, &mut scratch)
            .await
            .unwrap()
            .unwrap();
        let (_, f2) = read_ws_frame(&mut client, &mut scratch)
            .await
            .unwrap()
            .unwrap();
        let got1 = unpack_relay_packet(&f1).unwrap().3.to_vec();
        let got2 = unpack_relay_packet(&f2).unwrap().3.to_vec();
        let mut bodies = vec![got1, got2];
        bodies.sort();
        assert_eq!(bodies, vec![b"tcp:api".to_vec(), b"udp:ping".to_vec()]);
    }

    #[tokio::test]
    async fn satisfactory_relay_isolates_multiple_udp_conn_ids() {
        let udp_srv = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let udp_port = udp_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut buf = [0u8; 256];
            for _ in 0..2 {
                if let Ok((n, peer)) = udp_srv.recv_from(&mut buf).await {
                    let _ = udp_srv.send_to(&buf[..n], peer).await;
                }
            }
        });

        let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_addr = relay_listener.local_addr().unwrap();
        let cfg = Arc::new(SatisfactoryConfig {
            listen_addr: relay_addr.to_string(),
            secret: String::new(),
            stream1_port: udp_port,
            stream2_port: 8888,
            idle_timeout: Duration::from_secs(10),
            max_per_ip: 4,
            max_failures: 5,
            fail_window: Duration::from_secs(60),
        });
        let limiter = Arc::new(IpLimiter::new(4, 5, Duration::from_secs(60)));
        tokio::spawn(async move {
            if let Ok((s, peer)) = relay_listener.accept().await {
                handle_satisfactory_conn(s, peer, cfg, limiter).await;
            }
        });

        let mut client = TcpStream::connect(relay_addr).await.unwrap();
        let upgrade = "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
        client.write_all(upgrade.as_bytes()).await.unwrap();
        let mut hdr = vec![0u8; 512];
        let _ = client.read(&mut hdr).await.unwrap();

        let mask = [0xAAu8, 0xBB, 0xCC, 0xDD];
        for (conn_id, msg) in [
            (1u8, b"game-tick".as_slice()),
            (2u8, b"query-poll".as_slice()),
        ] {
            let pkt = pack_relay_packet(KIND_UDP, 1, conn_id, msg);
            let mut frame = vec![0x82, 0x80 | (pkt.len() as u8)];
            frame.extend_from_slice(&mask);
            for (i, b) in pkt.iter().enumerate() {
                frame.push(b ^ mask[i & 3]);
            }
            client.write_all(&frame).await.unwrap();
        }

        let mut scratch = Vec::new();
        let (_, f1) = read_ws_frame(&mut client, &mut scratch)
            .await
            .unwrap()
            .unwrap();
        let (_, f2) = read_ws_frame(&mut client, &mut scratch)
            .await
            .unwrap()
            .unwrap();
        let p1 = unpack_relay_packet(&f1).unwrap();
        let p2 = unpack_relay_packet(&f2).unwrap();
        let mut got = vec![(p1.2, p1.3.to_vec()), (p2.2, p2.3.to_vec())];
        got.sort_by_key(|x| x.0);
        assert_eq!(
            got,
            vec![(1u8, b"game-tick".to_vec()), (2u8, b"query-poll".to_vec())]
        );
    }
}
