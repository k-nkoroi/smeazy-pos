use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use argon2::password_hash::SaltString;
use rand::rngs::OsRng;
use chrono::{Duration, Utc};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use uuid::Uuid;
use smeazy_common::ApiError;
use super::models::*;

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String, pub tenant_id: String,
    pub business_id: Option<String>, pub role: String,
    pub exp: i64, pub iat: i64,
}

pub struct IamService { pub db: SqlitePool, pub jwt_secret: String }

const VALID_ROLES: [&str; 6] = [
    "admin_staff", "executive_staff", "operational_staff",
    "cashier", "storekeeper", "guest_contractor",
];

impl IamService {
    pub fn new(db: SqlitePool, jwt_secret: String) -> Self { Self { db, jwt_secret } }

    pub fn hash_password(pw: &str) -> Result<String, ApiError> {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default().hash_password(pw.as_bytes(), &salt)
            .map(|h| h.to_string())
            .map_err(|e| ApiError::internal(format!("Hash error: {e}")))
    }
    pub fn verify_password(pw: &str, hash: &str) -> Result<(), ApiError> {
        let parsed = PasswordHash::new(hash).map_err(|_| ApiError::unauthorized("Invalid credentials"))?;
        Argon2::default().verify_password(pw.as_bytes(), &parsed)
            .map_err(|_| ApiError::unauthorized("Invalid credentials"))
    }
    pub fn issue_jwt(&self, user_id: &str, tenant_id: &str, business_id: Option<&str>, role: &str) -> Result<String, ApiError> {
        let now = Utc::now();
        let claims = Claims { sub: user_id.to_string(), tenant_id: tenant_id.to_string(),
            business_id: business_id.map(|s| s.to_string()), role: role.to_string(),
            iat: now.timestamp(), exp: (now + Duration::hours(24)).timestamp() };
        encode(&Header::new(Algorithm::HS256), &claims, &EncodingKey::from_secret(self.jwt_secret.as_bytes()))
            .map_err(|e| ApiError::internal(format!("JWT error: {e}")))
    }
    pub fn generate_pin() -> String {
        use rand::Rng;
        format!("{:04}", rand::thread_rng().gen_range(1000..9999))
    }

    /// Fetch all role_types a staff user holds in a business (ordered by seniority).
    async fn roles_for(&self, user_id: &str, business_id: &str) -> Result<Vec<String>, ApiError> {
        let rows = sqlx::query_scalar::<_, String>(
            "SELECT role_type FROM staff_roles WHERE staff_user_id=? AND business_id=?")
            .bind(user_id).bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(Self::order_roles(rows))
    }

    /// Order roles by seniority so the first element is the "primary" role.
    fn order_roles(mut roles: Vec<String>) -> Vec<String> {
        let rank = |r: &str| match r {
            "admin_staff" => 0, "executive_staff" => 1, "cashier" => 2,
            "storekeeper" => 3, "operational_staff" => 4, "guest_contractor" => 5, _ => 9,
        };
        roles.sort_by_key(|r| rank(r));
        roles.dedup();
        roles
    }

    /// Validate registration fields and email/username uniqueness BEFORE invoking external license activation.
    pub async fn validate_register_preconditions(&self, req: &RegisterRequest) -> Result<(), ApiError> {
        if req.username.trim().len() < 3 { return Err(ApiError::bad_request("Username must be at least 3 characters")); }
        if req.password.len() < 8 { return Err(ApiError::bad_request("Password must be at least 8 characters")); }
        if req.business_name.trim().is_empty() { return Err(ApiError::bad_request("Business name is required")); }
        if req.email.trim().is_empty() || !req.email.contains('@') {
            return Err(ApiError::bad_request("A valid email address is required"));
        }

        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email=?)")
            .bind(&req.email).fetch_one(&self.db).await.map_err(ApiError::from)?;
        if exists { return Err(ApiError::conflict("Email already registered")); }

        let uname_exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE username=?)")
            .bind(req.username.trim()).fetch_one(&self.db).await.map_err(ApiError::from)?;
        if uname_exists { return Err(ApiError::conflict("Username already taken")); }

        Ok(())
    }

    pub async fn register(&self, req: RegisterRequest) -> Result<AuthResponse, ApiError> {
        self.register_with_license(req, None).await
    }

    pub async fn register_with_license(
        &self,
        req: RegisterRequest,
        license: Option<ActivatedLicenseInput>,
    ) -> Result<AuthResponse, ApiError> {
        self.validate_register_preconditions(&req).await?;

        let password_hash = Self::hash_password(&req.password)?;
        let user_id   = Uuid::new_v4().to_string();
        let tenant_id = Uuid::new_v4().to_string();
        let biz_id    = Uuid::new_v4().to_string();
        let slug = format!("{}-{}", req.username.to_lowercase().replace(' ', "-"), &user_id[..8]);

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        sqlx::query("INSERT INTO users (id,username,email,password_hash,sys_admin,business_staff) VALUES (?,?,?,?,0,1)")
            .bind(&user_id).bind(req.username.trim()).bind(req.email.trim()).bind(&password_hash)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query("INSERT INTO tenants (id,slug,name,plan_tier,is_active) VALUES (?,?,?,'free',1)")
            .bind(&tenant_id).bind(&slug).bind(format!("{} Workspace", req.business_name))
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query("INSERT INTO user_roles (id,user_id,tenant_id,role_type,scope) VALUES (?,?,?,'entrepreneur','{}')")
            .bind(Uuid::new_v4().to_string()).bind(&user_id).bind(&tenant_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query(
            "INSERT INTO businesses (id,tenant_id,primary_user_id,name,registration_no,industry_package,is_archived,logo_url,license_number_masked,license_status,license_activation_date,license_renewal_date)
             VALUES (?,?,?,?,?,'hospitality',0,?,?,?,?,?)"
        )
            .bind(&biz_id).bind(&tenant_id).bind(&user_id).bind(req.business_name.trim())
            .bind(&req.registration_no).bind(&req.logo_url)
            .bind(license.as_ref().map(|l| l.license_number_masked.as_str()))
            .bind(license.as_ref().map(|l| l.status.as_str()))
            .bind(license.as_ref().map(|l| l.activation_date.as_str()))
            .bind(license.as_ref().and_then(|l| if l.is_lifetime || l.renewal_date.is_empty() { None } else { Some(l.renewal_date.as_str()) }))
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        if let Some(ref lic) = license {
            sqlx::query(
                "INSERT INTO company_licenses (
                    company_id, license_id, license_number_masked, license_number_stored,
                    anon_company_id, company_hash, plan_code, cycle_code, renewal_cycle_months, is_lifetime,
                    activation_date, renewal_date, grace_deadline_at, grace_hours, status, cert_version,
                    signed_certificate, last_seen_utc, last_verified_at, updated_at
                 ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))"
            )
            .bind(&biz_id)
            .bind(&lic.license_id)
            .bind(&lic.license_number_masked)
            .bind(&lic.license_number_stored)
            .bind(&lic.anon_company_id)
            .bind(&lic.company_hash)
            .bind(&lic.plan_code)
            .bind(&lic.cycle_code)
            .bind(lic.renewal_cycle_months)
            .bind(if lic.is_lifetime { 1i64 } else { 0i64 })
            .bind(&lic.activation_date)
            .bind(&lic.renewal_date)
            .bind(&lic.grace_deadline_at)
            .bind(lic.grace_hours)
            .bind(&lic.status)
            .bind(lic.cert_version)
            .bind(&lic.signed_certificate)
            .bind(&lic.last_seen_utc)
            .bind(&lic.last_verified_at)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        }

        // Seed default business settings (Kenya standard VAT, prices inclusive).
        for (k, v) in [("vat_rate", "16"), ("vat_inclusive", "true"), ("daraja_enabled", "false")] {
            let _ = sqlx::query("INSERT OR IGNORE INTO business_settings (business_id,key,value) VALUES (?,?,?)")
                .bind(&biz_id).bind(k).bind(v).execute(&mut *tx).await;
        }

        tx.commit().await.map_err(ApiError::from)?;
        self.seed_default_receipt_templates(&biz_id).await;

        let token = self.issue_jwt(&user_id, &tenant_id, Some(&biz_id), "entrepreneur")?;
        Ok(AuthResponse {
            token, onboarding_complete: true,
            user: UserPublic { id: user_id, username: req.username.clone(), email: req.email, role: "entrepreneur".into(), roles: vec!["entrepreneur".into()], display_name: None },
            tenant: TenantPublic { id: tenant_id, slug, name: format!("{} Workspace", req.business_name), plan_tier: "free".into() },
            business: Some(BusinessPublic { id: biz_id, name: req.business_name, registration_no: req.registration_no, industry_package: "hospitality".into(), logo_url: req.logo_url }),
        })
    }

    pub async fn login(&self, req: LoginRequest) -> Result<AuthResponse, ApiError> {
        let row = sqlx::query_as::<_, UserRow>("SELECT * FROM users WHERE email=?")
            .bind(&req.email).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::unauthorized("Invalid credentials"))?;
        Self::verify_password(&req.password, &row.password_hash)?;

        let role_row = sqlx::query_as::<_, (String, String)>(
            "SELECT role_type, tenant_id FROM user_roles WHERE user_id=? AND revoked_at IS NULL ORDER BY granted_at DESC LIMIT 1")
            .bind(&row.id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let (primary_role, tenant_id) = role_row.unwrap_or_else(|| ("customer".into(), Uuid::new_v4().to_string()));

        let tenant = sqlx::query_as::<_, TenantRow>("SELECT * FROM tenants WHERE id=?")
            .bind(&tenant_id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        let business = sqlx::query_as::<_, BusinessRow>(
            "SELECT DISTINCT b.id, b.tenant_id, b.primary_user_id, b.name, b.registration_no, b.industry_package, b.logo_url
             FROM businesses b
             LEFT JOIN staff_records sr ON sr.business_id = b.id AND sr.user_id = ?
             WHERE (b.primary_user_id=? OR sr.user_id=?) AND b.is_archived=0
             LIMIT 1")
            .bind(&row.id).bind(&row.id).bind(&row.id)
            .fetch_optional(&self.db).await.map_err(ApiError::from)?
            .map(|b| BusinessPublic { id: b.id, name: b.name, registration_no: b.registration_no, industry_package: b.industry_package, logo_url: b.logo_url });

        let biz_id = business.as_ref().map(|b| b.id.clone());

        // Assemble full role set: entrepreneur (owner) OR staff_roles.
        let roles = if primary_role == "entrepreneur" {
            vec!["entrepreneur".to_string()]
        } else if let Some(ref bid) = biz_id {
            let mut r = self.roles_for(&row.id, bid).await?;
            if r.is_empty() { r.push(primary_role.clone()); }
            r
        } else { vec![primary_role.clone()] };
        let effective_primary = roles.first().cloned().unwrap_or(primary_role);

        let token = self.issue_jwt(&row.id, &tenant_id, biz_id.as_deref(), &effective_primary)?;
        Ok(AuthResponse {
            token, onboarding_complete: true,
            user: UserPublic { id: row.id, username: row.username.clone(), email: row.email, role: effective_primary, roles, display_name: row.display_name },
            tenant: TenantPublic { id: tenant.id, slug: tenant.slug, name: tenant.name, plan_tier: tenant.plan_tier },
            business,
        })
    }

    /// POS PIN login — matches a staff member's pos_pin, returns a POS-scoped session.
    pub async fn pin_login(&self, business_id: &str, pin: &str) -> Result<AuthResponse, ApiError> {
        if pin.trim().len() != 4 { return Err(ApiError::bad_request("PIN must be 4 digits")); }
        let staff = sqlx::query_as::<_, StaffRow>(
            "SELECT u.id as user_id, u.username, u.email, sr.full_name, sr.phone,
             sr.role_type, sr.department, sr.pos_pin, sr.is_active, sr.hire_date
             FROM staff_records sr JOIN users u ON u.id = sr.user_id
             WHERE sr.business_id=? AND sr.pos_pin=? AND sr.is_active=1 LIMIT 1")
            .bind(business_id).bind(pin).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::unauthorized("Invalid PIN"))?;

        let biz = sqlx::query_as::<_, BusinessRow>(
            "SELECT id, tenant_id, primary_user_id, name, registration_no, industry_package, logo_url FROM businesses WHERE id=?")
            .bind(business_id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        let mut roles = self.roles_for(&staff.user_id, business_id).await?;
        if roles.is_empty() { roles.push(staff.role_type.clone()); }
        let primary = roles.first().cloned().unwrap_or_else(|| "operational_staff".into());

        let token = self.issue_jwt(&staff.user_id, &biz.tenant_id, Some(business_id), &primary)?;
        let tenant = sqlx::query_as::<_, TenantRow>("SELECT * FROM tenants WHERE id=?")
            .bind(&biz.tenant_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(AuthResponse {
            token, onboarding_complete: true,
            user: UserPublic { id: staff.user_id, username: staff.username.clone(), email: staff.email,
                role: primary, roles, display_name: staff.full_name.or(Some(staff.username)) },
            tenant: TenantPublic { id: tenant.id, slug: tenant.slug, name: tenant.name, plan_tier: tenant.plan_tier },
            business: Some(BusinessPublic { id: biz.id, name: biz.name, registration_no: biz.registration_no, industry_package: biz.industry_package, logo_url: biz.logo_url }),
        })
    }

    /// Verify a PIN belongs to an active staff member of the business (for unlock).
    pub async fn verify_pin(&self, business_id: &str, pin: &str) -> Result<bool, ApiError> {
        let ok: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM staff_records WHERE business_id=? AND pos_pin=? AND is_active=1)")
            .bind(business_id).bind(pin).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(ok)
    }

    pub async fn get_business(&self, business_id: &str) -> Result<BusinessPublic, ApiError> {
        let b = sqlx::query_as::<_, BusinessRow>(
            "SELECT id, tenant_id, primary_user_id, name, registration_no, industry_package, logo_url FROM businesses WHERE id=?")
            .bind(business_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(BusinessPublic {
            id: b.id,
            name: b.name,
            registration_no: b.registration_no,
            industry_package: b.industry_package,
            logo_url: b.logo_url,
        })
    }

    pub async fn update_business(&self, business_id: &str, req: UpdateBusinessRequest) -> Result<BusinessPublic, ApiError> {
        let clean_name = match req.name {
            Some(ref n) => {
                let trimmed = n.trim().to_string();
                if trimmed.is_empty() {
                    return Err(ApiError::bad_request("Business name cannot be empty"));
                }
                Some(trimmed)
            }
            None => None,
        };

        if let Some(ref logo) = req.logo_url {
            if logo.len() > 750_000 {
                return Err(ApiError::bad_request("Business logo is too large (max 500 KB image)"));
            }
        }

        if let Some(ref name) = clean_name {
            sqlx::query("UPDATE businesses SET name=?, updated_at=datetime('now') WHERE id=?")
                .bind(name).bind(business_id)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }

        if let Some(ref reg_no) = req.registration_no {
            let trimmed = reg_no.trim();
            let val: Option<&str> = if trimmed.is_empty() { None } else { Some(trimmed) };
            sqlx::query("UPDATE businesses SET registration_no=?, updated_at=datetime('now') WHERE id=?")
                .bind(val).bind(business_id)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }

        if req.clear_logo == Some(true) {
            sqlx::query("UPDATE businesses SET logo_url=NULL, updated_at=datetime('now') WHERE id=?")
                .bind(business_id)
                .execute(&self.db).await.map_err(ApiError::from)?;
        } else if let Some(ref logo) = req.logo_url {
            let trimmed = logo.trim();
            let val: Option<&str> = if trimmed.is_empty() { None } else { Some(trimmed) };
            sqlx::query("UPDATE businesses SET logo_url=?, updated_at=datetime('now') WHERE id=?")
                .bind(val).bind(business_id)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }

        self.get_business(business_id).await
    }

    // ── Staff management (multi-role) ─────────────────────────────────────────
    pub async fn create_staff(&self, business_id: &str, tenant_id: &str, req: CreateStaffRequest) -> Result<StaffMemberPublic, ApiError> {
        let roles = Self::order_roles(req.roles.clone());
        if roles.is_empty() { return Err(ApiError::bad_request("At least one role is required")); }
        for r in &roles {
            if !VALID_ROLES.contains(&r.as_str()) {
                return Err(ApiError::bad_request(format!("Invalid role '{}'. Valid: {}", r, VALID_ROLES.join(", "))));
            }
        }
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email=? OR username=?)")
            .bind(&req.email).bind(&req.username).fetch_one(&self.db).await.map_err(ApiError::from)?;
        if exists { return Err(ApiError::conflict("Username or email already taken")); }

        let password_hash = Self::hash_password(&req.password)?;
        let user_id = Uuid::new_v4().to_string();
        // PIN needed if any POS-facing role present.
        let pos_facing = roles.iter().any(|r| matches!(r.as_str(), "operational_staff" | "cashier"));
        let pin = if pos_facing { Some(req.pos_pin.clone().unwrap_or_else(Self::generate_pin)) } else { req.pos_pin.clone() };
        let primary = roles.first().cloned().unwrap();

        sqlx::query("INSERT INTO users (id,username,email,password_hash,sys_admin,business_staff) VALUES (?,?,?,?,0,1)")
            .bind(&user_id).bind(&req.username).bind(&req.email).bind(&password_hash)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("INSERT INTO user_roles (id,user_id,tenant_id,role_type,scope) VALUES (?,?,?,?,'{}')")
            .bind(Uuid::new_v4().to_string()).bind(&user_id).bind(tenant_id).bind(&primary)
            .execute(&self.db).await.map_err(ApiError::from)?;

        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        sqlx::query("INSERT INTO staff_records (id,user_id,business_id,department,employment_type,hire_date,role_type,pos_pin,full_name,phone,is_active) VALUES (?,?,?,?,?,?,?,?,?,?,1)")
            .bind(Uuid::new_v4().to_string()).bind(&user_id).bind(business_id)
            .bind(&req.department).bind(req.employment_type.as_deref().unwrap_or("permanent"))
            .bind(&today).bind(&primary).bind(&pin).bind(&req.full_name).bind(&req.phone)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // Insert all roles into staff_roles
        for r in &roles {
            sqlx::query("INSERT OR IGNORE INTO staff_roles (id,staff_user_id,business_id,role_type) VALUES (?,?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&user_id).bind(business_id).bind(r)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }

        Ok(StaffMemberPublic {
            user_id, username: req.username, email: req.email,
            full_name: req.full_name, phone: req.phone, roles: roles.clone(), role_type: primary,
            department: req.department, pos_pin: pin, is_active: true, hire_date: today,
            rfid_tag_id: None, rfid_uid: None, rfid_chip_type: None,
            on_shift: false, active_shift_since: None,
        })
    }

    pub async fn list_staff(&self, business_id: &str) -> Result<Vec<StaffMemberPublic>, ApiError> {
        let rows = sqlx::query_as::<_, StaffRow>(
            "SELECT u.id as user_id, u.username, u.email, sr.full_name, sr.phone,
             sr.role_type, sr.department, sr.pos_pin, sr.is_active, sr.hire_date
             FROM staff_records sr JOIN users u ON u.id = sr.user_id
             WHERE sr.business_id=? ORDER BY sr.role_type, u.username")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let active_tags: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT user_id, id, card_uid, chip_type FROM staff_rfid_tags WHERE business_id=? AND status='ACTIVE'",
        )
        .bind(business_id)
        .fetch_all(&self.db)
        .await
        .unwrap_or_default();
        let mut tag_by_user: std::collections::HashMap<String, (String, String, String)> =
            std::collections::HashMap::new();
        for (uid, tid, cuid, ctype) in active_tags {
            tag_by_user.insert(uid, (tid, cuid, ctype));
        }

        let open_shifts: Vec<(String, String)> = sqlx::query_as(
            "SELECT user_id, clock_in_at FROM staff_shifts WHERE business_id=? AND status='open'",
        )
        .bind(business_id)
        .fetch_all(&self.db)
        .await
        .unwrap_or_default();
        let mut shift_by_user: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        for (uid, cin) in open_shifts {
            shift_by_user.insert(uid, cin);
        }

        let mut out = Vec::new();
        for r in rows {
            let mut roles = self.roles_for(&r.user_id, business_id).await?;
            if roles.is_empty() { roles.push(r.role_type.clone()); }
            let primary = roles.first().cloned().unwrap_or(r.role_type.clone());
            let tag = tag_by_user.get(&r.user_id);
            let active_since = shift_by_user.get(&r.user_id).cloned();
            out.push(StaffMemberPublic {
                user_id: r.user_id, username: r.username, email: r.email,
                full_name: r.full_name, phone: r.phone, roles, role_type: primary,
                department: r.department, pos_pin: r.pos_pin, is_active: r.is_active != 0, hire_date: r.hire_date,
                rfid_tag_id: tag.map(|t| t.0.clone()),
                rfid_uid: tag.map(|t| t.1.clone()),
                rfid_chip_type: tag.map(|t| t.2.clone()),
                on_shift: active_since.is_some(),
                active_shift_since: active_since,
            });
        }
        Ok(out)
    }

    pub async fn update_staff(&self, user_id: &str, business_id: &str, req: UpdateStaffRequest) -> Result<StaffMemberPublic, ApiError> {
        if let Some(ref pass) = req.password {
            let hash = Self::hash_password(pass)?;
            sqlx::query("UPDATE users SET password_hash=? WHERE id=?")
                .bind(&hash).bind(user_id).execute(&self.db).await.map_err(ApiError::from)?;
        }
        // Role replacement
        if let Some(ref new_roles) = req.roles {
            let roles = Self::order_roles(new_roles.clone());
            if roles.is_empty() { return Err(ApiError::bad_request("At least one role is required")); }
            for r in &roles {
                if !VALID_ROLES.contains(&r.as_str()) {
                    return Err(ApiError::bad_request(format!("Invalid role '{}'", r)));
                }
            }
            sqlx::query("DELETE FROM staff_roles WHERE staff_user_id=? AND business_id=?")
                .bind(user_id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;
            for r in &roles {
                sqlx::query("INSERT OR IGNORE INTO staff_roles (id,staff_user_id,business_id,role_type) VALUES (?,?,?,?)")
                    .bind(Uuid::new_v4().to_string()).bind(user_id).bind(business_id).bind(r)
                    .execute(&self.db).await.map_err(ApiError::from)?;
            }
            let primary = roles.first().cloned().unwrap();
            // Ensure a PIN exists if now POS-facing
            let pos_facing = roles.iter().any(|r| matches!(r.as_str(), "operational_staff" | "cashier"));
            if pos_facing {
                let has_pin: Option<String> = sqlx::query_scalar("SELECT pos_pin FROM staff_records WHERE user_id=? AND business_id=?")
                    .bind(user_id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?.flatten();
                if has_pin.is_none() {
                    let pin = Self::generate_pin();
                    sqlx::query("UPDATE staff_records SET pos_pin=? WHERE user_id=? AND business_id=?")
                        .bind(&pin).bind(user_id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;
                }
            }
            sqlx::query("UPDATE staff_records SET role_type=? WHERE user_id=? AND business_id=?")
                .bind(&primary).bind(user_id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;
        }
        sqlx::query("UPDATE staff_records SET full_name=COALESCE(?,full_name), phone=COALESCE(?,phone), department=COALESCE(?,department), is_active=COALESCE(?,is_active) WHERE user_id=? AND business_id=?")
            .bind(&req.full_name).bind(&req.phone).bind(&req.department)
            .bind(req.is_active.map(|b| if b { 1i64 } else { 0i64 }))
            .bind(user_id).bind(business_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        self.list_staff(business_id).await?.into_iter().find(|s| s.user_id == user_id)
            .ok_or_else(|| ApiError::not_found("Staff member not found"))
    }

    pub async fn reset_pin(&self, user_id: &str, business_id: &str) -> Result<String, ApiError> {
        let pin = Self::generate_pin();
        sqlx::query("UPDATE staff_records SET pos_pin=? WHERE user_id=? AND business_id=?")
            .bind(&pin).bind(user_id).bind(business_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        Ok(pin)
    }

    pub async fn get_profile(&self, user_id: &str) -> Result<UserProfile, ApiError> {
        let user = sqlx::query_as::<_, UserRow>("SELECT * FROM users WHERE id=?")
            .bind(user_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let profile = sqlx::query_as::<_, (Option<String>, Option<String>, Option<String>, Option<String>)>(
            "SELECT full_name, phone, avatar_url, bio FROM user_profiles WHERE user_id=?")
            .bind(user_id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        Ok(UserProfile {
            user_id: user.id, username: user.username, email: user.email,
            full_name: profile.as_ref().and_then(|p| p.0.clone()),
            phone: profile.as_ref().and_then(|p| p.1.clone()),
            avatar_url: profile.as_ref().and_then(|p| p.2.clone()),
            bio: profile.as_ref().and_then(|p| p.3.clone()),
        })
    }

    pub async fn update_profile(&self, user_id: &str, req: UpdateProfileRequest) -> Result<UserProfile, ApiError> {
        sqlx::query("INSERT INTO user_profiles (user_id,full_name,phone,avatar_url,bio,updated_at) VALUES (?,?,?,?,?,datetime('now')) ON CONFLICT(user_id) DO UPDATE SET full_name=COALESCE(excluded.full_name,full_name), phone=COALESCE(excluded.phone,phone), avatar_url=COALESCE(excluded.avatar_url,avatar_url), bio=COALESCE(excluded.bio,bio), updated_at=datetime('now')")
            .bind(user_id).bind(&req.full_name).bind(&req.phone).bind(&req.avatar_url).bind(&req.bio)
            .execute(&self.db).await.map_err(ApiError::from)?;
        if let Some(ref uname) = req.username {
            sqlx::query("UPDATE users SET username=? WHERE id=?")
                .bind(uname).bind(user_id).execute(&self.db).await.map_err(ApiError::from)?;
        }
        self.get_profile(user_id).await
    }

    /// Staff usable as waitstaff on the POS (operational_staff or cashier roles).
    pub async fn list_staff_for_pos(&self, business_id: &str) -> Result<Vec<UserPublic>, ApiError> {
        let rows = sqlx::query_as::<_, StaffRow>(
            "SELECT u.id as user_id, u.username, u.email, sr.full_name, sr.phone,
             sr.role_type, sr.department, sr.pos_pin, sr.is_active, sr.hire_date
             FROM staff_records sr JOIN users u ON u.id = sr.user_id
             WHERE sr.business_id=? AND sr.is_active=1 ORDER BY u.username")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        let mut out = Vec::new();
        for r in rows {
            let mut roles = self.roles_for(&r.user_id, business_id).await?;
            if roles.is_empty() { roles.push(r.role_type.clone()); }
            out.push(UserPublic {
                id: r.user_id, username: r.username.clone(), email: r.email,
                role: roles.first().cloned().unwrap_or(r.role_type.clone()),
                roles, display_name: r.full_name.or(Some(r.username)),
            });
        }
        Ok(out)
    }

    // ── Registers ─────────────────────────────────────────────────────────────
    async fn register_departments(&self, register_id: &str) -> Result<Vec<String>, ApiError> {
        sqlx::query_scalar::<_, String>("SELECT department FROM register_categories WHERE register_id=? ORDER BY department")
            .bind(register_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn list_registers(&self, business_id: &str) -> Result<Vec<RegisterPublic>, ApiError> {
        let rows = sqlx::query_as::<_, RegisterRow>(
            "SELECT * FROM registers WHERE business_id=? AND is_active=1 ORDER BY name")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        let mut out = Vec::new();
        for r in rows {
            let departments = self.register_departments(&r.id).await?;
            out.push(RegisterPublic { id: r.id, name: r.name, description: r.description, is_active: r.is_active != 0, departments });
        }
        Ok(out)
    }

    pub async fn create_register(&self, business_id: &str, req: CreateRegisterRequest) -> Result<RegisterPublic, ApiError> {
        if req.name.trim().is_empty() { return Err(ApiError::bad_request("Register name required")); }
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO registers (id,business_id,name,description,is_active) VALUES (?,?,?,?,1)")
            .bind(&id).bind(business_id).bind(&req.name).bind(&req.description)
            .execute(&self.db).await.map_err(ApiError::from)?;
        for dept in &req.departments {
            sqlx::query("INSERT OR IGNORE INTO register_categories (id,register_id,department) VALUES (?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&id).bind(dept)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }
        let departments = self.register_departments(&id).await?;
        Ok(RegisterPublic { id, name: req.name, description: req.description, is_active: true, departments })
    }

    pub async fn update_register(&self, id: &str, business_id: &str, req: UpdateRegisterRequest) -> Result<RegisterPublic, ApiError> {
        sqlx::query("UPDATE registers SET name=COALESCE(?,name), description=COALESCE(?,description), is_active=COALESCE(?,is_active) WHERE id=? AND business_id=?")
            .bind(&req.name).bind(&req.description)
            .bind(req.is_active.map(|b| if b {1i64} else {0i64}))
            .bind(id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;
        if let Some(ref depts) = req.departments {
            sqlx::query("DELETE FROM register_categories WHERE register_id=?")
                .bind(id).execute(&self.db).await.map_err(ApiError::from)?;
            for dept in depts {
                sqlx::query("INSERT OR IGNORE INTO register_categories (id,register_id,department) VALUES (?,?,?)")
                    .bind(Uuid::new_v4().to_string()).bind(id).bind(dept)
                    .execute(&self.db).await.map_err(ApiError::from)?;
            }
        }
        let r = sqlx::query_as::<_, RegisterRow>("SELECT * FROM registers WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let departments = self.register_departments(id).await?;
        Ok(RegisterPublic { id: r.id, name: r.name, description: r.description, is_active: r.is_active != 0, departments })
    }
}

impl IamService {
    // ── Audit logs (admin/manager) ────────────────────────────────────────────
    pub async fn list_audit_logs(
        &self,
        business_id: &str,
        action_filter: Option<&str>,
        entity_filter: Option<&str>,
        actor_filter: Option<&str>,
        start_date: Option<&str>,
        end_date: Option<&str>,
        search: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<AuditLogRow>, ApiError> {
        let lim = limit.clamp(1, 10000);
        let action_like = action_filter.filter(|s| !s.trim().is_empty()).map(|a| format!("{}%", a.trim()));
        let entity_clean = entity_filter.filter(|s| !s.trim().is_empty());
        let actor_clean = actor_filter.filter(|s| !s.trim().is_empty());
        let start_clean = start_date.filter(|s| !s.trim().is_empty());
        let end_clean = end_date.filter(|s| !s.trim().is_empty());
        let search_like = search.filter(|s| !s.trim().is_empty()).map(|s| format!("%{}%", s.trim().to_lowercase()));
        let rows = sqlx::query_as::<_, AuditLogRow>(
            "SELECT id, actor_id, actor_name, actor_role, action, entity_type, entity_id, entity_label, summary, metadata, created_at
             FROM audit_logs
             WHERE business_id = ?
               AND (? IS NULL OR action LIKE ?)
               AND (? IS NULL OR entity_type = ?)
               AND (? IS NULL OR actor_id = ?)
               AND (? IS NULL OR DATE(created_at) >= ?)
               AND (? IS NULL OR DATE(created_at) <= ?)
               AND (? IS NULL OR LOWER(COALESCE(summary,'') || ' ' || COALESCE(actor_name,'') || ' ' || COALESCE(entity_label,'') || ' ' || COALESCE(action,'')) LIKE ?)
             ORDER BY created_at DESC
             LIMIT ? OFFSET ?")
            .bind(business_id)
            .bind(&action_like).bind(&action_like)
            .bind(entity_clean).bind(entity_clean)
            .bind(actor_clean).bind(actor_clean)
            .bind(start_clean).bind(start_clean)
            .bind(end_clean).bind(end_clean)
            .bind(&search_like).bind(&search_like)
            .bind(lim).bind(offset.max(0))
            .fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(rows)
    }

    pub async fn export_audit_logs_csv(
        &self,
        business_id: &str,
        action_filter: Option<&str>,
        entity_filter: Option<&str>,
        actor_filter: Option<&str>,
        start_date: Option<&str>,
        end_date: Option<&str>,
        search: Option<&str>,
    ) -> Result<(String, usize), ApiError> {
        let logs = self.list_audit_logs(business_id, action_filter, entity_filter, actor_filter, start_date, end_date, search, 10000, 0).await?;
        let count = logs.len();
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&[
            "timestamp_utc", "actor_name", "actor_role", "action",
            "entity_type", "entity_id", "entity_label", "summary", "metadata",
        ]).map_err(|e| ApiError::internal(format!("CSV header error: {e}")))?;
        for l in &logs {
            wtr.write_record(&[
                l.created_at.as_str(),
                l.actor_name.as_deref().unwrap_or("System"),
                l.actor_role.as_deref().unwrap_or("system"),
                l.action.as_str(),
                l.entity_type.as_str(),
                l.entity_id.as_deref().unwrap_or(""),
                l.entity_label.as_deref().unwrap_or(""),
                l.summary.as_str(),
                l.metadata.as_deref().unwrap_or(""),
            ]).map_err(|e| ApiError::internal(format!("CSV row error: {e}")))?;
        }
        let bytes = wtr.into_inner().map_err(|e| ApiError::internal(format!("CSV finalize error: {e}")))?;
        let text = String::from_utf8(bytes).map_err(|e| ApiError::internal(format!("UTF-8 error: {e}")))?;
        Ok((text, count))
    }

    pub async fn count_audit_logs(&self, business_id: &str) -> Result<i64, ApiError> {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM audit_logs WHERE business_id=?")
            .bind(business_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    /// Distinct action + entity types for the Logs view filter dropdowns.
    pub async fn audit_facets(&self, business_id: &str) -> Result<(Vec<String>, Vec<String>), ApiError> {
        let actions = sqlx::query_scalar::<_, String>("SELECT DISTINCT action FROM audit_logs WHERE business_id=? ORDER BY action")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        let entities = sqlx::query_scalar::<_, String>("SELECT DISTINCT entity_type FROM audit_logs WHERE business_id=? ORDER BY entity_type")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok((actions, entities))
    }

    // ── Business settings (VAT, later Daraja) ─────────────────────────────────
    pub async fn get_settings(&self, business_id: &str) -> Result<std::collections::HashMap<String, String>, ApiError> {
        let rows = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT key, value FROM business_settings WHERE business_id=?")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(rows.into_iter().map(|(k, v)| (k, v.unwrap_or_default())).collect())
    }

    pub async fn set_setting(&self, business_id: &str, key: &str, value: &str) -> Result<(), ApiError> {
        sqlx::query("INSERT INTO business_settings (business_id,key,value,updated_at) VALUES (?,?,?,datetime('now'))
                     ON CONFLICT(business_id,key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')")
            .bind(business_id).bind(key).bind(value)
            .execute(&self.db).await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Non-secret payment & POS clock config — safe for any authenticated staff.
    /// Returns Daraja flag, VAT rate, and POS clock preferences; never exposes keys.
    pub async fn payment_config(&self, business_id: &str) -> Result<serde_json::Value, ApiError> {
        let settings = self.get_settings(business_id).await?;
        Ok(serde_json::json!({
            "daraja_enabled": settings.get("daraja_enabled").map(|v| v == "true").unwrap_or(false),
            "daraja_shortcode": settings.get("daraja_shortcode").cloned().unwrap_or_default(),
            "vat_rate": settings.get("vat_rate").and_then(|v| v.parse::<f64>().ok()).unwrap_or(16.0),
            "vat_inclusive": settings.get("vat_inclusive").map(|v| v == "true").unwrap_or(true),
            "clock_mode": settings.get("clock_mode").cloned().unwrap_or_else(|| "system".to_string()),
            "clock_offset_minutes": settings.get("clock_offset_minutes").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0),
            "clock_timezone": settings.get("clock_timezone").cloned().unwrap_or_else(|| "system".to_string()),
            "clock_24h": settings.get("clock_24h").map(|v| v == "true").unwrap_or(false),
            "server_time_utc": chrono::Utc::now().to_rfc3339(),
        }))
    }

    /// Members Loyalty Cloud config (Datastream 2) shared automatically across all
    /// logged-in POS terminals so Cashiers+ and Waitstaff never need a second login.
    pub async fn members_config(&self, business_id: &str) -> Result<serde_json::Value, ApiError> {
        let settings = self.get_settings(business_id).await?;
        let provider = settings
            .get("members_provider")
            .map(|s| s.trim().to_lowercase())
            .filter(|s| s == "supabase" || s == "aws")
            .unwrap_or_else(|| "supabase".to_string());
        Ok(serde_json::json!({
            "enabled": settings.get("members_enabled").map(|v| v == "true").unwrap_or(false),
            "provider": provider,
            "supabase_url": settings.get("members_supabase_url").cloned().unwrap_or_default(),
            "supabase_anon_key": settings.get("members_supabase_anon_key").cloned().unwrap_or_default(),
            "pos_staff_api_key": settings.get("members_pos_staff_api_key").cloned().unwrap_or_default(),
            "api_base_url": settings.get("members_api_base_url").cloned().unwrap_or_default(),
            "bridge_mode": settings.get("members_bridge_mode").cloned().unwrap_or_else(|| "AUTOMATIC".to_string()),
        }))
    }

    // ── Receipt templates ───────────────────────────────────────────────────
    /// Seeded once at signup so a fresh business always has a working default
    /// of each type — matches the receipt's previous hardcoded look exactly,
    /// so existing behaviour is unchanged until someone edits a template.
    pub const MIN_LOGO_WIDTH_PX: i64 = 24;
    pub const MAX_LOGO_WIDTH_PX: i64 = 240;

    pub fn normalize_logo_width_px(raw: Option<i64>, template_type: &str) -> i64 {
        let default_px = if template_type == "order_note" { 40 } else { 64 };
        raw.unwrap_or(default_px)
            .clamp(Self::MIN_LOGO_WIDTH_PX, Self::MAX_LOGO_WIDTH_PX)
    }

    async fn seed_default_receipt_templates(&self, business_id: &str) {
        let receipt_id = Uuid::new_v4().to_string();
        let _ = sqlx::query("INSERT INTO receipt_templates (id,business_id,name,template_type,is_default,font_family,font_weight,font_size,footer_text,show_logo,logo_width_px,show_vat_note) VALUES (?,?,?,'receipt',1,?,?,?,?,1,64,1)")
            .bind(&receipt_id).bind(business_id).bind("Default Receipt")
            .bind("mono").bind("normal").bind("sm")
            .bind("Thank you! Powered by SMEazy POS")
            .execute(&self.db).await;
        let note_id = Uuid::new_v4().to_string();
        let _ = sqlx::query("INSERT INTO receipt_templates (id,business_id,name,template_type,is_default,font_family,font_weight,font_size,header_text,footer_text,show_logo,logo_width_px,show_vat_note) VALUES (?,?,?,'order_note',1,?,?,?,?,?,0,40,0)")
            .bind(&note_id).bind(business_id).bind("Order Note")
            .bind("mono").bind("bold").bind("xs")
            .bind("INTERNAL — NOT A RECEIPT")
            .bind("Kitchen / floor control copy")
            .execute(&self.db).await;
    }

    pub async fn get_receipt_template(&self, id: &str, business_id: &str) -> Result<ReceiptTemplate, ApiError> {
        sqlx::query_as::<_, ReceiptTemplate>("SELECT * FROM receipt_templates WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Template not found"))
    }

    pub async fn list_receipt_templates(&self, business_id: &str, template_type: Option<&str>) -> Result<Vec<ReceiptTemplate>, ApiError> {
        sqlx::query_as::<_, ReceiptTemplate>(
            "SELECT * FROM receipt_templates WHERE business_id=? AND (? IS NULL OR template_type=?) ORDER BY template_type, is_default DESC, name")
            .bind(business_id).bind(template_type).bind(template_type)
            .fetch_all(&self.db).await.map_err(ApiError::from)
    }

    async fn unset_other_default_templates(&self, business_id: &str, template_type: &str, except_id: &str) -> Result<(), ApiError> {
        sqlx::query("UPDATE receipt_templates SET is_default=0, updated_at=datetime('now') WHERE business_id=? AND template_type=? AND id<>?")
            .bind(business_id).bind(template_type).bind(except_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Service methods take plain ids (not the whole TenantContext) — matching
    /// this crate's existing convention (see update_business/update_staff
    /// above); the audit call is made by the handler, which already holds ctx.
    pub async fn create_receipt_template(&self, business_id: &str, req: CreateReceiptTemplateReq) -> Result<ReceiptTemplate, ApiError> {
        if req.name.trim().is_empty() { return Err(ApiError::bad_request("Template name is required")); }
        let template_type = match req.template_type.as_str() {
            "receipt" => "receipt", "order_note" => "order_note",
            _ => return Err(ApiError::bad_request("template_type must be 'receipt' or 'order_note'")),
        };
        let id = Uuid::new_v4().to_string();
        let logo_width_px = Self::normalize_logo_width_px(req.logo_width_px, template_type);

        // The first template of a type is always its default, whatever was asked.
        let existing_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM receipt_templates WHERE business_id=? AND template_type=?")
            .bind(business_id).bind(template_type).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let make_default = existing_count == 0 || req.is_default.unwrap_or(false);

        sqlx::query("INSERT INTO receipt_templates (id,business_id,name,template_type,is_default,font_family,font_weight,font_size,header_text,footer_text,show_logo,logo_width_px,show_vat_note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
            .bind(&id).bind(business_id).bind(req.name.trim()).bind(template_type)
            .bind(if make_default { 1i64 } else { 0i64 })
            .bind(req.font_family.as_deref().unwrap_or("mono"))
            .bind(req.font_weight.as_deref().unwrap_or("normal"))
            .bind(req.font_size.as_deref().unwrap_or("sm"))
            .bind(&req.header_text).bind(&req.footer_text)
            .bind(if req.show_logo.unwrap_or(true) { 1i64 } else { 0i64 })
            .bind(logo_width_px)
            .bind(if req.show_vat_note.unwrap_or(true) { 1i64 } else { 0i64 })
            .execute(&self.db).await.map_err(ApiError::from)?;
        if make_default { self.unset_other_default_templates(business_id, template_type, &id).await?; }

        sqlx::query_as::<_, ReceiptTemplate>("SELECT * FROM receipt_templates WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_receipt_template(&self, id: &str, business_id: &str, req: UpdateReceiptTemplateReq) -> Result<ReceiptTemplate, ApiError> {
        let existing = sqlx::query_as::<_, ReceiptTemplate>("SELECT * FROM receipt_templates WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Template not found"))?;

        let clamped_logo = req
            .logo_width_px
            .map(|v| v.clamp(Self::MIN_LOGO_WIDTH_PX, Self::MAX_LOGO_WIDTH_PX));

        sqlx::query("UPDATE receipt_templates SET name=COALESCE(?,name), font_family=COALESCE(?,font_family), font_weight=COALESCE(?,font_weight), font_size=COALESCE(?,font_size), header_text=COALESCE(?,header_text), footer_text=COALESCE(?,footer_text), show_logo=COALESCE(?,show_logo), logo_width_px=COALESCE(?,logo_width_px), show_vat_note=COALESCE(?,show_vat_note), updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(&req.name).bind(&req.font_family).bind(&req.font_weight).bind(&req.font_size)
            .bind(&req.header_text).bind(&req.footer_text)
            .bind(req.show_logo.map(|b| if b { 1i64 } else { 0i64 }))
            .bind(clamped_logo)
            .bind(req.show_vat_note.map(|b| if b { 1i64 } else { 0i64 }))
            .bind(id).bind(business_id)
            .execute(&self.db).await.map_err(ApiError::from)?;

        if req.is_default == Some(true) {
            sqlx::query("UPDATE receipt_templates SET is_default=1, updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;
            self.unset_other_default_templates(business_id, &existing.template_type, id).await?;
        }

        sqlx::query_as::<_, ReceiptTemplate>("SELECT * FROM receipt_templates WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    /// Deletes the template and returns it (so the handler can audit its
    /// name). Refuses to delete the last template of a type, and promotes
    /// the oldest remaining sibling to default if the deleted one was it.
    pub async fn delete_receipt_template(&self, id: &str, business_id: &str) -> Result<ReceiptTemplate, ApiError> {
        let existing = sqlx::query_as::<_, ReceiptTemplate>("SELECT * FROM receipt_templates WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Template not found"))?;

        let sibling_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM receipt_templates WHERE business_id=? AND template_type=?")
            .bind(business_id).bind(&existing.template_type).fetch_one(&self.db).await.map_err(ApiError::from)?;
        if sibling_count <= 1 {
            return Err(ApiError::bad_request("Can't delete the only template of this type — add another one first"));
        }

        sqlx::query("DELETE FROM receipt_templates WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).execute(&self.db).await.map_err(ApiError::from)?;

        if existing.is_default != 0 {
            // Promote the oldest remaining template of this type to default so
            // there's always exactly one to print with.
            let promote: Option<String> = sqlx::query_scalar("SELECT id FROM receipt_templates WHERE business_id=? AND template_type=? ORDER BY created_at LIMIT 1")
                .bind(business_id).bind(&existing.template_type).fetch_optional(&self.db).await.map_err(ApiError::from)?;
            if let Some(pid) = promote {
                sqlx::query("UPDATE receipt_templates SET is_default=1, updated_at=datetime('now') WHERE id=?")
                    .bind(&pid).execute(&self.db).await.map_err(ApiError::from)?;
            }
        }

        Ok(existing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::test_support::TestFixture;

    #[tokio::test]
    async fn receipt_template_logo_width_defaults_persistence_and_bounds_clamping() {
        let fx = TestFixture::new().await;
        let iam = IamService::new(fx.db.clone(), "test-secret-must-be-32-chars-minimum!!".into());
        let bid = fx.business_id.to_string();

        // Default logo_width_px = 64 for receipt, 40 for order_note
        let t_default = iam.create_receipt_template(&bid, CreateReceiptTemplateReq {
            name: "Standard Thermal".into(),
            template_type: "receipt".into(),
            font_family: None, font_weight: None, font_size: None,
            header_text: None, footer_text: None,
            show_logo: Some(true), logo_width_px: None, show_vat_note: Some(true), is_default: Some(true),
        }).await.unwrap();
        assert_eq!(t_default.logo_width_px, 64);

        let t_note = iam.create_receipt_template(&bid, CreateReceiptTemplateReq {
            name: "Kitchen Note".into(),
            template_type: "order_note".into(),
            font_family: None, font_weight: None, font_size: None,
            header_text: None, footer_text: None,
            show_logo: Some(true), logo_width_px: None, show_vat_note: Some(false), is_default: Some(true),
        }).await.unwrap();
        assert_eq!(t_note.logo_width_px, 40);

        // Bounds clamping on create & update: < 24 -> 24, > 240 -> 240
        let t_low = iam.update_receipt_template(&t_default.id, &bid, UpdateReceiptTemplateReq {
            name: None, font_family: None, font_weight: None, font_size: None,
            header_text: None, footer_text: None, show_logo: None,
            logo_width_px: Some(5), show_vat_note: None, is_default: None,
        }).await.unwrap();
        assert_eq!(t_low.logo_width_px, 24);

        let t_high = iam.update_receipt_template(&t_default.id, &bid, UpdateReceiptTemplateReq {
            name: None, font_family: None, font_weight: None, font_size: None,
            header_text: None, footer_text: None, show_logo: None,
            logo_width_px: Some(999), show_vat_note: None, is_default: None,
        }).await.unwrap();
        assert_eq!(t_high.logo_width_px, 240);

        // Normal value persists cleanly
        let t_mid = iam.update_receipt_template(&t_default.id, &bid, UpdateReceiptTemplateReq {
            name: None, font_family: None, font_weight: None, font_size: None,
            header_text: None, footer_text: None, show_logo: None,
            logo_width_px: Some(112), show_vat_note: None, is_default: None,
        }).await.unwrap();
        assert_eq!(t_mid.logo_width_px, 112);
    }
}
