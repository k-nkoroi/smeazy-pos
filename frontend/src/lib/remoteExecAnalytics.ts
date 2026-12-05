/**
 * Client-side Executive Insights analytics engine (v3.1.2).
 *
 * Computes the exact same ExecutiveInsightsReport and CSV brief as the Rust
 * backend (`crates/smeazy-analytics/src/service.rs::executive_insights`),
 * directly from the locally saved pull-only Supabase JSON snapshot.
 * Enables Android & remote devices to run full Executive Insights offline
 * without hosting any local server or SQLite database.
 */

import { parseServerTimestamp, getPosNow } from './clock'
import type { RemoteExecSnapshot } from './remoteExecStore'

export interface ExecutiveKpis {
  period_start: string
  period_end: string
  gross_sales: number
  net_sales: number
  estimated_cogs: number
  gross_profit: number
  gross_margin_pct: number
  total_orders: number
  average_order_value: number
  total_guests: number
  revenue_per_guest: number
  total_discounts: number
  discount_rate_pct: number
  total_refunds: number
  refund_count: number
  refund_rate_pct: number
  open_tabs_balance: number
  open_tabs_count: number
  prev_net_sales: number
  revenue_growth_pct: number | null
  prev_orders: number
  orders_growth_pct: number | null
  prev_aov: number
  aov_growth_pct: number | null
}

export interface ExecutiveDailyPoint {
  date: string
  gross_sales: number
  net_sales: number
  estimated_cogs: number
  gross_profit: number
  discounts: number
  refunds: number
  orders_count: number
}

export interface HourlyDemandPoint {
  hour: string
  sales: number
  orders_count: number
  avg_order_value: number
}

export interface WeekdayDemandPoint {
  day_index: number
  day_name: string
  sales: number
  orders_count: number
  avg_order_value: number
}

export interface CategoryProfitability {
  category_name: string
  items_sold: number
  net_sales: number
  estimated_cogs: number
  gross_profit: number
  margin_pct: number
  revenue_share_pct: number
  orders_count: number
}

export interface MenuEngineeringItem {
  name: string
  category_name: string
  items_sold: number
  net_sales: number
  estimated_cogs: number
  total_profit: number
  unit_margin: number
  margin_pct: number
  classification: 'star' | 'plowhorse' | 'puzzle' | 'dog'
}

export interface PaymentMixRow {
  method: string
  total_amount: number
  transactions_count: number
  share_pct: number
  avg_ticket: number
}

export interface ExecutiveStaffMetric {
  staff_name: string
  orders_count: number
  net_sales: number
  avg_order_value: number
  items_sold: number
  total_guests: number
  revenue_per_guest: number
  revenue_share_pct: number
  discounts_given: number
}

export interface RiskLeakageSummary {
  voided_orders_count: number
  voided_orders_value: number
  spoilage_events: number
  spoilage_value: number
  pending_refunds_count: number
  pending_refunds_value: number
  approved_refunds_count: number
  approved_refunds_value: number
  low_stock_count: number
  expiring_soon_batches_count: number
  avg_qr_response_seconds: number | null
}

export interface ExecutiveInsightsReport {
  kpis: ExecutiveKpis
  daily_trend: ExecutiveDailyPoint[]
  hourly_heatmap: HourlyDemandPoint[]
  weekday_pattern: WeekdayDemandPoint[]
  category_profitability: CategoryProfitability[]
  menu_engineering: MenuEngineeringItem[]
  payment_mix: PaymentMixRow[]
  staff_leaderboard: ExecutiveStaffMetric[]
  risk_radar: RiskLeakageSummary
  executive_takeaways: string[]
}

function r2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100
}

function num(val: unknown, fallback = 0): number {
  if (val == null || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

/** Extract YYYY-MM-DD date string matching SQLite DATE(ts) / SUBSTR(ts, 1, 10). */
function isoDateOf(raw: unknown): string {
  if (!raw) return ''
  const s = String(raw).trim()
  if (s.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10)
  }
  const d = parseServerTimestamp(s)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function inRange(dateStr: string, start: string, end: string): boolean {
  return dateStr.length === 10 && dateStr >= start && dateStr <= end
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays))
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

function diffDays(startIso: string, endIso: string): number {
  const [y1, m1, d1] = startIso.split('-').map(Number)
  const [y2, m2, d2] = endIso.split('-').map(Number)
  const t1 = Date.UTC(y1, (m1 || 1) - 1, d1 || 1)
  const t2 = Date.UTC(y2, (m2 || 1) - 1, d2 || 1)
  return Math.max(0, Math.round((t2 - t1) / 86_400_000))
}

function pctDelta(cur: number, prev: number): number | null {
  if (prev > 0.01) return r2(((cur - prev) / prev) * 100)
  return null
}

export function computeExecutiveInsightsFromSnapshot(
  snapshot: RemoteExecSnapshot,
  businessId: string,
  startDate: string,
  endDate: string,
): ExecutiveInsightsReport {
  const tables = snapshot.tables
  const allOrders = (tables.pos_orders ?? []).filter((o: any) => o.business_id === businessId)
  const allOrderItems = tables.pos_order_items ?? []
  const allInvItems = (tables.inventory_items ?? []).filter((i: any) => i.business_id === businessId)
  const allCategories = (tables.product_categories ?? []).filter((c: any) => c.business_id === businessId)
  const allPayments = tables.payment_records ?? []
  const allRefunds = (tables.refund_requests ?? []).filter((r: any) => r.business_id === businessId)
  const allMovements = tables.inventory_movements ?? []
  const allBatches = (tables.inventory_batches ?? []).filter((b: any) => b.business_id === businessId)
  const allServiceReqs = tables.table_service_requests ?? []

  // Lookup maps
  const invById = new Map<string, any>()
  for (const item of allInvItems) invById.set(item.id, item)

  const catNameById = new Map<string, string>()
  for (const cat of allCategories) catNameById.set(cat.id, cat.name || 'Uncategorized')

  const orderById = new Map<string, any>()
  for (const o of allOrders) orderById.set(o.id, o)

  const itemsByOrderId = new Map<string, any[]>()
  for (const oi of allOrderItems) {
    if (!orderById.has(oi.order_id)) continue
    let list = itemsByOrderId.get(oi.order_id)
    if (!list) {
      list = []
      itemsByOrderId.set(oi.order_id, list)
    }
    list.push(oi)
  }

  // Previous comparison window of equal duration
  const spanDays = diffDays(startDate, endDate)
  const prevEnd = shiftIsoDate(startDate, -1)
  const prevStart = shiftIsoDate(startDate, -(spanDays + 1))

  // 1. Filter completed orders in current & previous windows
  const completedStatuses = new Set(['paid', 'refunded'])
  const currentOrders: any[] = []
  const prevOrdersList: any[] = []
  let openTabsBalance = 0
  let openTabsCount = 0
  let voidedCount = 0
  let voidedValue = 0

  for (const o of allOrders) {
    const status = String(o.status ?? '')
    const bal = num(o.balance_due)
    if (status === 'tab' && bal > 0.01) {
      openTabsBalance += bal
      openTabsCount += 1
    }
    const openedDate = isoDateOf(o.opened_at)
    if (completedStatuses.has(status)) {
      if (inRange(openedDate, startDate, endDate)) {
        currentOrders.push(o)
      } else if (inRange(openedDate, prevStart, prevEnd)) {
        prevOrdersList.push(o)
      }
    } else if (status === 'voided' && inRange(openedDate, startDate, endDate)) {
      voidedCount += 1
      voidedValue += num(o.total_amount)
    }
  }

  let grossSales = 0
  let netSales = 0
  let totalDiscounts = 0
  let totalRefunds = 0
  let totalGuests = 0
  let estimatedCogs = 0

  // Aggregators populated in one pass over currentOrders
  const dailyMap = new Map<string, {
    gross: number; net: number; cogs: number; disc: number; refu: number; count: number
  }>()
  const hourlyMap = new Map<string, { sales: number; count: number }>()
  const dowMap = new Map<number, { sales: number; count: number }>()
  const catMap = new Map<string, {
    sold: number; sales: number; cogs: number; orderIds: Set<string>
  }>()
  const prodMap = new Map<string, {
    name: string; categoryName: string; sold: number; sales: number; cogs: number
  }>()
  const staffMap = new Map<string, {
    orders: number; sales: number; itemsSold: number; guests: number; discounts: number
  }>()

  for (const o of currentOrders) {
    const totalAmt = num(o.total_amount)
    const discount = num(o.discount)
    const refunded = num(o.refunded_amount)
    const guests = Math.round(num(o.guest_count))
    const orderNet = totalAmt - refunded
    const orderGross = totalAmt + discount

    grossSales += orderGross
    netSales += orderNet
    totalDiscounts += discount
    totalRefunds += refunded
    totalGuests += guests

    const dayKey = isoDateOf(o.opened_at)
    const daily = dailyMap.get(dayKey) ?? { gross: 0, net: 0, cogs: 0, disc: 0, refu: 0, count: 0 }
    daily.gross += orderGross
    daily.net += orderNet
    daily.disc += discount
    daily.refu += refunded
    daily.count += 1
    dailyMap.set(dayKey, daily)

    // Hourly & Day-of-week in local time (matches SQLite 'localtime')
    const localDt = parseServerTimestamp(o.opened_at)
    const hrKey = `${String(localDt.getHours()).padStart(2, '0')}:00`
    const hr = hourlyMap.get(hrKey) ?? { sales: 0, count: 0 }
    hr.sales += orderNet
    hr.count += 1
    hourlyMap.set(hrKey, hr)

    const dow = localDt.getDay() // 0=Sun..6=Sat
    const dw = dowMap.get(dow) ?? { sales: 0, count: 0 }
    dw.sales += orderNet
    dw.count += 1
    dowMap.set(dow, dw)

    const staffName = (o.waitstaff_name && String(o.waitstaff_name).trim()) || 'Unassigned'
    const st = staffMap.get(staffName) ?? { orders: 0, sales: 0, itemsSold: 0, guests: 0, discounts: 0 }
    st.orders += 1
    st.sales += orderNet
    st.guests += guests
    st.discounts += discount
    staffMap.set(staffName, st)

    // Line items for this order
    const items = itemsByOrderId.get(o.id) ?? []
    for (const oi of items) {
      const qty = Math.round(num(oi.quantity))
      const unitPrice = num(oi.unit_price)
      const lineDisc = num(oi.discount)
      const lineSales = qty * unitPrice - lineDisc
      const inv = oi.item_id ? invById.get(oi.item_id) : undefined
      const unitCost = num(inv?.cost_price, 0)
      const lineCogs = qty * unitCost
      const catName = (inv?.category_id && catNameById.get(inv.category_id)) || 'Uncategorized'
      const itemName = String(oi.name ?? 'Unknown Item')

      estimatedCogs += lineCogs
      daily.cogs += lineCogs
      st.itemsSold += qty

      const catEntry = catMap.get(catName) ?? { sold: 0, sales: 0, cogs: 0, orderIds: new Set<string>() }
      catEntry.sold += qty
      catEntry.sales += lineSales
      catEntry.cogs += lineCogs
      catEntry.orderIds.add(o.id)
      catMap.set(catName, catEntry)

      const prodEntry = prodMap.get(itemName) ?? { name: itemName, categoryName: catName, sold: 0, sales: 0, cogs: 0 }
      prodEntry.sold += qty
      prodEntry.sales += lineSales
      prodEntry.cogs += lineCogs
      prodMap.set(itemName, prodEntry)
    }
  }

  let prevNetSales = 0
  for (const o of prevOrdersList) {
    prevNetSales += num(o.total_amount) - num(o.refunded_amount)
  }
  const prevOrders = prevOrdersList.length
  const totalOrders = currentOrders.length

  // Refund counts & values
  let pendingRefundsCount = 0
  let pendingRefundsValue = 0
  let approvedRefundsCount = 0
  let approvedRefundsValue = 0
  for (const ref of allRefunds) {
    const status = String(ref.status ?? '')
    const amt = num(ref.amount)
    if (status === 'pending') {
      pendingRefundsCount += 1
      pendingRefundsValue += amt
    } else if (status === 'approved') {
      const d = isoDateOf(ref.reviewed_at || ref.requested_at)
      if (inRange(d, startDate, endDate)) {
        approvedRefundsCount += 1
        approvedRefundsValue += amt
      }
    }
  }

  const grossProfit = r2(netSales - estimatedCogs)
  const grossMarginPct = netSales > 0.01 ? r2((grossProfit / netSales) * 100) : 0
  const aov = totalOrders > 0 ? r2(netSales / totalOrders) : 0
  const prevAov = prevOrders > 0 ? r2(prevNetSales / prevOrders) : 0
  const revenuePerGuest = totalGuests > 0 ? r2(netSales / totalGuests) : 0
  const discountRatePct = grossSales > 0.01 ? r2((totalDiscounts / grossSales) * 100) : 0
  const refundRatePct = grossSales > 0.01 ? r2((totalRefunds / grossSales) * 100) : 0

  const kpis: ExecutiveKpis = {
    period_start: startDate,
    period_end: endDate,
    gross_sales: r2(grossSales),
    net_sales: r2(netSales),
    estimated_cogs: r2(estimatedCogs),
    gross_profit: grossProfit,
    gross_margin_pct: grossMarginPct,
    total_orders: totalOrders,
    average_order_value: aov,
    total_guests: totalGuests,
    revenue_per_guest: revenuePerGuest,
    total_discounts: r2(totalDiscounts),
    discount_rate_pct: discountRatePct,
    total_refunds: r2(totalRefunds),
    refund_count: approvedRefundsCount,
    refund_rate_pct: refundRatePct,
    open_tabs_balance: r2(openTabsBalance),
    open_tabs_count: openTabsCount,
    prev_net_sales: r2(prevNetSales),
    revenue_growth_pct: pctDelta(netSales, prevNetSales),
    prev_orders: prevOrders,
    orders_growth_pct: pctDelta(totalOrders, prevOrders),
    prev_aov: prevAov,
    aov_growth_pct: pctDelta(aov, prevAov),
  }

  // 2. Daily trend
  const daily_trend: ExecutiveDailyPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => ({
      date,
      gross_sales: r2(d.gross),
      net_sales: r2(d.net),
      estimated_cogs: r2(d.cogs),
      gross_profit: r2(d.net - d.cogs),
      discounts: r2(d.disc),
      refunds: r2(d.refu),
      orders_count: d.count,
    }))

  // 3. Hourly heatmap
  const hourly_heatmap: HourlyDemandPoint[] = Array.from(hourlyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, h]) => ({
      hour,
      sales: r2(h.sales),
      orders_count: h.count,
      avg_order_value: h.count > 0 ? r2(h.sales / h.count) : 0,
    }))

  // 4. Day-of-week pattern (Mon..Sun)
  const dayOrder: Array<[number, string]> = [
    [1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun'],
  ]
  const weekday_pattern: WeekdayDemandPoint[] = dayOrder.map(([idx, dayName]) => {
    const dw = dowMap.get(idx) ?? { sales: 0, count: 0 }
    return {
      day_index: idx,
      day_name: dayName,
      sales: r2(dw.sales),
      orders_count: dw.count,
      avg_order_value: dw.count > 0 ? r2(dw.sales / dw.count) : 0,
    }
  })

  // 5. Category profitability
  const catEntries = Array.from(catMap.entries()).sort((a, b) => b[1].sales - a[1].sales)
  const catTotalRev = catEntries.reduce((acc, [, v]) => acc + v.sales, 0)
  const category_profitability: CategoryProfitability[] = catEntries.map(([name, c]) => {
    const gp = r2(c.sales - c.cogs)
    return {
      category_name: name,
      items_sold: c.sold,
      net_sales: r2(c.sales),
      estimated_cogs: r2(c.cogs),
      gross_profit: gp,
      margin_pct: c.sales > 0.01 ? r2((gp / c.sales) * 100) : 0,
      revenue_share_pct: catTotalRev > 0.01 ? r2((c.sales / catTotalRev) * 100) : 0,
      orders_count: c.orderIds.size,
    }
  })

  // 6. Menu Engineering BCG Matrix (top 60 by net sales)
  const topProds = Array.from(prodMap.values())
    .sort((a, b) => b.sales - a.sales)
    .slice(0, 60)
  const avgQty = topProds.length > 0
    ? topProds.reduce((acc, p) => acc + p.sold, 0) / topProds.length
    : 0
  const avgUnitMargin = topProds.length > 0
    ? topProds.reduce((acc, p) => acc + (p.sold > 0 ? (p.sales - p.cogs) / p.sold : 0), 0) / topProds.length
    : 0

  const menu_engineering: MenuEngineeringItem[] = topProds.map(p => {
    const profit = r2(p.sales - p.cogs)
    const unitMargin = p.sold > 0 ? r2(profit / p.sold) : 0
    const marginPct = p.sales > 0.01 ? r2((profit / p.sales) * 100) : 0
    const highPop = p.sold >= avgQty
    const highProf = unitMargin >= avgUnitMargin
    const classification: MenuEngineeringItem['classification'] =
      highPop && highProf ? 'star'
      : highPop && !highProf ? 'plowhorse'
      : !highPop && highProf ? 'puzzle'
      : 'dog'
    return {
      name: p.name,
      category_name: p.categoryName,
      items_sold: p.sold,
      net_sales: r2(p.sales),
      estimated_cogs: r2(p.cogs),
      total_profit: profit,
      unit_margin: unitMargin,
      margin_pct: marginPct,
      classification,
    }
  })

  // 7. Payment mix (positive payments in period)
  const payMap = new Map<string, { total: number; count: number }>()
  for (const pr of allPayments) {
    if (!orderById.has(pr.order_id)) continue
    const amt = num(pr.amount)
    if (amt <= 0) continue
    const d = isoDateOf(pr.confirmed_at)
    if (!inRange(d, startDate, endDate)) continue
    const method = String(pr.method ?? 'other').toLowerCase()
    const entry = payMap.get(method) ?? { total: 0, count: 0 }
    entry.total += amt
    entry.count += 1
    payMap.set(method, entry)
  }
  const payEntries = Array.from(payMap.entries()).sort((a, b) => b[1].total - a[1].total)
  const totalPay = payEntries.reduce((acc, [, v]) => acc + v.total, 0)
  const payment_mix: PaymentMixRow[] = payEntries.map(([method, p]) => ({
    method,
    total_amount: r2(p.total),
    transactions_count: p.count,
    share_pct: totalPay > 0.01 ? r2((p.total / totalPay) * 100) : 0,
    avg_ticket: p.count > 0 ? r2(p.total / p.count) : 0,
  }))

  // 8. Staff leaderboard
  const staffEntries = Array.from(staffMap.entries()).sort((a, b) => b[1].sales - a[1].sales)
  const staffTotalRev = staffEntries.reduce((acc, [, v]) => acc + v.sales, 0)
  const staff_leaderboard: ExecutiveStaffMetric[] = staffEntries.map(([name, s]) => ({
    staff_name: name,
    orders_count: s.orders,
    net_sales: r2(s.sales),
    avg_order_value: s.orders > 0 ? r2(s.sales / s.orders) : 0,
    items_sold: s.itemsSold,
    total_guests: s.guests,
    revenue_per_guest: s.guests > 0 ? r2(s.sales / s.guests) : 0,
    revenue_share_pct: staffTotalRev > 0.01 ? r2((s.sales / staffTotalRev) * 100) : 0,
    discounts_given: r2(s.discounts),
  }))

  // 9. Risk & Leakage Radar
  let spoilageEvents = 0
  let spoilageValue = 0
  for (const m of allMovements) {
    if (m.movement_type !== 'spoil') continue
    const inv = invById.get(m.item_id)
    if (!inv) continue
    if (!inRange(isoDateOf(m.moved_at), startDate, endDate)) continue
    spoilageEvents += 1
    const unitVal = inv.cost_price != null ? num(inv.cost_price) : num(inv.sale_price)
    spoilageValue += Math.abs(num(m.delta_qty)) * unitVal
  }

  let lowStockCount = 0
  for (const inv of allInvItems) {
    if (num(inv.is_active, 1) !== 0 && num(inv.track_inventory, 1) !== 0 && num(inv.quantity_on_hand) <= num(inv.reorder_level)) {
      lowStockCount += 1
    }
  }

  const nowD = getPosNow()
  nowD.setDate(nowD.getDate() + 14)
  const cutoffIso = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`
  let expiringSoonCount = 0
  for (const b of allBatches) {
    if (num(b.quantity) > 0 && b.expiry_date && String(b.expiry_date) <= cutoffIso) {
      expiringSoonCount += 1
    }
  }

  let qrSum = 0
  let qrCount = 0
  for (const sr of allServiceReqs) {
    if (!inRange(isoDateOf(sr.created_at), startDate, endDate)) continue
    if (sr.response_time_seconds != null) {
      qrSum += num(sr.response_time_seconds)
      qrCount += 1
    }
  }
  const avgQrResponse = qrCount > 0 ? r2(qrSum / qrCount) : null

  const risk_radar: RiskLeakageSummary = {
    voided_orders_count: voidedCount,
    voided_orders_value: r2(voidedValue),
    spoilage_events: spoilageEvents,
    spoilage_value: r2(spoilageValue),
    pending_refunds_count: pendingRefundsCount,
    pending_refunds_value: r2(pendingRefundsValue),
    approved_refunds_count: approvedRefundsCount,
    approved_refunds_value: r2(approvedRefundsValue),
    low_stock_count: lowStockCount,
    expiring_soon_batches_count: expiringSoonCount,
    avg_qr_response_seconds: avgQrResponse,
  }

  // 10. Auto-generated Executive Takeaways (exact parity with Rust backend)
  const executive_takeaways: string[] = []
  if (kpis.revenue_growth_pct != null) {
    const dir = kpis.revenue_growth_pct >= 0 ? 'up' : 'down'
    executive_takeaways.push(
      `Net sales are ${dir} ${Math.abs(kpis.revenue_growth_pct).toFixed(1)}% vs the prior period (KES ${Math.round(kpis.net_sales)} vs KES ${Math.round(kpis.prev_net_sales)}).`
    )
  }
  if (hourly_heatmap.length > 0) {
    const peakHr = hourly_heatmap.reduce((best, cur) => (cur.sales > best.sales ? cur : best), hourly_heatmap[0])
    executive_takeaways.push(
      `Peak trading hour is ${peakHr.hour} with KES ${Math.round(peakHr.sales)} across ${peakHr.orders_count} orders.`
    )
  }
  const activeDays = weekday_pattern.filter(d => d.orders_count > 0)
  if (activeDays.length > 0) {
    const peakDay = activeDays.reduce((best, cur) => (cur.sales > best.sales ? cur : best), activeDays[0])
    executive_takeaways.push(
      `Strongest trading day is ${peakDay.day_name} (KES ${Math.round(peakDay.sales)}, avg ticket KES ${Math.round(peakDay.avg_order_value)}).`
    )
  }
  const topStar = menu_engineering.find(m => m.classification === 'star')
  if (topStar) {
    executive_takeaways.push(
      `Top Star menu item: ${topStar.name} (${topStar.items_sold} sold, ${topStar.margin_pct.toFixed(1)}% margin, KES ${Math.round(topStar.total_profit)} profit).`
    )
  }
  if (staff_leaderboard.length > 0) {
    const topStaff = staff_leaderboard[0]
    executive_takeaways.push(
      `Top performing staff: ${topStaff.staff_name} generating ${topStaff.revenue_share_pct.toFixed(1)}% of revenue (KES ${Math.round(topStaff.net_sales)}, avg ticket KES ${Math.round(topStaff.avg_order_value)}).`
    )
  }
  if (pendingRefundsCount > 0) {
    executive_takeaways.push(
      `Watch: ${pendingRefundsCount} pending refund/reversal request(s) totaling KES ${Math.round(pendingRefundsValue)} awaiting Admin review.`
    )
  }
  if (openTabsBalance > 0.01) {
    executive_takeaways.push(
      `Receivables exposure: KES ${Math.round(openTabsBalance)} outstanding across ${openTabsCount} open customer tab(s).`
    )
  }
  if (executive_takeaways.length === 0) {
    executive_takeaways.push('Record sales and transactions in this period to unlock automated executive insights.')
  }

  return {
    kpis,
    daily_trend,
    hourly_heatmap,
    weekday_pattern,
    category_profitability,
    menu_engineering,
    payment_mix,
    staff_leaderboard,
    risk_radar,
    executive_takeaways,
  }
}

function csvCell(v: string | number): string {
  const s = String(v ?? '')
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** Generate the Executive Brief CSV client-side (identical schema to backend export_executive_csv). */
export function exportExecutiveBriefCsv(rep: ExecutiveInsightsReport): string {
  const rows: Array<Array<string | number>> = [
    ['SECTION', 'METRIC', 'VALUE', 'DETAIL'],
    ['KPI', 'Period', `${rep.kpis.period_start} to ${rep.kpis.period_end}`, ''],
    ['KPI', 'Gross Sales (KES)', rep.kpis.gross_sales, ''],
    ['KPI', 'Net Sales (KES)', rep.kpis.net_sales, rep.kpis.revenue_growth_pct != null ? `${rep.kpis.revenue_growth_pct.toFixed(1)}% vs prev` : ''],
    ['KPI', 'Estimated COGS (KES)', rep.kpis.estimated_cogs, ''],
    ['KPI', 'Gross Profit (KES)', rep.kpis.gross_profit, `${rep.kpis.gross_margin_pct.toFixed(1)}% margin`],
    ['KPI', 'Total Orders', rep.kpis.total_orders, `AOV KES ${rep.kpis.average_order_value.toFixed(2)}`],
    ['KPI', 'Discounts (KES)', rep.kpis.total_discounts, `${rep.kpis.discount_rate_pct.toFixed(1)}% of gross`],
    ['KPI', 'Approved Refunds (KES)', rep.kpis.total_refunds, `${rep.kpis.refund_count} refunds`],
    ['KPI', 'Open Tabs Exposure (KES)', rep.kpis.open_tabs_balance, `${rep.kpis.open_tabs_count} tabs`],
  ]
  for (const c of rep.category_profitability) {
    rows.push(['CATEGORY', c.category_name, c.net_sales, `Profit KES ${c.gross_profit.toFixed(2)} (${c.margin_pct.toFixed(1)}% margin), ${c.items_sold} sold`])
  }
  for (const s of rep.staff_leaderboard) {
    rows.push(['STAFF', s.staff_name, s.net_sales, `${s.orders_count} orders, AOV KES ${s.avg_order_value.toFixed(2)}, ${s.revenue_share_pct.toFixed(1)}% share`])
  }
  for (const p of rep.payment_mix) {
    rows.push(['PAYMENT', p.method.toUpperCase(), p.total_amount, `${p.transactions_count} txns (${p.share_pct.toFixed(1)}% share)`])
  }
  for (const m of rep.menu_engineering) {
    rows.push(['MENU_MATRIX', m.name, m.classification.toUpperCase(), `Sold ${m.items_sold}, Rev KES ${m.net_sales.toFixed(2)}, Profit KES ${m.total_profit.toFixed(2)} (${m.margin_pct.toFixed(1)}%)`])
  }
  return rows.map(r => r.map(csvCell).join(',')).join('\n')
}
