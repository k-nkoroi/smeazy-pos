// SMEazy POS — Tauri 2 cross-platform shell (Desktop & Mobile)
// On desktop: spawns the embedded smeazy-api backend as a sidecar, then opens the window.
// On Android/iOS: exports the mobile JNI entry point and launches the POS webview.

use tauri::Manager;
#[cfg(desktop)]
mod pn532_serial;
#[cfg(desktop)]
use tauri_plugin_shell::process::CommandEvent;
#[cfg(desktop)]
use tauri_plugin_shell::ShellExt;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

#[derive(serde::Serialize)]
struct UpdateInfo {
    available: bool,
    current_version: String,
    latest_version: Option<String>,
    notes: Option<String>,
}

/// Builds a GitHub Releases update-manifest URL from an admin-supplied owner/repo,
/// with strict character validation — this is the only place a runtime value is
/// allowed to influence the (otherwise build-time-fixed) update endpoint, and the
/// cryptographic signature check still applies regardless of which repo is checked.
#[cfg(desktop)]
fn build_endpoint(owner: &str, repo: &str) -> Result<url::Url, String> {
    let valid = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    };
    if !valid(owner) || !valid(repo) {
        return Err(
            "Repository owner/name may only contain letters, numbers, '-', '_', '.'".into(),
        );
    }
    format!("https://github.com/{owner}/{repo}/releases/latest/download/latest.json")
        .parse()
        .map_err(|_| "Could not build a valid update URL".to_string())
}

/// Check whether a newer signed release exists for the configured repo.
/// Does not download or install anything.
#[tauri::command]
async fn check_for_update(
    app: tauri::AppHandle,
    #[allow(unused_variables)] owner: String,
    #[allow(unused_variables)] repo: String,
) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();

    #[cfg(desktop)]
    {
        let endpoint = build_endpoint(&owner, &repo)?;
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?
            .build()
            .map_err(|e| e.to_string())?;
        match updater.check().await {
            Ok(Some(update)) => Ok(UpdateInfo {
                available: true,
                current_version,
                latest_version: Some(update.version.clone()),
                notes: update.body.clone(),
            }),
            Ok(None) => Ok(UpdateInfo {
                available: false,
                current_version,
                latest_version: None,
                notes: None,
            }),
            Err(e) => Err(e.to_string()),
        }
    }

    #[cfg(mobile)]
    {
        Ok(UpdateInfo {
            available: false,
            current_version,
            latest_version: None,
            notes: None,
        })
    }
}

/// Download and install the update, then the caller (frontend) triggers a relaunch.
/// The local SQLite database lives in the OS app-data directory, entirely outside
/// the install directory this replaces, so it is untouched by an update.
#[tauri::command]
async fn install_update(
    #[allow(unused_variables)] app: tauri::AppHandle,
    #[allow(unused_variables)] owner: String,
    #[allow(unused_variables)] repo: String,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let endpoint = build_endpoint(&owner, &repo)?;
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?
            .build()
            .map_err(|e| e.to_string())?;
        let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
            return Err("No update available".to_string());
        };
        update
            .download_and_install(|_chunk_len, _total| {}, || {})
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(mobile)]
    {
        Err("Self-update is only supported on desktop builds".to_string())
    }
}

/// Remote Executive Portal: save pulled Supabase data as a local JSON file in app_data_dir.
/// Works identically on Windows and Android without requiring any local backend server or SQLite DB.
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

/// Inspect connected USB-Serial PN532 reader (auto-detects CH340 VID:1A86 PID:7523 or optional COM port override).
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

/// Poll USB-Serial PN532 reader for a MIFARE Classic 1K (4-byte UID + Block 4 token) or NTAG 21x card tap.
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

/// Write a server-generated 16-byte member token to MIFARE Classic 1K Sector 1, Block 4
/// and verify integrity via immediate read-back before cloud binding.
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

/// Cancel an in-progress USB-Serial PN532 poll/write operation.
#[tauri::command]
async fn pn532_cancel_operation() -> Result<(), String> {
    #[cfg(desktop)]
    {
        pn532_serial::cancel_active_operation();
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .invoke_handler(tauri::generate_handler![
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
                let sidecar = app
                    .shell()
                    .sidecar("smeazy-api")
                    .expect("smeazy-api sidecar not found — did you copy it into src-tauri/binaries?")
                    .env("DATABASE_PATH", db_path.to_string_lossy().to_string())
                    .env("PORT", "8000")
                    .env("JWT_SECRET", "smeazy-pos-embedded-2a8f4c1e9b7d3f6a5c2e8b4d7f1a3c6e");

                let (mut rx, _child) = sidecar.spawn().expect("failed to start backend");

                // Log backend output into the Tauri console (visible with `tauri dev`)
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
        .run(tauri::generate_context!())
        .expect("error while running SMEazy POS");
}