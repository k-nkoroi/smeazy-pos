//! Provider-agnostic `FiscalAdapter` trait & DigiTax Kenya v2 (eTIMS OSCU) HTTP Adapter.
//!
//! API Base: `https://api.digitax.tech/ke/v2`
//! Auth: Per-company BYOK API key sent as either `Authorization: Bearer <key>` (default)
//!       or `X-API-Key: <key>` (`auth_header_mode = 'x_api_key'`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use smeazy_common::fiscal::{
    map_payment_method_to_kra_code, map_refund_reason_to_kra_code, sanitize_trader_invoice_number,
    DIGITAX_KE_V2_DEFAULT_BASE_URL,
};
use std::future::Future;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuthHeaderMode {
    Bearer,
    XApiKey,
}

impl AuthHeaderMode {
    pub fn from_db_str(s: &str) -> Self {
        if s.trim().eq_ignore_ascii_case("x_api_key") || s.trim().eq_ignore_ascii_case("x-api-key") {
            Self::XApiKey
        } else {
            Self::Bearer
        }
    }

    pub fn as_db_str(&self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::XApiKey => "x_api_key",
        }
    }
}

#[derive(Debug, Clone)]
pub struct FiscalCredentials {
    pub api_key: String,
    pub auth_header_mode: AuthHeaderMode,
    pub environment: String,
    pub digitax_business_id: Option<String>,
    pub callback_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FiscalItemSyncPayload {
    pub local_item_id: String,
    pub name: String,
    pub sku: Option<String>,
    pub unit_price: f64,
    pub item_class_code: String,
    pub tax_type: String,
    pub item_type_code: String,
    pub quantity_unit: String,
    pub package_unit: String,
    pub catering_levy_pct: f64,
}

#[derive(Debug, Clone)]
pub struct FiscalItemSyncResponse {
    pub remote_item_id: String,
    pub raw: Value,
}

#[derive(Debug, Clone)]
pub struct FiscalSaleSubmitResponse {
    pub remote_id: String,
    pub queue_status: String,
    pub is_completed: bool,
    pub is_failed: bool,
    pub etims_qr_url: Option<String>,
    pub kra_receipt_number: Option<String>,
    pub kra_invoice_number: Option<String>,
    pub kra_signature: Option<String>,
    pub error_message: Option<String>,
    pub raw: Value,
}

#[derive(Debug, Clone)]
pub struct FiscalHttpError {
    pub message: String,
    pub retryable: bool,
    pub retry_after_secs: Option<u64>,
}

impl FiscalHttpError {
    pub fn transient(msg: impl Into<String>, retry_after_secs: Option<u64>) -> Self {
        Self {
            message: msg.into(),
            retryable: true,
            retry_after_secs,
        }
    }

    pub fn permanent(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            retryable: false,
            retry_after_secs: None,
        }
    }
}

/// Provider-agnostic eTIMS fiscal adapter boundary so DigiTax Kenya v2 (and future providers
/// like Risiti Direct) coexist cleanly behind one uniform interface.
pub trait FiscalAdapter: Send + Sync {
    #[allow(dead_code)]
    fn provider_code(&self) -> &'static str;

    fn test_connection<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
    ) -> BoxFuture<'a, Result<Value, FiscalHttpError>>;

    fn sync_item<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        item: &'a FiscalItemSyncPayload,
    ) -> BoxFuture<'a, Result<FiscalItemSyncResponse, FiscalHttpError>>;

    fn submit_sale<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        payload: &'a Value,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>>;

    fn submit_credit_note<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        payload: &'a Value,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>>;

    fn get_sale_status<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        remote_sale_id: &'a str,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>>;
}

/// DigiTax Kenya API v2 (`https://api.digitax.tech/ke/v2`) adapter.
#[derive(Clone)]
pub struct DigiTaxAdapter {
    http: reqwest::Client,
    base_url: String,
}

impl DigiTaxAdapter {
    pub fn new() -> Self {
        let base_url = std::env::var("DIGITAX_KE_V2_BASE_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DIGITAX_KE_V2_DEFAULT_BASE_URL.to_string());
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(25))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { http, base_url }
    }

    #[allow(dead_code)]
    pub fn with_base_url(base_url: impl Into<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
        }
    }

    fn apply_auth(
        &self,
        req: reqwest::RequestBuilder,
        creds: &FiscalCredentials,
    ) -> reqwest::RequestBuilder {
        match creds.auth_header_mode {
            AuthHeaderMode::Bearer => req.bearer_auth(&creds.api_key),
            AuthHeaderMode::XApiKey => req.header("X-API-Key", &creds.api_key),
        }
        .header("Accept", "application/json")
    }

    async fn parse_response(resp: reqwest::Response) -> Result<Value, FiscalHttpError> {
        let status = resp.status();
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        let text = resp.text().await.unwrap_or_default();
        let json_val: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));

        if status.is_success() {
            return Ok(json_val);
        }

        let err_detail = json_val
            .get("message")
            .or_else(|| json_val.get("detail"))
            .or_else(|| json_val.get("error").and_then(|e| e.get("message").or(Some(e))))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if text.trim().is_empty() {
                    format!("HTTP {}", status.as_u16())
                } else {
                    text.chars().take(280).collect()
                }
            });

        let msg = format!("DigiTax HTTP {}: {}", status.as_u16(), err_detail);
        if status.as_u16() == 429 || status.is_server_error() || status.as_u16() == 408 {
            Err(FiscalHttpError::transient(msg, retry_after))
        } else {
            Err(FiscalHttpError::permanent(msg))
        }
    }

    /// Normalize DigiTax v2 sale / credit note response JSON into `FiscalSaleSubmitResponse`.
    pub fn parse_sale_response(val: Value) -> FiscalSaleSubmitResponse {
        let data = val.get("data").filter(|v| v.is_object()).unwrap_or(&val);
        let remote_id = data
            .get("id")
            .or_else(|| data.get("sale_id"))
            .or_else(|| val.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let queue_status = data
            .get("queue_status")
            .or_else(|| data.get("status"))
            .or_else(|| val.get("queue_status"))
            .and_then(|v| v.as_str())
            .unwrap_or("PENDING")
            .to_uppercase();

        let etims_qr_url = data
            .get("etims_url")
            .or_else(|| data.get("qr_code_url"))
            .or_else(|| data.get("receipt_url"))
            .or_else(|| data.get("qr_code_data"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let kra_receipt_number = data
            .get("receipt_number")
            .or_else(|| data.get("kra_receipt_number"))
            .or_else(|| data.get("etims_receipt_number"))
            .and_then(|v| {
                v.as_str()
                    .map(str::to_string)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            });

        let kra_invoice_number = data
            .get("invoice_number")
            .or_else(|| data.get("trader_invoice_number"))
            .and_then(|v| {
                v.as_str()
                    .map(str::to_string)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            });

        let kra_signature = data
            .get("receipt_signature")
            .or_else(|| data.get("signature"))
            .or_else(|| data.get("kra_internal_data"))
            .and_then(|v| v.as_str())
            .map(str::to_string);

        let is_completed = matches!(
            queue_status.as_str(),
            "COMPLETED" | "COMPLETE" | "SUCCESS" | "SYNCED"
        ) || (etims_qr_url.is_some() && kra_receipt_number.is_some());

        let is_failed = matches!(
            queue_status.as_str(),
            "FAILED" | "ERROR" | "REJECTED" | "ACTION_REQUIRED"
        );

        let error_message = if is_failed {
            data.get("error_message")
                .or_else(|| data.get("message"))
                .or_else(|| data.get("reason"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| Some(format!("DigiTax status: {}", queue_status)))
        } else {
            None
        };

        FiscalSaleSubmitResponse {
            remote_id,
            queue_status,
            is_completed,
            is_failed,
            etims_qr_url,
            kra_receipt_number,
            kra_invoice_number,
            kra_signature,
            error_message,
            raw: val,
        }
    }

    /// Build the DigiTax Kenya v2 `POST /sales` JSON body from our immutable outbox snapshot.
    pub fn build_digitax_sale_body(
        creds: &FiscalCredentials,
        payload: &Value,
        is_credit_note: bool,
    ) -> Value {
        let raw_inv = payload
            .get("trader_invoice_number")
            .and_then(|v| v.as_str())
            .unwrap_or("SMZ-SALE");
        let trader_invoice_number = sanitize_trader_invoice_number(raw_inv);

        let payment_type_code = payload
            .get("payment_type_code")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| {
                let m = payload
                    .get("payment_method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cash");
                map_payment_method_to_kra_code(m)
            });

        let mut items_out = Vec::new();
        if let Some(arr) = payload.get("items").and_then(|v| v.as_array()) {
            for it in arr {
                let qty = it.get("quantity").and_then(|v| v.as_f64()).unwrap_or(1.0).max(0.001);
                let unit_price = it.get("unit_price").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
                let discount_amount = it.get("discount_amount").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
                let catering_levy_pct = it.get("catering_levy_pct").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
                let mut item_obj = json!({
                    "item_name": it.get("name").and_then(|v| v.as_str()).unwrap_or("POS Item"),
                    "quantity": qty,
                    "unit_price": unit_price,
                    "discount_amount": discount_amount,
                    "tax_type_code": it.get("tax_type_code").and_then(|v| v.as_str()).unwrap_or("B"),
                    "item_class_code": it.get("item_class_code").and_then(|v| v.as_str()).unwrap_or("50202201"),
                });
                if let Some(dt_id) = it.get("digitax_item_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    item_obj["id"] = json!(dt_id);
                }
                if catering_levy_pct > 0.0 {
                    item_obj["catering_levy_rate"] = json!(catering_levy_pct);
                }
                items_out.push(item_obj);
            }
        }

        // For credit notes without itemized lines, include a summary refund line
        if is_credit_note && items_out.is_empty() {
            let gross = payload.get("gross_total").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
            items_out.push(json!({
                "item_name": payload.get("refund_reason").and_then(|v| v.as_str()).unwrap_or("Refund Adjustment"),
                "quantity": 1.0,
                "unit_price": gross,
                "discount_amount": 0.0,
                "tax_type_code": "B",
                "item_class_code": "50202201",
            }));
        }

        let mut body = json!({
            "trader_invoice_number": trader_invoice_number,
            "receipt_type_code": if is_credit_note { "R" } else { "S" },
            "invoice_status_code": if is_credit_note { "05" } else { "02" },
            "payment_type_code": payment_type_code,
            "items": items_out,
        });

        if let Some(name) = payload.get("customer_name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            body["customer_name"] = json!(name.trim());
        }
        if let Some(cb) = creds.callback_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            body["callback_url"] = json!(cb);
        }
        let sc_amt = payload.get("service_charge_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if sc_amt > 0.0 {
            body["service_charge_amount"] = json!(sc_amt);
        }
        let cl_amt = payload.get("catering_levy_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if cl_amt > 0.0 {
            body["catering_levy_amount"] = json!(cl_amt);
        }

        if is_credit_note {
            let reason_raw = payload
                .get("refund_reason")
                .and_then(|v| v.as_str())
                .unwrap_or("Refund");
            let explicit_code = payload
                .get("credit_note_reason_code")
                .and_then(|v| v.as_str());
            let kra_code = map_refund_reason_to_kra_code(reason_raw, explicit_code);
            body["credit_note_reason_code"] = json!(kra_code);
            if let Some(orig) = payload
                .get("original_invoice_number")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                body["original_invoice_number"] = json!(orig.trim());
            }
        }

        body
    }
}

impl Default for DigiTaxAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl FiscalAdapter for DigiTaxAdapter {
    fn provider_code(&self) -> &'static str {
        "digitax"
    }

    fn test_connection<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
    ) -> BoxFuture<'a, Result<Value, FiscalHttpError>> {
        Box::pin(async move {
            let url = format!("{}/items?limit=1", self.base_url);
            let resp = self
                .apply_auth(self.http.get(&url), creds)
                .send()
                .await
                .map_err(|e| FiscalHttpError::transient(format!("DigiTax unreachable: {}", e), None))?;
            Self::parse_response(resp).await
        })
    }

    fn sync_item<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        item: &'a FiscalItemSyncPayload,
    ) -> BoxFuture<'a, Result<FiscalItemSyncResponse, FiscalHttpError>> {
        Box::pin(async move {
            let url = format!("{}/items", self.base_url);
            let mut body = json!({
                "item_class_code": item.item_class_code,
                "item_type_code": item.item_type_code,
                "item_name": item.name,
                "origin_nation_code": "KE",
                "package_unit_code": item.package_unit,
                "quantity_unit_code": item.quantity_unit,
                "tax_type_code": item.tax_type,
                "default_unit_price": item.unit_price,
                "active": true,
            });
            if let Some(ref sku) = item.sku {
                if !sku.trim().is_empty() {
                    body["item_bar_code"] = json!(sku.trim());
                }
            }
            if item.catering_levy_pct > 0.0 {
                body["catering_levy_rate"] = json!(item.catering_levy_pct);
            }
            if let Some(cb) = creds.callback_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body["callback_url"] = json!(cb);
            }

            let resp = self
                .apply_auth(self.http.post(&url).json(&body), creds)
                .send()
                .await
                .map_err(|e| FiscalHttpError::transient(format!("DigiTax item sync error: {}", e), None))?;
            let val = Self::parse_response(resp).await?;
            let data = val.get("data").filter(|v| v.is_object()).unwrap_or(&val);
            let remote_item_id = data
                .get("id")
                .or_else(|| data.get("item_id"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .ok_or_else(|| FiscalHttpError::permanent("DigiTax /items response missing item id"))?;

            Ok(FiscalItemSyncResponse {
                remote_item_id,
                raw: val,
            })
        })
    }

    fn submit_sale<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        payload: &'a Value,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>> {
        Box::pin(async move {
            let url = format!("{}/sales", self.base_url);
            let body = Self::build_digitax_sale_body(creds, payload, false);
            let resp = self
                .apply_auth(self.http.post(&url).json(&body), creds)
                .send()
                .await
                .map_err(|e| FiscalHttpError::transient(format!("DigiTax sale submit error: {}", e), None))?;
            let val = Self::parse_response(resp).await?;
            Ok(Self::parse_sale_response(val))
        })
    }

    fn submit_credit_note<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        payload: &'a Value,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>> {
        Box::pin(async move {
            let url = format!("{}/sales", self.base_url);
            let body = Self::build_digitax_sale_body(creds, payload, true);
            let resp = self
                .apply_auth(self.http.post(&url).json(&body), creds)
                .send()
                .await
                .map_err(|e| FiscalHttpError::transient(format!("DigiTax credit note error: {}", e), None))?;
            let val = Self::parse_response(resp).await?;
            Ok(Self::parse_sale_response(val))
        })
    }

    fn get_sale_status<'a>(
        &'a self,
        creds: &'a FiscalCredentials,
        remote_sale_id: &'a str,
    ) -> BoxFuture<'a, Result<FiscalSaleSubmitResponse, FiscalHttpError>> {
        Box::pin(async move {
            let url = format!("{}/sales/{}", self.base_url, remote_sale_id.trim());
            let resp = self
                .apply_auth(self.http.get(&url), creds)
                .send()
                .await
                .map_err(|e| FiscalHttpError::transient(format!("DigiTax status poll error: {}", e), None))?;
            let val = Self::parse_response(resp).await?;
            Ok(Self::parse_sale_response(val))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digitax_sale_and_credit_note_payload_builder_enforces_schema() {
        let creds = FiscalCredentials {
            api_key: "dt_test_key".into(),
            auth_header_mode: AuthHeaderMode::Bearer,
            environment: "sandbox".into(),
            digitax_business_id: Some("BIZ123".into()),
            callback_url: Some("https://pos.example.co.ke/fiscal/digitax/webhook".into()),
        };

        let sale_snapshot = json!({
            "trader_invoice_number": "SMZ #1004 / Table 2",
            "payment_method": "mpesa",
            "customer_name": "Jane Wanjiku",
            "catering_levy_amount": 20.0,
            "service_charge_amount": 100.0,
            "items": [{
                "digitax_item_id": "dt_itm_01",
                "name": "Nyama Choma",
                "quantity": 1.0,
                "unit_price": 1280.0,
                "discount_amount": 0.0,
                "tax_type_code": "B",
                "item_class_code": "50202201",
                "catering_levy_pct": 2.0
            }]
        });
        let sale_body = DigiTaxAdapter::build_digitax_sale_body(&creds, &sale_snapshot, false);
        assert_eq!(sale_body["trader_invoice_number"], "SMZ-1004-Table-2");
        assert_eq!(sale_body["receipt_type_code"], "S");
        assert_eq!(sale_body["payment_type_code"], "06");
        assert_eq!(sale_body["catering_levy_amount"], 20.0);
        assert_eq!(sale_body["service_charge_amount"], 100.0);
        assert_eq!(sale_body["items"][0]["id"], "dt_itm_01");
        assert_eq!(sale_body["items"][0]["catering_levy_rate"], 2.0);

        let cn_snapshot = json!({
            "trader_invoice_number": "CN-0001",
            "original_invoice_number": "SMZ-1004-Table-2",
            "payment_method": "cash",
            "refund_reason": "Damaged bottle",
            "gross_total": 350.0,
        });
        let cn_body = DigiTaxAdapter::build_digitax_sale_body(&creds, &cn_snapshot, true);
        assert_eq!(cn_body["receipt_type_code"], "R");
        assert_eq!(cn_body["credit_note_reason_code"], "03");
        assert_eq!(cn_body["original_invoice_number"], "SMZ-1004-Table-2");
    }
}
