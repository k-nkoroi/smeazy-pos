// SMEazy POS — Tauri 2 cross-platform shell (Desktop & Mobile)
// On desktop: spawns the embedded smeazy-api backend as a managed sidecar, handles graceful
// WAL-checkpointed sidecar shutdown on Exit and before self-updates, and runs the license-gated
// update pipeline against https://smeazy.structellect.co.ke/wp-json/smeazy-licensing/v1/updates/*.
// On Android/iOS: exports the mobile JNI entry point and launches the POS webview.

use tauri::Manager;
#[cfg(mobile)]
use std::sync::Arc;
#[cfg(mobile)]
use tokio::sync::OnceCell;
#[cfg(desktop)]
mod pn532_serial;
#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use tauri::Emitter;
#[cfg(desktop)]
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
#[cfg(desktop)]
use tauri_plugin_shell::ShellExt;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

const DEFAULT_LICENSE_API_URL: &str = "https://smeazy.structellect.co.ke";
const PORTAL_DOWNLOADS_URL: &str = "https://smeazy.structellect.co.ke/smeazy-pos/downloads/";

#[cfg(desktop)]
struct SidecarHandle {
    child: Option<CommandChild>,
    pid: u32,
    shutdown_token: String,
    api_port: u16,
}

#[cfg(desktop)]
struct SidecarState(Mutex<Option<SidecarHandle>>);

#[cfg(mobile)]
struct MobileRouterHolder {
    router: axum::Router,
    #[allow(dead_code)]
    state: smeazy_api::AppState,
}

#[cfg(mobile)]
struct MobileApiState {
    cell: Arc<OnceCell<Result<MobileRouterHolder, String>>>,
}

#[derive(serde::Deserialize)]
struct LocalApiRequestPayload {
    method: String,
    path: String,
    query: Option<String>,
    #[serde(default)]
    headers: std::collections::HashMap<String, String>,
    body: Option<String>,
    #[serde(default)]
    body_is_base64: bool,
}

#[derive(serde::Serialize)]
struct LocalApiResponsePayload {
    status: u16,
    headers: std::collections::HashMap<String, String>,
    body: String,
    is_base64: bool,
}

#[derive(serde::Serialize)]
struct DeviceRuntimeInfo {
    platform: String,
    default_mode: String,
    app_version: String,
    supports_zero_port_ipc: bool,
    supports_lan_host: bool,
}

#[derive(serde::Serialize, Clone)]
struct UpdateInfo {
    available: bool,
    current_version: String,
    latest_version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    file_size: Option<u64>,
    signed: bool,
    portal_url: Option<String>,
    license_error: Option<String>,
}

#[cfg(desktop)]
#[derive(serde::Serialize, Clone)]
struct UpdateProgressEvent {
    phase: String,
    message: String,
    downloaded: u64,
    total: Option<u64>,
    percent: Option<u8>,
}

#[cfg(desktop)]
#[derive(serde::Deserialize)]
struct InternalLicenseCertResp {
    has_license: bool,
    signed_certificate: Option<String>,
    license_api_url: Option<String>,
}

#[cfg(desktop)]
#[derive(serde::Deserialize)]
struct RemoteUpdateCheckResp {
    available: Option<bool>,
    version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    manifest_url: Option<String>,
    signature: Option<String>,
    file_size: Option<u64>,
    portal_url: Option<String>,
    code: Option<String>,
    message: Option<String>,
}

#[cfg(desktop)]
fn emit_update_status(
    app: &tauri::AppHandle,
    phase: &str,
    message: impl Into<String>,
    downloaded: u64,
    total: Option<u64>,
) {
    let percent = total
        .filter(|&t| t > 0)
        .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
    let _ = app.emit(
        "update-status",
        UpdateProgressEvent {
            phase: phase.to_string(),
            message: message.into(),
            downloaded,
            total,
            percent,
        },
    );
}

#[cfg(desktop)]
fn is_port_open(port: u16) -> bool {
    use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(120)).is_ok()
}

#[cfg(desktop)]
fn get_sidecar_creds(app: &tauri::AppHandle) -> Option<(u16, String)> {
    let state = app.try_state::<SidecarState>()?;
    let guard = state.0.lock().ok()?;
    let h = guard.as_ref()?;
    Some((h.api_port, h.shutdown_token.clone()))
}

/// Gracefully shut down the `smeazy-api` sidecar:
/// 1. Send `POST http://127.0.0.1:{port}/internal/shutdown` with `X-Shutdown-Token` so the
///    sidecar flushes SQLite WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and drains requests.
/// 2. Wait up to 3 seconds for port `8000` to close.
/// 3. Fall back to `CommandChild::kill()` if the process has not exited, then verify closure.
#[cfg(desktop)]
async fn shutdown_sidecar_safely(app: &tauri::AppHandle) {
    let creds = get_sidecar_creds(app);
    if let Some((port, token)) = creds {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .ok();
        if let Some(c) = client {
            let _ = c
                .post(format!("http://127.0.0.1:{}/internal/shutdown", port))
                .header("X-Shutdown-Token", token)
                .send()
                .await;
        }

        // Wait up to 3s for clean WAL flush + listener closure
        for _ in 0..30 {
            if !is_port_open(port) {
                break;
            }
            let _ = tauri::async_runtime::spawn_blocking(|| {
                std::thread::sleep(std::time::Duration::from_millis(100));
            })
            .await;
        }

        // Fallback: forcefully terminate child if still alive
        if let Some(state) = app.try_state::<SidecarState>() {
            let child_opt = state
                .0
                .lock()
                .ok()
                .and_then(|mut g| g.as_mut().and_then(|h| h.child.take()));
            if let Some(child) = child_opt {
                if is_port_open(port) {
                    let _ = child.kill();
                    for _ in 0..10 {
                        if !is_port_open(port) {
                            break;
                        }
                        let _ = tauri::async_runtime::spawn_blocking(|| {
                            std::thread::sleep(std::time::Duration::from_millis(80));
                        })
                        .await;
                    }
                }
            }
        }
    }
}

/// Synchronous wrapper used inside `RunEvent::Exit` when closing the desktop application normally.
#[cfg(desktop)]
fn shutdown_sidecar_blocking(app: &tauri::AppHandle) {
    let Some((port, token)) = get_sidecar_creds(app) else {
        return;
    };

    // Send raw loopback HTTP POST without blocking on an async runtime
    use std::io::Write;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)) {
        let req = format!(
            "POST /internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Shutdown-Token: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            port, token
        );
        let _ = stream.write_all(req.as_bytes());
        let _ = stream.flush();
    }

    for _ in 0..20 {
        if !is_port_open(port) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    if let Some(state) = app.try_state::<SidecarState>() {
        let child_opt = state
            .0
            .lock()
            .ok()
            .and_then(|mut g| g.as_mut().and_then(|h| h.child.take()));
        if let Some(child) = child_opt {
            if is_port_open(port) {
                let _ = child.kill();
            }
        }
    }
}

#[cfg(desktop)]
async fn query_licensed_update_server(
    app: &tauri::AppHandle,
    current_version: &str,
) -> Result<(Option<RemoteUpdateCheckResp>, Option<String>), String> {
    let (port, token) = get_sidecar_creds(app)
        .ok_or_else(|| "Local SMEazy backend is not running. Restart the app and try again.".to_string())?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    // 1. Read the company's locally stored signed SMZCERT1 certificate from the loopback sidecar
    let cert_resp = client
        .get(format!("http://127.0.0.1:{}/internal/license-cert", port))
        .header("X-Shutdown-Token", &token)
        .send()
        .await
        .map_err(|e| format!("Could not reach local SMEazy service: {}", e))?;

    if !cert_resp.status().is_success() {
        return Err(format!("Local license lookup failed (HTTP {})", cert_resp.status()));
    }
    let local_cert: InternalLicenseCertResp = cert_resp
        .json()
        .await
        .map_err(|e| format!("Invalid local license response: {}", e))?;

    let Some(signed_cert) = local_cert.signed_certificate.filter(|s| !s.trim().is_empty()) else {
        return Ok((
            None,
            Some("Activate your SMEazy POS license in Settings -> License to receive verified updates.".to_string()),
        ));
    };
    let api_base = local_cert
        .license_api_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_LICENSE_API_URL.to_string());

    // 2. Ask the license-gated WordPress Licensing Engine for updates
    let check_url = format!("{}/wp-json/smeazy-licensing/v1/updates/check", api_base.trim_end_matches('/'));
    let res = client
        .post(&check_url)
        .json(&serde_json::json!({
            "certificate": signed_cert,
            "product_slug": "smeazy-pos",
            "current_version": current_version,
            "target": "windows",
            "arch": "x86_64",
            "channel": "stable"
        }))
        .send()
        .await
        .map_err(|e| format!("Could not reach SMEazy update server (check internet connection): {}", e))?;

    let status = res.status();
    let parsed: RemoteUpdateCheckResp = res
        .json()
        .await
        .map_err(|e| format!("Unexpected response from update server (HTTP {}): {}", status, e))?;

    if status.as_u16() == 402 || status.as_u16() == 403 {
        let msg = parsed.message.unwrap_or_else(|| {
            "Your SMEazy POS license must be active to download software updates. Renew at https://smeazy.structellect.co.ke/my-purchases/.".to_string()
        });
        return Ok((None, Some(msg)));
    }

    if !status.is_success() {
        let msg = parsed
            .message
            .unwrap_or_else(|| format!("Update server error (HTTP {})", status));
        return Err(msg);
    }

    Ok((Some(parsed), None))
}

/// Check whether a newer licensed release exists on `smeazy.structellect.co.ke`.
/// Requires an active/grace company license; does not download or install anything.
#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();

    #[cfg(desktop)]
    {
        let (resp_opt, license_err) = query_licensed_update_server(&app, &current_version).await?;
        if let Some(err_msg) = license_err {
            return Ok(UpdateInfo {
                available: false,
                current_version,
                latest_version: None,
                notes: None,
                pub_date: None,
                file_size: None,
                signed: false,
                portal_url: Some(PORTAL_DOWNLOADS_URL.to_string()),
                license_error: Some(err_msg),
            });
        }

        let Some(resp) = resp_opt else {
            return Ok(UpdateInfo {
                available: false,
                current_version,
                latest_version: None,
                notes: None,
                pub_date: None,
                file_size: None,
                signed: false,
                portal_url: Some(PORTAL_DOWNLOADS_URL.to_string()),
                license_error: None,
            });
        };

        let available = resp.available.unwrap_or(false);
        let signed = resp
            .signature
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);

        Ok(UpdateInfo {
            available,
            current_version,
            latest_version: resp.version,
            notes: resp.notes,
            pub_date: resp.pub_date,
            file_size: resp.file_size,
            signed,
            portal_url: resp.portal_url.or_else(|| Some(PORTAL_DOWNLOADS_URL.to_string())),
            license_error: None,
        })
    }

    #[cfg(mobile)]
    {
        Ok(UpdateInfo {
            available: false,
            current_version,
            latest_version: None,
            notes: Some("Download the latest Android APK from your My Purchases portal.".to_string()),
            pub_date: None,
            file_size: None,
            signed: false,
            portal_url: Some(PORTAL_DOWNLOADS_URL.to_string()),
            license_error: None,
        })
    }
}

/// Download & verify signed update BEFORE stopping the sidecar, then gracefully checkpoint SQLite WAL
/// & stop `smeazy-api.exe`, then install the update so the NSIS installer never hits a file lock on
/// `smeazy-api.exe` and the SQLite database in `%APPDATA%` stays 100% intact.
#[tauri::command]
async fn install_update(#[allow(unused_variables)] app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let current_version = app.package_info().version.to_string();
        emit_update_status(&app, "checking", "Verifying active SMEazy license...", 0, None);

        let (resp_opt, license_err) = query_licensed_update_server(&app, &current_version).await?;
        if let Some(err_msg) = license_err {
            return Err(err_msg);
        }
        let Some(resp) = resp_opt else {
            return Err("No update metadata returned by server.".to_string());
        };
        if !resp.available.unwrap_or(false) {
            return Err("SMEazy POS is already on the latest version.".to_string());
        }
        let sig = resp.signature.as_deref().unwrap_or("").trim();
        if sig.is_empty() {
            return Err(
                "This release does not have a Tauri updater signature (.sig) attached yet. Please download the installer directly from My Purchases -> Downloads."
                    .to_string(),
            );
        }
        let manifest_url_str = resp
            .manifest_url
            .ok_or_else(|| "Update server did not provide a signed manifest URL.".to_string())?;
        let manifest_url: url::Url = manifest_url_str
            .parse()
            .map_err(|_| "Invalid manifest URL returned by update server.".to_string())?;

        // 1. Fetch manifest & download + cryptographically verify the installer in memory while sidecar is still running
        emit_update_status(&app, "downloading", "Downloading verified installer...", 0, resp.file_size);
        let updater = app
            .updater_builder()
            .endpoints(vec![manifest_url])
            .map_err(|e| e.to_string())?
            .build()
            .map_err(|e| e.to_string())?;

        let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
            return Err("No newer signed release matched this machine.".to_string());
        };

        let app_dl = app.clone();
        let app_fin = app.clone();
        let downloaded_acc = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let acc_clone = downloaded_acc.clone();
        let bytes = update
            .download(
                move |chunk_len, content_len| {
                    let prev = acc_clone.fetch_add(chunk_len as u64, std::sync::atomic::Ordering::Relaxed);
                    let now_dl = prev + chunk_len as u64;
                    emit_update_status(
                        &app_dl,
                        "downloading",
                        "Downloading update package...",
                        now_dl,
                        content_len,
                    );
                },
                move || {
                    emit_update_status(
                        &app_fin,
                        "verifying",
                        "Verifying cryptographic signature...",
                        100,
                        Some(100),
                    );
                },
            )
            .await
            .map_err(|e| format!("Download or signature verification failed: {}", e))?;

        // 2. Gracefully flush SQLite WAL & shut down smeazy-api.exe so NSIS can overwrite binaries cleanly
        emit_update_status(
            &app,
            "shutting_down",
            "Saving database safely & stopping local service...",
            100,
            Some(100),
        );
        shutdown_sidecar_safely(&app).await;

        // 3. Apply the verified installer package
        emit_update_status(
            &app,
            "installing",
            "Installing update & relaunching SMEazy POS...",
            100,
            Some(100),
        );
        update
            .install(bytes)
            .map_err(|e| format!("Installer failed: {}", e))?;

        Ok(())
    }

    #[cfg(mobile)]
    {
        Err("Self-update is only supported on desktop builds. Download the latest APK from My Purchases.".to_string())
    }
}

/// Remote Executive Portal: save pulled Supabase data as a local JSON file in app_data_dir.
#[tauri::command]
async fn save_remote_exec_json(app: tauri::AppHandle, json: String) -> Result<String, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let target = data_dir.join("remote_exec_data.json");
    let tmp = data_dir.join("remote_exec_data.json.tmp");
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
    if std::fs::rename(&tmp, &target).is_err() {
        std::fs::write(&target, json.as_bytes()).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(target.to_string_lossy().to_string())
}

/// Remote Executive Portal: load previously synced JSON snapshot from app_data_dir.
#[tauri::command]
async fn load_remote_exec_json(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let target = data_dir.join("remote_exec_data.json");
    if !target.exists() {
        return Ok(None);
    }
    std::fs::read_to_string(&target)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// Remote Executive Portal: clear cached local JSON snapshot on disconnect.
#[tauri::command]
async fn delete_remote_exec_json(app: tauri::AppHandle) -> Result<(), String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let target = data_dir.join("remote_exec_data.json");
    if target.exists() {
        std::fs::remove_file(&target).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Verify an Argon2 PHC password hash locally on the device (Windows & Android)
/// so Remote Executive login works directly against the pulled JSON snapshot.
#[tauri::command]
async fn verify_argon2_password(password: String, password_hash: String) -> Result<bool, String> {
    use argon2::{Argon2, PasswordHash, PasswordVerifier};
    let Ok(parsed) = PasswordHash::new(&password_hash) else {
        return Ok(false);
    };
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok())
}

// ── USB-Serial PN532 RFID Reader Commands (Desktop CH340 115200 baud) ────────

#[cfg(mobile)]
#[derive(serde::Serialize)]
struct MobilePn532UnsupportedStatus {
    connected: bool,
    port: Option<String>,
    manual_override: Option<String>,
    firmware: Option<String>,
    vid: Option<u16>,
    pid: Option<u16>,
    available_ports: Vec<serde_json::Value>,
    error: Option<String>,
}

#[tauri::command]
async fn pn532_get_reader_status(
    #[allow(unused_variables)] port_override: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    {
        let status = tauri::async_runtime::spawn_blocking(move || {
            pn532_serial::get_reader_status(port_override)
        })
        .await
        .map_err(|e| format!("PN532 status task failed: {}", e))?;
        serde_json::to_value(status).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        serde_json::to_value(MobilePn532UnsupportedStatus {
            connected: false,
            port: None,
            manual_override: port_override,
            firmware: None,
            vid: None,
            pid: None,
            available_ports: Vec::new(),
            error: Some("USB-Serial PN532 is desktop-only; mobile terminals use built-in Android NFC".into()),
        })
        .map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn pn532_read_member_card(
    #[allow(unused_variables)] port_override: Option<String>,
    #[allow(unused_variables)] timeout_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    {
        let res = tauri::async_runtime::spawn_blocking(move || {
            pn532_serial::read_member_card(port_override, timeout_ms)
        })
        .await
        .map_err(|e| format!("PN532 read task failed: {}", e))??;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        Err("USB-Serial PN532 is desktop-only; mobile terminals use built-in Android NFC".into())
    }
}

#[tauri::command]
async fn pn532_provision_member_card(
    #[allow(unused_variables)] token_hex: String,
    #[allow(unused_variables)] expected_uid: Option<String>,
    #[allow(unused_variables)] port_override: Option<String>,
    #[allow(unused_variables)] timeout_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    {
        let res = tauri::async_runtime::spawn_blocking(move || {
            pn532_serial::provision_member_card(token_hex, expected_uid, port_override, timeout_ms)
        })
        .await
        .map_err(|e| format!("PN532 provision task failed: {}", e))??;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        Err("USB-Serial PN532 is desktop-only; mobile terminals use built-in Android NFC".into())
    }
}

#[tauri::command]
async fn pn532_cancel_operation() -> Result<(), String> {
    #[cfg(desktop)]
    {
        pn532_serial::cancel_active_operation();
    }
    Ok(())
}

#[tauri::command]
async fn get_device_runtime_info(app: tauri::AppHandle) -> Result<DeviceRuntimeInfo, String> {
    let app_version = app.package_info().version.to_string();
    #[cfg(mobile)]
    {
        Ok(DeviceRuntimeInfo {
            platform: "mobile".to_string(),
            default_mode: "STANDALONE_MOBILE".to_string(),
            app_version,
            supports_zero_port_ipc: true,
            supports_lan_host: false,
        })
    }
    #[cfg(desktop)]
    {
        Ok(DeviceRuntimeInfo {
            platform: "desktop".to_string(),
            default_mode: "HOST_SERVER".to_string(),
            app_version,
            supports_zero_port_ipc: false,
            supports_lan_host: true,
        })
    }
}

/// Zero-Port In-Process Tauri IPC Bridge for `STANDALONE_MOBILE` (Android/iOS).
/// Invokes the embedded Axum Router + SQLx SQLite state via `tower::ServiceExt::oneshot()`
/// without spawning a sidecar or binding port 8000.
#[tauri::command]
async fn local_api_request(
    #[allow(unused_variables)] app: tauri::AppHandle,
    #[allow(unused_variables)] req: LocalApiRequestPayload,
) -> Result<LocalApiResponsePayload, String> {
    #[cfg(mobile)]
    {
        let api_state = app
            .try_state::<MobileApiState>()
            .ok_or_else(|| "Mobile API state not initialized".to_string())?;
        let app_clone = app.clone();
        let holder_res = api_state
            .cell
            .get_or_init(|| async move {
                let data_dir = app_clone
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("Could not resolve Android app data directory: {}", e))?;
                std::fs::create_dir_all(&data_dir)
                    .map_err(|e| format!("Could not create app data directory: {}", e))?;
                let db_path = data_dir.join("smeazy.db");
                let cfg = smeazy_api::ServerConfig {
                    db_path: db_path.to_string_lossy().to_string(),
                    port: "0".to_string(),
                    bind_addr: "127.0.0.1".to_string(),
                    runtime_mode: "STANDALONE_MOBILE".to_string(),
                    enable_background_workers: true,
                };
                let state = smeazy_api::init_app_state(cfg)
                    .await
                    .map_err(|e| format!("Failed initializing local SQLite POS engine: {}", e))?;
                smeazy_api::spawn_background_workers(&state);
                let router = smeazy_api::build_router(&state, None);
                Ok(MobileRouterHolder { router, state })
            })
            .await;

        let holder = match holder_res {
            Ok(h) => h,
            Err(err_msg) => return Err(err_msg.clone()),
        };

        let resp = smeazy_api::dispatch_in_memory(
            &holder.router,
            smeazy_api::InMemoryHttpRequest {
                method: req.method,
                path: req.path,
                query: req.query,
                headers: req.headers,
                body: req.body,
                body_is_base64: req.body_is_base64,
            },
        )
        .await?;

        Ok(LocalApiResponsePayload {
            status: resp.status,
            headers: resp.headers,
            body: resp.body,
            is_base64: resp.is_base64,
        })
    }

    #[cfg(desktop)]
    {
        Err("local_api_request IPC bridge is mobile-only; desktop uses HOST_SERVER on 127.0.0.1:8000 or LAN_CLIENT.".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(SidecarState(Mutex::new(None)));

    #[cfg(mobile)]
    let builder = builder.manage(MobileApiState {
        cell: Arc::new(OnceCell::new()),
    });

    let app = builder
        .invoke_handler(tauri::generate_handler![
            get_device_runtime_info,
            local_api_request,
            check_for_update,
            install_update,
            save_remote_exec_json,
            load_remote_exec_json,
            delete_remote_exec_json,
            verify_argon2_password,
            pn532_get_reader_status,
            pn532_read_member_card,
            pn532_provision_member_card,
            pn532_cancel_operation
        ])
        .setup(|app| {
            // Database lives in the OS app-data dir so it survives updates
            let data_dir = app.path().app_data_dir().expect("no app data dir");
            std::fs::create_dir_all(&data_dir).ok();
            #[allow(unused_variables)]
            let db_path = data_dir.join("smeazy.db");

            #[cfg(desktop)]
            {
                let shutdown_token = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );

                let mut sidecar = app
                    .shell()
                    .sidecar("smeazy-api")
                    .expect("smeazy-api sidecar not found — did you copy it into src-tauri/binaries?")
                    .env("DATABASE_PATH", db_path.to_string_lossy().to_string())
                    .env("PORT", "8000")
                    .env("SMEAZY_RUNTIME_MODE", "HOST_SERVER")
                    .env("INTERNAL_SHUTDOWN_TOKEN", &shutdown_token);

                // Support optional env override for JWT_SECRET; otherwise let smeazy-api generate/load
                // its own cryptographically strong per-install `jwt.secret` next to `smeazy.db`.
                if let Ok(env_jwt) = std::env::var("JWT_SECRET") {
                    if env_jwt.trim().len() >= 32 {
                        sidecar = sidecar.env("JWT_SECRET", env_jwt.trim());
                    }
                }

                let (mut rx, child) = sidecar.spawn().expect("failed to start backend");
                let pid = child.pid();

                if let Some(state) = app.try_state::<SidecarState>() {
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(SidecarHandle {
                            child: Some(child),
                            pid,
                            shutdown_token,
                            api_port: 8000,
                        });
                    }
                }

                tauri::async_runtime::spawn(async move {
                    while let Some(event) = rx.recv().await {
                        if let CommandEvent::Stdout(line) | CommandEvent::Stderr(line) = event {
                            print!("{}", String::from_utf8_lossy(&line));
                        }
                    }
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building SMEazy POS");

    app.run(|_app_handle, _event| {
        #[cfg(desktop)]
        if let tauri::RunEvent::Exit = _event {
            shutdown_sidecar_blocking(_app_handle);
        }
    });
}
