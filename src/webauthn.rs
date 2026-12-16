//! Self-contained WebAuthn (Passkeys), RFC 6238 TOTP, SHA-256 hashing, and QR SVG.
//!
//! Uses only `ring` (already linked by `rustls`) plus pure-Rust Base32, CBOR,
//! and ISO 18004 QR Version 5-L encoders — zero additional Cargo crates.

use std::fmt::Write as _;

use ring::{digest, hmac, signature};

// ---------------------------------------------------------------------------
// Base64url & Base32 helpers
// ---------------------------------------------------------------------------

pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
    }
    out
}

pub fn base64url_decode(input: &str) -> Result<Vec<u8>, String> {
    let clean = input.trim().trim_end_matches('=');
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in clean.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return Err("invalid base64url character".to_string()),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn base32_encode(input: &[u8]) -> String {
    const ALPH: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity((input.len() * 8).div_ceil(5));
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for &b in input {
        buf = (buf << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPH[((buf >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPH[((buf << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

pub fn base32_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for ch in input.trim().trim_end_matches('=').bytes() {
        let val = match ch.to_ascii_uppercase() {
            b'A'..=b'Z' => ch.to_ascii_uppercase() - b'A',
            b'2'..=b'7' => ch - b'2' + 26,
            b' ' | b'-' => continue,
            _ => return Err("invalid base32 character".to_string()),
        };
        buf = (buf << 5) | u32::from(val);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn sha256_hex(data: &[u8]) -> String {
    let sum = digest::digest(&digest::SHA256, data);
    let mut out = String::with_capacity(64);
    for b in sum.as_ref() {
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// RFC 6238 TOTP (6 digits, 30s period, HMAC-SHA1)
// ---------------------------------------------------------------------------

pub fn totp_code(secret: &[u8], counter: u64) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let tag = hmac::sign(&key, &counter.to_be_bytes());
    let mac = tag.as_ref();
    let offset = (mac[mac.len() - 1] & 0x0f) as usize;
    let bin = ((u32::from(mac[offset]) & 0x7f) << 24)
        | (u32::from(mac[offset + 1]) << 16)
        | (u32::from(mac[offset + 2]) << 8)
        | u32::from(mac[offset + 3]);
    let otp = bin % 1_000_000;
    format!("{otp:06}")
}

#[cfg(test)]
pub fn verify_totp(secret_b32: &str, code: &str, now_unix: i64) -> bool {
    verify_totp_step(secret_b32, code, now_unix, None).is_some()
}

/// Verify a TOTP code and return the matched time step. `last_step`, when
/// present, rejects any step at or before the last accepted one so a code
/// cannot be replayed within the ±1-step window.
pub fn verify_totp_step(
    secret_b32: &str,
    code: &str,
    now_unix: i64,
    last_step: Option<u64>,
) -> Option<u64> {
    let trimmed: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if trimmed.len() != 6 || now_unix < 0 {
        return None;
    }
    let Ok(secret) = base32_decode(secret_b32) else {
        return None;
    };
    let step = (now_unix as u64) / 30;
    let mut matched = None;
    // Evaluate every candidate so the loop does not leak which step hit.
    for delta in [-1i64, 0, 1] {
        let candidate_step = step.saturating_add_signed(delta);
        let expected = totp_code(&secret, candidate_step);
        if constant_time_eq(trimmed.as_bytes(), expected.as_bytes()) {
            matched = Some(candidate_step);
        }
    }
    match matched {
        Some(candidate) if last_step.is_none_or(|last| candidate > last) => Some(candidate),
        _ => None,
    }
}

pub fn totp_uri(issuer: &str, username: &str, secret_b32: &str) -> String {
    format!(
        "otpauth://totp/{}:{}?secret={}&issuer={}",
        percent_encode(issuer),
        percent_encode(username),
        secret_b32,
        percent_encode(issuer),
    )
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Minimal Pure-Rust CBOR + WebAuthn Attestation & Assertion Verifier (`ring`)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
#[derive(Debug, Clone)]
enum Cbor {
    Int(i64),
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<Cbor>),
    Map(Vec<(Cbor, Cbor)>),
    Bool(bool),
    Null,
}

impl Cbor {
    fn map_get_str(&self, key: &str) -> Option<&Cbor> {
        let Cbor::Map(entries) = self else {
            return None;
        };
        entries.iter().find_map(|(k, v)| match k {
            Cbor::Text(s) if s == key => Some(v),
            _ => None,
        })
    }

    fn map_get_int(&self, key: i64) -> Option<&Cbor> {
        let Cbor::Map(entries) = self else {
            return None;
        };
        entries.iter().find_map(|(k, v)| match k {
            Cbor::Int(n) if *n == key => Some(v),
            _ => None,
        })
    }

    fn as_int(&self) -> Option<i64> {
        match self {
            Cbor::Int(n) => Some(*n),
            _ => None,
        }
    }

    fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Cbor::Bytes(b) => Some(b),
            _ => None,
        }
    }
}

/// Maximum CBOR nesting depth. Well-formed WebAuthn structures nest only a
/// handful of levels; anything deeper is rejected before recursion can grow
/// the stack and abort the process.
const MAX_CBOR_DEPTH: usize = 32;

fn parse_cbor(data: &[u8]) -> Result<(Cbor, usize), String> {
    parse_cbor_at(data, 0)
}

fn parse_cbor_at(data: &[u8], depth: usize) -> Result<(Cbor, usize), String> {
    if depth > MAX_CBOR_DEPTH {
        return Err("CBOR nesting too deep".to_string());
    }
    if data.is_empty() {
        return Err("unexpected end of CBOR".to_string());
    }
    let initial = data[0];
    let major = initial >> 5;
    let info = initial & 0x1f;
    let (arg, mut off) = match info {
        0..=23 => (u64::from(info), 1usize),
        24 => {
            if data.len() < 2 {
                return Err("truncated CBOR u8".to_string());
            }
            (u64::from(data[1]), 2usize)
        }
        25 => {
            if data.len() < 3 {
                return Err("truncated CBOR u16".to_string());
            }
            (u64::from(u16::from_be_bytes([data[1], data[2]])), 3usize)
        }
        26 => {
            if data.len() < 5 {
                return Err("truncated CBOR u32".to_string());
            }
            (
                u64::from(u32::from_be_bytes([data[1], data[2], data[3], data[4]])),
                5usize,
            )
        }
        _ => return Err("unsupported CBOR length".to_string()),
    };

    match major {
        0 => Ok((
            Cbor::Int(i64::try_from(arg).map_err(|_| "CBOR int overflow".to_string())?),
            off,
        )),
        1 => {
            let n = i128::from(arg);
            Ok((
                Cbor::Int(i64::try_from(-1 - n).map_err(|_| "CBOR nint overflow".to_string())?),
                off,
            ))
        }
        2 => {
            let len = usize::try_from(arg).map_err(|_| "CBOR bytes len".to_string())?;
            let end = off.checked_add(len).ok_or("CBOR overflow")?;
            let slice = data.get(off..end).ok_or("truncated CBOR bytes")?;
            Ok((Cbor::Bytes(slice.to_vec()), end))
        }
        3 => {
            let len = usize::try_from(arg).map_err(|_| "CBOR text len".to_string())?;
            let end = off.checked_add(len).ok_or("CBOR overflow")?;
            let slice = data.get(off..end).ok_or("truncated CBOR text")?;
            let s = std::str::from_utf8(slice)
                .map_err(|_| "invalid UTF-8 in CBOR".to_string())?
                .to_string();
            Ok((Cbor::Text(s), end))
        }
        4 => {
            let count = usize::try_from(arg).map_err(|_| "CBOR array len".to_string())?;
            let mut items = Vec::with_capacity(count.min(256));
            for _ in 0..count {
                let (item, used) = parse_cbor_at(&data[off..], depth + 1)?;
                off += used;
                items.push(item);
            }
            Ok((Cbor::Array(items), off))
        }
        5 => {
            let count = usize::try_from(arg).map_err(|_| "CBOR map len".to_string())?;
            let mut pairs = Vec::with_capacity(count.min(256));
            for _ in 0..count {
                let (k, kused) = parse_cbor_at(&data[off..], depth + 1)?;
                off += kused;
                let (v, vused) = parse_cbor_at(&data[off..], depth + 1)?;
                off += vused;
                pairs.push((k, v));
            }
            Ok((Cbor::Map(pairs), off))
        }
        6 => parse_cbor_at(&data[off..], depth + 1).map(|(inner, used)| (inner, off + used)),
        7 => match info {
            20 => Ok((Cbor::Bool(false), off)),
            21 => Ok((Cbor::Bool(true), off)),
            22 | 23 => Ok((Cbor::Null, off)),
            _ => Ok((Cbor::Null, off)),
        },
        _ => Err("unknown CBOR major type".to_string()),
    }
}

#[derive(Debug, Clone)]
pub struct ParsedPasskeyRegistration {
    pub credential_id_b64: String,
    pub cose_alg: i64,
    pub public_key_b64: String,
    pub sign_count: u32,
}

#[derive(serde::Deserialize)]
struct ClientDataJson {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
}

pub fn verify_passkey_registration(
    client_data_b64: &str,
    attestation_obj_b64: &str,
    expected_challenge_b64: &str,
    expected_rp_id: &str,
    allowed_origins: &[String],
) -> Result<ParsedPasskeyRegistration, String> {
    let client_raw = base64url_decode(client_data_b64)?;
    let cd: ClientDataJson = serde_json::from_slice(&client_raw)
        .map_err(|err| format!("invalid clientDataJSON: {err}"))?;
    if cd.kind != "webauthn.create" {
        return Err("unexpected clientData type".to_string());
    }
    if cd.challenge != expected_challenge_b64 {
        return Err("WebAuthn registration challenge mismatch".to_string());
    }
    if !allowed_origins
        .iter()
        .any(|o| o.eq_ignore_ascii_case(&cd.origin))
    {
        return Err(format!("WebAuthn origin '{}' not allowed", cd.origin));
    }

    let att_raw = base64url_decode(attestation_obj_b64)?;
    let (att_cbor, _) = parse_cbor(&att_raw)?;
    let auth_data = att_cbor
        .map_get_str("authData")
        .and_then(|v| v.as_bytes())
        .ok_or_else(|| "missing authData in attestationObject".to_string())?;

    if auth_data.len() < 55 {
        return Err("authData too short".to_string());
    }
    let rp_hash = digest::digest(&digest::SHA256, expected_rp_id.as_bytes());
    if !constant_time_eq(&auth_data[0..32], rp_hash.as_ref()) {
        return Err("WebAuthn rpIdHash mismatch".to_string());
    }
    let flags = auth_data[32];
    if (flags & 0x01) == 0 || (flags & 0x40) == 0 {
        return Err("authenticator missing UP or AT flag".to_string());
    }
    let sign_count =
        u32::from_be_bytes([auth_data[33], auth_data[34], auth_data[35], auth_data[36]]);
    let cred_len = usize::from(u16::from_be_bytes([auth_data[53], auth_data[54]]));
    if cred_len == 0 || auth_data.len() < 55 + cred_len {
        return Err("truncated WebAuthn credentialId".to_string());
    }
    let cred_id = &auth_data[55..55 + cred_len];
    let (cose, _) = parse_cbor(&auth_data[55 + cred_len..])?;

    let kty = cose.map_get_int(1).and_then(|v| v.as_int()).unwrap_or(0);
    let alg = cose.map_get_int(3).and_then(|v| v.as_int()).unwrap_or(0);

    let public_key_bytes = match (kty, alg) {
        (2, -7) => {
            // EC2 P-256 -> SEC1 uncompressed point `0x04 || x || y`
            let crv = cose.map_get_int(-1).and_then(|v| v.as_int()).unwrap_or(0);
            let x = cose
                .map_get_int(-2)
                .and_then(|v| v.as_bytes())
                .unwrap_or(&[]);
            let y = cose
                .map_get_int(-3)
                .and_then(|v| v.as_bytes())
                .unwrap_or(&[]);
            if crv != 1 || x.len() != 32 || y.len() != 32 {
                return Err("unsupported EC2 curve or key size (expected P-256)".to_string());
            }
            let mut key = Vec::with_capacity(65);
            key.push(0x04);
            key.extend_from_slice(x);
            key.extend_from_slice(y);
            key
        }
        (3, -257) => {
            // RSA RS256 -> ASN.1 DER RSAPublicKey `SEQUENCE { INTEGER n, INTEGER e }`
            let n = cose
                .map_get_int(-1)
                .and_then(|v| v.as_bytes())
                .unwrap_or(&[]);
            let e = cose
                .map_get_int(-2)
                .and_then(|v| v.as_bytes())
                .unwrap_or(&[]);
            if n.is_empty() || e.is_empty() {
                return Err("invalid RSA COSE key".to_string());
            }
            encode_rsa_public_key_der(n, e)
        }
        _ => {
            return Err(format!(
                "unsupported passkey algorithm kty={kty} alg={alg} (supports ES256 and RS256)"
            ));
        }
    };

    Ok(ParsedPasskeyRegistration {
        credential_id_b64: base64url_encode(cred_id),
        cose_alg: alg,
        public_key_b64: base64url_encode(&public_key_bytes),
        sign_count,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn verify_passkey_assertion(
    client_data_b64: &str,
    auth_data_b64: &str,
    sig_b64: &str,
    expected_challenge_b64: &str,
    expected_rp_id: &str,
    allowed_origins: &[String],
    cose_alg: i64,
    public_key_b64: &str,
    stored_sign_count: u32,
) -> Result<u32, String> {
    let client_raw = base64url_decode(client_data_b64)?;
    let cd: ClientDataJson = serde_json::from_slice(&client_raw)
        .map_err(|err| format!("invalid clientDataJSON: {err}"))?;
    if cd.kind != "webauthn.get" {
        return Err("unexpected clientData type".to_string());
    }
    if cd.challenge != expected_challenge_b64 {
        return Err("WebAuthn assertion challenge mismatch".to_string());
    }
    if !allowed_origins
        .iter()
        .any(|o| o.eq_ignore_ascii_case(&cd.origin))
    {
        return Err(format!("WebAuthn origin '{}' not allowed", cd.origin));
    }

    let auth_data = base64url_decode(auth_data_b64)?;
    if auth_data.len() < 37 {
        return Err("authenticatorData too short".to_string());
    }
    let rp_hash = digest::digest(&digest::SHA256, expected_rp_id.as_bytes());
    if !constant_time_eq(&auth_data[0..32], rp_hash.as_ref()) {
        return Err("WebAuthn rpIdHash mismatch".to_string());
    }
    if (auth_data[32] & 0x01) == 0 {
        return Err("user presence check failed".to_string());
    }
    let new_count =
        u32::from_be_bytes([auth_data[33], auth_data[34], auth_data[35], auth_data[36]]);
    if stored_sign_count > 0 && new_count <= stored_sign_count {
        return Err("authenticator sign counter did not advance".to_string());
    }

    let sig_bytes = base64url_decode(sig_b64)?;
    let pub_bytes = base64url_decode(public_key_b64)?;
    let client_hash = digest::digest(&digest::SHA256, &client_raw);

    let mut signed = Vec::with_capacity(auth_data.len() + 32);
    signed.extend_from_slice(&auth_data);
    signed.extend_from_slice(client_hash.as_ref());

    match cose_alg {
        -7 => {
            let key =
                signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, &pub_bytes);
            key.verify(&signed, &sig_bytes)
                .map_err(|_| "passkey ES256 signature verification failed".to_string())?;
        }
        -257 => {
            let key = signature::UnparsedPublicKey::new(
                &signature::RSA_PKCS1_2048_8192_SHA256,
                &pub_bytes,
            );
            key.verify(&signed, &sig_bytes)
                .map_err(|_| "passkey RS256 signature verification failed".to_string())?;
        }
        other => return Err(format!("unsupported passkey alg {other}")),
    }

    Ok(new_count.max(stored_sign_count))
}

fn der_len(buf: &mut Vec<u8>, len: usize) {
    if len < 128 {
        buf.push(len as u8);
    } else if len < 256 {
        buf.push(0x81);
        buf.push(len as u8);
    } else {
        buf.push(0x82);
        buf.push((len >> 8) as u8);
        buf.push((len & 0xff) as u8);
    }
}

fn der_int(buf: &mut Vec<u8>, val: &[u8]) {
    let trimmed = match val.iter().position(|&b| b != 0) {
        Some(idx) => &val[idx..],
        None => &[0],
    };
    let need_pad = (trimmed[0] & 0x80) != 0;
    buf.push(0x02);
    der_len(buf, trimmed.len() + usize::from(need_pad));
    if need_pad {
        buf.push(0x00);
    }
    buf.extend_from_slice(trimmed);
}

fn encode_rsa_public_key_der(n: &[u8], e: &[u8]) -> Vec<u8> {
    let mut inner = Vec::new();
    der_int(&mut inner, n);
    der_int(&mut inner, e);
    let mut out = Vec::with_capacity(inner.len() + 4);
    out.push(0x30);
    der_len(&mut out, inner.len());
    out.extend_from_slice(&inner);
    out
}

// ---------------------------------------------------------------------------
// Offline ISO 18004 QR Code SVG Generator (Version 5-L, Byte Mode, 106B max)
// ---------------------------------------------------------------------------

/// Render an offline scannable QR SVG for up to 106 ASCII bytes (Version 5-L, 37x37).
/// Returns an inline `<svg ...>` string or `None` if input exceeds 106 bytes.
pub fn qr_svg(text: &str) -> Option<String> {
    let data = text.as_bytes();
    if data.is_empty() || data.len() > 106 {
        return None;
    }

    // Build 108 data codewords (Version 5-L = 134 total: 108 data + 26 EC).
    let mut bits = Vec::<u8>::with_capacity(108 * 8);
    let push_bits = |val: u32, count: u8, out: &mut Vec<u8>| {
        for i in (0..count).rev() {
            out.push(((val >> i) & 1) as u8);
        }
    };
    push_bits(0b0100, 4, &mut bits); // Byte mode
    push_bits(data.len() as u32, 8, &mut bits);
    for &b in data {
        push_bits(u32::from(b), 8, &mut bits);
    }
    let rem = (108usize * 8).saturating_sub(bits.len()).min(4);
    push_bits(0, rem as u8, &mut bits);
    while !bits.len().is_multiple_of(8) {
        bits.push(0);
    }

    let mut codewords = Vec::<u8>::with_capacity(134);
    for chunk in bits.as_chunks::<8>().0 {
        let mut byte = 0u8;
        for &bit in chunk {
            byte = (byte << 1) | bit;
        }
        codewords.push(byte);
    }
    let mut pad_toggle = false;
    while codewords.len() < 108 {
        codewords.push(if pad_toggle { 0x11 } else { 0xEC });
        pad_toggle = !pad_toggle;
    }

    let ec = rs_ec_26(&codewords);
    codewords.extend_from_slice(&ec);

    // 37x37 module grid (`None` = empty data slot, `Some(true/false)` = fixed or placed)
    const N: usize = 37;
    let mut grid = [[false; N]; N];
    let mut fixed = [[false; N]; N];

    let set_fixed =
        |r: usize, c: usize, dark: bool, g: &mut [[bool; N]; N], f: &mut [[bool; N]; N]| {
            g[r][c] = dark;
            f[r][c] = true;
        };

    // Finder patterns + white separators
    for &(fr, fc) in &[(0usize, 0usize), (0, N - 7), (N - 7, 0)] {
        for dr in 0..7 {
            for dc in 0..7 {
                let border = dr == 0 || dr == 6 || dc == 0 || dc == 6;
                let inner = (2..=4).contains(&dr) && (2..=4).contains(&dc);
                set_fixed(fr + dr, fc + dc, border || inner, &mut grid, &mut fixed);
            }
        }
    }
    for i in 0..8 {
        set_fixed(7, i, false, &mut grid, &mut fixed);
        set_fixed(i, 7, false, &mut grid, &mut fixed);
        set_fixed(7, N - 8 + i, false, &mut grid, &mut fixed);
        set_fixed(i, N - 8, false, &mut grid, &mut fixed);
        set_fixed(N - 8, i, false, &mut grid, &mut fixed);
        set_fixed(N - 8 + i, 7, false, &mut grid, &mut fixed);
    }

    // Alignment pattern at (30, 30) for Version 5
    for dr in 0..5 {
        for dc in 0..5 {
            let dark = dr == 0 || dr == 4 || dc == 0 || dc == 4 || (dr == 2 && dc == 2);
            set_fixed(28 + dr, 28 + dc, dark, &mut grid, &mut fixed);
        }
    }

    // Timing patterns
    for i in 8..(N - 8) {
        let dark = i % 2 == 0;
        set_fixed(6, i, dark, &mut grid, &mut fixed);
        set_fixed(i, 6, dark, &mut grid, &mut fixed);
    }

    // Dark module + reserve format pattern cells so data skips them
    set_fixed(4 * 5 + 9, 8, true, &mut grid, &mut fixed);
    for i in 0..9 {
        if !fixed[8][i] {
            set_fixed(8, i, false, &mut grid, &mut fixed);
        }
        if !fixed[i][8] {
            set_fixed(i, 8, false, &mut grid, &mut fixed);
        }
    }
    for i in 0..8 {
        set_fixed(8, N - 1 - i, false, &mut grid, &mut fixed);
        set_fixed(N - 1 - i, 8, false, &mut grid, &mut fixed);
    }

    // Zigzag placement + Mask 0 ((r + c) % 2 == 0)
    let mut bit_idx = 0usize;
    let total_bits = codewords.len() * 8;
    let mut col = (N as isize) - 1;
    let mut upward = true;
    while col > 0 {
        if col == 6 {
            col -= 1;
        }
        for step in 0..N {
            let r = if upward { N - 1 - step } else { step };
            for dx in [0isize, -1] {
                let c = (col + dx) as usize;
                if fixed[r][c] {
                    continue;
                }
                let raw_bit = if bit_idx < total_bits {
                    ((codewords[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1) == 1
                } else {
                    false
                };
                bit_idx += 1;
                let mask = (r + c).is_multiple_of(2);
                grid[r][c] = raw_bit ^ mask;
            }
        }
        upward = !upward;
        col -= 2;
    }

    // Write 15-bit format string for ECC-L (01) + Mask 0 (000) => 0x77C4
    const FMT: u16 = 0x77C4;
    let fmt_bit = |idx: usize| -> bool { ((FMT >> (14 - idx)) & 1) == 1 };
    let strip1: [(usize, usize); 15] = [
        (8, 0),
        (8, 1),
        (8, 2),
        (8, 3),
        (8, 4),
        (8, 5),
        (8, 7),
        (8, 8),
        (7, 8),
        (5, 8),
        (4, 8),
        (3, 8),
        (2, 8),
        (1, 8),
        (0, 8),
    ];
    let strip2: [(usize, usize); 15] = [
        (N - 1, 8),
        (N - 2, 8),
        (N - 3, 8),
        (N - 4, 8),
        (N - 5, 8),
        (N - 6, 8),
        (N - 7, 8),
        (8, N - 8),
        (8, N - 7),
        (8, N - 6),
        (8, N - 5),
        (8, N - 4),
        (8, N - 3),
        (8, N - 2),
        (8, N - 1),
    ];
    for i in 0..15 {
        let d = fmt_bit(i);
        grid[strip1[i].0][strip1[i].1] = d;
        grid[strip2[i].0][strip2[i].1] = d;
    }

    let quiet = 4usize;
    let vb = N + quiet * 2;
    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {vb} {vb}\" shape-rendering=\"crispEdges\" class=\"h-44 w-44 rounded bg-white\"><rect width=\"{vb}\" height=\"{vb}\" fill=\"#ffffff\"/><path d=\""
    );
    for (r, row) in grid.iter().enumerate() {
        for (c, &dark) in row.iter().enumerate() {
            if dark {
                let _ = write!(svg, "M{},{}h1v1h-1z", c + quiet, r + quiet);
            }
        }
    }
    svg.push_str("\" fill=\"#000000\"/></svg>");
    Some(svg)
}

fn rs_ec_26(data: &[u8]) -> [u8; 26] {
    // Build GF(256) exp/log tables with primitive polynomial 0x11d.
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x = 1u16;
    for (i, slot) in exp.iter_mut().enumerate().take(255) {
        *slot = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 {
            x ^= 0x11d;
        }
    }
    for i in 255..512 {
        exp[i] = exp[i - 255];
    }

    let gf_mul = |a: u8, b: u8| -> u8 {
        if a == 0 || b == 0 {
            0
        } else {
            exp[(log[a as usize] as usize) + (log[b as usize] as usize)]
        }
    };

    // Generator polynomial of degree 26: prod_{i=0..26} (x - alpha^i).
    let mut gen_poly = vec![1u8];
    for i in 0..26u8 {
        let root = exp[i as usize];
        let mut next = vec![0u8; gen_poly.len() + 1];
        for (idx, &coeff) in gen_poly.iter().enumerate() {
            next[idx] ^= coeff;
            next[idx + 1] ^= gf_mul(coeff, root);
        }
        gen_poly = next;
    }

    let mut rem = [0u8; 26];
    for &byte in data {
        let factor = byte ^ rem[0];
        rem.copy_within(1..26, 0);
        rem[25] = 0;
        for i in 0..26 {
            rem[i] ^= gf_mul(gen_poly[i + 1], factor);
        }
    }
    rem
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_sha1_test_vector_matches_spec() {
        // RFC 6238 Appendix B test seed `12345678901234567890` at t=59 => 94287082 -> 287082
        let secret = b"12345678901234567890";
        assert_eq!(totp_code(secret, 59 / 30), "287082");
        let b32 = base32_encode(secret);
        assert!(verify_totp(&b32, "287082", 59));
        assert!(!verify_totp(&b32, "000000", 59));
    }

    #[test]
    fn base64url_and_base32_round_trip() {
        let bytes = b"stack-stack-passkey-test";
        let b64 = base64url_encode(bytes);
        assert_eq!(base64url_decode(&b64).expect("decode"), bytes);
        let b32 = base32_encode(bytes);
        assert_eq!(base32_decode(&b32).expect("decode32"), bytes);
    }

    #[test]
    fn qr_svg_renders_valid_37x37_svg_within_budget() {
        let uri = "otpauth://totp/stack-stack:admin?secret=JBSWY3DPEHPK3PXP&issuer=stack-stack";
        let svg = qr_svg(uri).expect("qr svg");
        assert!(svg.starts_with("<svg"));
        assert!(svg.contains("viewBox=\"0 0 45 45\""));
        assert!(qr_svg(&"x".repeat(120)).is_none());
    }

    #[test]
    fn es256_webauthn_cose_assertion_verifies_with_ring() {
        use ring::rand::SystemRandom;
        use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};

        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).expect("k");
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng)
            .expect("pair");
        let pub_bytes = pair.public_key().as_ref(); // 0x04 || x(32) || y(32)
        assert_eq!(pub_bytes.len(), 65);
        let pub_b64 = base64url_encode(pub_bytes);

        let challenge = "test_challenge_123";
        let client_json = format!(
            r#"{{"type":"webauthn.get","challenge":"{challenge}","origin":"https://stack.omaritani.dev"}}"#
        );
        let client_b64 = base64url_encode(client_json.as_bytes());
        let rp_id = "stack.omaritani.dev";
        let mut auth_data = Vec::new();
        auth_data.extend_from_slice(digest::digest(&digest::SHA256, rp_id.as_bytes()).as_ref());
        auth_data.push(0x05); // UP | UV
        auth_data.extend_from_slice(&1u32.to_be_bytes());
        let auth_b64 = base64url_encode(&auth_data);

        let mut signed = Vec::new();
        signed.extend_from_slice(&auth_data);
        signed.extend_from_slice(digest::digest(&digest::SHA256, client_json.as_bytes()).as_ref());
        let sig = pair.sign(&rng, &signed).expect("sign");
        let sig_b64 = base64url_encode(sig.as_ref());

        let count = verify_passkey_assertion(
            &client_b64,
            &auth_b64,
            &sig_b64,
            challenge,
            rp_id,
            &["https://stack.omaritani.dev".to_string()],
            -7,
            &pub_b64,
            0,
        )
        .expect("verified");
        assert_eq!(count, 1);
    }
}
