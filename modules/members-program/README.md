# Members' Loyalty & NTAG 21x RFID Points Wallet Module (Phases 1–5 Complete)

Isolated integration module connecting SMEazy POS to the **AWS Serverless Members' Loyalty & NTAG 213/215/216 RFID Wallet** datastream without modifying SMEazy's core offline-first SQLite flows or its concurrent Supabase full-system sync.

## Hard Guardrails

- **Feature Flag Isolated (`ENABLE_MEMBERS_PROGRAM=false` by default):** No AWS network requests or POS checkout mutations can execute unless explicitly enabled (`VITE_ENABLE_MEMBERS_PROGRAM=true`).
- **Zero Breaking Changes:** Legacy Cash / M-Pesa / Card tenders, customer tabs, VAT math, thermal receipt templates, and Supabase 34-table sync remain completely untouched.
- **Server-Side Source of Truth:** Point balances and anti-replay counters (`last_ctr`) are never stored or trusted on RFID cards, browser `localStorage`, or local SQLite — all balance mutations occur atomically in AWS DynamoDB (`MembersProgramTable`).
- **Built-In Smartphone NFC Read/Write:** Any NFC-enabled Android smartphone running SMEazy POS natively reads AND provisions NTAG 213/215/216 cards (including hardware UID+Counter ASCII mirror and 32-bit `PWD`/`PACK` write-protection via `SmeazyNfcBridge.kt`, plus Android Chrome Web NFC fallback) with zero external hardware required.

## Module Structure

- `modules/members-program/src/` — Shared TypeScript core (`config.ts`, `types.ts`, `ntag21x.ts`, `nfcBridge.ts`, `apiClient.ts`, `posLoyaltyAdapter.ts`).
- `infra/members-program/` — AWS SAM template (`template.yaml`, `samconfig.toml`), DynamoDB single-table atomic helpers, NTAG 21x HMAC/PIN crypto, Daraja STK Push + 3-min reconciler, 8 Lambda handlers, and full E2E sandbox test suite.
- `apps/member-portal/` — Standalone React + Vite + Tailwind Member Portal & Waitstaff NFC Companion PWA (deploys to SAM S3 + CloudFront).
- `src-tauri/gen/android/.../SmeazyNfcBridge.kt` & `MainActivity.kt` — Native Android `NfcA` NTAG 213/215/216 reader/writer built into SMEazy POS.
- `frontend/src/pages/MembersProgramPage.tsx` & `frontend/src/components/pos/MemberPointsModal.tsx` — Feature-flagged POS enrollment, smartphone card provisioning, and checkout redemption UI.
- `tools/card-provisioner/` — Optional desktop USB ACS ACR122U PC/SC CLI + NTAG 21x hardware simulator.
