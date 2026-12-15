# SMEazy POS — Tauri 2 Desktop (Windows) & Android Build Guide (v3.3.4)

SMEazy POS ships as native **Windows** (`.exe` / NSIS installer with signed auto-updater) and **Android** (`.apk` with native NFC and pull-only Remote Executive Portal) apps via **Tauri 2**.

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

- **Windows Desktop:** `src-tauri/src/lib.rs` spawns the bundled `smeazy-api` sidecar (`127.0.0.1:8000`) with `DATABASE_PATH` pointing to `%APPDATA%\ke.co.cotr.smeazypos\smeazy.db`. All SQLite migrations (`migrations/001` through `1002`) run automatically on startup and survive app updates.
- **Android Terminals:** Android devices do **not** spawn the local sidecar. They connect either via **LAN Network Pairing** to a Windows POS PC, or via **Remote Executive Portal** (pull-only read from Supabase Project 1 saved into local `remote_exec_data.json` with native Rust Argon2 password verification).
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
- **NSIS installer:** `src-tauri\target\release\bundle\nsis\SMEazy POS_3.3.4_x64-setup.exe`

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

Android launcher & API 26+ adaptive icons live under `src-tauri/gen/android/app/src/main/res/` and `src-tauri/icons/android/`.

---

## 5. Regenerating Icons & Automated GitHub Releases

To regenerate icons from a square 512×512 PNG:
```powershell
cargo tauri icon src-tauri\icons\icon.png
```

Pushing a version tag (`v*`) triggers `.github/workflows/build.yml`, which compiles the sidecar, builds the frontend, signs the Windows installer using `TAURI_SIGNING_PRIVATE_KEY` (matching `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`), and publishes a GitHub Release with `latest.json` for in-app **Settings → Software Update**.
