//! Shared test-support utilities for in-memory SQLite testing with full migrations.

use smeazy_domain::{TenantContext, UserRoleType};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    SqlitePool,
};
use std::str::FromStr;
use uuid::Uuid;

/// Open an isolated in-memory SQLite pool with foreign keys enabled and all
/// workspace migrations (001..=999, including table_service_requests) applied.
pub async fn test_db() -> SqlitePool {
    let opts = SqliteConnectOptions::from_str("sqlite::memory:")
        .expect("valid sqlite memory url")
        .pragma("foreign_keys", "ON");

    let db = SqlitePoolOptions::new()
        .max_connections(1)
        .min_connections(1)
        .idle_timeout(None)
        .max_lifetime(None)
        .connect_with(opts)
        .await
        .expect("Failed to open in-memory SQLite database");

    sqlx::migrate!("../../migrations")
        .run(&db)
        .await
        .expect("Failed to run migrations on in-memory SQLite database");

    db
}

/// Seeded test fixture with a default tenant, business, and staff user.
pub struct TestFixture {
    pub db: SqlitePool,
    pub tenant_id: Uuid,
    pub business_id: Uuid,
    pub user_id: Uuid,
}

impl TestFixture {
    pub async fn new() -> Self {
        let db = test_db().await;
        let tenant_id = Uuid::new_v4();
        let business_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let staff_id = Uuid::new_v4();

        sqlx::query(
            "INSERT INTO tenants (id, slug, name) VALUES (?, 'test-tenant', 'Test Tenant')",
        )
        .bind(tenant_id.to_string())
        .execute(&db)
        .await
        .expect("seed tenant");

        sqlx::query("INSERT INTO users (id, username, email, password_hash, display_name) VALUES (?, 'admin', 'admin@test.local', 'hash', 'Admin User')")
            .bind(user_id.to_string())
            .execute(&db)
            .await
            .expect("seed user");

        sqlx::query("INSERT INTO businesses (id, tenant_id, primary_user_id, name) VALUES (?, ?, ?, 'Test Business')")
            .bind(business_id.to_string())
            .bind(tenant_id.to_string())
            .bind(user_id.to_string())
            .execute(&db)
            .await
            .expect("seed business");

        sqlx::query("INSERT INTO staff_records (id, user_id, business_id, hire_date, role_type, full_name) VALUES (?, ?, ?, '2026-01-01', 'entrepreneur', 'Admin User')")
            .bind(staff_id.to_string())
            .bind(user_id.to_string())
            .bind(business_id.to_string())
            .execute(&db)
            .await
            .expect("seed staff record");

        Self {
            db,
            tenant_id,
            business_id,
            user_id,
        }
    }

    pub fn ctx(&self, role: UserRoleType) -> TenantContext {
        TenantContext {
            tenant_id: self.tenant_id,
            business_id: Some(self.business_id),
            user_id: self.user_id,
            role,
        }
    }

    pub fn admin_ctx(&self) -> TenantContext {
        self.ctx(UserRoleType::Entrepreneur)
    }

    pub fn cashier_ctx(&self) -> TenantContext {
        self.ctx(UserRoleType::Cashier)
    }

    pub fn storekeeper_ctx(&self) -> TenantContext {
        self.ctx(UserRoleType::Storekeeper)
    }

    pub fn waitstaff_ctx(&self) -> TenantContext {
        self.ctx(UserRoleType::OperationalStaff)
    }

    pub async fn audit_count(&self, action: &str) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM audit_logs WHERE business_id = ? AND action = ?")
            .bind(self.business_id.to_string())
            .bind(action)
            .fetch_one(&self.db)
            .await
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrations_and_fixture_seed_cleanly() {
        let fx = TestFixture::new().await;
        let bname: String = sqlx::query_scalar("SELECT name FROM businesses WHERE id = ?")
            .bind(fx.business_id.to_string())
            .fetch_one(&fx.db)
            .await
            .unwrap();
        assert_eq!(bname, "Test Business");
    }
}
