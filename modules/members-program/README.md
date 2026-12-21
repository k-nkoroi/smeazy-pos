# Members' Loyalty & RFID Points Wallet Module

Isolated integration module connecting SMEazy POS to Datastream 2 — **2nd Free-Tier Supabase Project** (`supabase-members/`, default) or optional **AWS Serverless SAM** fallback (`infra/members-program/`) — without modifying SMEazy's core offline-first SQLite flows or its concurrent Project 1 Supabase 36-table full-system sync.

## Hard Guardrails

- **Feature Flag Isolated (`ENABLE_MEMBERS_PROGRAM=false` by default):** No Datastream 2 network requests or POS checkout mutations can execute unless explicitly enabled (`VITE_ENABLE_MEMBERS_PROGRAM=true` or configured in **Members → Cloud Setup**).
- **Zero Breaking Changes:** Legacy Cash / M-Pesa / Card tenders, customer tabs, VAT math, thermal receipt templates, and Project 1 Supabase 36-table sync remain completely untouched.
- **Server-Side Source of Truth:** Point balances, Block 4 HMAC token hashes, and anti-replay counters (`last_ctr`) are never stored or trusted on RFID cards, browser `localStorage`, or local SQLite — all balance mutations occur atomically in PostgreSQL (`FOR UPDATE` RPCs) or AWS DynamoDB (`TransactWriteItems`).
- **Manual / Offline Cash & M-Pesa Top-Ups + Optional STK Push:** Supports direct counter Cash & offline M-Pesa confirmation-code loading (`POST /v1/members/manual-topup` with duplicate code `409` guards and durable offline sync queue) plus Member Portal payment proof submissions (`POST /v1/wallet/manual-topup-request` → POS Cashier verification), feeding the exact same authoritative points wallet used at RFID checkout.
- **Dual Card Hardware & Multi-Platform Readers:**
  - **MIFARE Classic 1K (M1 — Primary):** 4-byte UID + server-derived 16-byte cryptographic HMAC-SHA256 token stored in **Sector 1, Block 4** with resilient `Key A/B` (`FF..FF` / `D3F7..F7`) fallback, automatic `InListPassiveTarget` re-select after `0x14` HALT, read-back verification before cloud binding, and hard write-block guardrails protecting Block 0 and all Sector Trailers.
  - **NTAG 213 / 215 / 216:** 7-byte UID + 24-bit monotonic `NFC_CNT` ASCII mirror + 32-bit `PWD`/`PACK` write-protection.
  - **Readers:** Desktop auto-detecting CH340 USB-Serial **PN532** (`src-tauri/src/pn532_serial.rs`, `115200` baud, manual COM override), built-in **Android NFC** (`SmeazyNfcBridge.kt` supporting both `MifareClassic` and `NfcA`), and Web NFC fallback.
- **1FA Tap-to-Pay Default + Optional 2FA PIN:** Checkout defaults to 1FA card tap (`require_member_pin = false`) with pre-charge balance/shortfall preview so insufficient balances never charge; optional 4-digit Member PIN 2FA can be enabled anytime from **Members → Discounts & Security** without changing cards or schemas.

## Module Structure

- `modules/members-program/src/` — Shared TypeScript core (`config.ts`, `types.ts`, `ntag21x.ts`, `nfcBridge.ts`, `apiClient.ts`, `posLoyaltyAdapter.ts`).
  - `SmeazyPosLoyaltyAdapter` connects exclusively through `SmeazyPosTransport` (`GET /pos/orders/:id`, `POST /pos/orders/:id/discount`, `POST /pos/orders/:id/checkout` using `method: "member_points"`).
- `supabase-members/` — Default $0/month 2nd Free-Tier Supabase backend (`schema.sql` + 3 Deno Edge Functions `members-api`, `mpesa-webhook`, `stk-reconciler` + E2E test suite).
- `infra/members-program/` — Optional AWS SAM serverless fallback (`template.yaml`, `samconfig.toml`, DynamoDB single-table atomic helpers, M1 + NTAG 21x crypto, Daraja STK Push + 3-min reconciler, 8 Lambda handlers, E2E test suite).
- `apps/member-portal/` — React + Vite + Tailwind Member Portal (builds standalone PWA or WordPress 7.2 Shadow DOM assets via `npm run build:wp`).
- `src-tauri/src/pn532_serial.rs` — Desktop-only (`#[cfg(desktop)]`) CH340 USB-Serial PN532 driver for MIFARE Classic 1K & NTAG 21x.
- `src-tauri/gen/android/.../SmeazyNfcBridge.kt` & `MainActivity.kt` — Native Android `MifareClassic` + `NfcA` reader/writer built into SMEazy POS.
- `frontend/src/pages/MembersProgramPage.tsx`, `frontend/src/components/pos/MemberPointsModal.tsx`, & `frontend/src/lib/membersBridge.ts` — Feature-flagged POS enrollment, website application approval queue, RFID card provisioning, discount/2FA management, and checkout redemption UI (routed via Rust `POST /members-cloud/proxy`).
- `tools/card-provisioner/` — Desktop Node CLI + simulators for USB-Serial PN532 (`pn532Serial.ts`) and ACS ACR122U (`acr122u.ts`).
