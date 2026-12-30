//! Shared HTTP helpers V2

use axum::{http::StatusCode, response::{IntoResponse, Response}, Json};
use serde::Serialize;
use serde_json::json;
use std::fmt;
use uuid::Uuid;

pub mod middleware;
pub mod audit;
pub mod fiscal;
pub mod licensing;
pub mod sync_outbox;
pub mod test_support;

/// Round a money value to 2 decimal places at calculation boundaries.
#[inline]
pub fn round_money(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

#[derive(Serialize)]
pub struct ApiResponse<T: Serialize> {
    pub success: bool, pub data: Option<T>,
    pub message: Option<String>, pub request_id: String,
}
impl<T: Serialize> ApiResponse<T> {
    pub fn ok(data: T) -> (StatusCode, Json<Self>) {
        (StatusCode::OK, Json(Self { success: true, data: Some(data), message: None,
            request_id: Uuid::new_v4().to_string() }))
    }
    pub fn created(data: T) -> (StatusCode, Json<Self>) {
        (StatusCode::CREATED, Json(Self { success: true, data: Some(data), message: None,
            request_id: Uuid::new_v4().to_string() }))
    }
}

#[derive(Debug)]
pub struct ApiError { pub status: StatusCode, pub code: &'static str, pub message: String }

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}
impl std::error::Error for ApiError {}

impl ApiError {
    pub fn bad_request(msg: impl Into<String>) -> Self { Self { status: StatusCode::BAD_REQUEST,           code: "BAD_REQUEST",    message: msg.into() } }
    pub fn unauthorized(msg: impl Into<String>) -> Self { Self { status: StatusCode::UNAUTHORIZED,         code: "UNAUTHORIZED",   message: msg.into() } }
    pub fn forbidden(msg: impl Into<String>) -> Self { Self { status: StatusCode::FORBIDDEN,               code: "FORBIDDEN",      message: msg.into() } }
    pub fn not_found(msg: impl Into<String>) -> Self { Self { status: StatusCode::NOT_FOUND,               code: "NOT_FOUND",      message: msg.into() } }
    pub fn conflict(msg: impl Into<String>) -> Self { Self { status: StatusCode::CONFLICT,                 code: "CONFLICT",       message: msg.into() } }
    pub fn internal(msg: impl Into<String>) -> Self { Self { status: StatusCode::INTERNAL_SERVER_ERROR,    code: "INTERNAL_ERROR", message: msg.into() } }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "success": false, "error": { "code": self.code, "message": self.message }, "request_id": Uuid::new_v4().to_string() });
        (self.status, Json(body)).into_response()
    }
}

impl From<smeazy_domain::DomainError> for ApiError {
    fn from(e: smeazy_domain::DomainError) -> Self {
        match e {
            smeazy_domain::DomainError::NotFound { entity, id } => Self::not_found(format!("{} {} not found", entity, id)),
            smeazy_domain::DomainError::Unauthorized { .. }     => Self::forbidden(e.to_string()),
            smeazy_domain::DomainError::Validation(msg)         => Self::bad_request(msg),
            smeazy_domain::DomainError::Conflict(msg)           => Self::conflict(msg),
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        tracing::error!(error = ?e, "Database error");
        match e {
            sqlx::Error::RowNotFound => Self::not_found("Resource not found"),
            _ => Self::internal("Database error"),
        }
    }
}

/// Role-tier helpers for authorization.
/// v3.1.0 Role Model:
/// - Owner (`entrepreneur` / `solopreneur`): Full access to BOTH Executive Insights AND all Admin/Operational views & refund approvals.
/// - Admin (`admin_staff`): All operational, management, logs, settings, and refund approval views — EXCLUDING Executive-only views.
/// - Executive (`executive_staff`): Executive Insights & Analytics dashboard ONLY — NO operational POS/inventory/staff/refund actions.
/// - Cashier (`cashier`): Operational dashboard & POS + can submit refund/reversal requests (cannot approve refunds, no Executive views).
/// - Storekeeper (`storekeeper`): Inventory & Accommodation only.
/// - Waitstaff (`operational_staff`): POS Floor & Kitchen only.
pub mod roles {
    use smeazy_domain::{TenantContext, UserRoleType};

    /// Business owner — has everything including Executive views and Admin powers.
    pub fn is_owner(ctx: &TenantContext) -> bool {
        matches!(ctx.role, UserRoleType::Entrepreneur | UserRoleType::Solopreneur)
    }

    /// Owner or Admin staff — full operational administrative control (authorizing refunds, etc.)
    pub fn is_admin(ctx: &TenantContext) -> bool {
        is_owner(ctx) || matches!(ctx.role, UserRoleType::AdminStaff)
    }

    /// Executive staff role.
    pub fn is_executive(ctx: &TenantContext) -> bool {
        matches!(ctx.role, UserRoleType::ExecutiveStaff)
    }

    /// Reserved Executive Insights Dashboard — Owner and Executives ONLY (AdminStaff excluded).
    pub fn can_view_executive_dashboard(ctx: &TenantContext) -> bool {
        is_owner(ctx) || is_executive(ctx)
    }

    /// Operational management tier: Owner, Admin, Cashier (Executives EXCLUDED).
    pub fn is_manager_or_admin(ctx: &TenantContext) -> bool {
        is_admin(ctx) || matches!(ctx.role, UserRoleType::Cashier)
    }

    /// Analytics & reporting read access — Operational managers/admins AND Executives.
    pub fn can_view_analytics(ctx: &TenantContext) -> bool {
        is_manager_or_admin(ctx) || is_executive(ctx)
    }

    /// Who can submit refund / transaction reversal / adjustment requests:
    /// Cashier and up, EXCEPT Executives (Cashier, Admin, Owner).
    pub fn can_request_refund(ctx: &TenantContext) -> bool {
        is_manager_or_admin(ctx)
    }

    /// Who can authorize (approve / reject) refund / reversal requests:
    /// Admin & Owner ONLY (excludes Cashier and Executive).
    pub fn can_approve_refund(ctx: &TenantContext) -> bool {
        is_admin(ctx)
    }

    /// Storekeeper and operational tiers senior to it (excludes Waitstaff, Contractor, Executive).
    pub fn is_storekeeper_or_above(ctx: &TenantContext) -> bool {
        is_manager_or_admin(ctx) || matches!(ctx.role, UserRoleType::Storekeeper)
    }

    /// Anyone who can operate POS / view orders / reprint / settle tabs:
    /// Owner, Admin, Cashier, Waitstaff (excludes Executive).
    pub fn is_pos_staff_or_above(ctx: &TenantContext) -> bool {
        is_manager_or_admin(ctx) || matches!(ctx.role, UserRoleType::OperationalStaff)
    }
}
