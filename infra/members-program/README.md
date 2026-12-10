# SMEazy Members' Loyalty & NTAG 21x RFID Wallet — AWS SAM Backend

Serverless, Free-Tier-first AWS stack (Datastream 2) running completely independently from SMEazy POS's SQLite ↔ Supabase sync (Datastream 1).

## Architecture Highlights
- **Zero VPC / Zero NAT Gateway** (`$0` idle network cost).
- **DynamoDB Single-Table (`MembersProgramTable`)** — default `PROVISIONED` (5 RCU / 5 WCU, well inside AWS Always-Free 25 RCU/WCU) with `GSI1` and `ttl`.
- **Atomic `TransactWriteItems`** on every credit and redemption (`IDEM#` `attribute_not_exists`, `MEMBER#` `status = ACTIVE AND points_balance >= cost`, `CARD#` `status = ACTIVE AND last_ctr < new_ctr`, immutable `TXN#`).
- **NTAG 21x (NTAG 213 / 215 / 216) Multi-Layer Security:**
  - Hardware 7-byte UID + 24-bit monotonic `NFC_CNT` ASCII mirror in NDEF URI.
  - Per-card server-derived HMAC-SHA256 binding token stored in 32-bit `PWD`/`PACK` write-protected NDEF memory.
  - Atomic DynamoDB monotonic counter check (`last_ctr < new_ctr`) with replay anomaly recording.
  - `scrypt`-hashed Member PIN enforced above `PIN_THRESHOLD` (default `500` pts) with 5-attempt lockout.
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
