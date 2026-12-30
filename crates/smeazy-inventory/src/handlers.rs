use axum::{body::Bytes, extract::{Path, Query, State}, http::{header, StatusCode}, Extension, Json, response::Response};
use std::{collections::HashMap, sync::Arc};
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use super::{models::*, service::InventoryService};
pub type InvState = Arc<InventoryService>;

pub async fn list_categories(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Query(params): Query<HashMap<String,String>>) -> Result<(StatusCode, Json<ApiResponse<Vec<Category>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let include_inactive = params.get("include_inactive").map(|v| v == "true" || v == "1").unwrap_or(false);
    Ok(ApiResponse::ok(s.list_categories_with_opts(&bid, include_inactive).await?))
}
pub async fn create_category(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateCategoryReq>) -> Result<(StatusCode, Json<ApiResponse<Category>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can manage categories")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let cat = s.create_category(&bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.category_create", "category", format!("Created category {}", cat.name)).actor(ctx.user_id.to_string()).entity(&cat.id, cat.name.clone())).await;
    Ok(ApiResponse::created(cat))
}
pub async fn update_category(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateCategoryReq>) -> Result<(StatusCode, Json<ApiResponse<Category>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can manage categories")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let toggled_inactive = req.is_active == Some(false);
    let toggled_active = req.is_active == Some(true);
    let cat = s.update_category(&id, &bid, req).await?;
    let (action, summary) = if toggled_inactive {
        ("inventory.category_deactivate", format!("Deactivated category {}", cat.name))
    } else if toggled_active {
        ("inventory.category_reactivate", format!("Reactivated category {}", cat.name))
    } else {
        ("inventory.category_update", format!("Updated category {}", cat.name))
    };
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, action, "category", summary).actor(ctx.user_id.to_string()).entity(&cat.id, cat.name.clone())).await;
    Ok(ApiResponse::ok(cat))
}
pub async fn delete_category(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can delete categories")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let actor = ctx.user_id.to_string();
    let (name, unassigned) = s.delete_category(&id, &bid, &actor).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "deleted": true, "name": name, "unassigned_items": unassigned })))
}
pub async fn list_items(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Query(params): Query<HashMap<String,String>>) -> Result<(StatusCode, Json<ApiResponse<Vec<InventoryItem>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let exclude_accommodation = params.get("exclude_accommodation").map(|v| v == "true" || v == "1").unwrap_or(false);
    Ok(ApiResponse::ok(s.list_items_filtered_ext(
        &bid,
        params.get("category_id").map(|s| s.as_str()),
        params.get("item_type").map(|s| s.as_str()),
        exclude_accommodation,
    ).await?))
}
pub async fn create_item(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateItemReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can add inventory items")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let item = s.create_item(&bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.item_create", "inventory_item", format!("Created item {}", item.name)).actor(ctx.user_id.to_string()).entity(&item.id, item.name.clone())).await;
    Ok(ApiResponse::created(item))
}
pub async fn update_item(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateItemReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can edit inventory items")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let item = s.update_item(&id, &bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.item_update", "inventory_item", format!("Edited item {}", item.name)).actor(ctx.user_id.to_string()).entity(&item.id, item.name.clone())).await;
    Ok(ApiResponse::ok(item))
}
pub async fn update_price(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdatePriceReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    // Cashiers (storekeeper tier and above) can change prices from the floor.
    // The change is logged with its before/after values inside update_price.
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("You don't have permission to change prices")); }
    Ok(ApiResponse::ok(s.update_price(&ctx, &id, req).await?))
}
pub async fn adjust_stock(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<AdjustStockReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    // Direct stock adjustment is an admin/manager action (cashiers use spoil/sales which self-adjust).
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can directly adjust stock. Cashiers record spoils or sales instead.")); }
    Ok(ApiResponse::ok(s.adjust_stock(&ctx, &id, req).await?))
}
pub async fn record_spoil(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<SpoilReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    // Cashiers, managers and admins may record spoilage.
    Ok(ApiResponse::ok(s.record_spoil(&ctx, &id, req.quantity, req.reason.as_deref()).await?))
}
pub async fn low_stock_alerts(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<LowStockAlert>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.low_stock_alerts(&bid).await?))
}
pub async fn import_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Query(params): Query<HashMap<String,String>>, body: Bytes) -> Result<(StatusCode, Json<ApiResponse<ImportResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can import inventory")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv_str = String::from_utf8(body.to_vec()).map_err(|_| ApiError::bad_request("Invalid UTF-8 in CSV"))?;
    let kind = params.get("type").map(|v| v.trim().to_ascii_lowercase()).unwrap_or_default();
    let (action, label, result) = match kind.as_str() {
        "products" => ("inventory.import_products", "Products CSV import", s.import_products_csv(&bid, &csv_str).await?),
        "ingredients" => ("inventory.import_ingredients", "Ingredients CSV import", s.import_ingredients_csv(&bid, &csv_str).await?),
        "recipes" => ("inventory.import_recipes", "Recipes CSV import", s.import_recipes_csv(&bid, &csv_str).await?),
        _ => ("inventory.import", "CSV import", s.import_csv(&bid, &csv_str).await?),
    };
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, action, "inventory_item", format!("{}: {} new, {} updated, {} skipped", label, result.imported, result.updated, result.skipped)).actor(ctx.user_id.to_string()).meta(&result)).await;
    Ok(ApiResponse::ok(result))
}
pub async fn import_products_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, body: Bytes) -> Result<(StatusCode, Json<ApiResponse<ImportResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can import products")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv_str = String::from_utf8(body.to_vec()).map_err(|_| ApiError::bad_request("Invalid UTF-8 in CSV"))?;
    let result = s.import_products_csv(&bid, &csv_str).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.import_products", "inventory_item", format!("Products CSV import: {} new, {} updated, {} skipped", result.imported, result.updated, result.skipped)).actor(ctx.user_id.to_string()).meta(&result)).await;
    Ok(ApiResponse::ok(result))
}
pub async fn import_ingredients_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, body: Bytes) -> Result<(StatusCode, Json<ApiResponse<ImportResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can import ingredients")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv_str = String::from_utf8(body.to_vec()).map_err(|_| ApiError::bad_request("Invalid UTF-8 in CSV"))?;
    let result = s.import_ingredients_csv(&bid, &csv_str).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.import_ingredients", "inventory_item", format!("Ingredients CSV import: {} new, {} updated, {} skipped ({} recipe products recalculated)", result.imported, result.updated, result.skipped, result.recalculated_products)).actor(ctx.user_id.to_string()).meta(&result)).await;
    Ok(ApiResponse::ok(result))
}
pub async fn import_recipes_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, body: Bytes) -> Result<(StatusCode, Json<ApiResponse<ImportResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can import recipes")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv_str = String::from_utf8(body.to_vec()).map_err(|_| ApiError::bad_request("Invalid UTF-8 in CSV"))?;
    let result = s.import_recipes_csv(&bid, &csv_str).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.import_recipes", "recipe", format!("Recipes CSV import: {} linked, {} recalculated, {} skipped", result.linked_recipes, result.recalculated_products, result.skipped)).actor(ctx.user_id.to_string()).meta(&result)).await;
    Ok(ApiResponse::ok(result))
}
pub async fn export_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Query(params): Query<HashMap<String,String>>) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can export inventory")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let kind = params.get("type").map(|v| v.trim().to_ascii_lowercase()).unwrap_or_default();
    let (filename, csv) = match kind.as_str() {
        "products" => ("products_export.csv", s.export_products_csv(&bid).await?),
        "ingredients" => ("ingredients_export.csv", s.export_ingredients_csv(&bid).await?),
        "recipes" => ("recipes_export.csv", s.export_recipes_csv(&bid).await?),
        _ => ("smeazy_inventory.csv", s.export_csv(&bid).await?),
    };
    Ok(Response::builder().status(200)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", filename))
        .body(axum::body::Body::from(csv)).unwrap())
}
pub async fn export_products_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can export products")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv = s.export_products_csv(&bid).await?;
    Ok(Response::builder().status(200)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"products_export.csv\"")
        .body(axum::body::Body::from(csv)).unwrap())
}
pub async fn export_ingredients_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can export ingredients")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv = s.export_ingredients_csv(&bid).await?;
    Ok(Response::builder().status(200)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"ingredients_export.csv\"")
        .body(axum::body::Body::from(csv)).unwrap())
}
pub async fn export_recipes_csv(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can export recipes")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let csv = s.export_recipes_csv(&bid).await?;
    Ok(Response::builder().status(200)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"recipes_export.csv\"")
        .body(axum::body::Body::from(csv)).unwrap())
}

// ── Stock takes ───────────────────────────────────────────────────────────────
pub async fn start_stock_take(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<StartStockTakeReq>) -> Result<(StatusCode, Json<ApiResponse<StockTakeWithLines>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and operational managers can start stock takes")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let performer: String = sqlx::query_scalar::<_, Option<String>>(
        "SELECT COALESCE(sr.full_name, u.display_name, u.username) FROM users u LEFT JOIN staff_records sr ON sr.user_id=u.id WHERE u.id=? LIMIT 1"
    ).bind(ctx.user_id.to_string()).fetch_optional(&s.db).await.ok().flatten().flatten().unwrap_or_else(|| "Staff".into());
    let scope = req.scope.as_deref().unwrap_or("counter");
    let result = s.start_stock_take_scoped(&bid, &ctx.user_id.to_string(), &performer, scope, req.notes).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.stocktake_start", "stock_take", format!("Started {} draft stock take with {} items", result.take.scope, result.lines.len())).actor(ctx.user_id.to_string()).entity(&result.take.id, format!("{} stock take", result.take.scope))).await;
    Ok(ApiResponse::created(result))
}
pub async fn list_stock_takes(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<StockTake>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_stock_takes(&bid).await?))
}
pub async fn get_stock_take(State(s): State<InvState>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<StockTakeWithLines>>), ApiError> {
    Ok(ApiResponse::ok(s.get_stock_take(&id).await?))
}
pub async fn delete_stock_take(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and operational managers can delete draft stock takes")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let (take, line_count) = s.delete_stock_take(&id, &bid).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.stocktake_delete", "stock_take", format!("Deleted pending draft {} stock take from {} ({} lines)", take.scope, take.started_at, line_count)).actor(ctx.user_id.to_string()).entity(&id, "Draft stock take").meta(&serde_json::json!({ "scope": take.scope, "started_at": take.started_at, "performer_name": take.performer_name, "line_count": line_count }))).await;
    Ok(ApiResponse::ok(serde_json::json!({ "deleted": true, "id": id })))
}
pub async fn count_line(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(line_id): Path<String>, Json(req): Json<CountLineReq>) -> Result<(StatusCode, Json<ApiResponse<StockTakeLine>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and above can record stock take counts")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let line = s.update_count_line_checked(&bid, &line_id, req.counted_qty).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "stock.stocktake_count",
            "stock_take",
            format!("Counted {} = {} {} (expected {}, variance {:+})", line.item_name, req.counted_qty, line.unit_of_measure, line.expected_qty, line.variance.unwrap_or(0.0)),
        )
        .actor(ctx.user_id.to_string())
        .entity(&line.stock_take_id, &line.item_name)
        .meta(&serde_json::json!({ "line_id": line_id, "item_id": line.item_id, "expected": line.expected_qty, "counted": req.counted_qty, "variance": line.variance })),
    ).await;
    Ok(ApiResponse::ok(line))
}
pub async fn complete_stock_take(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<StockTakeWithLines>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can finalise a stock take")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let result = s.complete_stock_take(&id, &bid).await?;
    let extra = result.synced_kitchen_products.map(|n| format!(" ({} recipe-linked kitchen product(s) recalculated)", n)).unwrap_or_default();
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.stocktake_complete", "stock_take", format!("Completed {} stock take with {} lines{}", result.take.scope, result.lines.len(), extra)).actor(ctx.user_id.to_string()).entity(&id, format!("{} stock take", result.take.scope))).await;
    Ok(ApiResponse::ok(result))
}

// ── Suppliers ─────────────────────────────────────────────────────────────────
pub async fn list_suppliers(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<Supplier>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_suppliers(&bid).await?))
}
pub async fn create_supplier(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateSupplierReq>) -> Result<(StatusCode, Json<ApiResponse<Supplier>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Insufficient permission to create suppliers")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let sup = s.create_supplier(&bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.supplier_create", "supplier", format!("Added supplier {}", sup.name)).actor(ctx.user_id.to_string()).entity(&sup.id, sup.name.clone())).await;
    Ok(ApiResponse::created(sup))
}
pub async fn update_supplier(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateSupplierReq>) -> Result<(StatusCode, Json<ApiResponse<Supplier>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Insufficient permission to update suppliers")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let sup = s.update_supplier(&id, &bid, req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.supplier_update", "supplier", format!("Updated supplier {}", sup.name)).actor(ctx.user_id.to_string()).entity(&sup.id, sup.name.clone())).await;
    Ok(ApiResponse::ok(sup))
}

// ── Requisitions ──────────────────────────────────────────────────────────────
pub async fn create_requisition(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateRequisitionReq>) -> Result<(StatusCode, Json<ApiResponse<RequisitionWithLines>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Insufficient permission to create purchase orders")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let po = s.create_requisition(&bid, &ctx.user_id.to_string(), "Staff", req).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.po_create", "requisition", format!("Created purchase order {} ({} lines)", po.req.ref_number, po.lines.len())).actor(ctx.user_id.to_string()).entity(&po.req.id, po.req.ref_number.clone())).await;
    Ok(ApiResponse::created(po))
}
pub async fn list_requisitions(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<Requisition>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_requisitions(&bid).await?))
}
pub async fn get_requisition(State(s): State<InvState>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<RequisitionWithLines>>), ApiError> {
    Ok(ApiResponse::ok(s.get_requisition(&id).await?))
}
pub async fn submit_requisition(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<Requisition>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Insufficient permission to submit purchase orders")); }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let po = s.submit_requisition(&id).await?;
    smeazy_common::audit::audit(&s.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.po_submit", "requisition", format!("Submitted purchase order {}", po.ref_number)).actor(ctx.user_id.to_string()).entity(&po.id, po.ref_number.clone())).await;
    Ok(ApiResponse::ok(po))
}
pub async fn receive_line(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(line_id): Path<String>, Json(req): Json<ReceiveLineReq>) -> Result<(StatusCode, Json<ApiResponse<RequisitionLine>>), ApiError> {
    Ok(ApiResponse::ok(s.receive_line(&ctx, &line_id, req.received_qty, req.expiry_date.as_deref()).await?))
}

// ── Inventory batches ─────────────────────────────────────────────────────────
pub async fn list_batches(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<Vec<InventoryBatch>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_batches(&bid, &item_id).await?))
}
pub async fn create_batch(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>, Json(req): Json<CreateBatchReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryBatch>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and above can record batches")); }
    Ok(ApiResponse::created(s.create_batch_manual(&ctx, &item_id, req).await?))
}
pub async fn update_batch(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateBatchReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryBatch>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and above can edit batches")); }
    Ok(ApiResponse::ok(s.update_batch(&ctx, &id, req).await?))
}
pub async fn expiring_batches(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Query(params): Query<HashMap<String,String>>) -> Result<(StatusCode, Json<ApiResponse<Vec<InventoryBatch>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let days = params.get("days").and_then(|s| s.parse::<i64>().ok()).unwrap_or(14);
    Ok(ApiResponse::ok(s.expiring_batches(&bid, days).await?))
}

// ── Staged kitchen production ─────────────────────────────────────────────────
pub async fn process_batch(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<ProcessBatchReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and above can start batch processing")); }
    Ok(ApiResponse::ok(s.process_batch(&ctx, &id, req).await?))
}
pub async fn complete_processing(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<CompleteProcessingReq>) -> Result<(StatusCode, Json<ApiResponse<InventoryItem>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) { return Err(ApiError::forbidden("Only storekeepers and above can complete batch processing")); }
    Ok(ApiResponse::ok(s.complete_processing(&ctx, &id, req).await?))
}

// ── Recipes ──────────────────────────────────────────────────────────────────
pub async fn get_recipe(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(product_id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<ProductRecipe>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.get_recipe(&bid, &product_id).await?))
}
pub async fn set_recipe(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Path(product_id): Path<String>, Json(req): Json<SetRecipeReq>) -> Result<(StatusCode, Json<ApiResponse<ProductRecipe>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can edit recipes")); }
    Ok(ApiResponse::ok(s.set_recipe(&ctx, &product_id, req).await?))
}

// ── Bulk delete (soft) ────────────────────────────────────────────────────────
pub async fn bulk_delete_items(State(s): State<InvState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<BulkDeleteReq>) -> Result<(StatusCode, Json<ApiResponse<BulkDeleteResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) { return Err(ApiError::forbidden("Only admins and managers can delete inventory items")); }
    Ok(ApiResponse::ok(s.bulk_deactivate_items(&ctx, &req.ids).await?))
}
