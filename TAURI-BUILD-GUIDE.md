# SMEazy POS — Tauri 2 Desktop (Windows), Android & Linux LAN Host Build Guide (v4.4.0)

SMEazy POS ships as native **Windows** (`.exe` + `.sig` NSIS installer with license-gated signed auto-updater and WAL-checkpointed graceful sidecar shutdown), **Android** (signed Release `.apk` with **Zero-Port in-process Tauri IPC**, LAN Client Wi-Fi pairing, native NFC, and Executive Remote Portal), optional **Headless Linux Mini PC / Raspberry Pi LAN Host** (`deploy/lan-host/`), plus a standalone zero-network web **Live Demo** (`frontend/dist-demo/`).

---

## 1. Prerequisites

| Tool | Requirement | Notes |
| --- | --- | --- |
| **Rust toolchain** | stable ≥ 1.75 | `winget install Rustlang.Rustup` |
| **Node.js** | ≥ 18 LTS | `winget install OpenJS.NodeJS.LTS` |
| **Tauri CLI v2** | `^2` | `cargo install tauri-cli --version "^2"` |
| **Windows Build Tools** | MSVC + WebView2 | Visual Studio C++ Build Tools; WebView2 is pre-installed on Windows 10/11 |
| **CH340 USB-Serial Driver** | Windows desktop | Required for USB-Serial PN532 (`VID: 1A86`, `PID: 7523`, `115200` baud) RFID readers |
| **Android SDK + NDK** | Android APK builds only | Set `ANDROID_HOME`, `NDK_HOME`, and Rust targets `aarch64-linux-android` / `armv7-linux-androideabi` |

---

## 2. Database & Local API Architecture

- **Windows Desktop (`HOST_SERVER`):** `src-tauri/src/lib.rs` spawns the bundled `smeazy-api` sidecar (`0.0.0.0:8000`) with `DATABASE_PATH` pointing to `%APPDATA%\ke.co.cotr.smeazypos\smeazy.db` and an ephemeral per-launch `INTERNAL_SHUTDOWN_TOKEN`. All SQLite migrations (`migrations/001` through `1008`) run automatically on startup and survive app updates. On app exit or before installing an update, Tauri calls loopback `POST /internal/shutdown` to run `PRAGMA wal_checkpoint(TRUNCATE);` and exit cleanly before NSIS overwrites binaries.
- **Android Terminals (`STANDALONE_MOBILE` & `LAN_CLIENT`):** Android **never** bundles a sidecar (`tauri.android.conf.json` keeps `externalBin: []`) and **never** binds TCP port `8000`. In **Standalone Mobile** mode, `src-tauri/src/lib.rs` embeds `smeazy-api` directly in-process over Tauri IPC (`local_api_request` -> `axum::Router::oneshot()`) using private internal SQLite storage (`app_data_dir()/smeazy.db`) + Supabase transactional outbox sync. In **LAN Client** mode, tablets connect over Wi-Fi (`http://<HOST_IP>:8000`) to a Windows Counter PC or Headless Linux Mini PC / Raspberry Pi Host (`deploy/lan-host/`).
- **Web Dev Mode:** You can still run backend + frontend without Tauri:
  ```powershell
  # Terminal 1 (API on http://0.0.0.0:8000)
  cargo build --release -p smeazy-api -j 1
  $env:DATABASE_PATH = "smeazy.db"
  $env:JWT_SECRET    = "replace-with-a-random-32-char-secret"
  .\target\release\smeazy-api.exe

  # Terminal 2 (Vite on http://localhost:3000)
  cd frontend
  npm install
  npm run dev
  ```

---

## 3. Windows Desktop Build (With Sidecar & USB PN532 Support)

### Step A — Build the Rust API Sidecar

Tauri bundles the backend as a target-triple sidecar binary:

```powershell
cargo build --release -p smeazy-api -j 1
Copy-Item target\release\smeazy-api.exe src-tauri\binaries\smeazy-api-x86_64-pc-windows-msvc.exe -Force
```

> Use `-j 1` on Windows machines with limited RAM.

### Step B — Build Frontend & Run / Package Tauri

```powershell
cd frontend
npm install
npm run build
cd ..

# Hot-reload desktop dev mode (auto-spawns sidecar)
cargo tauri dev

# Production signed/unsigned installer
cargo tauri build
```

Outputs:
- **Standalone executable:** `src-tauri\target\release\smeazy-pos-app.exe`
- **Signed NSIS installer + updater signature:** `src-tauri\target\release\bundle\nsis\SMEazy POS_4.4.0_x64-setup.exe` and `SMEazy POS_4.4.0_x64-setup.exe.sig` (set `$env:TAURI_SIGNING_PRIVATE_KEY` to the key file contents before running `cargo tauri build`)

### Desktop USB-Serial PN532 Driver Notes

- Compiled strictly under `#[cfg(desktop)]` (`src-tauri/src/pn532_serial.rs`, `serialport` dependency gated to `not(android/ios)`).
- Auto-detects CH340 USB-Serial PN532 adapters (`VID 0x1A86`, `PID 0x7523`, `115200` baud) with optional manual COM override (e.g. `COM5`) in **Settings** and **Members → RFID Card Provisioner**.
- Supports **MIFARE Classic 1K (M1)** Sector 1, Block 4 read/write with resilient `Key A/B` fallback + byte-for-byte read-back verification, plus **NTAG 213/215/216** reading.

---

## 4. Android APK Build (Native NFC + Adaptive Icons)

Native Android NFC (`src-tauri/gen/android/app/src/main/java/ke/co/cotr/smeazypos/SmeazyNfcBridge.kt`) supports both:
- **`MifareClassic`** (Sector 1, Block 4 read/write + verification)
- **`NfcA` NTAG 213/215/216** (UID, 24-bit counter mirror, NDEF write & `PWD`/`PACK` lock)

```powershell
cd frontend
npm run build
cd ..

cargo tauri android build
```

Android launcher & API 26+ adaptive icons live under `src-tauri/gen/android/app/src/main/res/` and `src-tauri/icons/android/`. `MainActivity.kt` configures dark `#0F172A` edge-to-edge system bars and applies `WindowInsetsCompat` padding (`systemBars() or displayCutout() or ime()`) on `android.R.id.content` for Android 11–16+ compatibility (`compileSdk = 36`, `targetSdk = 36` — ensure Android SDK Platform 36 and Build-Tools 36.0.0 are installed before running `cargo tauri android build`).

---

## 5. Regenerating Icons, Live Demo Build & License-Gated Releases

To regenerate icons from a square 512×512 PNG:
```powershell
cargo tauri icon src-tauri\icons\icon.png
```

To build the zero-network browser Live Demo for Cloudflare Pages (or WordPress Demo ZIP):
```powershell
cd frontend
npm run build:demo   # outputs frontend/dist-demo/
```

Upload signed Windows NSIS installers (`SMEazy POS_4.4.0_x64-setup.exe`) and matching Tauri minisign `.sig` files inside WordPress **SMEazy Products → SMEazy POS → Multi-Platform Version Release Manager** to distribute updates through `https://smeazy.structellect.co.ke/wp-json/smeazy-licensing/v1/updates/*` (in-app **Settings → Software Update**). `.github/workflows/build.yml` also supports signed CI builds using `TAURI_SIGNING_PRIVATE_KEY` (matching `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`).
