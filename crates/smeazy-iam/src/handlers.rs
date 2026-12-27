use axum::{extract::{Path, State}, Extension, Json, http::{header, StatusCode}, response::Response};
use std::sync::Arc;
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use super::{models::*, service::IamService};
pub type IamState = Arc<IamService>;

pub async fn register(State(s): State<IamState>, Json(req): Json<RegisterRequest>) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>), ApiError> {
    let res = s.register(req).await?;
    if let Some(ref biz) = res.business {
        smeazy_common::audit::audit(
            &s.db,
            smeazy_common::audit::AuditEntry::new(&biz.id, "auth.register", "auth", format!("Registered business '{}' with owner {}", biz.name, res.user.username))
                .actor(res.user.id.clone())
                .entity(&biz.id, biz.name.clone()),
        ).await;
    }
    Ok(ApiResponse::created(res))
}
pub async fn login(State(s): State<IamState>, Json(req): Json<LoginRequest>) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>), ApiError> {
    let res = s.login(req).await?;
    if let Some(ref biz) = res.business {
        smeazy_common::audit::audit(
            &s.db,
            smeazy_common::audit::AuditEntry::new(&biz.id, "auth.login", "auth", format!("{} signed in (email/password)", res.user.username))
                .actor(res.user.id.clone())
                .entity(&res.user.id, res.user.username.clone()),
        ).await;
    }
    Ok(ApiResponse::ok(res))
}

#[derive(serde::Deserialize)]
pub struct PinLoginBody { pub business_id: String, pub pin: String }
pub async fn pin_login(State(s): State<IamState>, Json(req): Json<PinLoginBody>) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>), ApiError> {
    let res = s.pin_login(&req.business_id, &req.pin).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&req.business_id, "auth.pin_login", "auth", format!("{} signed into POS via PIN", res.user.username))
            .actor(res.user.id.clone())
            .entity(&res.user.id, res.user.username.clone()),
    ).await;
    Ok(ApiResponse::ok(res))
}

#[derive(serde::Deserialize)]
pub struct VerifyPinBody { pub pin: String }
pub async fn verify_pin(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<VerifyPinBody>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let ok = s.verify_pin(&bid, &req.pin).await?;
    if !ok { return Err(ApiError::unauthorized("Invalid PIN")); }
    Ok(ApiResponse::ok(serde_json::json!({ "valid": true })))
}

pub async fn me(Extension(ctx): Extension<TenantContext>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "user_id": ctx.user_id, "tenant_id": ctx.tenant_id, "business_id": ctx.business_id, "role": ctx.role }))
}
pub async fn logout() -> (StatusCode, Json<ApiResponse<serde_json::Value>>) {
    ApiResponse::ok(serde_json::json!({ "logged_out": true }))
}
pub async fn get_business(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<BusinessPublic>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.get_business(&bid).await?))
}

pub async fn update_business(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<UpdateBusinessRequest>) -> Result<(StatusCode, Json<ApiResponse<BusinessPublic>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Insufficient permission to update business details")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let logo_updated = req.logo_url.as_ref().map(|v| !v.trim().is_empty()).unwrap_or(false);
    let logo_cleared = req.clear_logo == Some(true);
    let reg_updated = req.registration_no.is_some();
    let biz = s.update_business(&bid, req).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "business.update", "business", format!("Updated company profile ({})", biz.name))
            .actor(ctx.user_id.to_string())
            .entity(&biz.id, biz.name.clone())
            .meta(&serde_json::json!({
                "name": biz.name,
                "registration_no": biz.registration_no,
                "registration_no_updated": reg_updated,
                "logo_updated": logo_updated,
                "logo_cleared": logo_cleared,
            })),
    ).await;
    Ok(ApiResponse::ok(biz))
}

// ── Staff ──────────────────────────────────────────────────────────────────
pub async fn create_staff(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateStaffRequest>) -> Result<(StatusCode, Json<ApiResponse<StaffMemberPublic>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let member = s.create_staff(&bid, &ctx.tenant_id.to_string(), req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "staff.create", "staff", format!("Added staff {} ({})", member.full_name.clone().unwrap_or_else(|| member.username.clone()), member.roles.join(", "))).actor(ctx.user_id.to_string()).entity(&member.user_id, member.username.clone())).await;
    Ok(ApiResponse::created(member))
}
pub async fn list_staff(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<StaffMemberPublic>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_staff(&bid).await?))
}
pub async fn update_staff(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Path(uid): Path<String>, Json(req): Json<UpdateStaffRequest>) -> Result<(StatusCode, Json<ApiResponse<StaffMemberPublic>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let member = s.update_staff(&uid, &bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "staff.update", "staff", format!("Updated staff {} (roles: {})", member.username, member.roles.join(", "))).actor(ctx.user_id.to_string()).entity(&member.user_id, member.username.clone())).await;
    Ok(ApiResponse::ok(member))
}
pub async fn reset_pin(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Path(uid): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let pin = s.reset_pin(&uid, &bid).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "staff.reset_pin", "staff", "Reset a staff member's POS PIN").actor(ctx.user_id.to_string()).entity(&uid, "staff")).await;
    Ok(ApiResponse::ok(serde_json::json!({ "pos_pin": pin })))
}
pub async fn list_staff_pos(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<UserPublic>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_staff_for_pos(&bid).await?))
}

// ── Profile ────────────────────────────────────────────────────────────────
pub async fn get_profile(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<UserProfile>>), ApiError> {
    Ok(ApiResponse::ok(s.get_profile(&ctx.user_id.to_string()).await?))
}
pub async fn update_profile(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<UpdateProfileRequest>) -> Result<(StatusCode, Json<ApiResponse<UserProfile>>), ApiError> {
    let prof = s.update_profile(&ctx.user_id.to_string(), req).await?;
    if let Some(bid) = ctx.business_id {
        smeazy_common::audit::audit(
            &s.db,
            smeazy_common::audit::AuditEntry::new(bid.to_string(), "profile.update", "staff", format!("Updated personal profile ({})", prof.username))
                .actor(ctx.user_id.to_string())
                .entity(&prof.user_id, prof.username.clone()),
        ).await;
    }
    Ok(ApiResponse::ok(prof))
}

// ── Registers ──────────────────────────────────────────────────────────────
pub async fn list_registers(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<RegisterPublic>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_registers(&bid).await?))
}
pub async fn create_register(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateRegisterRequest>) -> Result<(StatusCode, Json<ApiResponse<RegisterPublic>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let reg = s.create_register(&bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "register.create", "register", format!("Created register {} ({})", reg.name, reg.departments.join(", "))).actor(ctx.user_id.to_string()).entity(&reg.id, reg.name.clone())).await;
    Ok(ApiResponse::created(reg))
}
pub async fn update_register(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateRegisterRequest>) -> Result<(StatusCode, Json<ApiResponse<RegisterPublic>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Insufficient permission to update registers")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let reg = s.update_register(&id, &bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "register.update", "register", format!("Updated register {} ({})", reg.name, reg.departments.join(", "))).actor(ctx.user_id.to_string()).entity(&reg.id, reg.name.clone())).await;
    Ok(ApiResponse::ok(reg))
}

// ── Audit logs (admin/manager) ───────────────────────────────────────────────
#[derive(serde::Deserialize)]
pub struct AuditQuery {
    pub action: Option<String>, pub entity: Option<String>, pub actor: Option<String>,
    pub start_date: Option<String>, pub end_date: Option<String>, pub search: Option<String>,
    pub format: Option<String>,
    pub limit: Option<i64>, pub offset: Option<i64>,
}
pub async fn list_audit(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, axum::extract::Query(q): axum::extract::Query<AuditQuery>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only operational managers and admins can view logs")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let logs = s.list_audit_logs(
        &bid,
        q.action.as_deref(), q.entity.as_deref(), q.actor.as_deref(),
        q.start_date.as_deref(), q.end_date.as_deref(), q.search.as_deref(),
        q.limit.unwrap_or(200), q.offset.unwrap_or(0),
    ).await?;
    let total = s.count_audit_logs(&bid).await?;
    let (actions, entities) = s.audit_facets(&bid).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "logs": logs, "total": total, "actions": actions, "entities": entities })))
}
pub async fn export_audit(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, axum::extract::Query(q): axum::extract::Query<AuditQuery>) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only operational managers and admins can export logs")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let fmt = q.format.as_deref().unwrap_or("csv").to_lowercase();
    let date_tag = chrono::Local::now().format("%Y-%m-%d").to_string();

    if fmt == "json" {
        let logs = s.list_audit_logs(
            &bid,
            q.action.as_deref(), q.entity.as_deref(), q.actor.as_deref(),
            q.start_date.as_deref(), q.end_date.as_deref(), q.search.as_deref(),
            10000, 0,
        ).await?;
        let count = logs.len();
        let body = serde_json::to_string_pretty(&serde_json::json!({
            "exported_at": chrono::Utc::now().to_rfc3339(),
            "count": count,
            "filters": { "action": q.action, "entity": q.entity, "start_date": q.start_date, "end_date": q.end_date, "search": q.search },
            "logs": logs,
        })).map_err(|e| ApiError::internal(e.to_string()))?;
        smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "logs.export", "audit_log", format!("Exported {} audit log entries as JSON", count)).actor(ctx.user_id.to_string())).await;
        return Ok(Response::builder().status(200)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"smeazy_audit_logs_{}.json\"", date_tag))
            .body(axum::body::Body::from(body)).unwrap());
    }

    let (csv, count) = s.export_audit_logs_csv(
        &bid,
        q.action.as_deref(), q.entity.as_deref(), q.actor.as_deref(),
        q.start_date.as_deref(), q.end_date.as_deref(), q.search.as_deref(),
    ).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "logs.export", "audit_log", format!("Exported {} audit log entries as CSV", count)).actor(ctx.user_id.to_string())).await;
    Ok(Response::builder().status(200)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"smeazy_audit_logs_{}.csv\"", date_tag))
        .body(axum::body::Body::from(csv)).unwrap())
}

// ── Business settings ────────────────────────────────────────────────────────
pub async fn payment_config(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.payment_config(&bid).await?))
}

pub async fn get_members_config(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Only operational POS staff can read Members cloud configuration"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.members_config(&bid).await?))
}

#[derive(serde::Deserialize)]
pub struct UpdateMembersConfigReq {
    pub enabled: Option<bool>,
    pub provider: Option<String>,
    pub supabase_url: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub pos_staff_api_key: Option<String>,
    pub api_base_url: Option<String>,
    pub bridge_mode: Option<String>,
}

pub async fn update_members_config(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<UpdateMembersConfigReq>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only Cashiers, Admins, and Owners can configure the Members Loyalty Cloud"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    if let Some(enabled) = req.enabled {
        s.set_setting(&bid, "members_enabled", if enabled { "true" } else { "false" }).await?;
    }
    if let Some(ref p) = req.provider {
        let clean = if p.trim().eq_ignore_ascii_case("aws") { "aws" } else { "supabase" };
        s.set_setting(&bid, "members_provider", clean).await?;
    }
    if let Some(ref u) = req.supabase_url {
        s.set_setting(&bid, "members_supabase_url", u.trim()).await?;
    }
    if let Some(ref k) = req.supabase_anon_key {
        s.set_setting(&bid, "members_supabase_anon_key", k.trim()).await?;
    }
    if let Some(ref key) = req.pos_staff_api_key {
        s.set_setting(&bid, "members_pos_staff_api_key", key.trim()).await?;
    }
    if let Some(ref base) = req.api_base_url {
        s.set_setting(&bid, "members_api_base_url", base.trim()).await?;
    }
    if let Some(ref bm) = req.bridge_mode {
        let clean = if bm.trim().eq_ignore_ascii_case("MANUAL_BRIDGE") { "MANUAL_BRIDGE" } else { "AUTOMATIC" };
        s.set_setting(&bid, "members_bridge_mode", clean).await?;
    }
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "settings.members_cloud_update", "settings", "Updated Members Loyalty Cloud (Datastream 2) configuration")
            .actor(ctx.user_id.to_string())
            .meta(&serde_json::json!({
                "enabled": req.enabled,
                "provider": req.provider,
                "supabase_url": req.supabase_url,
                "has_pos_staff_api_key": req.pos_staff_api_key.as_ref().map(|v| !v.trim().is_empty()),
            })),
    ).await;
    Ok(ApiResponse::ok(s.members_config(&bid).await?))
}
pub async fn get_settings(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<std::collections::HashMap<String,String>>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only managers and admins can view full settings")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.get_settings(&bid).await?))
}
#[derive(serde::Deserialize)]
pub struct SettingUpdate { pub settings: std::collections::HashMap<String, String> }
pub async fn update_settings(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<SettingUpdate>) -> Result<(StatusCode, Json<ApiResponse<std::collections::HashMap<String,String>>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only managers and admins can change settings")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let prev = s.get_settings(&bid).await.unwrap_or_default();
    for (k, v) in &req.settings { s.set_setting(&bid, k, v).await?; }
    // Mask secret values before writing to audit log metadata
    let safe_meta: std::collections::HashMap<String, String> = req.settings.iter().map(|(k, v)| {
        let is_secret = k.contains("secret") || k.contains("passkey") || k.contains("service_key") || k.contains("anon_key") || k.contains("staff_api_key");
        (k.clone(), if is_secret && !v.is_empty() { "***redacted***".to_string() } else { v.clone() })
    }).collect();
    let clock_changed = ["clock_mode", "clock_offset_minutes", "clock_timezone", "clock_24h"]
        .iter().any(|k| req.settings.get(*k) != prev.get(*k) && req.settings.contains_key(*k));
    if clock_changed {
        let mode = req.settings.get("clock_mode").map(|v| v.as_str()).unwrap_or("system");
        let offset = req.settings.get("clock_offset_minutes").map(|v| v.as_str()).unwrap_or("0");
        let tz = req.settings.get("clock_timezone").map(|v| v.as_str()).unwrap_or("system");
        smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "settings.clock_update", "settings", format!("Updated POS clock (mode: {}, offset: {}m, tz: {})", mode, offset, tz)).actor(ctx.user_id.to_string())).await;
    }
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "settings.update", "settings", "Updated business settings").actor(ctx.user_id.to_string()).meta(&safe_meta)).await;
    Ok(ApiResponse::ok(s.get_settings(&bid).await?))
}

// ── Receipt templates (customizable receipt / Order Note printing) ──────────
#[derive(serde::Deserialize)]
pub struct ReceiptTemplateQuery { pub r#type: Option<String> }
pub async fn list_receipt_templates(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, axum::extract::Query(q): axum::extract::Query<ReceiptTemplateQuery>) -> Result<(StatusCode, Json<ApiResponse<Vec<ReceiptTemplate>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_receipt_templates(&bid, q.r#type.as_deref()).await?))
}
pub async fn create_receipt_template(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateReceiptTemplateReq>) -> Result<(StatusCode, Json<ApiResponse<ReceiptTemplate>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can manage receipt templates")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let tpl = s.create_receipt_template(&bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "settings.receipt_template_create", "receipt_template", format!("Created {} template '{}'", tpl.template_type, tpl.name)).actor(ctx.user_id.to_string()).entity(&tpl.id, tpl.name.clone())).await;
    Ok(ApiResponse::created(tpl))
}
pub async fn update_receipt_template(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateReceiptTemplateReq>) -> Result<(StatusCode, Json<ApiResponse<ReceiptTemplate>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can manage receipt templates")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let prev = s.get_receipt_template(&id, &bid).await?;
    let tpl = s.update_receipt_template(&id, &bid, req).await?;
    let summary = if prev.logo_width_px != tpl.logo_width_px {
        format!("Updated template '{}' (logo size: {}px -> {}px)", tpl.name, prev.logo_width_px, tpl.logo_width_px)
    } else {
        format!("Updated template '{}'", tpl.name)
    };
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "receipt_template.update", "receipt_template", summary)
            .actor(ctx.user_id.to_string())
            .entity(&tpl.id, tpl.name.clone())
            .meta(&serde_json::json!({
                "old_logo_width_px": prev.logo_width_px,
                "new_logo_width_px": tpl.logo_width_px,
                "template_type": tpl.template_type,
            })),
    ).await;
    Ok(ApiResponse::ok(tpl))
}
pub async fn delete_receipt_template(State(s): State<IamState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can manage receipt templates")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let tpl = s.delete_receipt_template(&id, &bid).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "settings.receipt_template_delete", "receipt_template", format!("Deleted template '{}'", tpl.name)).actor(ctx.user_id.to_string()).entity(&tpl.id, tpl.name.clone())).await;
    Ok(ApiResponse::ok(serde_json::json!({ "deleted": true })))
}
