//! Provider-agnostic eTIMS Fiscal Helpers & DigiTax Kenya v2 (OSCU) Primitives.
//!
//! Shared across `smeazy-pos` (atomic offline checkout/refund outbox insertion) and
//! `smeazy-api` (DigiTax HTTP adapter, background outbox worker, and Svix webhook receiver).
//!
//! Invariants:
//! - Zero network calls inside POS checkout or refund transactions: outbox rows commit
//!   atomically in SQLite with a deterministic offline QR URL (`https://receipt.dg.tax/r/{biz}/{inv}`).
//! - `trader_invoice_number` strictly conforms to `[A-Za-z0-9\-_.,]` and `<= 50` chars.
//! - Svix Standard Webhooks signatures are verified in constant time with a ±5 minute replay window.
//! - No API keys or webhook secrets ever enter `sync_outbox` or cloud snapshots.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Sha256;
use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::round_money;

type HmacSha256 = Hmac<Sha256>;

pub const DIGITAX_KE_V2_DEFAULT_BASE_URL: &str = "https://api.digitax.tech/ke/v2";
pub const DIGITAX_RECEIPT_BASE_URL: &str = "https://receipt.dg.tax/r";
pub const MAX_TRADER_INVOICE_LEN: usize = 50;
pub const SVIX_MAX_SKEW_SECS: i64 = 300;

/// Strict sanitization of `trader_invoice_number` to satisfy DigiTax / KRA eTIMS rules:
/// - Allowed characters: `[A-Za-z0-9\-_.,]`
/// - Maximum length: 50 characters
/// - Always non-empty
pub fn sanitize_trader_invoice_number(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_TRADER_INVOICE_LEN));
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let valid = ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ',');
        if valid {
            out.push(ch);
            prev_dash = ch == '-';
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= MAX_TRADER_INVOICE_LEN {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("SMZ-{}", &Uuid::new_v4().simple().to_string()[..12].to_uppercase())
    } else if trimmed.len() > MAX_TRADER_INVOICE_LEN {
        trimmed[..MAX_TRADER_INVOICE_LEN].to_string()
    } else {
        trimmed
    }
}

/// Build the offline-ready DigiTax verification QR URL:
/// `https://receipt.dg.tax/r/{business_id}/{trader_invoice_number}`
/// Returns `None` if `digitax_business_id` is empty.
pub fn build_offline_qr_url(digitax_business_id: &str, trader_invoice_number: &str) -> Option<String> {
    let biz: String = digitax_business_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if biz.is_empty() {
        return None;
    }
    let inv = sanitize_trader_invoice_number(trader_invoice_number);
    Some(format!("{}/{}/{}", DIGITAX_RECEIPT_BASE_URL, biz, inv))
}

/// Hospitality tax & levy decomposition for VAT-inclusive pricing (e.g. 16% VAT + 2% Catering Levy + Service Charge).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct HospitalityTaxBreakdown {
    pub gross_total: f64,
    pub taxable_net: f64,
    pub vat_amount: f64,
    pub catering_levy_amount: f64,
    pub service_charge_amount: f64,
}

pub fn compute_hospitality_tax_breakdown(
    gross_total: f64,
    vat_rate_pct: f64,
    catering_levy_pct: f64,
    service_charge_pct: f64,
) -> HospitalityTaxBreakdown {
    let gross = round_money(gross_total.max(0.0));
    if gross <= 0.0 {
        return HospitalityTaxBreakdown {
            gross_total: 0.0,
            taxable_net: 0.0,
            vat_amount: 0.0,
            catering_levy_amount: 0.0,
            service_charge_amount: 0.0,
        };
    }
    let vat_p = vat_rate_pct.max(0.0);
    let cat_p = catering_levy_pct.max(0.0);
    let sc_p = service_charge_pct.max(0.0);

    let total_rate_pct = vat_p + cat_p + sc_p;
    if total_rate_pct <= 0.0 {
        return HospitalityTaxBreakdown {
            gross_total: gross,
            taxable_net: gross,
            vat_amount: 0.0,
            catering_levy_amount: 0.0,
            service_charge_amount: 0.0,
        };
    }

    let divisor = 1.0 + total_rate_pct / 100.0;
    let taxable_net = round_money(gross / divisor);
    let catering_levy_amount = round_money(taxable_net * cat_p / 100.0);
    let service_charge_amount = round_money(taxable_net * sc_p / 100.0);
    // Assign any 1-cent rounding residual to VAT (or taxable_net if VAT=0) so parts sum cleanly to gross
    let vat_amount = if vat_p > 0.0 {
        round_money((gross - taxable_net - catering_levy_amount - service_charge_amount).max(0.0))
    } else {
        0.0
    };
    let adjusted_net = if vat_p <= 0.0 {
        round_money((gross - catering_levy_amount - service_charge_amount).max(0.0))
    } else {
        taxable_net
    };

    HospitalityTaxBreakdown {
        gross_total: gross,
        taxable_net: adjusted_net,
        vat_amount,
        catering_levy_amount,
        service_charge_amount,
    }
}

/// Map SMEazy payment method names to KRA eTIMS `payment_type_code`.
pub fn map_payment_method_to_kra_code(method: &str) -> &'static str {
    match method.trim().to_ascii_lowercase().as_str() {
        "cash" => "01",
        "credit" | "tab" => "02",
        "cash_credit" => "03",
        "bank" | "bank_check" | "cheque" => "04",
        "card" | "debit_card" | "credit_card" | "visa" | "mastercard" => "05",
        "mpesa" | "m-pesa" | "mobile_money" | "airtel_money" => "06",
        _ => "07",
    }
}

/// Map SMEazy refund reason / explicit KRA code to KRA eTIMS credit note reason codes `01`..=`06`.
/// - `01`: Missing Quantity
/// - `02`: Missing Data
/// - `03`: Damaged
/// - `04`: Wasted
/// - `05`: Raw Material Shortage
/// - `06`: Refund (default)
pub fn map_refund_reason_to_kra_code(reason: &str, explicit_code: Option<&str>) -> &'static str {
    if let Some(code) = explicit_code.map(str::trim) {
        match code {
            "01" => return "01",
            "02" => return "02",
            "03" => return "03",
            "04" => return "04",
            "05" => return "05",
            "06" => return "06",
            _ => {}
        }
    }
    let low = reason.to_ascii_lowercase();
    if low.contains("missing qty") || low.contains("missing quantity") || low.contains("short") {
        "01"
    } else if low.contains("missing data") || low.contains("wrong pin") || low.contains("wrong details") {
        "02"
    } else if low.contains("damage") || low.contains("broken") || low.contains("spill") {
        "03"
    } else if low.contains("waste") || low.contains("spoil") || low.contains("expired") {
        "04"
    } else if low.contains("shortage") || low.contains("out of stock") {
        "05"
    } else {
        "06"
    }
}

/// Constant-time slice equality check to prevent HMAC timing attacks.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verify Standard Webhooks (Svix) HMAC-SHA256 signature over raw request bytes.
///
/// Format:
/// - Signed content: `"{webhook_id}.{webhook_timestamp}.{raw_body}"`
/// - Secret: optional `whsec_` prefix followed by standard Base64 key bytes (falls back to raw UTF-8 bytes if no prefix and invalid Base64).
/// - `signature_header`: space-separated list of `v1,<base64_hmac>` entries.
/// - Replay guard: rejects timestamps outside `now_unix_secs ± 300s`.
pub fn verify_svix_webhook_signature(
    secret: &str,
    webhook_id: &str,
    webhook_timestamp: &str,
    signature_header: &str,
    raw_body: &[u8],
    now_unix_secs: i64,
) -> Result<(), String> {
    let id = webhook_id.trim();
    let ts_str = webhook_timestamp.trim();
    let sig_hdr = signature_header.trim();
    if id.is_empty() || ts_str.is_empty() || sig_hdr.is_empty() {
        return Err("Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)".into());
    }

    let ts: i64 = ts_str
        .parse()
        .map_err(|_| "Invalid webhook-timestamp header (must be Unix seconds)".to_string())?;
    if (now_unix_secs - ts).abs() > SVIX_MAX_SKEW_SECS {
        return Err(format!(
            "Webhook timestamp outside ±{}s replay window",
            SVIX_MAX_SKEW_SECS
        ));
    }

    let secret_trimmed = secret.trim();
    if secret_trimmed.is_empty() {
        return Err("Webhook signing secret is not configured".into());
    }

    let key_bytes: Vec<u8> = if let Some(b64_part) = secret_trimmed.strip_prefix("whsec_") {
        B64.decode(b64_part)
            .map_err(|_| "Invalid Base64 in whsec_ webhook secret".to_string())?
    } else {
        B64.decode(secret_trimmed)
            .unwrap_or_else(|_| secret_trimmed.as_bytes().to_vec())
    };

    let mut mac = HmacSha256::new_from_slice(&key_bytes)
        .map_err(|_| "Invalid HMAC key length".to_string())?;
    mac.update(id.as_bytes());
    mac.update(b".");
    mac.update(ts_str.as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let expected_b64 = B64.encode(mac.finalize().into_bytes());

    let mut matched = false;
    for token in sig_hdr.split_whitespace() {
        if let Some((ver, sig_b64)) = token.split_once(',') {
            if ver == "v1" && ct_eq(sig_b64.as_bytes(), expected_b64.as_bytes()) {
                matched = true;
                break;
            }
        }
    }

    if matched {
        Ok(())
    } else {
        Err("Webhook HMAC-SHA256 signature verification failed".into())
    }
}

/// Line item snapshot stored immutably in `fiscal_outbox.payload_json` during POS checkout.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiscalSaleLineInput {
    pub local_item_id: Option<String>,
    pub sku: Option<String>,
    pub name: String,
    pub quantity: f64,
    pub unit_price: f64,
    pub discount: f64,
}

/// Parameters for atomically enqueuing a DigiTax eTIMS sale inside the SQLite checkout transaction.
#[derive(Debug, Clone)]
pub struct EnqueueFiscalSaleInput<'a> {
    pub business_id: &'a str,
    pub order_id: &'a str,
    pub total_amount: f64,
    pub vat_rate_pct: f64,
    pub order_discount: f64,
    pub payment_method: &'a str,
    pub customer_name: Option<&'a str>,
    pub customer_phone: Option<&'a str>,
    pub cashier_id: &'a str,
    pub items: Vec<FiscalSaleLineInput>,
}

/// Atomically enqueue an offline-safe DigiTax sale row inside the active checkout SQLite transaction.
/// No-op if fiscal integration is disabled, `provider != 'digitax'`, or `auto_submit_on_checkout == 0`.
pub async fn enqueue_digitax_sale_tx(
    tx: &mut Transaction<'_, Sqlite>,
    input: EnqueueFiscalSaleInput<'_>,
) -> Result<Option<String>, sqlx::Error> {
    let cfg: Option<(String, i64, i64, Option<String>, f64, f64)> = sqlx::query_as(
        "SELECT provider, enabled, auto_submit_on_checkout, digitax_business_id,
                COALESCE(default_catering_levy_pct, 0.0), COALESCE(default_service_charge_pct, 0.0)
         FROM company_fiscal_config
         WHERE company_id = ?",
    )
    .bind(input.business_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((provider, enabled, auto_submit, digitax_biz_id, default_catering_pct, default_sc_pct)) = cfg else {
        return Ok(None);
    };
    if enabled == 0 || auto_submit == 0 || !provider.eq_ignore_ascii_case("digitax") {
        return Ok(None);
    }

    let short_suffix = if input.order_id.len() >= 12 {
        &input.order_id[input.order_id.len() - 12..]
    } else {
        input.order_id
    };
    let trader_invoice_number = sanitize_trader_invoice_number(&format!("SMZ-{}", short_suffix.to_uppercase()));
    let offline_qr_url = digitax_biz_id
        .as_deref()
        .and_then(|biz| build_offline_qr_url(biz, &trader_invoice_number));

    let breakdown = compute_hospitality_tax_breakdown(
        input.total_amount,
        input.vat_rate_pct,
        default_catering_pct,
        default_sc_pct,
    );

    // Enrich line items with any local fiscal_item_map metadata inside the same tx
    let mut mapped_items = Vec::with_capacity(input.items.len());
    for it in &input.items {
        let map_row: Option<(Option<String>, String, String, f64)> = if let Some(ref lid) = it.local_item_id {
            sqlx::query_as(
                "SELECT digitax_item_id, item_class_code, tax_type, COALESCE(catering_levy_pct, 0.0)
                 FROM fiscal_item_map WHERE local_item_id = ? AND business_id = ?",
            )
            .bind(lid)
            .bind(input.business_id)
            .fetch_optional(&mut **tx)
            .await?
        } else {
            None
        };
        let (dt_item_id, class_code, tax_type, item_catering_pct) = map_row.unwrap_or((
            None,
            "50202201".to_string(),
            "B".to_string(),
            default_catering_pct,
        ));
        mapped_items.push(json!({
            "local_item_id": it.local_item_id,
            "digitax_item_id": dt_item_id,
            "sku": it.sku,
            "name": it.name,
            "quantity": it.quantity,
            "unit_price": round_money(it.unit_price),
            "discount_amount": round_money(it.discount.max(0.0)),
            "item_class_code": class_code,
            "tax_type_code": tax_type,
            "catering_levy_pct": item_catering_pct,
        }));
    }

    let payload = json!({
        "doc_type": "sale",
        "trader_invoice_number": trader_invoice_number,
        "receipt_type_code": "S",
        "invoice_status_code": "02",
        "payment_type_code": map_payment_method_to_kra_code(input.payment_method),
        "payment_method": input.payment_method,
        "customer_name": input.customer_name,
        "customer_phone": input.customer_phone,
        "cashier_id": input.cashier_id,
        "gross_total": breakdown.gross_total,
        "taxable_net": breakdown.taxable_net,
        "vat_rate_pct": input.vat_rate_pct,
        "vat_amount": breakdown.vat_amount,
        "order_discount": round_money(input.order_discount.max(0.0)),
        "catering_levy_pct": default_catering_pct,
        "catering_levy_amount": breakdown.catering_levy_amount,
        "service_charge_pct": default_sc_pct,
        "service_charge_amount": breakdown.service_charge_amount,
        "offline_qr_url": offline_qr_url,
        "items": mapped_items,
    });

    let outbox_id = Uuid::new_v4().to_string();
    let external_id = format!("digitax-sale-{}", input.order_id);
    let idempotency_key = format!("digitax:sale:{}", input.order_id);

    sqlx::query(
        "INSERT OR IGNORE INTO fiscal_outbox (
            id, business_id, local_sale_id, original_sale_id, doc_type,
            external_id, idempotency_key, payload_json, submission_state,
            provider, trader_invoice_number, offline_qr_url,
            catering_levy_amount, service_charge_amount, qr_code_data,
            created_at, updated_at
        ) VALUES (
            ?, ?, ?, NULL, 'invoice',
            ?, ?, ?, 'local_pending',
            'digitax', ?, ?,
            ?, ?, ?,
            datetime('now'), datetime('now')
        )",
    )
    .bind(&outbox_id)
    .bind(input.business_id)
    .bind(input.order_id)
    .bind(&external_id)
    .bind(&idempotency_key)
    .bind(payload.to_string())
    .bind(&trader_invoice_number)
    .bind(&offline_qr_url)
    .bind(breakdown.catering_levy_amount)
    .bind(breakdown.service_charge_amount)
    .bind(&offline_qr_url)
    .execute(&mut **tx)
    .await?;

    Ok(Some(outbox_id))
}

/// Parameters for atomically enqueuing a DigiTax Credit Note inside an approved refund transaction.
#[derive(Debug, Clone)]
pub struct EnqueueFiscalCreditNoteInput<'a> {
    pub business_id: &'a str,
    pub refund_request_id: &'a str,
    pub original_order_id: &'a str,
    pub refund_amount: f64,
    pub vat_rate_pct: f64,
    pub refund_method: &'a str,
    pub reason: &'a str,
    pub explicit_reason_code: Option<&'a str>,
    pub customer_name: Option<&'a str>,
}

/// Atomically enqueue an offline-safe DigiTax Credit Note row inside `approve_refund_request`.
pub async fn enqueue_digitax_credit_note_tx(
    tx: &mut Transaction<'_, Sqlite>,
    input: EnqueueFiscalCreditNoteInput<'_>,
) -> Result<Option<String>, sqlx::Error> {
    let cfg: Option<(String, i64, Option<String>, f64, f64)> = sqlx::query_as(
        "SELECT provider, enabled, digitax_business_id,
                COALESCE(default_catering_levy_pct, 0.0), COALESCE(default_service_charge_pct, 0.0)
         FROM company_fiscal_config
         WHERE company_id = ?",
    )
    .bind(input.business_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((provider, enabled, digitax_biz_id, default_catering_pct, default_sc_pct)) = cfg else {
        return Ok(None);
    };
    if enabled == 0 || !provider.eq_ignore_ascii_case("digitax") {
        return Ok(None);
    }

    // Look up original invoice number if one was enqueued
    let orig_inv: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(kra_invoice_number, trader_invoice_number)
         FROM fiscal_outbox
         WHERE business_id = ? AND local_sale_id = ? AND doc_type = 'invoice'
         LIMIT 1",
    )
    .bind(input.business_id)
    .bind(input.original_order_id)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();

    let short_ref = if input.refund_request_id.len() >= 10 {
        &input.refund_request_id[..10]
    } else {
        input.refund_request_id
    };
    let trader_invoice_number = sanitize_trader_invoice_number(&format!("CN-{}", short_ref.to_uppercase()));
    let offline_qr_url = digitax_biz_id
        .as_deref()
        .and_then(|biz| build_offline_qr_url(biz, &trader_invoice_number));

    let reason_code = map_refund_reason_to_kra_code(input.reason, input.explicit_reason_code);
    let breakdown = compute_hospitality_tax_breakdown(
        input.refund_amount,
        input.vat_rate_pct,
        default_catering_pct,
        default_sc_pct,
    );

    let payload = json!({
        "doc_type": "credit_note",
        "trader_invoice_number": trader_invoice_number,
        "original_invoice_number": orig_inv,
        "original_order_id": input.original_order_id,
        "receipt_type_code": "R",
        "invoice_status_code": "05",
        "credit_note_reason_code": reason_code,
        "refund_reason": input.reason,
        "payment_type_code": map_payment_method_to_kra_code(input.refund_method),
        "customer_name": input.customer_name,
        "gross_total": breakdown.gross_total,
        "taxable_net": breakdown.taxable_net,
        "vat_amount": breakdown.vat_amount,
        "catering_levy_amount": breakdown.catering_levy_amount,
        "service_charge_amount": breakdown.service_charge_amount,
        "offline_qr_url": offline_qr_url,
    });

    let outbox_id = Uuid::new_v4().to_string();
    let local_cn_id = format!("cn:{}", input.refund_request_id);
    let external_id = format!("digitax-cn-{}", input.refund_request_id);
    let idempotency_key = format!("digitax:cn:{}", input.refund_request_id);

    sqlx::query(
        "INSERT OR IGNORE INTO fiscal_outbox (
            id, business_id, local_sale_id, original_sale_id, doc_type,
            external_id, idempotency_key, payload_json, submission_state,
            provider, trader_invoice_number, offline_qr_url, credit_note_reason_code,
            catering_levy_amount, service_charge_amount, qr_code_data,
            created_at, updated_at
        ) VALUES (
            ?, ?, ?, ?, 'credit_note',
            ?, ?, ?, 'local_pending',
            'digitax', ?, ?, ?,
            ?, ?, ?,
            datetime('now'), datetime('now')
        )",
    )
    .bind(&outbox_id)
    .bind(input.business_id)
    .bind(&local_cn_id)
    .bind(input.original_order_id)
    .bind(&external_id)
    .bind(&idempotency_key)
    .bind(payload.to_string())
    .bind(&trader_invoice_number)
    .bind(&offline_qr_url)
    .bind(reason_code)
    .bind(breakdown.catering_levy_amount)
    .bind(breakdown.service_charge_amount)
    .bind(&offline_qr_url)
    .execute(&mut **tx)
    .await?;

    Ok(Some(outbox_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trader_invoice_number_sanitizes_and_enforces_50_char_limit() {
        assert_eq!(sanitize_trader_invoice_number("SMZ #100 / Bar & Grill"), "SMZ-100-Bar-Grill");
        assert_eq!(sanitize_trader_invoice_number("INV_2026.01,A-1"), "INV_2026.01,A-1");
        let long = format!("SMZ-{}", "A".repeat(80));
        let sanitized = sanitize_trader_invoice_number(&long);
        assert_eq!(sanitized.len(), 50);
        assert!(sanitized.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ',')));
        let empty = sanitize_trader_invoice_number("   !!!@@@   ");
        assert!(empty.starts_with("SMZ-"));
        assert!(empty.len() <= 50);
    }

    #[test]
    fn offline_qr_url_formats_digitax_receipt_link() {
        assert_eq!(
            build_offline_qr_url("BIZ_12345", "SMZ-0001").as_deref(),
            Some("https://receipt.dg.tax/r/BIZ_12345/SMZ-0001")
        );
        assert_eq!(build_offline_qr_url("   ", "SMZ-0001"), None);
    }

    #[test]
    fn hospitality_tax_breakdown_handles_vat_catering_levy_and_service_charge() {
        // Standard 16% VAT inclusive, no levies
        let std = compute_hospitality_tax_breakdown(1160.0, 16.0, 0.0, 0.0);
        assert_eq!(std.taxable_net, 1000.0);
        assert_eq!(std.vat_amount, 160.0);
        assert_eq!(std.catering_levy_amount, 0.0);
        assert_eq!(std.service_charge_amount, 0.0);

        // 16% VAT + 2% Catering Levy + 10% Service Charge -> divisor 1.28 -> net 1000
        let hosp = compute_hospitality_tax_breakdown(1280.0, 16.0, 2.0, 10.0);
        assert_eq!(hosp.taxable_net, 1000.0);
        assert_eq!(hosp.vat_amount, 160.0);
        assert_eq!(hosp.catering_levy_amount, 20.0);
        assert_eq!(hosp.service_charge_amount, 100.0);
        assert_eq!(
            round_money(hosp.taxable_net + hosp.vat_amount + hosp.catering_levy_amount + hosp.service_charge_amount),
            1280.0
        );
    }

    #[test]
    fn svix_webhook_signature_verifies_and_rejects_tampering_or_replay() {
        let raw_key = b"super-secret-digitax-webhook-key-32b";
        let secret = format!("whsec_{}", B64.encode(raw_key));
        let webhook_id = "msg_2pXq987654321";
        let now = 1_760_000_000i64;
        let ts_str = now.to_string();
        let body = br#"{"event":"sale.sync","data":{"id":"dt_sale_1","queue_status":"COMPLETED"}}"#;

        let mut mac = HmacSha256::new_from_slice(raw_key).unwrap();
        mac.update(webhook_id.as_bytes());
        mac.update(b".");
        mac.update(ts_str.as_bytes());
        mac.update(b".");
        mac.update(body);
        let valid_sig = format!("v1,{}", B64.encode(mac.finalize().into_bytes()));

        // Valid single & multi-signature header
        assert!(verify_svix_webhook_signature(&secret, webhook_id, &ts_str, &valid_sig, body, now + 10).is_ok());
        let multi = format!("v1,invalidSig== {}", valid_sig);
        assert!(verify_svix_webhook_signature(&secret, webhook_id, &ts_str, &multi, body, now + 10).is_ok());

        // Tampered body must fail
        assert!(verify_svix_webhook_signature(&secret, webhook_id, &ts_str, &valid_sig, b"{\"event\":\"sale.sync\",\"tampered\":true}", now + 10).is_err());

        // Stale timestamp (> 5 minutes) must fail replay protection
        assert!(verify_svix_webhook_signature(&secret, webhook_id, &ts_str, &valid_sig, body, now + 305).is_err());

        // Wrong secret must fail
        let wrong_secret = format!("whsec_{}", B64.encode(b"different-secret-key"));
        assert!(verify_svix_webhook_signature(&wrong_secret, webhook_id, &ts_str, &valid_sig, body, now + 10).is_err());
    }

    #[test]
    fn refund_reason_maps_to_valid_kra_codes_01_through_06() {
        assert_eq!(map_refund_reason_to_kra_code("any", Some("01")), "01");
        assert_eq!(map_refund_reason_to_kra_code("damaged glass", None), "03");
        assert_eq!(map_refund_reason_to_kra_code("spoiled dish", None), "04");
        assert_eq!(map_refund_reason_to_kra_code("customer changed mind", None), "06");
    }
}
