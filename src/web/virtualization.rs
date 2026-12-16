//! HTTP + WebSocket surface for virtualization.
//!
//! Reads gather the document, the catalog, the host capability probe and live
//! guest status in a single round trip. Writes validate before persisting, and
//! every action that touches the system runs on the blocking pool under the
//! context lock so two lifecycle calls cannot race the same guest.

use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Extension, Multipart, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};

use tokio::io::AsyncWriteExt;

use crate::containers::model::{ExecClientMessage, ExecServerMessage};
use crate::error::ApiError;
use crate::state::AppState;
use crate::virtualization::host::{self, HostCapabilities};
use crate::virtualization::manager::{self, Report, SnapshotAction, VmControl, VmSnapshotEntry};
use crate::virtualization::model::{
    CtConfig, Problem, SnapshotSchedule, UsbPassthroughDevice, VirtualizationConfig, VmConfig,
};
use crate::virtualization::qemu::{self, VncTarget};
use crate::virtualization::sources::{self, CachedImage, ImportResult};
use crate::virtualization::status::{self, GuestStatus};
use crate::virtualization::{CtPreview, VirtContext, VmPreview, images, store};
use crate::web::auth::AuthUser;

/// Server-side keepalive, matching the telemetry socket.
const HEARTBEAT: Duration = Duration::from_secs(30);

/// How much lifecycle output is echoed back to the browser.
const MAX_OUTPUT: usize = 4000;

/// Everything the virtualization page needs for its first paint.
#[derive(Debug, Clone, Serialize)]
pub struct VirtState {
    pub config: VirtualizationConfig,
    pub problems: Vec<Problem>,
    pub config_error: Option<String>,
    pub catalog: Vec<images::GuestImage>,
    pub host: HostCapabilities,
    pub statuses: Vec<GuestStatus>,
}

#[derive(Serialize)]
struct ValidationError {
    error: String,
    problems: Vec<Problem>,
}

#[derive(Serialize)]
pub struct ActionReport {
    pub ok: bool,
    pub output: String,
    pub warnings: Vec<String>,
    pub disk: Option<String>,
    pub seed: Option<String>,
    pub id: Option<String>,
}

#[derive(Deserialize)]
pub struct SnapshotRequest {
    /// `create`, `apply`, `delete` or `list`.
    pub action: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Deserialize)]
pub struct ResizeRequest {
    pub disk_gb: u32,
}

#[derive(Deserialize)]
pub struct PasswordRequest {
    pub password: String,
}

#[derive(Deserialize)]
pub struct CloneRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Deserialize)]
pub struct UsbAttachRequest {
    pub vendor_id: String,
    pub product_id: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Serialize)]
pub struct HostUsbEntry {
    pub bus: String,
    pub device: String,
    pub vendor_id: String,
    pub product_id: String,
    pub description: String,
    pub attached_to: Vec<String>,
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

pub async fn state(State(state): State<AppState>) -> Result<Json<VirtState>, ApiError> {
    Ok(Json(collect(&state).await?))
}

/// Persist the document, refusing an invalid one before it can be written.
// ---------------------------------------------------------------------------
// Custom image sources and the download cache
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct FetchRequest {
    pub url: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Deserialize)]
pub struct ImportRequest {
    /// Absolute path to an image already on this host.
    pub path: String,
}

#[derive(Serialize)]
pub struct ImageActionResult {
    pub ok: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImportResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

/// Images currently in the cache.
pub async fn image_list(State(state): State<AppState>) -> Result<Json<Vec<CachedImage>>, ApiError> {
    let dir = std::path::PathBuf::from(&state.config.images_dir);
    let images = tokio::task::spawn_blocking(move || sources::list(&dir))
        .await
        .map_err(|err| ApiError::internal(format!("image task failed: {err}")))?;
    Ok(Json(images))
}

/// Download an image from a URL into the cache.
pub async fn image_fetch(
    State(state): State<AppState>,
    Json(request): Json<FetchRequest>,
) -> Result<Json<ImageActionResult>, ApiError> {
    // Reject malformed input synchronously; only the transfer itself is detached.
    sources::validate_url(&request.url)?;
    let resolved = sources::resolve_name(&request.url, request.name.as_deref())?;
    let dir = std::path::PathBuf::from(&state.config.images_dir);
    let runner = state.virt.runner.clone();
    let url = request.url.clone();
    let name = request.name;
    let audit = state.clone();
    let job_id = state
        .jobs
        .spawn_job(format!("Downloading {resolved}"), move |ctx| {
            ctx.step(5, format!("fetching {url}"));
            let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let done_watcher = std::sync::Arc::clone(&done);
            let ctx_watcher = ctx.clone();
            let partial = dir.join(format!(".{resolved}.part"));
            let watcher = std::thread::spawn(move || {
                while !done_watcher.load(std::sync::atomic::Ordering::Relaxed) {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    if let Ok(meta) = std::fs::metadata(&partial) {
                        let bytes = meta.len();
                        if bytes > 0 {
                            let mb = bytes as f64 / (1024.0 * 1024.0);
                            ctx_watcher.log(format!("{mb:.1} MB downloaded"));
                        }
                    }
                }
            });
            let fetch_res = sources::fetch(&dir, runner.as_ref(), &url, name.as_deref());
            done.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = watcher.join();
            let image = fetch_res.map_err(|err| err.to_string())?;
            ctx.log(format!("{} ready", image.name));
            audit.audit("virt.image_fetch", &url, &image.name);
            Ok(format!("{} downloaded", image.name))
        });
    Ok(Json(ImageActionResult {
        ok: true,
        message: "image download queued".to_string(),
        image: None,
        job_id: Some(job_id),
    }))
}

/// Copy an image that is already on this host into the cache.
pub async fn image_import(
    State(state): State<AppState>,
    Json(request): Json<ImportRequest>,
) -> Result<Json<ImageActionResult>, ApiError> {
    // Reject a bad host path synchronously; the copy and image check are detached.
    let resolved = sources::import_name(&request.path)?;
    let dir = std::path::PathBuf::from(&state.config.images_dir);
    let runner = state.virt.runner.clone();
    let path = request.path;
    let audit = state.clone();
    let job_id = state
        .jobs
        .spawn_job(format!("Importing {resolved}"), move |_ctx| {
            let image =
                sources::import(&dir, runner.as_ref(), &path).map_err(|err| err.to_string())?;
            audit.audit("virt.image_import", &path, &image.name);
            Ok(format!("{} imported", image.name))
        });
    Ok(Json(ImageActionResult {
        ok: true,
        message: "image import queued".to_string(),
        image: None,
        job_id: Some(job_id),
    }))
}

/// Upload an image file from the operator's computer into the image cache.
///
/// The existing `image_import` takes a path that already exists **on the host**,
/// which is useless to anyone who just downloaded an ISO to their laptop. This
/// streams the upload to a `.part` file, validates it with `qemu-img info` before
/// accepting it, and only then moves it into place — so a half-uploaded or
/// non-image file never appears in the list.
pub async fn image_upload(
    State(state): State<AppState>,
    mut multipart: Multipart,
) -> Result<Json<ImportResult>, ApiError> {
    let images_dir = std::path::PathBuf::from(&state.config.images_dir);
    tokio::fs::create_dir_all(&images_dir)
        .await
        .map_err(|err| ApiError::internal(format!("cannot create image dir: {err}")))?;

    // One file per request; the UI uploads them one at a time so a failure has
    // a single, nameable cause.
    let field = multipart
        .next_field()
        .await
        .map_err(|err| ApiError::bad_request(format!("malformed upload: {err}")))?
        .ok_or_else(|| ApiError::bad_request("no file was uploaded"))?;

    let raw_name = field
        .file_name()
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad_request("the upload has no file name"))?;
    let name = crate::files::sanitize_filename(&raw_name)?;

    let part = images_dir.join(format!(".{name}.part"));
    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|err| ApiError::internal(format!("cannot create {}: {err}", part.display())))?;

    let mut field = field;
    let mut total: u64 = 0;
    // Cap the streamed bytes at the file manager's ceiling, so a runaway upload
    // cannot fill the images directory. Reading the files config is a small
    // blocking read; do it once, off the async worker.
    let files_config_path = state.files.config_path.clone();
    let max_bytes = tokio::task::spawn_blocking(move || crate::files::load(&files_config_path).0)
        .await
        .map(|config| config.upload_max_bytes)
        .unwrap_or(crate::files::DEFAULT_UPLOAD_MAX_BYTES);
    while let Some(chunk) = field
        .chunk()
        .await
        .map_err(|err| ApiError::bad_request(format!("upload interrupted: {err}")))?
    {
        total += chunk.len() as u64;
        if max_bytes > 0 && total > max_bytes {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(ApiError::bad_request(format!(
                "image upload exceeds the {max_bytes} byte limit"
            )));
        }
        if let Err(err) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(ApiError::internal(format!("cannot write upload: {err}")));
        }
    }
    file.flush()
        .await
        .map_err(|err| ApiError::internal(format!("cannot flush upload: {err}")))?;
    file.sync_all()
        .await
        .map_err(|err| ApiError::internal(format!("cannot flush upload: {err}")))?;
    drop(file);

    let target = images_dir.join(&name);
    let part_for_check = part.clone();
    let target_for_move = target.clone();
    let runner = state.virt.runner.clone();
    let name_for_result = name.clone();

    // Validation and the move happen off the async runtime: `qemu-img info` is a
    // blocking process call and the file can be gigabytes.
    let result = tokio::task::spawn_blocking(move || {
        if let Err(err) = sources::validate_image(runner.as_ref(), &part_for_check) {
            let _ = std::fs::remove_file(&part_for_check);
            return Err(err);
        }
        if target_for_move.exists() {
            let _ = std::fs::remove_file(&part_for_check);
            return Err(ApiError::bad_request(format!(
                "{name_for_result} is already in the image library; rename the file or delete the existing one"
            )));
        }
        std::fs::rename(&part_for_check, &target_for_move).map_err(|err| {
            ApiError::internal(format!("cannot move the upload into place: {err}"))
        })?;
        Ok(sources::result_for(&target_for_move, name_for_result))
    })
    .await
    .map_err(|err| ApiError::internal(format!("upload task failed: {err}")))??;

    state.audit("virt.image_upload", &result.name, &result.path);
    Ok(Json(result))
}

/// Delete one cached image.
pub async fn image_delete(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let dir = std::path::PathBuf::from(&state.config.images_dir);
    let target = name.clone();
    tokio::task::spawn_blocking(move || sources::remove(&dir, &target))
        .await
        .map_err(|err| ApiError::internal(format!("image task failed: {err}")))??;

    state.audit("virt.image_delete", &name, "");
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn update_config(
    State(state): State<AppState>,
    Json(config): Json<VirtualizationConfig>,
) -> Result<Response, ApiError> {
    let problems = config.validate();
    if !problems.is_empty() {
        return Ok(invalid(problems));
    }
    persist(&state, &config).await?;
    Ok(Json(collect(&state).await?).into_response())
}

pub async fn preview_vm(
    State(state): State<AppState>,
    Json(vm): Json<VmConfig>,
) -> Json<VmPreview> {
    let caps = probe_host(&state).await.unwrap_or_default();
    Json(crate::virtualization::preview_vm(
        &state.config,
        &vm,
        caps.kvm,
    ))
}

pub async fn preview_ct(
    State(state): State<AppState>,
    Json(ct): Json<CtConfig>,
) -> Json<CtPreview> {
    Json(crate::virtualization::preview_ct(&state.config, &ct))
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

pub async fn create_vm(
    State(state): State<AppState>,
    Json(vm): Json<VmConfig>,
) -> Result<Response, ApiError> {
    let (doc, _) = load(&state);
    let mut vm = prepare_vm(&doc, vm);
    if doc.vm(&vm.id).is_some() || doc.ct(&vm.id).is_some() {
        let next = next_guest_id(&doc);
        return Err(ApiError::bad_request(format!(
            "id {:?} is already in use; use {:?}",
            vm.id, next
        )));
    }

    // Allocate a VNC port before validation so the candidate is complete.
    if vm.vnc_enabled && vm.vnc_port.is_none() {
        vm.vnc_port = Some(manager::allocate_vnc_port(
            &doc,
            doc.defaults.vnc_port_start,
        ));
    }

    let mut candidate = doc.clone();
    candidate.vms.push(vm.clone());
    let problems = candidate.validate();
    if !problems.is_empty() {
        return Ok(invalid(problems));
    }

    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let caps = probe_host(&state).await?;
    let _guard = state.virt.lock.lock().await;

    let mut to_create = vm.clone();
    let report = tokio::task::spawn_blocking(move || {
        manager::create_vm(&cfg, &mut to_create, &caps, runner.as_ref())
    })
    .await
    .map_err(|err| ApiError::internal(format!("create task failed: {err}")))??;

    // Only persist once the guest really exists on disk.
    persist(&state, &candidate).await?;
    tracing::info!(guest = %vm.id, "vm created");
    let mut body = report_to_body(report);
    body.id = Some(vm.id.clone());
    Ok(Json(body).into_response())
}

pub async fn create_ct(
    State(state): State<AppState>,
    Json(ct): Json<CtConfig>,
) -> Result<Response, ApiError> {
    let (doc, _) = load(&state);
    let ct = prepare_ct(&doc, ct);
    if doc.vm(&ct.id).is_some() || doc.ct(&ct.id).is_some() {
        let next = next_guest_id(&doc);
        return Err(ApiError::bad_request(format!(
            "id {:?} is already in use; use {:?}",
            ct.id, next
        )));
    }

    let mut candidate = doc.clone();
    candidate.cts.push(ct.clone());
    let problems = candidate.validate();
    if !problems.is_empty() {
        return Ok(invalid(problems));
    }

    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let caps = probe_host(&state).await?;
    let _guard = state.virt.lock.lock().await;

    let to_create = ct.clone();
    let report = tokio::task::spawn_blocking(move || {
        manager::create_ct(&cfg, &to_create, &caps, runner.as_ref())
    })
    .await
    .map_err(|err| ApiError::internal(format!("create task failed: {err}")))??;

    persist(&state, &candidate).await?;
    tracing::info!(guest = %ct.id, "container created");
    let mut body = report_to_body(report);
    body.id = Some(ct.id.clone());
    Ok(Json(body).into_response())
}

// ---------------------------------------------------------------------------
// VM lifecycle
// ---------------------------------------------------------------------------

pub async fn vm_start(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let caps = probe_host(&state).await?;
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::start_vm(&cfg, &vm, &caps, runner.as_ref())).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn vm_stop(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    control(&state, &id, VmControl::Stop).await
}

pub async fn vm_shutdown(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    control(&state, &id, VmControl::Shutdown).await
}

pub async fn vm_reboot(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    control(&state, &id, VmControl::Reboot).await
}

pub async fn vm_destroy(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    control(&state, &id, VmControl::Destroy).await
}

async fn control(
    state: &AppState,
    id: &str,
    control: VmControl,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(state);
    let vm = doc.vm(id).cloned().ok_or_else(|| not_found(id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::control_vm(&cfg, &vm, control, runner.as_ref())).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn vm_delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::delete_vm(&cfg, &vm, runner.as_ref())).await?;

    let mut updated = doc.clone();
    updated.vms.retain(|entry| entry.id != id);
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

#[derive(Serialize)]
pub struct VmSnapshotsResponse {
    pub snapshots: Vec<VmSnapshotEntry>,
    pub schedule: SnapshotSchedule,
    pub running: bool,
    pub disk_format: crate::virtualization::model::DiskFormat,
}

pub async fn vm_snapshots_list(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<VmSnapshotsResponse>, ApiError> {
    let (doc, _) = load(&state);
    let vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let running = status::probe_vm(&cfg, &vm).state == "running";
    let schedule = vm.snapshot_schedule.clone();
    let disk_format = vm.disk_format;
    let snapshots =
        tokio::task::spawn_blocking(move || manager::list_vm_snapshots(&cfg, &vm, runner.as_ref()))
            .await
            .map_err(|err| ApiError::internal(format!("snapshot list task failed: {err}")))??;
    Ok(Json(VmSnapshotsResponse {
        snapshots,
        schedule,
        running,
        disk_format,
    }))
}

pub async fn vm_snapshot_schedule(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Path(id): Path<String>,
    Json(schedule): Json<SnapshotSchedule>,
) -> Result<Json<SnapshotSchedule>, ApiError> {
    let (mut doc, _) = load(&state);
    let mut updated_vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let prev_last = updated_vm.snapshot_schedule.last_run_unix;
    updated_vm.snapshot_schedule = schedule;
    if updated_vm.snapshot_schedule.last_run_unix.is_none() {
        updated_vm.snapshot_schedule.last_run_unix = prev_last;
    }
    if let Some(entry) = doc.vms.iter_mut().find(|v| v.id == id) {
        *entry = updated_vm.clone();
    }
    let problems = doc.validate();
    if !problems.is_empty() {
        return Err(ApiError::bad_request(
            problems
                .into_iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("; "),
        ));
    }
    persist(&state, &doc).await?;
    crate::audit::record(
        &state.config.audit_path,
        &caller.username,
        "virt.snapshot_schedule",
        &id,
        &format!(
            "enabled={} cadence={:?} time={} keep={} quiesce={}",
            updated_vm.snapshot_schedule.enabled,
            updated_vm.snapshot_schedule.cadence,
            updated_vm.snapshot_schedule.time,
            updated_vm.snapshot_schedule.keep,
            updated_vm.snapshot_schedule.quiesce_running,
        ),
    );
    Ok(Json(updated_vm.snapshot_schedule))
}

#[cfg(unix)]
fn virt_local_time() -> (u64, u16, u8) {
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&now, &mut tm).is_null() {
            return (now_unix, 0, 0);
        }
        let minute = (tm.tm_hour.clamp(0, 23) as u16) * 60 + (tm.tm_min.clamp(0, 59) as u16);
        let weekday = tm.tm_wday.clamp(0, 6) as u8;
        (now_unix, minute, weekday)
    }
}

#[cfg(not(unix))]
fn virt_local_time() -> (u64, u16, u8) {
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let minute = ((now_unix % 86_400) / 60) as u16;
    let weekday = (((now_unix / 86_400) + 4) % 7) as u8;
    (now_unix, minute, weekday)
}

/// Evaluate scheduled VM snapshots every 60s. Pure no-op if no VM enables a schedule.
pub fn spawn_snapshot_scheduler(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let (doc, _) = load(&state);
            let (now_unix, minute, weekday) = virt_local_time();
            let due_vms: Vec<VmConfig> = doc
                .vms
                .iter()
                .filter(|vm| vm.snapshot_schedule.is_due_at(now_unix, minute, weekday))
                .cloned()
                .collect();
            if due_vms.is_empty() {
                continue;
            }
            for vm in due_vms {
                let cfg = state.config.clone();
                let runner = state.virt.runner.clone();
                let keep = vm.snapshot_schedule.keep;
                let quiesce = vm.snapshot_schedule.quiesce_running;
                let vm_id = vm.id.clone();
                let Ok(caps) = probe_host(&state).await else {
                    continue;
                };
                let _guard = state.virt.lock.lock().await;
                let res = blocking(move || {
                    manager::run_scheduled_snapshot(
                        &cfg,
                        &vm,
                        &caps,
                        keep,
                        quiesce,
                        runner.as_ref(),
                    )
                })
                .await;
                drop(_guard);
                match res {
                    Ok(report) => {
                        let (mut latest_doc, _) = load(&state);
                        if let Some(entry) = latest_doc.vms.iter_mut().find(|v| v.id == vm_id) {
                            entry.snapshot_schedule.last_run_unix = Some(now_unix);
                            let _ = persist(&state, &latest_doc).await;
                        }
                        crate::audit::record(
                            &state.config.audit_path,
                            "scheduler",
                            "virt.snapshot.auto",
                            &vm_id,
                            &report.output,
                        );
                        tracing::info!(vm = %vm_id, detail = %report.output, "scheduled VM snapshot completed");
                    }
                    Err(err) => {
                        tracing::warn!(vm = %vm_id, %err, "scheduled VM snapshot skipped/failed");
                    }
                }
            }
        }
    });
}

pub async fn vm_snapshot(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Path(id): Path<String>,
    Json(request): Json<SnapshotRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let action_name = request.action.clone();
    let snap_label = request.name.clone().unwrap_or_default();
    let action = match request.action.as_str() {
        "create" => SnapshotAction::Create(required_name(&request.name)?),
        "apply" => SnapshotAction::Apply(required_name(&request.name)?),
        "delete" => SnapshotAction::Delete(required_name(&request.name)?),
        "list" => SnapshotAction::List,
        other => {
            return Err(ApiError::bad_request(format!(
                "unknown snapshot action {other:?}"
            )));
        }
    };

    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report =
        blocking(move || manager::snapshot_vm(&cfg, &vm, &action, runner.as_ref())).await?;
    if action_name != "list" {
        crate::audit::record(
            &state.config.audit_path,
            &caller.username,
            &format!("virt.snapshot.{action_name}"),
            &id,
            &snap_label,
        );
    }
    Ok(Json(report_to_body(report)))
}

pub async fn vm_resize(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(request): Json<ResizeRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let mut vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let disk_gb = request.disk_gb;
    let _guard = state.virt.lock.lock().await;

    let report =
        blocking(move || manager::resize_vm(&cfg, &mut vm, disk_gb, runner.as_ref())).await?;

    let mut updated = doc.clone();
    if let Some(entry) = updated.vms.iter_mut().find(|entry| entry.id == id) {
        entry.disk_gb = disk_gb;
    }
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn vm_clone(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(request): Json<CloneRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let source = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let target_id = request
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| next_guest_id(&doc));
    let target_name = request.name.clone();
    let cfg = state.config.clone();
    let doc_clone = doc.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;

    let (cloned_vm, report) = tokio::task::spawn_blocking(move || {
        manager::clone_vm(
            &cfg,
            &doc_clone,
            &source,
            &target_id,
            target_name.as_deref(),
            runner.as_ref(),
        )
    })
    .await
    .map_err(|err| ApiError::internal(format!("vm clone task failed: {err}")))??;

    let new_id = cloned_vm.id.clone();
    let mut updated = doc.clone();
    updated.vms.push(cloned_vm);
    persist(&state, &updated).await?;
    let mut body = report_to_body(report);
    body.id = Some(new_id);
    Ok(Json(body))
}

pub async fn host_usb(State(state): State<AppState>) -> Result<Json<Vec<HostUsbEntry>>, ApiError> {
    let (doc, _) = load(&state);
    let runner = state.virt.runner.clone();
    let raw_devices = tokio::task::spawn_blocking(move || host::probe_usb_devices(runner.as_ref()))
        .await
        .map_err(|err| ApiError::internal(format!("usb probe failed: {err}")))?;

    let entries = raw_devices
        .into_iter()
        .map(|d| {
            let attached_to = doc
                .vms
                .iter()
                .filter(|vm| {
                    vm.usb_devices.iter().any(|u| {
                        u.vendor_id.eq_ignore_ascii_case(&d.vendor_id)
                            && u.product_id.eq_ignore_ascii_case(&d.product_id)
                    })
                })
                .map(|vm| vm.id.clone())
                .collect();
            HostUsbEntry {
                bus: d.bus,
                device: d.device,
                vendor_id: d.vendor_id,
                product_id: d.product_id,
                description: d.description,
                attached_to,
            }
        })
        .collect();
    Ok(Json(entries))
}

pub async fn vm_usb_attach(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(request): Json<UsbAttachRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let mut vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let dev = UsbPassthroughDevice {
        vendor_id: request.vendor_id.trim().to_ascii_lowercase(),
        product_id: request.product_id.trim().to_ascii_lowercase(),
        description: request.description.unwrap_or_default().trim().to_string(),
    };
    let _guard = state.virt.lock.lock().await;
    let (vm_after, report) = tokio::task::spawn_blocking(move || {
        let rep = manager::attach_vm_usb(&cfg, &mut vm, dev)?;
        Ok::<_, ApiError>((vm, rep))
    })
    .await
    .map_err(|err| ApiError::internal(format!("usb attach task failed: {err}")))??;

    let mut updated = doc.clone();
    if let Some(entry) = updated.vms.iter_mut().find(|entry| entry.id == id) {
        entry.usb_devices = vm_after.usb_devices;
    }
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn vm_usb_detach(
    State(state): State<AppState>,
    Path((id, vp)): Path<(String, String)>,
) -> Result<Json<ActionReport>, ApiError> {
    let (vid, pid) = vp
        .split_once(':')
        .or_else(|| vp.split_once('-'))
        .ok_or_else(|| ApiError::bad_request("expected vendor:product hex pair"))?;
    let vid = vid.trim().to_ascii_lowercase();
    let pid = pid.trim().to_ascii_lowercase();

    let (doc, _) = load(&state);
    let mut vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let _guard = state.virt.lock.lock().await;
    let (vm_after, report) = tokio::task::spawn_blocking(move || {
        let rep = manager::detach_vm_usb(&cfg, &mut vm, &vid, &pid)?;
        Ok::<_, ApiError>((vm, rep))
    })
    .await
    .map_err(|err| ApiError::internal(format!("usb detach task failed: {err}")))??;

    let mut updated = doc.clone();
    if let Some(entry) = updated.vms.iter_mut().find(|entry| entry.id == id) {
        entry.usb_devices = vm_after.usb_devices;
    }
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn vm_screenshot(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let (doc, _) = load(&state);
    let vm = doc.vm(&id).cloned().ok_or_else(|| not_found(&id))?;
    if status::probe_vm(&state.config, &vm).state != "running" {
        return Err(ApiError::bad_request(format!("{id} is not running")));
    }
    let qmp_path = store::qmp_path(&state.config, &id);
    let ppm_path = store::guest_dir(&state.config, &id).join("screen.ppm");
    let _guard = state.virt.lock.lock().await;
    let bmp = tokio::task::spawn_blocking(move || {
        crate::virtualization::qmp::screendump(&qmp_path, &ppm_path).map_err(ApiError::internal)?;
        let bytes = std::fs::read(&ppm_path)
            .map_err(|err| ApiError::internal(format!("cannot read screendump: {err}")))?;
        let _ = std::fs::remove_file(&ppm_path);
        ppm_p6_to_bmp(&bytes).ok_or_else(|| ApiError::internal("unsupported screendump format"))
    })
    .await
    .map_err(|err| ApiError::internal(format!("screenshot failed: {err}")))??;

    Ok(([(axum::http::header::CONTENT_TYPE, "image/bmp")], bmp).into_response())
}

// ---------------------------------------------------------------------------
// Container lifecycle
// ---------------------------------------------------------------------------

pub async fn ct_start(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let ct = doc.ct(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::start_ct(&cfg, &ct, runner.as_ref())).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn ct_stop(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    stop_ct(&state, &id, false).await
}

pub async fn ct_kill(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    stop_ct(&state, &id, true).await
}

async fn stop_ct(state: &AppState, id: &str, kill: bool) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(state);
    let ct = doc.ct(id).cloned().ok_or_else(|| not_found(id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::stop_ct(&cfg, &ct, kill, runner.as_ref())).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn ct_delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let ct = doc.ct(&id).cloned().ok_or_else(|| not_found(&id))?;
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || manager::delete_ct(&cfg, &ct, runner.as_ref())).await?;

    let mut updated = doc.clone();
    updated.cts.retain(|entry| entry.id != id);
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn ct_password(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(request): Json<PasswordRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let mut ct = doc.ct(&id).cloned().ok_or_else(|| not_found(&id))?;
    let new_password = request.password;
    ct.password = new_password.clone();
    let cfg = state.config.clone();
    let runner = state.virt.runner.clone();
    let ct_for_task = ct.clone();
    let _guard = state.virt.lock.lock().await;
    let report = blocking(move || {
        let mut warnings = Vec::new();
        let outcome = manager::set_ct_password(&cfg, &ct_for_task, runner.as_ref(), &mut warnings)?;
        Ok::<Report, ApiError>(Report {
            warnings,
            ..outcome
        })
    })
    .await?;

    let mut updated = doc.clone();
    if let Some(entry) = updated.cts.iter_mut().find(|entry| entry.id == id) {
        entry.password = new_password;
    }
    persist(&state, &updated).await?;
    Ok(Json(report_to_body(report)))
}

pub async fn ct_clone(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(request): Json<CloneRequest>,
) -> Result<Json<ActionReport>, ApiError> {
    let (doc, _) = load(&state);
    let source = doc.ct(&id).cloned().ok_or_else(|| not_found(&id))?;
    let target_id = request
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| next_guest_id(&doc));
    let target_name = request.name.clone();
    let cfg = state.config.clone();
    let doc_clone = doc.clone();
    let runner = state.virt.runner.clone();
    let _guard = state.virt.lock.lock().await;

    let (cloned_ct, report) = tokio::task::spawn_blocking(move || {
        manager::clone_ct(
            &cfg,
            &doc_clone,
            &source,
            &target_id,
            target_name.as_deref(),
            runner.as_ref(),
        )
    })
    .await
    .map_err(|err| ApiError::internal(format!("ct clone task failed: {err}")))??;

    let new_id = cloned_ct.id.clone();
    let mut updated = doc.clone();
    updated.cts.push(cloned_ct);
    persist(&state, &updated).await?;
    let mut body = report_to_body(report);
    body.id = Some(new_id);
    Ok(Json(body))
}

// ---------------------------------------------------------------------------
// Console sockets
// ---------------------------------------------------------------------------

/// VM graphical screen console: bidirectional binary RFB bridge to QEMU VNC.
pub async fn vm_vnc_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let (doc, _) = load(&state);
    let Some(vm) = doc.vm(&id) else {
        return ApiError::not_found(format!("no VM called {id}")).into_response();
    };
    if !vm.vnc_enabled {
        return ApiError::bad_request(format!("{id} has VNC graphics disabled")).into_response();
    }
    if status::probe_vm(&state.config, vm).state != "running" {
        return ApiError::bad_request(format!("{id} is not running")).into_response();
    }
    let target = qemu::resolved_vnc_target(&state.config, vm);
    ws.on_upgrade(move |socket| vnc_session(socket, target))
}

/// VM serial console: a raw byte bridge to QEMU's serial unix socket.
pub async fn vm_console_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let (doc, _) = load(&state);
    let Some(vm) = doc.vm(&id) else {
        return ApiError::not_found(format!("no VM called {id}")).into_response();
    };
    if !vm.serial_console {
        return ApiError::bad_request(format!("{id} has no serial console enabled"))
            .into_response();
    }
    if status::probe_vm(&state.config, vm).state != "running" {
        return ApiError::bad_request(format!("{id} is not running")).into_response();
    }
    let path = store::serial_path(&state.config, &id);
    ws.on_upgrade(move |socket| serial_session(socket, path))
}

/// Container console: an interactive shell via `lxc-attach`.
pub async fn ct_console_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let (doc, _) = load(&state);
    let Some(ct) = doc.ct(&id) else {
        return ApiError::not_found(format!("no container called {id}")).into_response();
    };
    if status::probe_ct(&state.config, ct, state.virt.runner.as_ref()).state != "running" {
        return ApiError::bad_request(format!("{id} is not running")).into_response();
    }
    let args = crate::virtualization::lxc::attach_argv(&state.config, &id, &["/bin/sh"]);
    ws.on_upgrade(move |socket| attach_session(socket, args))
}

#[cfg(unix)]
async fn serial_session(socket: WebSocket, path: std::path::PathBuf) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let stream = match tokio::net::UnixStream::connect(&path).await {
        Ok(stream) => stream,
        Err(err) => {
            fail_socket(
                socket,
                &format!(
                    "cannot reach the serial console at {}: {err}",
                    path.display()
                ),
            )
            .await;
            return;
        }
    };
    let (mut unix_read, mut unix_write) = stream.into_split();
    let (mut sink, mut source) = socket.split();

    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await;
    let mut buffer = vec![0u8; 4096];

    loop {
        tokio::select! {
            read = unix_read.read(&mut buffer) => match read {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let chunk = String::from_utf8_lossy(&buffer[..count]).into_owned();
                    if send_frame(&mut sink, &ExecServerMessage::Data { data: chunk }).await.is_err() {
                        break;
                    }
                }
            },
            incoming = source.next() => match incoming {
                None | Some(Err(_)) => break,
                Some(Ok(Message::Text(text))) => {
                    if let Some(bytes) = decode_client(text.as_str())
                        && unix_write.write_all(&bytes).await.is_err()
                    {
                        break;
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if unix_write.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    if sink.send(Message::Pong(payload)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(_)) => {}
            },
            _ = heartbeat.tick() => {
                if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }

    let _ = sink.close().await;
}

#[cfg(not(unix))]
async fn serial_session(socket: WebSocket, _path: std::path::PathBuf) {
    fail_socket(socket, "serial consoles require a unix host").await;
}

async fn vnc_session(socket: WebSocket, target: VncTarget) {
    match target {
        #[cfg(unix)]
        VncTarget::Unix(path) => match tokio::net::UnixStream::connect(&path).await {
            Ok(stream) => bridge_raw_vnc(socket, stream).await,
            Err(err) => {
                fail_socket(
                    socket,
                    &format!("cannot reach VNC socket {}: {err}", path.display()),
                )
                .await;
            }
        },
        #[cfg(not(unix))]
        VncTarget::Unix(_) => {
            fail_socket(socket, "UNIX socket VNC consoles require a unix host").await;
        }
        VncTarget::Tcp(host, port) => {
            match tokio::net::TcpStream::connect((host.as_str(), port)).await {
                Ok(stream) => {
                    let _ = stream.set_nodelay(true);
                    bridge_raw_vnc(socket, stream).await;
                }
                Err(err) => {
                    fail_socket(socket, &format!("cannot reach VNC {host}:{port}: {err}")).await;
                }
            }
        }
    }
}

async fn bridge_raw_vnc<S>(socket: WebSocket, stream: S)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let (mut vnc_read, mut vnc_write) = tokio::io::split(stream);
    let (mut sink, mut source) = socket.split();

    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await;
    let mut buffer = vec![0u8; 65536];

    loop {
        tokio::select! {
            read = vnc_read.read(&mut buffer) => match read {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if sink
                        .send(Message::Binary(Bytes::copy_from_slice(&buffer[..count])))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            },
            incoming = source.next() => match incoming {
                None | Some(Err(_)) => break,
                Some(Ok(Message::Binary(bytes))) => {
                    if vnc_write.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    if vnc_write.write_all(text.as_bytes()).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    if sink.send(Message::Pong(payload)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(_)) => {}
            },
            _ = heartbeat.tick() => {
                if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }

    let _ = sink.close().await;
}

/// Convert a binary PPM (`P6`) image into a 24-bit uncompressed BMP.
pub fn ppm_p6_to_bmp(ppm: &[u8]) -> Option<Vec<u8>> {
    if !ppm.starts_with(b"P6") {
        return None;
    }
    let mut i = 2usize;
    let mut header_vals = [0u32; 3];
    for slot in &mut header_vals {
        while i < ppm.len() {
            if ppm[i].is_ascii_whitespace() {
                i += 1;
            } else if ppm[i] == b'#' {
                while i < ppm.len() && ppm[i] != b'\n' {
                    i += 1;
                }
            } else {
                break;
            }
        }
        let start = i;
        while i < ppm.len() && !ppm[i].is_ascii_whitespace() {
            i += 1;
        }
        *slot = std::str::from_utf8(ppm.get(start..i)?).ok()?.parse().ok()?;
    }
    if i >= ppm.len() {
        return None;
    }
    i += 1;

    let (w, h, maxval) = (
        header_vals[0] as usize,
        header_vals[1] as usize,
        header_vals[2],
    );
    if w == 0 || h == 0 || maxval != 255 {
        return None;
    }
    let expected_rgb = w.checked_mul(h)?.checked_mul(3)?;
    let rgb = ppm.get(i..i + expected_rgb)?;
    let row_stride = (w * 3).div_ceil(4) * 4;
    let pixel_bytes = row_stride.checked_mul(h)?;
    let file_size = 54u32.checked_add(u32::try_from(pixel_bytes).ok()?)?;

    let mut bmp = Vec::with_capacity(file_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&[0u8; 4]);
    bmp.extend_from_slice(&54u32.to_le_bytes());
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&(w as i32).to_le_bytes());
    bmp.extend_from_slice(&(-(h as i32)).to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&[0u8; 24]);

    let pad = row_stride - w * 3;
    for y in 0..h {
        let row = &rgb[y * w * 3..(y + 1) * w * 3];
        for px in row.as_chunks::<3>().0 {
            bmp.push(px[2]);
            bmp.push(px[1]);
            bmp.push(px[0]);
        }
        bmp.extend(std::iter::repeat_n(0u8, pad));
    }
    Some(bmp)
}

/// Bridge a WebSocket to an `lxc-attach` shell. The child's stdio is piped and
/// copied on blocking threads, because Tokio's process support is not a
/// dependency of this binary.
async fn attach_session(socket: WebSocket, args: Vec<String>) {
    use crate::services::pty::{HostShell, utf8_split};
    use std::sync::Arc;

    let spawned =
        tokio::task::spawn_blocking(move || HostShell::spawn_command("lxc-attach", &args, 24, 80))
            .await
            .map_err(|err| format!("attach task failed: {err}"))
            .and_then(|res| res.map_err(|err| format!("cannot start lxc-attach: {err}")));

    let shell = match spawned {
        Ok(shell) => Arc::new(shell),
        Err(msg) => {
            fail_socket(socket, &msg).await;
            return;
        }
    };

    let (mut sink, mut source) = socket.split();
    let (output_tx, mut output_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(128);

    let read_shell = Arc::clone(&shell);
    let reader = tokio::task::spawn_blocking(move || {
        let mut carry = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            match read_shell.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let chunk = if carry.is_empty() {
                        let (valid, rest) = utf8_split(&buffer[..count]);
                        carry.extend_from_slice(rest);
                        valid.to_vec()
                    } else {
                        carry.extend_from_slice(&buffer[..count]);
                        let (valid, rest) = utf8_split(&carry);
                        let out = valid.to_vec();
                        carry = rest.to_vec();
                        out
                    };
                    if !chunk.is_empty() && output_tx.blocking_send(chunk).is_err() {
                        break;
                    }
                }
            }
        }
        if !carry.is_empty() {
            let _ = output_tx.blocking_send(carry);
        }
    });

    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await;

    loop {
        tokio::select! {
            chunk = output_rx.recv() => match chunk {
                Some(bytes) => {
                    let frame = ExecServerMessage::Data {
                        data: String::from_utf8_lossy(&bytes).into_owned(),
                    };
                    if send_frame(&mut sink, &frame).await.is_err() {
                        break;
                    }
                }
                None => {
                    let _ = send_frame(&mut sink, &ExecServerMessage::Exit).await;
                    break;
                }
            },
            incoming = source.next() => match incoming {
                None | Some(Err(_)) => break,
                Some(Ok(Message::Text(text))) => {
                    match serde_json::from_str::<ExecClientMessage>(text.as_str()) {
                        Ok(ExecClientMessage::Data { data }) => {
                            if shell.write(data.as_bytes()).is_err() {
                                break;
                            }
                        }
                        Ok(ExecClientMessage::Resize { rows, cols }) => {
                            let _ = shell.resize(rows, cols);
                        }
                        Err(_) => {
                            if shell.write(text.as_bytes()).is_err() {
                                break;
                            }
                        }
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if shell.write(&bytes).is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                Some(Ok(Message::Ping(payload))) => {
                    if sink.send(Message::Pong(payload)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(_)) => {}
            },
            _ = heartbeat.tick() => {
                if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }

    shell.terminate();
    let _ = reader.await;
    let _ = sink.close().await;
}

/// Decode a client frame: `{"type":"data","data":…}` or raw bytes as text.
#[cfg_attr(not(unix), allow(dead_code))]
fn decode_client(text: &str) -> Option<Vec<u8>> {
    match serde_json::from_str::<ExecClientMessage>(text) {
        Ok(ExecClientMessage::Data { data }) => Some(data.into_bytes()),
        // Resize has no meaning for a serial line or a pipe shell.
        Ok(ExecClientMessage::Resize { .. }) => None,
        // A bare keystroke sent as plain text is accepted too.
        Err(_) => Some(text.as_bytes().to_vec()),
    }
}

async fn send_frame(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    message: &ExecServerMessage,
) -> Result<(), axum::Error> {
    let text = serde_json::to_string(message).unwrap_or_else(|_| "{\"type\":\"exit\"}".to_string());
    sink.send(Message::Text(text.into())).await
}

async fn fail_socket(socket: WebSocket, message: &str) {
    let (mut sink, _source) = socket.split();
    let payload = serde_json::to_string(&ExecServerMessage::Data {
        data: format!("{message}\r\n"),
    })
    .unwrap_or_else(|_| message.to_string());
    let _ = sink.send(Message::Text(payload.into())).await;
    let _ = sink.send(Message::Close(None)).await;
    let _ = sink.close().await;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn load(state: &AppState) -> (VirtualizationConfig, Option<String>) {
    store::load(&state.virt.config_path)
}

async fn collect(state: &AppState) -> Result<VirtState, ApiError> {
    let ctx: VirtContext = state.virt.clone();
    let cfg = state.config.clone();
    let runner = ctx.runner.clone();

    tokio::task::spawn_blocking(move || {
        let (config, config_error) = store::load(&ctx.config_path);
        let problems = config.validate();
        let catalog = images::catalog_with_state(&cfg);
        let host = ctx.probe_host();
        let statuses = status::probe_all(&cfg, &config, runner.as_ref());
        VirtState {
            config,
            problems,
            config_error,
            catalog,
            host,
            statuses,
        }
    })
    .await
    .map_err(|err| ApiError::internal(format!("virtualization probe failed: {err}")))
}

async fn probe_host(state: &AppState) -> Result<HostCapabilities, ApiError> {
    let ctx = state.virt.clone();
    tokio::task::spawn_blocking(move || ctx.probe_host())
        .await
        .map_err(|err| ApiError::internal(format!("host probe failed: {err}")))
}

async fn persist(state: &AppState, config: &VirtualizationConfig) -> Result<(), ApiError> {
    let path = state.virt.config_path.clone();
    let config = config.clone();
    tokio::task::spawn_blocking(move || store::save(&path, &config))
        .await
        .map_err(|err| ApiError::internal(format!("config save task failed: {err}")))?
}

/// Run a blocking lifecycle action and surface its `ApiError`.
async fn blocking<F>(f: F) -> Result<Report, ApiError>
where
    F: FnOnce() -> Result<Report, ApiError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|err| ApiError::internal(format!("lifecycle task failed: {err}")))?
}

fn report_to_body(report: Report) -> ActionReport {
    ActionReport {
        ok: true,
        output: trim(&report.output),
        warnings: report.warnings,
        disk: report.disk,
        seed: report.seed,
        id: None,
    }
}

fn required_name(name: &Option<String>) -> Result<String, ApiError> {
    name.clone()
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| ApiError::bad_request("a snapshot name is required for this action"))
}

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("no guest called {id}"))
}

pub fn next_guest_id(doc: &VirtualizationConfig) -> String {
    let mut next = doc
        .vms
        .iter()
        .map(|guest| guest.id.as_str())
        .chain(doc.cts.iter().map(|guest| guest.id.as_str()))
        .filter_map(|id| id.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        .saturating_add(1);
    while doc.vm(&next.to_string()).is_some() || doc.ct(&next.to_string()).is_some() {
        next = next.saturating_add(1);
    }
    next.to_string()
}

pub fn prepare_vm(doc: &VirtualizationConfig, mut vm: VmConfig) -> VmConfig {
    if vm.id.trim().is_empty() {
        vm.id = next_guest_id(doc);
    }
    if vm.name.trim().is_empty() && !vm.cloud_init.hostname.trim().is_empty() {
        vm.name = vm.cloud_init.hostname.trim().to_string();
    }
    vm
}

pub fn prepare_ct(doc: &VirtualizationConfig, mut ct: CtConfig) -> CtConfig {
    if ct.id.trim().is_empty() {
        ct.id = next_guest_id(doc);
    }
    if ct.name.trim().is_empty() && !ct.hostname.trim().is_empty() {
        ct.name = ct.hostname.trim().to_string();
    }
    ct
}

fn invalid(problems: Vec<Problem>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ValidationError {
            error: "configuration is not valid".to_string(),
            problems,
        }),
    )
        .into_response()
}

fn trim(output: &str) -> String {
    let trimmed = output.trim();
    if trimmed.len() <= MAX_OUTPUT {
        return trimmed.to_string();
    }
    let mut start = trimmed.len() - MAX_OUTPUT;
    while start < trimmed.len() && !trimmed.is_char_boundary(start) {
        start += 1;
    }
    trimmed[start..].to_string()
}

// ---------------------------------------------------------------------------
// Community Scripts LXC catalog & 1-click compatibility runner
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default)]
pub struct CommunityScriptDeployRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub cores: Option<u32>,
    #[serde(default)]
    pub memory_mb: Option<u32>,
    #[serde(default)]
    pub disk_gb: Option<u32>,
    #[serde(default)]
    pub bridge: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Serialize)]
pub struct CommunityScriptDeployResult {
    pub ok: bool,
    pub id: String,
    pub job_id: String,
    pub message: String,
}

fn sanitize_cs_guest_id(raw: &str, doc: &VirtualizationConfig) -> String {
    let cleaned: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '-' || c == '_');
    let base = if trimmed.is_empty() {
        "cs-app".to_string()
    } else if !trimmed.as_bytes()[0].is_ascii_alphanumeric() {
        format!("cs-{trimmed}")
    } else {
        trimmed.to_string()
    };
    let mut truncated = base;
    if truncated.len() > 36 {
        truncated.truncate(36);
    }
    if doc.ct(&truncated).is_none() && doc.vm(&truncated).is_none() {
        return truncated;
    }
    for n in 2..=99u32 {
        let candidate = format!("{truncated}-{n}");
        if doc.ct(&candidate).is_none() && doc.vm(&candidate).is_none() {
            return candidate;
        }
    }
    next_guest_id(doc)
}

pub async fn community_scripts_list(
    State(state): State<AppState>,
) -> Result<Json<crate::virtualization::community_scripts::CommunityScriptsCatalog>, ApiError> {
    let cfg = state.config.clone();
    let catalog = tokio::task::spawn_blocking(move || {
        crate::virtualization::community_scripts::load_catalog(&cfg)
    })
    .await
    .map_err(|err| ApiError::internal(format!("community-scripts read failed: {err}")))?;
    Ok(Json(catalog))
}

pub async fn community_scripts_sync(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
) -> Result<Json<crate::virtualization::community_scripts::CommunityScriptsCatalog>, ApiError> {
    let cfg = state.config.clone();
    let catalog = tokio::task::spawn_blocking(move || {
        crate::virtualization::community_scripts::sync_catalog(&cfg)
    })
    .await
    .map_err(|err| ApiError::internal(format!("community-scripts sync failed: {err}")))??;
    crate::audit::record(
        &state.config.audit_path,
        &caller.username,
        "virt.community_scripts_sync",
        &catalog.source_repo,
        &format!("{} total, {} lxc-ready", catalog.total, catalog.lxc_ready),
    );
    Ok(Json(catalog))
}

pub async fn community_scripts_deploy(
    State(state): State<AppState>,
    Extension(caller): Extension<AuthUser>,
    Path(slug): Path<String>,
    Json(req): Json<CommunityScriptDeployRequest>,
) -> Result<Json<CommunityScriptDeployResult>, ApiError> {
    use crate::virtualization::community_scripts::{self, ScriptCompatibility};
    use crate::virtualization::model::NetMode;

    let caps = probe_host(&state).await?;
    if !caps.can_run_containers() {
        return Err(ApiError::unavailable("LXC is not installed on this host"));
    }

    let cfg = state.config.clone();
    let slug_lookup = slug.clone();
    let (entry, install_script) = tokio::task::spawn_blocking(move || {
        let catalog = community_scripts::load_catalog(&cfg);
        let entry = catalog
            .scripts
            .into_iter()
            .find(|s| s.slug == slug_lookup)
            .ok_or_else(|| {
                ApiError::not_found(format!(
                    "community script '{slug_lookup}' not found (sync catalog first)"
                ))
            })?;
        if entry.compat != ScriptCompatibility::LxcReady {
            return Err(ApiError::bad_request(entry.compat_note.unwrap_or_else(
                || {
                    "this script requires a VM or Proxmox host tools and cannot run in an LXC"
                        .to_string()
                },
            )));
        }
        let body = community_scripts::load_install_script(&cfg, &entry.slug)?;
        Ok::<_, ApiError>((entry, body))
    })
    .await
    .map_err(|err| ApiError::internal(format!("script lookup failed: {err}")))??;

    let template_id = entry
        .template_id
        .clone()
        .ok_or_else(|| ApiError::bad_request("no LXC base template mapped for this script"))?;

    let (doc, _) = load(&state);
    let ct_id = match req.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => {
            crate::virtualization::model::sanitize_id(custom).map_err(ApiError::bad_request)?;
            if doc.ct(custom).is_some() || doc.vm(custom).is_none() {
                sanitize_cs_guest_id(custom, &doc)
            } else {
                return Err(ApiError::bad_request(format!(
                    "guest id '{custom}' is already in use by a VM"
                )));
            }
        }
        None => sanitize_cs_guest_id(&format!("cs-{}", entry.slug), &doc),
    };
    if doc.ct(&ct_id).is_some() || doc.vm(&ct_id).is_some() {
        return Err(ApiError::bad_request(format!(
            "guest id '{ct_id}' is already in use"
        )));
    }

    let bridge = req
        .bridge
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            caps.bridges
                .iter()
                .find(|b| b.as_str() == "br0")
                .or_else(|| caps.bridges.iter().find(|b| b.as_str() == "lxcbr0"))
                .or_else(|| caps.bridges.first())
                .cloned()
        })
        .unwrap_or_else(|| "br0".to_string());

    let ct = CtConfig {
        id: ct_id.clone(),
        name: req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| entry.name.clone()),
        hostname: ct_id.clone(),
        description: format!("Community Script: {} ({})", entry.name, entry.slug),
        template: template_id,
        arch: "amd64".to_string(),
        cores: req.cores.unwrap_or(entry.cpu).clamp(1, 32),
        memory_mb: req.memory_mb.unwrap_or(entry.ram_mb).clamp(128, 65536),
        swap_mb: 512,
        rootfs_gb: req.disk_gb.unwrap_or(entry.disk_gb).clamp(1, 2000),
        unprivileged: entry.unprivileged,
        nesting: entry.nesting,
        bridge,
        ip_mode: NetMode::Dhcp,
        address: None,
        gateway: String::new(),
        dns: Vec::new(),
        mac: None,
        password: req.password.unwrap_or_default(),
        ssh_keys: Vec::new(),
        autostart: false,
        startup_order: 0,
        startup_delay: 0,
        binds: Vec::new(),
        cap_drop: Vec::new(),
        tags: entry.categories.clone(),
        comment: entry.source_url.clone().unwrap_or_default(),
    };

    let mut check_doc = doc.clone();
    check_doc.cts.push(ct.clone());
    let problems = check_doc.validate();
    if !problems.is_empty() {
        return Err(ApiError::bad_request(
            problems
                .into_iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("; "),
        ));
    }

    let handle = tokio::runtime::Handle::current();
    let app_state = state.clone();
    #[cfg_attr(not(unix), allow(unused_variables))]
    let actor = caller.username.clone();
    let ct_id_ret = ct.id.clone();
    let app_title = entry.name.clone();
    #[cfg_attr(not(unix), allow(unused_variables))]
    let port_hint = entry.port;

    let job_id = state.jobs.spawn_job(
        format!("Deploy Community Script: {}", entry.name),
        move |ctx| {
            let cfg = app_state.config.clone();
            let runner = app_state.virt.runner.clone();

            ctx.step(
                10,
                format!(
                    "creating LXC {} from template '{}' ({} cores, {} MiB RAM)",
                    ct.id, ct.template, ct.cores, ct.memory_mb
                ),
            );
            {
                let _guard = handle.block_on(app_state.virt.lock.lock());
                let (mut latest_doc, _) = load(&app_state);
                if latest_doc.ct(&ct.id).is_some() || latest_doc.vm(&ct.id).is_some() {
                    return Err(format!("guest '{}' already exists", ct.id));
                }
                let report = manager::create_ct(&cfg, &ct, &caps, runner.as_ref())
                    .map_err(|err| err.to_string())?;
                for w in &report.warnings {
                    ctx.log(format!("warn: {w}"));
                }
                latest_doc.cts.push(ct.clone());
                handle
                    .block_on(persist(&app_state, &latest_doc))
                    .map_err(|err| err.to_string())?;

                ctx.step(30, format!("starting LXC {}...", ct.id));
                manager::start_ct(&cfg, &ct, runner.as_ref()).map_err(|err| err.to_string())?;
            }

            ctx.step(
                45,
                format!("running Community Script install inside LXC {}...", ct.id),
            );
            let script =
                community_scripts::render_lxc_runner_script(&entry, &ct.id, &install_script);

            #[cfg(unix)]
            {
                use std::io::{BufRead, BufReader, Write};
                use std::process::{Command, Stdio};

                let lxc_root = store::lxc_root(&cfg).display().to_string();
                let mut child = Command::new("lxc-attach")
                    .args(["-P", &lxc_root, "-n", &ct.id, "--", "/bin/sh", "-s"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|err| format!("failed to launch lxc-attach: {err}"))?;

                if let Some(mut stdin) = child.stdin.take() {
                    stdin
                        .write_all(script.as_bytes())
                        .map_err(|err| format!("failed writing runner script: {err}"))?;
                }

                // Read stdout & stderr concurrently so neither pipe blocks.
                let stdout = child.stdout.take();
                let stderr = child.stderr.take();
                let tail_lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

                let ctx_err = ctx.clone();
                let tail_err = std::sync::Arc::clone(&tail_lines);
                let err_thread = stderr.map(|se| {
                    std::thread::spawn(move || {
                        for line in BufReader::new(se).lines().map_while(Result::ok) {
                            let clean = line.trim();
                            if !clean.is_empty() {
                                ctx_err.log(clean.to_string());
                                if let Ok(mut buf) = tail_err.lock() {
                                    if buf.len() >= 40 {
                                        buf.remove(0);
                                    }
                                    buf.push(clean.to_string());
                                }
                            }
                        }
                    })
                });

                if let Some(so) = stdout {
                    for line in BufReader::new(so).lines().map_while(Result::ok) {
                        let clean = line.trim();
                        if !clean.is_empty() {
                            ctx.log(clean.to_string());
                            if let Ok(mut buf) = tail_lines.lock() {
                                if buf.len() >= 40 {
                                    buf.remove(0);
                                }
                                buf.push(clean.to_string());
                            }
                        }
                    }
                }
                if let Some(t) = err_thread {
                    let _ = t.join();
                }

                let exit = child
                    .wait()
                    .map_err(|err| format!("failed waiting for lxc-attach: {err}"))?;
                if !exit.success() {
                    let snippet = tail_lines.lock().map(|b| b.join(" | ")).unwrap_or_default();
                    return Err(format!(
                        "Community Script '{}' exited with {}: {}",
                        entry.slug,
                        exit.code().unwrap_or(-1),
                        snippet
                    ));
                }

                let guest_status = status::probe_ct(&cfg, &ct, runner.as_ref());
                let endpoint = match (guest_status.ip.as_deref(), port_hint) {
                    (Some(ip), Some(p)) => format!(" ({ip}:{p})"),
                    (Some(ip), None) => format!(" ({ip})"),
                    _ => String::new(),
                };
                crate::audit::record(
                    &app_state.config.audit_path,
                    &actor,
                    "virt.community_script_deploy",
                    &ct.id,
                    &format!("slug={} app={}{endpoint}", entry.slug, entry.name),
                );
                ctx.step(100, format!("{} ready{endpoint}", entry.name));
                Ok(format!(
                    "{} deployed as LXC {}{endpoint}",
                    entry.name, ct.id
                ))
            }
            #[cfg(not(unix))]
            {
                let _ = script;
                Err("Community Scripts LXC execution is only supported on Linux hosts".to_string())
            }
        },
    );

    Ok(Json(CommunityScriptDeployResult {
        ok: true,
        id: ct_id_ret,
        job_id,
        message: format!("Deploying {app_title} via Community Scripts"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_frames_decode_both_shapes() {
        assert_eq!(
            decode_client(r#"{"type":"data","data":"ls\n"}"#),
            Some(b"ls\n".to_vec())
        );
        // A bare text frame is treated as keystrokes.
        assert_eq!(decode_client("x"), Some(b"x".to_vec()));
        // Resize is ignored.
        assert_eq!(
            decode_client(r#"{"type":"resize","cols":80,"rows":24}"#),
            None
        );
    }

    #[test]
    fn trim_bounds_output_on_char_boundaries() {
        let long = "é".repeat(MAX_OUTPUT);
        let trimmed = trim(&long);
        assert!(trimmed.len() <= MAX_OUTPUT);
        assert!(trimmed.is_char_boundary(trimmed.len()));
    }

    #[test]
    fn snapshot_actions_need_a_name() {
        assert!(required_name(&None).is_err());
        assert!(required_name(&Some("  ".to_string())).is_err());
        assert_eq!(required_name(&Some("pre".to_string())).expect("ok"), "pre");
    }

    #[test]
    fn missing_guest_ids_get_the_first_free_kind_specific_id() {
        let mut doc = VirtualizationConfig::default();
        doc.vms.push(VmConfig {
            id: "vm-1".to_string(),
            ..VmConfig::default()
        });
        doc.cts.push(CtConfig {
            id: "ct-1".to_string(),
            ..CtConfig::default()
        });
        assert_eq!(next_guest_id(&doc), "1");
        doc.vms[0].id = "1".to_string();
        doc.cts[0].id = "2".to_string();
        assert_eq!(next_guest_id(&doc), "3");
    }

    #[test]
    fn preview_preparation_assigns_the_id_create_would_use() {
        let doc = VirtualizationConfig::default();
        assert_eq!(prepare_vm(&doc, VmConfig::default()).id, "1");
        assert_eq!(prepare_ct(&doc, CtConfig::default()).id, "1");
        // A supplied id is never rewritten.
        let vm = prepare_vm(
            &doc,
            VmConfig {
                id: "web".to_string(),
                ..VmConfig::default()
            },
        );
        assert_eq!(vm.id, "web");
    }

    #[test]
    fn ppm_converts_cleanly_to_24bit_bmp() {
        let mut ppm = b"P6\n2 1\n255\n".to_vec();
        ppm.extend_from_slice(&[255, 0, 0, 0, 128, 255]);
        let bmp = ppm_p6_to_bmp(&ppm).expect("bmp");
        assert_eq!(&bmp[0..2], b"BM");
        // Pixel row stride pads 6 bytes up to 8 bytes (+2 padding).
        assert_eq!(bmp.len(), 54 + 8);
        assert_eq!(&bmp[54..60], &[0, 0, 255, 255, 128, 0]);
    }
}
