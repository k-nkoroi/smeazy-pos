use super::models::*;
use smeazy_common::ApiError;
use sqlx::SqlitePool;
use uuid::Uuid;

pub struct TablesService {
    pub db: SqlitePool,
}

impl TablesService {
    pub fn new(db: SqlitePool) -> Self {
        Self { db }
    }

    pub async fn list_tables_with_status(
        &self,
        business_id: &str,
    ) -> Result<Vec<TableWithStatus>, ApiError> {
        let tables = sqlx::query_as::<_, FloorTable>(
            "SELECT * FROM floor_tables WHERE business_id=? AND is_active=1 ORDER BY area_name, table_name")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let mut result = Vec::new();
        for table in tables {
            let order_row = sqlx::query_as::<_, (String, f64, Option<String>, i64, String)>(
                "SELECT id, total_amount, waitstaff_name, guest_count, opened_at FROM pos_orders WHERE table_id=? AND status='open' ORDER BY opened_at DESC LIMIT 1")
                .bind(&table.id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
            let (status, order_id, order_total, waitstaff_name, guest_count, opened_at) =
                if let Some((oid, total, wname, guests, oat)) = order_row {
                    (
                        "occupied".into(),
                        Some(oid),
                        Some(total),
                        wname,
                        Some(guests),
                        Some(oat),
                    )
                } else {
                    ("available".into(), None, None, None, None, None)
                };
            result.push(TableWithStatus {
                table,
                status,
                order_id,
                order_total,
                waitstaff_name,
                guest_count,
                opened_at,
            });
        }
        Ok(result)
    }

    pub async fn create_table(
        &self,
        business_id: &str,
        req: CreateTableReq,
    ) -> Result<FloorTable, ApiError> {
        let name = req.table_name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("Table name is required"));
        }
        let conflict: Option<(String, i64)> = sqlx::query_as(
            "SELECT id, is_active FROM floor_tables WHERE business_id=? AND LOWER(table_name)=LOWER(?) LIMIT 1",
        )
        .bind(business_id)
        .bind(&name)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?;
        if let Some((cid, is_active)) = conflict {
            if is_active != 0 {
                return Err(ApiError::conflict(format!(
                    "Table '{}' already exists",
                    name
                )));
            }
            let archived_name = format!("{}_archived_{}", name, &cid[..cid.len().min(8)]);
            sqlx::query("UPDATE floor_tables SET table_name=? WHERE id=?")
                .bind(&archived_name)
                .bind(&cid)
                .execute(&self.db)
                .await
                .map_err(ApiError::from)?;
        }
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO floor_tables (id,business_id,area_name,table_name,capacity,pos_x,pos_y,shape,is_active) VALUES (?,?,?,?,?,?,?,?,1)")
            .bind(&id).bind(business_id)
            .bind(req.area_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("Main Hall"))
            .bind(&name).bind(req.capacity.unwrap_or(4).max(1))
            .bind(req.pos_x.unwrap_or(0)).bind(req.pos_y.unwrap_or(0))
            .bind(req.shape.as_deref().unwrap_or("rect"))
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, FloorTable>("SELECT * FROM floor_tables WHERE id=?")
            .bind(&id)
            .fetch_one(&self.db)
            .await
            .map_err(ApiError::from)
    }

    pub async fn update_table(
        &self,
        id: &str,
        business_id: &str,
        actor_id: Option<&str>,
        req: UpdateTableReq,
    ) -> Result<FloorTable, ApiError> {
        let existing = sqlx::query_as::<_, FloorTable>(
            "SELECT * FROM floor_tables WHERE id=? AND business_id=? AND is_active=1",
        )
        .bind(id)
        .bind(business_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Table not found"))?;

        let new_name = match req.table_name {
            Some(raw) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() {
                    return Err(ApiError::bad_request("Table name cannot be empty"));
                }
                Some(trimmed)
            }
            None => None,
        };

        let new_area = match req.area_name {
            Some(raw) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() {
                    return Err(ApiError::bad_request("Area name cannot be empty"));
                }
                Some(trimmed)
            }
            None => None,
        };

        if let Some(cap) = req.capacity {
            if cap < 1 {
                return Err(ApiError::bad_request("Table capacity must be at least 1"));
            }
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        if let Some(ref target_name) = new_name {
            if target_name.to_lowercase() != existing.table_name.to_lowercase() {
                let conflict: Option<(String, i64, String)> = sqlx::query_as(
                    "SELECT id, is_active, table_name FROM floor_tables WHERE business_id=? AND LOWER(table_name)=LOWER(?) AND id<>? LIMIT 1",
                )
                .bind(business_id)
                .bind(target_name)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(ApiError::from)?;

                if let Some((cid, is_active, old_conflict_name)) = conflict {
                    if is_active != 0 {
                        return Err(ApiError::conflict(format!(
                            "A table named '{}' already exists",
                            target_name
                        )));
                    }
                    // Free the unique name held by a soft-deleted table
                    let archived_name = format!(
                        "{}_archived_{}",
                        old_conflict_name,
                        &cid[..cid.len().min(8)]
                    );
                    sqlx::query("UPDATE floor_tables SET table_name=? WHERE id=?")
                        .bind(&archived_name)
                        .bind(&cid)
                        .execute(&mut *tx)
                        .await
                        .map_err(ApiError::from)?;
                }
            }
        }

        sqlx::query(
            "UPDATE floor_tables
             SET table_name=COALESCE(?,table_name),
                 area_name=COALESCE(?,area_name),
                 capacity=COALESCE(?,capacity),
                 pos_x=COALESCE(?,pos_x),
                 pos_y=COALESCE(?,pos_y)
             WHERE id=? AND business_id=?",
        )
        .bind(&new_name)
        .bind(&new_area)
        .bind(req.capacity)
        .bind(req.pos_x)
        .bind(req.pos_y)
        .bind(id)
        .bind(business_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        let updated = sqlx::query_as::<_, FloorTable>("SELECT * FROM floor_tables WHERE id=?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::from)?;

        let renamed = updated.table_name != existing.table_name;
        if renamed {
            // Keep open POS orders and active kitchen tickets in sync with the renamed table
            sqlx::query(
                "UPDATE pos_orders SET table_name=? WHERE table_id=? AND business_id=? AND status='open'",
            )
            .bind(&updated.table_name)
            .bind(id)
            .bind(business_id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

            sqlx::query(
                "UPDATE kitchen_orders SET table_name=?
                 WHERE business_id=? AND status IN ('pending','preparing','acknowledged')
                 AND order_id IN (SELECT id FROM pos_orders WHERE table_id=? AND business_id=? AND status='open')",
            )
            .bind(&updated.table_name)
            .bind(business_id)
            .bind(id)
            .bind(business_id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;
        }

        let action = if renamed {
            "table.renamed"
        } else {
            "table.updated"
        };
        let summary = if renamed {
            format!(
                "Renamed table '{}' to '{}'",
                existing.table_name, updated.table_name
            )
        } else {
            format!(
                "Updated table '{}' (area: {}, capacity: {})",
                updated.table_name, updated.area_name, updated.capacity
            )
        };
        let mut entry =
            smeazy_common::audit::AuditEntry::new(business_id, action, "table", summary)
                .entity(id, &updated.table_name)
                .meta(&serde_json::json!({
                    "old_name": existing.table_name,
                    "new_name": updated.table_name,
                    "old_area": existing.area_name,
                    "new_area": updated.area_name,
                    "old_capacity": existing.capacity,
                    "new_capacity": updated.capacity,
                }));
        if let Some(aid) = actor_id {
            entry = entry.actor(aid);
        }
        smeazy_common::audit::audit_tx(&mut tx, entry)
            .await
            .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        Ok(updated)
    }

    pub async fn delete_table(&self, id: &str, business_id: &str) -> Result<(), ApiError> {
        sqlx::query("UPDATE floor_tables SET is_active=0 WHERE id=? AND business_id=?")
            .bind(id)
            .bind(business_id)
            .execute(&self.db)
            .await
            .map_err(ApiError::from)?;
        Ok(())
    }

    pub async fn transfer_table(
        &self,
        business_id: &str,
        actor_id: Option<&str>,
        req: TransferTableReq,
    ) -> Result<(), ApiError> {
        let from_name: String = sqlx::query_scalar("SELECT table_name FROM floor_tables WHERE id=? AND business_id=?")
            .bind(&req.from_table_id).bind(business_id)
            .fetch_optional(&self.db).await.map_err(ApiError::from)?
            .unwrap_or_else(|| req.from_table_id.clone());
        let to_name: String = sqlx::query_scalar("SELECT table_name FROM floor_tables WHERE id=? AND business_id=?")
            .bind(&req.to_table_id).bind(business_id)
            .fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Target table not found"))?;

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        // Move open order from one table to another and keep active kitchen tickets synced
        sqlx::query(
            "UPDATE kitchen_orders SET table_name=?
             WHERE business_id=? AND status IN ('pending','preparing','acknowledged','in_progress')
             AND order_id IN (SELECT id FROM pos_orders WHERE table_id=? AND business_id=? AND status='open')",
        )
        .bind(&to_name).bind(business_id).bind(&req.from_table_id).bind(business_id)
        .execute(&mut *tx).await.map_err(ApiError::from)?;

        sqlx::query("UPDATE pos_orders SET table_id=?, table_name=? WHERE table_id=? AND business_id=? AND status='open'")
            .bind(&req.to_table_id).bind(&to_name).bind(&req.from_table_id).bind(business_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        let mut entry = smeazy_common::audit::AuditEntry::new(
            business_id,
            "table.transfer",
            "table",
            format!("Transferred open order from {} to {}", from_name, to_name),
        )
        .entity(&req.to_table_id, &to_name)
        .meta(&serde_json::json!({
            "from_table_id": req.from_table_id,
            "from_table_name": from_name,
            "to_table_id": req.to_table_id,
            "to_table_name": to_name,
        }));
        if let Some(aid) = actor_id { entry = entry.actor(aid); }
        smeazy_common::audit::audit_tx(&mut tx, entry).await.map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        Ok(())
    }

    pub async fn merge_tables(
        &self,
        business_id: &str,
        actor_id: Option<&str>,
        req: MergeTablesReq,
    ) -> Result<(), ApiError> {
        let src_name: String = sqlx::query_scalar("SELECT table_name FROM floor_tables WHERE id=? AND business_id=?")
            .bind(&req.source_table_id).bind(business_id)
            .fetch_optional(&self.db).await.map_err(ApiError::from)?
            .unwrap_or_else(|| req.source_table_id.clone());
        let tgt_name: String = sqlx::query_scalar("SELECT table_name FROM floor_tables WHERE id=? AND business_id=?")
            .bind(&req.target_table_id).bind(business_id)
            .fetch_optional(&self.db).await.map_err(ApiError::from)?
            .unwrap_or_else(|| req.target_table_id.clone());

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        // Move all items from source order to target order, then close source
        let source_order = sqlx::query_as::<_, (String, f64)>(
            "SELECT id, discount FROM pos_orders WHERE table_id=? AND business_id=? AND status='open' LIMIT 1",
        )
        .bind(&req.source_table_id).bind(business_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::from)?;
        let target_order = sqlx::query_as::<_, (String, f64, f64)>(
            "SELECT id, total_amount, discount FROM pos_orders WHERE table_id=? AND business_id=? AND status='open' LIMIT 1",
        )
        .bind(&req.target_table_id).bind(business_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        if let (Some((src_id, src_discount)), Some((tgt_id, _tgt_total, tgt_discount))) = (source_order, target_order) {
            let src_total: f64 = sqlx::query_scalar(
                "SELECT COALESCE(ROUND(SUM(MAX(0.0, (quantity * unit_price) - MIN(MAX(discount, 0.0), quantity * unit_price))), 2), 0.0)
                 FROM pos_order_items WHERE order_id=?",
            )
            .bind(&src_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
            // Move items
            sqlx::query("UPDATE pos_order_items SET order_id=? WHERE order_id=?")
                .bind(&tgt_id)
                .bind(&src_id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::from)?;
            // Recompute target total authoritatively from its merged line items (prevents total_amount / ghost-discount drift)
            let new_tgt_total: f64 = sqlx::query_scalar(
                "SELECT COALESCE(ROUND(SUM(MAX(0.0, (quantity * unit_price) - MIN(MAX(discount, 0.0), quantity * unit_price))), 2), 0.0)
                 FROM pos_order_items WHERE order_id=?",
            )
            .bind(&tgt_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
            let merged_discount = ((tgt_discount.max(0.0) + src_discount.max(0.0)).min(new_tgt_total) * 100.0).round() / 100.0;
            sqlx::query("UPDATE pos_orders SET total_amount=?, discount=? WHERE id=?")
                .bind(new_tgt_total)
                .bind(merged_discount)
                .bind(&tgt_id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::from)?;
            // Close source order cleanly
            sqlx::query(
                "UPDATE pos_orders SET status='merged', closed_at=datetime('now') WHERE id=?",
            )
            .bind(&src_id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

            let mut entry = smeazy_common::audit::AuditEntry::new(
                business_id,
                "table.merge",
                "table",
                format!("Merged table {} into {} (+KES {:.2})", src_name, tgt_name, src_total),
            )
            .entity(&tgt_id, &tgt_name)
            .meta(&serde_json::json!({
                "source_table_id": req.source_table_id,
                "source_order_id": src_id,
                "target_table_id": req.target_table_id,
                "target_order_id": tgt_id,
                "merged_total": src_total,
            }));
            if let Some(aid) = actor_id { entry = entry.actor(aid); }
            smeazy_common::audit::audit_tx(&mut tx, entry).await.map_err(ApiError::from)?;
        }
        tx.commit().await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Seed default tables for a new business
    pub async fn seed_default_tables(&self, business_id: &str) -> Result<(), ApiError> {
        let areas = vec![
            (
                "Main Hall",
                vec!["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"],
            ),
            ("Terrace", vec!["P1", "P2", "P3", "P4"]),
        ];
        let mut x = 0i64;
        for (area, names) in areas {
            for (i, name) in names.iter().enumerate() {
                let id = Uuid::new_v4().to_string();
                sqlx::query("INSERT OR IGNORE INTO floor_tables (id,business_id,area_name,table_name,capacity,pos_x,pos_y,shape,is_active) VALUES (?,?,?,?,4,?,?,?,1)")
                    .bind(&id).bind(business_id).bind(area).bind(name)
                    .bind((i as i64) * 140).bind(x)
                    .bind("rect")
                    .execute(&self.db).await.map_err(ApiError::from)?;
            }
            x += 160;
        }
        Ok(())
    }
}
