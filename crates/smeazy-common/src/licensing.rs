//! Offline-first SMEazy POS Licensing Cryptography & Lifecycle Evaluator.
//!
//! Pure Rust (100% portable across Windows desktop and Android mobile builds):
//! - Ed25519 verification of `SMZCERT1.<base64url(canonical_json)>.<base64url(sig64)>`
//!   using `ed25519-dalek` (`verify_strict`), byte-for-byte compatible with the HostAfrica
//!   PHP 8.2+ Licensing Engine and Node.js test harness.
//! - Accurate +12 calendar month math with leap-year clamping (Feb 29 -> Feb 28).
//! - Monotonic clock-rollback watermark evaluation (tolerating minor NTP jitter up to 2h).
//! - Three exact lifecycle states: `ACTIVE`, `EXPIRED_GRACE` (48h countdown), `DISCONNECTED` (locked).

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Timelike, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_LICENSE_API_URL: &str = "https://smeazy.structellect.co.ke";
pub const LICENSE_PORTAL_URL: &str = "https://smeazy.structellect.co.ke";
pub const LICENSE_SUPPORT_EMAIL: &str = "support@structellect.co.ke";
pub const CERT_PREFIX: &str = "SMZCERT1";
pub const DEFAULT_GRACE_HOURS: i64 = 48;
/// Tolerance for minor NTP clock adjustments / DST drift before flagging rollback tampering.
pub const CLOCK_ROLLBACK_TOLERANCE_HOURS: i64 = 2;

/// Compiled-in Ed25519 public key (32 bytes, Standard Base64).
///
/// PRODUCTION RELEASE STEP:
/// Replace this constant with the 32-byte Base64 PUBLIC key generated in
/// WordPress Admin -> SMEazy Licensing -> Settings -> Cryptography & Signing Keys
/// (NEVER put the private key here!).
/// During development and automated testing, `SMEAZY_LICENSE_PUBKEY_B64` overrides this constant.
pub const DEFAULT_ED25519_PUBLIC_KEY_B64: &str = "g3jQaUa8uGQ3YOiwkk7UMy9dqNJFNs/IJM1k3HeUuDE=";

const CROCKFORD_ALPHABET: &str = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SignedLicensePayload {
    pub activated_at: String,
    pub anon_company_id: String,
    pub cert_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_code: Option<String>,
    pub grace_hours: i64,
    #[serde(default)]
    pub is_lifetime: bool,
    pub iss: String,
    pub issued_at: String,
    pub license_id: String,
    pub license_key_masked: String,
    pub plan_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewal_at: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LicenseLifecycleStatus {
    Active,
    ExpiredGrace,
    Disconnected,
    Suspended,
    Unlicensed,
}

impl LicenseLifecycleStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "ACTIVE",
            Self::ExpiredGrace => "EXPIRED_GRACE",
            Self::Disconnected => "DISCONNECTED",
            Self::Suspended => "SUSPENDED",
            Self::Unlicensed => "UNLICENSED",
        }
    }

    pub fn is_locked(&self) -> bool {
        matches!(self, Self::Disconnected | Self::Suspended)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvaluatedLicense {
    pub status: LicenseLifecycleStatus,
    pub effective_now_utc: DateTime<Utc>,
    pub grace_deadline_at: Option<DateTime<Utc>>,
    pub seconds_until_disconnect: i64,
    pub days_until_renewal: i64,
    pub is_lifetime: bool,
    pub clock_rollback_warning: bool,
    pub updated_last_seen_utc: DateTime<Utc>,
}

/// Returns the active Ed25519 public key (Base64): env override `SMEAZY_LICENSE_PUBKEY_B64` if set,
/// otherwise the compiled-in `DEFAULT_ED25519_PUBLIC_KEY_B64`.
pub fn active_ed25519_public_key_b64() -> String {
    if let Ok(v) = std::env::var("SMEAZY_LICENSE_PUBKEY_B64") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_ED25519_PUBLIC_KEY_B64.to_string()
}

/// Returns true ONLY in debug builds when `SMEAZY_LICENSE_BYPASS=true` is explicitly set.
/// Strictly disabled in `--release` production binaries.
pub fn is_dev_license_bypass_enabled() -> bool {
    #[cfg(debug_assertions)]
    {
        std::env::var("SMEAZY_LICENSE_BYPASS")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false)
    }
    #[cfg(not(debug_assertions))]
    {
        false
    }
}

/// Normalize user-entered license number (`smz 7k4m 9p2w 8x3q v5tn` -> `SMZ-7K4M-9P2W-8X3Q-V5TN`).
pub fn normalize_license_key(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .to_ascii_uppercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_')
        .map(|c| if c == '–' || c == '—' { '-' } else { c })
        .collect();

    if clean.starts_with("SMZ") && !clean.contains('-') && clean.len() == 19 {
        let body = &clean[3..];
        return format!(
            "SMZ-{}-{}-{}-{}",
            &body[0..4],
            &body[4..8],
            &body[8..12],
            &body[12..16]
        );
    }
    clean
}

pub fn is_valid_license_key_format(normalized: &str) -> bool {
    let parts: Vec<&str> = normalized.split('-').collect();
    if parts.len() != 5 || parts[0] != "SMZ" {
        return false;
    }
    parts[1..]
        .iter()
        .all(|g| g.len() == 4 && g.chars().all(|c| CROCKFORD_ALPHABET.contains(c)))
}

pub fn mask_license_key(normalized: &str) -> String {
    let parts: Vec<&str> = normalized.split('-').collect();
    if parts.len() != 5 {
        return "SMZ-••••-••••-••••".to_string();
    }
    format!("{}-{}-••••-••••-{}", parts[0], parts[1], parts[4])
}

/// Derive a deterministic, one-way anonymized 64-char SHA-256 `company_hash` from business inputs
/// and a stable per-company seed. Zero PII (names, sales, phones, customers) leaves the device.
pub fn derive_company_hash(business_name: &str, registration_no: Option<&str>, stable_seed: &str) -> String {
    let norm_name = business_name
        .trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let norm_reg = registration_no
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(b"smeazy-company-v1|");
    hasher.update(norm_name.as_bytes());
    hasher.update(b"|");
    hasher.update(norm_reg.as_bytes());
    hasher.update(b"|");
    hasher.update(stable_seed.trim().as_bytes());
    hex::encode(hasher.finalize())
}

/// Add N calendar months in UTC, clamping day-of-month (e.g. Jan 31 + 1m -> Feb 28/29, Feb 29 + 12m -> Feb 28).
pub fn add_calendar_months(dt: DateTime<Utc>, months: u32) -> DateTime<Utc> {
    let total_months = (dt.year() as i64) * 12 + (dt.month() as i64 - 1) + (months as i64);
    let target_year = total_months.div_euclid(12) as i32;
    let target_month = (total_months.rem_euclid(12) + 1) as u32;
    let max_day = days_in_month(target_year, target_month);
    let clamped_day = dt.day().min(max_day);
    let date = NaiveDate::from_ymd_opt(target_year, target_month, clamped_day)
        .expect("clamped calendar date must be valid");
    let naive_dt = date
        .and_hms_opt(dt.hour(), dt.minute(), dt.second())
        .expect("valid time components");
    Utc.from_utc_datetime(&naive_dt)
}

/// Add exactly 12 calendar months in UTC, clamping Feb 29 -> Feb 28 in non-leap years.
pub fn add_twelve_calendar_months(dt: DateTime<Utc>) -> DateTime<Utc> {
    add_calendar_months(dt, 12)
}

/// Resolve canonical cycle_code and renewal_cycle_months from a signed license payload.
pub fn resolve_cycle_info(payload: &SignedLicensePayload) -> (String, Option<i64>, bool) {
    let raw_code = payload
        .cycle_code
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let is_lifetime = payload.is_lifetime || matches!(raw_code.as_deref(), Some("lifetime"));
    if is_lifetime {
        return ("lifetime".to_string(), None, true);
    }
    match raw_code.as_deref() {
        Some("monthly") => ("monthly".to_string(), Some(1), false),
        Some("semiannual") | Some("semi_annual") | Some("6-month") | Some("6_month") => {
            ("semiannual".to_string(), Some(6), false)
        }
        _ => ("annual".to_string(), Some(12), false),
    }
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

/// Parse ISO-8601 / SQLite UTC timestamps cleanly (`2026-12-20T15:00:00Z` or `2026-12-20 15:00:00`).
pub fn parse_utc_timestamp(raw: &str) -> Result<DateTime<Utc>, String> {
    let trimmed = raw.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(dt.with_timezone(&Utc));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
        return Ok(Utc.from_utc_datetime(&naive));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f") {
        return Ok(Utc.from_utc_datetime(&naive));
    }
    Err(format!("Invalid UTC timestamp: '{}'", raw))
}

/// Verify a `SMZCERT1.<base64url(canonical_json)>.<base64url(ed25519_sig64)>` certificate
/// strictly against the provided 32-byte Ed25519 public key (Standard Base64 or Base64URL).
pub fn verify_certificate_with_pubkey(
    cert_str: &str,
    pubkey_b64: &str,
) -> Result<SignedLicensePayload, String> {
    let trimmed = cert_str.trim();
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() != 3 || parts[0] != CERT_PREFIX {
        return Err("Invalid license certificate format (expected SMZCERT1.<payload>.<signature>)".into());
    }

    let pub_bytes = B64_STD
        .decode(pubkey_b64.trim())
        .or_else(|_| B64_URL.decode(pubkey_b64.trim()))
        .map_err(|_| "Configured Ed25519 public key is not valid Base64".to_string())?;
    let pub_arr: [u8; 32] = pub_bytes
        .try_into()
        .map_err(|_| "Configured Ed25519 public key must be exactly 32 bytes".to_string())?;
    let verifying_key = VerifyingKey::from_bytes(&pub_arr)
        .map_err(|e| format!("Invalid Ed25519 public key: {}", e))?;

    let sig_bytes = B64_URL
        .decode(parts[2])
        .map_err(|_| "Certificate signature is not valid Base64URL".to_string())?;
    let sig_arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| "Certificate Ed25519 signature must be exactly 64 bytes".to_string())?;
    let signature = Signature::from_bytes(&sig_arr);

    // Exact signed bytes: ASCII UTF-8 "SMZCERT1.<payload_b64url>"
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    verifying_key
        .verify_strict(signing_input.as_bytes(), &signature)
        .map_err(|_| "License certificate cryptographic signature verification failed".to_string())?;

    let payload_bytes = B64_URL
        .decode(parts[1])
        .map_err(|_| "Certificate payload is not valid Base64URL".to_string())?;
    let payload: SignedLicensePayload = serde_json::from_slice(&payload_bytes)
        .map_err(|e| format!("Malformed license certificate payload: {}", e))?;

    // Validate critical timestamps inside signed payload
    parse_utc_timestamp(&payload.activated_at)?;
    let (_, _, is_lifetime) = resolve_cycle_info(&payload);
    if !is_lifetime {
        let ren = payload
            .renewal_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Non-lifetime certificate payload missing renewal_at".to_string())?;
        parse_utc_timestamp(ren)?;
    } else if let Some(ref ren) = payload.renewal_at {
        if !ren.trim().is_empty() {
            parse_utc_timestamp(ren)?;
        }
    }
    if payload.anon_company_id.trim().is_empty() || payload.license_id.trim().is_empty() {
        return Err("Certificate payload missing license_id or anon_company_id".into());
    }

    Ok(payload)
}

pub fn verify_certificate(cert_str: &str) -> Result<SignedLicensePayload, String> {
    verify_certificate_with_pubkey(cert_str, &active_ed25519_public_key_b64())
}

/// Evaluate the effective offline license lifecycle state with monotonic clock-rollback protection
/// and full support for `lifetime` (non-expiring) as well as variable cycles (`monthly`, `semiannual`, `annual`).
pub fn evaluate_license_state_ext(
    stored_status: &str,
    is_lifetime: bool,
    renewal_at: Option<DateTime<Utc>>,
    grace_hours: i64,
    now_utc: DateTime<Utc>,
    max_known_utc: DateTime<Utc>,
) -> EvaluatedLicense {
    let tolerance = Duration::hours(CLOCK_ROLLBACK_TOLERANCE_HOURS);
    let clock_rollback_warning = now_utc < (max_known_utc - tolerance);
    let effective_now_utc = if clock_rollback_warning {
        max_known_utc
    } else {
        now_utc
    };
    let updated_last_seen_utc = if now_utc > max_known_utc {
        now_utc
    } else {
        max_known_utc
    };

    if stored_status.eq_ignore_ascii_case("SUSPENDED") {
        return EvaluatedLicense {
            status: LicenseLifecycleStatus::Suspended,
            effective_now_utc,
            grace_deadline_at: renewal_at.map(|r| r + Duration::hours(grace_hours.max(0))),
            seconds_until_disconnect: 0,
            days_until_renewal: 0,
            is_lifetime,
            clock_rollback_warning,
            updated_last_seen_utc,
        };
    }

    if is_lifetime {
        return EvaluatedLicense {
            status: LicenseLifecycleStatus::Active,
            effective_now_utc,
            grace_deadline_at: None,
            seconds_until_disconnect: 0,
            days_until_renewal: 0,
            is_lifetime: true,
            clock_rollback_warning: false,
            updated_last_seen_utc,
        };
    }

    let Some(ren) = renewal_at else {
        return EvaluatedLicense {
            status: LicenseLifecycleStatus::Disconnected,
            effective_now_utc,
            grace_deadline_at: None,
            seconds_until_disconnect: 0,
            days_until_renewal: 0,
            is_lifetime: false,
            clock_rollback_warning,
            updated_last_seen_utc,
        };
    };

    let grace_deadline_at = ren + Duration::hours(grace_hours.max(0));
    let status = if effective_now_utc >= grace_deadline_at {
        LicenseLifecycleStatus::Disconnected
    } else if effective_now_utc >= ren {
        LicenseLifecycleStatus::ExpiredGrace
    } else {
        LicenseLifecycleStatus::Active
    };

    let seconds_until_disconnect = (grace_deadline_at - effective_now_utc).num_seconds().max(0);
    let secs_to_renewal = (ren - effective_now_utc).num_seconds();
    let days_until_renewal = if secs_to_renewal >= 0 {
        (secs_to_renewal + 86_399) / 86_400
    } else {
        secs_to_renewal / 86_400
    };

    EvaluatedLicense {
        status,
        effective_now_utc,
        grace_deadline_at: Some(grace_deadline_at),
        seconds_until_disconnect,
        days_until_renewal,
        is_lifetime: false,
        clock_rollback_warning,
        updated_last_seen_utc,
    }
}

/// Evaluate a standard renewable (non-lifetime) license lifecycle state.
pub fn evaluate_license_state(
    stored_status: &str,
    renewal_at: DateTime<Utc>,
    grace_hours: i64,
    now_utc: DateTime<Utc>,
    max_known_utc: DateTime<Utc>,
) -> EvaluatedLicense {
    evaluate_license_state_ext(
        stored_status,
        false,
        Some(renewal_at),
        grace_hours,
        now_utc,
        max_known_utc,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn make_signed_cert(signing_key: &SigningKey, payload: &SignedLicensePayload) -> String {
        let json = serde_json::to_string(payload).unwrap();
        let payload_b64 = B64_URL.encode(json.as_bytes());
        let signing_input = format!("{}.{}", CERT_PREFIX, payload_b64);
        let sig = signing_key.sign(signing_input.as_bytes());
        format!("{}.{}", signing_input, B64_URL.encode(sig.to_bytes()))
    }

    #[test]
    fn leap_year_plus_twelve_months_clamps_feb29_to_feb28() {
        let feb29 = parse_utc_timestamp("2028-02-29T15:45:10Z").unwrap();
        let next = add_twelve_calendar_months(feb29);
        assert_eq!(next.to_rfc3339_opts(chrono::SecondsFormat::Secs, true), "2029-02-28T15:45:10Z");

        let standard = parse_utc_timestamp("2026-12-20T08:00:00Z").unwrap();
        let next_std = add_twelve_calendar_months(standard);
        assert_eq!(next_std.to_rfc3339_opts(chrono::SecondsFormat::Secs, true), "2027-12-20T08:00:00Z");
    }

    #[test]
    fn ed25519_certificate_verifies_valid_and_rejects_tampered_payload() {
        let seed: [u8; 32] = [7u8; 32];
        let signing_key = SigningKey::from_bytes(&seed);
        let pub_b64 = B64_STD.encode(signing_key.verifying_key().to_bytes());

        let payload = SignedLicensePayload {
            activated_at: "2026-12-20T15:00:00Z".into(),
            anon_company_id: "cmp_9f8a2c4b1e7d".into(),
            cert_version: 1,
            cycle_code: Some("annual".into()),
            grace_hours: 48,
            is_lifetime: false,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: "2026-12-20T15:00:00Z".into(),
            license_id: "11111111-2222-3333-4444-555555555555".into(),
            license_key_masked: "SMZ-7K4M-••••-••••-V5TN".into(),
            plan_code: "SMEAZY_POS_STANDARD".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: Some("2027-12-20T15:00:00Z".into()),
            status: "ACTIVE".into(),
        };

        let cert = make_signed_cert(&signing_key, &payload);
        let decoded = verify_certificate_with_pubkey(&cert, &pub_b64).expect("valid cert must verify");
        assert_eq!(decoded, payload);

        // Tamper renewal_at while keeping original signature -> MUST FAIL
        let parts: Vec<&str> = cert.split('.').collect();
        let mut tampered = payload.clone();
        tampered.renewal_at = Some("2099-12-31T23:59:59Z".into());
        let tampered_b64 = B64_URL.encode(serde_json::to_string(&tampered).unwrap().as_bytes());
        let tampered_cert = format!("{}.{}.{}", parts[0], tampered_b64, parts[2]);
        assert!(verify_certificate_with_pubkey(&tampered_cert, &pub_b64).is_err());
    }

    #[test]
    fn variable_cycles_and_lifetime_never_expire() {
        let jan31 = parse_utc_timestamp("2026-01-31T10:00:00Z").unwrap();
        assert_eq!(
            add_calendar_months(jan31, 1).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "2026-02-28T10:00:00Z"
        );
        assert_eq!(
            add_calendar_months(jan31, 6).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "2026-07-31T10:00:00Z"
        );

        // Lifetime certificate verifies with renewal_at = None and never expires 10 years later
        let signing_key = SigningKey::from_bytes(&[11u8; 32]);
        let pub_b64 = B64_STD.encode(signing_key.verifying_key().to_bytes());
        let life_payload = SignedLicensePayload {
            activated_at: "2026-01-01T00:00:00Z".into(),
            anon_company_id: "cmp_lifetime1".into(),
            cert_version: 1,
            cycle_code: Some("lifetime".into()),
            grace_hours: 48,
            is_lifetime: true,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: "2026-01-01T00:00:00Z".into(),
            license_id: "22222222-3333-4444-5555-666666666666".into(),
            license_key_masked: "SMZ-LIFE-••••-••••-TIME".into(),
            plan_code: "SMEAZY_POS_LIFETIME".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: None,
            status: "ACTIVE".into(),
        };
        let cert = make_signed_cert(&signing_key, &life_payload);
        let verified = verify_certificate_with_pubkey(&cert, &pub_b64).expect("lifetime cert verifies");
        assert!(verified.is_lifetime);
        assert!(verified.renewal_at.is_none());

        let ten_years_later = parse_utc_timestamp("2036-01-01T00:00:00Z").unwrap();
        let eval = evaluate_license_state_ext("ACTIVE", true, None, 48, ten_years_later, ten_years_later);
        assert_eq!(eval.status, LicenseLifecycleStatus::Active);
        assert!(!eval.status.is_locked());
        assert!(eval.is_lifetime);
        assert!(eval.grace_deadline_at.is_none());
    }

    #[test]
    fn lifecycle_transitions_active_to_48h_grace_to_disconnected_and_blocks_clock_rollback() {
        let renewal = parse_utc_timestamp("2027-12-20T12:00:00Z").unwrap();

        // 1. 10 days before renewal -> ACTIVE
        let t_active = renewal - Duration::days(10);
        let s1 = evaluate_license_state("ACTIVE", renewal, 48, t_active, t_active);
        assert_eq!(s1.status, LicenseLifecycleStatus::Active);
        assert!(!s1.clock_rollback_warning);
        assert_eq!(s1.days_until_renewal, 10);

        // 2. 12 hours after renewal -> EXPIRED_GRACE (36h left)
        let t_grace = renewal + Duration::hours(12);
        let s2 = evaluate_license_state("ACTIVE", renewal, 48, t_grace, t_grace);
        assert_eq!(s2.status, LicenseLifecycleStatus::ExpiredGrace);
        assert_eq!(s2.seconds_until_disconnect, 36 * 3600);
        assert!(!s2.status.is_locked());

        // 3. 48 hours after renewal -> DISCONNECTED (locked!)
        let t_disc = renewal + Duration::hours(48);
        let s3 = evaluate_license_state("ACTIVE", renewal, 48, t_disc, t_disc);
        assert_eq!(s3.status, LicenseLifecycleStatus::Disconnected);
        assert_eq!(s3.seconds_until_disconnect, 0);
        assert!(s3.status.is_locked());

        // 4. User winds PC clock backward by 30 days offline -> rollback detected, STILL DISCONNECTED!
        let t_rewound = renewal - Duration::days(30);
        let s4 = evaluate_license_state("ACTIVE", renewal, 48, t_rewound, t_disc);
        assert!(s4.clock_rollback_warning);
        assert_eq!(s4.status, LicenseLifecycleStatus::Disconnected);
        assert_eq!(s4.effective_now_utc, t_disc);
    }

    #[test]
    fn license_key_normalization_and_validation() {
        let norm = normalize_license_key("smz 7k4m 9p2w 8x3q v5tn");
        assert_eq!(norm, "SMZ-7K4M-9P2W-8X3Q-V5TN");
        assert!(is_valid_license_key_format(&norm));
        assert_eq!(mask_license_key(&norm), "SMZ-7K4M-••••-••••-V5TN");
        // Ambiguous chars 0, O, 1, I, L rejected
        assert!(!is_valid_license_key_format("SMZ-0O1I-L234-5678-9ABC"));
    }
}
