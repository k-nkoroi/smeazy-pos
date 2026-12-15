# SMEazy Members' Loyalty & RFID Points Wallet — AWS SAM Backend (Optional Fallback)

Optional serverless, Free-Tier-first AWS stack (Datastream 2) running completely independently from SMEazy POS's Project 1 SQLite ↔ Supabase sync (Datastream 1).

> **Note:** For $0/month zero-AWS deployments, use [`supabase-members/`](../../supabase-members/README.md) (the default Datastream 2 provider). This AWS SAM backend maintains full API and card-hardware parity as an optional fallback.

## Architecture Highlights
- **Zero VPC / Zero NAT Gateway** (`$0` idle network cost).
- **DynamoDB Single-Table (`MembersProgramTable`)** — default `PROVISIONED` (5 RCU / 5 WCU, well inside AWS Always-Free 25 RCU/WCU) with `GSI1` and `ttl`.
- **Atomic `TransactWriteItems`** on every credit and redemption (`IDEM#` `attribute_not_exists`, `MEMBER#` `status = ACTIVE AND points_balance >= cost`, `CARD#` `status = ACTIVE` + `last_ctr < new_ctr` for NTAG 21x, immutable `TXN#`).
- **Dual Card Hardware Parity (`MIFARE_CLASSIC_1K` & `NTAG213`/`215`/`216`):**
  - **MIFARE Classic 1K (M1 — Primary):** 4-byte UID + 16-byte server-derived HMAC-SHA256 token stored in Sector 1, Block 4 and verified against `block4_token_hash` in `CARD#<uid>`.
  - **NTAG 21x:** Hardware 7-byte UID + 24-bit monotonic `NFC_CNT` ASCII mirror in NDEF URI + 32-bit `PWD`/`PACK` write-protection + atomic replay detection.
- **1FA Tap-to-Pay Default + Optional 2FA PIN:** Member PIN verification is cleanly gated behind `REQUIRE_MEMBER_PIN=false` by default (`pin_hash` and `scrypt` lockout logic remain intact for optional 2FA activation). `POST /v1/pos/quote` also returns authoritative pre-charge balance and shortfall previews.
- **Resilient M-Pesa Daraja STK Push:** Webhook immediately enqueues to SQS (`HTTP 200`), SQS Consumer credits atomically by `IDEM#MPESA#<MpesaReceiptNumber>`, and EventBridge Scheduler reconciles stale `PENDING` locks every 3 minutes via `stkpushquery`.

## One-Time SSM SecureString Secrets Setup

Before deploying, store secrets as `SecureString` in AWS SSM Parameter Store (never commit secrets):

```bash
aws ssm put-parameter --name /smeazy/members/ntag21x/hmac-master-key --type SecureString --value "<64-char-random-hex>"
aws ssm put-parameter --name /smeazy/members/webhook/secret-token    --type SecureString --value "<32-char-random-token>"
aws ssm put-parameter --name /smeazy/members/daraja/consumer-key     --type SecureString --value "<daraja-consumer-key>"
aws ssm put-parameter --name /smeazy/members/daraja/consumer-secret  --type SecureString --value "<daraja-consumer-secret>"
aws ssm put-parameter --name /smeazy/members/daraja/passkey          --type SecureString --value "<daraja-passkey>"
aws ssm put-parameter --name /smeazy/members/daraja/shortcode        --type SecureString --value "174379"
```

## Deploy

```bash
cd infra/members-program
npm install
npm test
sam build
sam deploy --guided                  # default: eu-west-1
# OR low-latency Cape Town (after enabling af-south-1 opt-in):
sam deploy --config-env cape_town
```
