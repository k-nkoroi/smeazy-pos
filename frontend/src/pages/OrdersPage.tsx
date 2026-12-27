import { useEffect, useState } from 'react'
import { Layout } from '../components/shared/Layout'
import { Spinner } from '../components/shared/Spinner'
import { ReceiptModal, type ReceiptModalData } from '../components/shared/ReceiptModal'
import { authApi, ordersApi, tablesApi, refundsApi } from '../lib/api'
import { useAuthStore } from '../hooks/useAuth'
import { can } from '../lib/permissions'
import { formatPosDateTime } from '../lib/clock'
import toast from 'react-hot-toast'
import {
  Search, Printer, X, ChevronLeft, ChevronRight, FileText, Clock, CreditCard, User, Receipt, RotateCcw,
} from 'lucide-react'
import clsx from 'clsx'

interface OrderSummaryRow {
  id: string
  order_number: string
  opened_at: string
  closed_at?: string | null
  table_id?: string | null
  table_name?: string | null
  customer_id?: string | null
  customer_name?: string | null
  customer_phone?: string | null
  cashier_id: string
  cashier_name?: string | null
  waitstaff_id?: string | null
  waitstaff_name?: string | null
  status: string
  payment_status: string
  total_amount: number
  discount: number
  amount_paid: number
  balance_due: number
}

interface OrderFullDetail {
  id: string
  order_number: string
  opened_at: string
  closed_at?: string | null
  table_id?: string | null
  table_name?: string | null
  guest_count: number
  cashier_id: string
  cashier_name?: string | null
  waitstaff_id?: string | null
  waitstaff_name?: string | null
  customer_id?: string | null
  customer_name?: string | null
  customer_phone?: string | null
  status: string
  total_amount: number
  discount: number
  balance_due: number
  notes?: string | null
  net_amount: number
  vat_amount: number
  discount_type?: string | null
  authorized_by?: string | null
  authorized_by_name?: string | null
  amount_paid: number
  effective_balance: number
  items: {
    id: string
    name: string
    sku?: string | null
    quantity: number
    unit_price: number
    discount: number
    status: string
    notes?: string | null
  }[]
  payments: {
    id: string
    order_id: string
    method: string
    amount: number
    reference?: string | null
    confirmed_by?: string | null
    confirmed_by_name?: string | null
    confirmed_at: string
  }[]
  status_history: {
    timestamp: string
    event: string
    actor?: string | null
    details?: string | null
  }[]
}

const STATUS_BADGE: Record<string, string> = {
  paid: 'bg-emerald-100 text-emerald-700',
  refunded: 'bg-rose-100 text-rose-700',
  tab: 'bg-amber-100 text-amber-800',
  partially_paid: 'bg-amber-100 text-amber-800',
  open: 'bg-blue-100 text-blue-700',
  voided: 'bg-red-100 text-red-700',
  cancelled: 'bg-slate-200 text-slate-600',
}

const PAY_STATUS_BADGE: Record<string, string> = {
  paid: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  partial: 'bg-amber-50 text-amber-700 border-amber-200',
  unpaid: 'bg-slate-100 text-slate-600 border-slate-200',
  voided: 'bg-red-50 text-red-600 border-red-200',
  cancelled: 'bg-slate-100 text-slate-500 border-slate-200',
}

export default function OrdersPage() {
  const roles = useAuthStore(s => s.user?.roles)
  const canRequestRefund = can(roles, 'refund_request')
  const [rows, setRows] = useState<OrderSummaryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [limit] = useState(25)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)

  // Filters
  const [search, setSearch] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [paymentStatusFilter, setPaymentStatusFilter] = useState('all')
  const [tableFilter, setTableFilter] = useState('')
  const [staffFilter, setStaffFilter] = useState('')

  // Filter lookup options
  const [tables, setTables] = useState<any[]>([])
  const [staffList, setStaffList] = useState<any[]>([])

  // Order detail modal & receipt reprint state
  const [selectedOrder, setSelectedOrder] = useState<OrderFullDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [reprinting, setReprinting] = useState(false)
  const [receiptData, setReceiptData] = useState<ReceiptModalData | null>(null)
  const [showRefundModal, setShowRefundModal] = useState(false)
  const [refundType, setRefundType] = useState<'refund' | 'partial_refund' | 'reversal' | 'void_paid' | 'adjustment'>('refund')
  const [refundMethod, setRefundMethod] = useState<'cash' | 'mpesa' | 'card' | 'tab_credit'>('cash')
  const [refundAmount, setRefundAmount] = useState('')
  const [refundReason, setRefundReason] = useState('')
  const [refundRestock, setRefundRestock] = useState(false)
  const [submittingRefund, setSubmittingRefund] = useState(false)

  useEffect(() => {
    tablesApi.list().then(r => setTables(r.data.data ?? [])).catch(() => {})
    authApi.listStaffPos().then(r => setStaffList(r.data.data ?? [])).catch(() => {})
  }, [])

  async function loadOrders(targetPage = page) {
    setLoading(true)
    try {
      const res = await ordersApi.list({
        page: targetPage,
        limit,
        search: search.trim() || undefined,
        start_date: startDate || undefined,
        end_date: endDate || undefined,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        payment_status: paymentStatusFilter !== 'all' ? paymentStatusFilter : undefined,
        table: tableFilter || undefined,
        staff: staffFilter || undefined,
      })
      const payload = res.data.data
      setRows(payload?.items ?? [])
      setTotal(payload?.total ?? 0)
      setTotalPages(payload?.total_pages ?? 1)
      setPage(payload?.page ?? targetPage)
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to load orders')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const t = setTimeout(() => {
      loadOrders(1)
    }, 200)
    return () => clearTimeout(t)
  }, [search, startDate, endDate, statusFilter, paymentStatusFilter, tableFilter, staffFilter])

  async function openOrderDetail(orderId: string) {
    setDetailLoading(true)
    try {
      const res = await ordersApi.get(orderId)
      setSelectedOrder(res.data.data)
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to load order details')
    } finally {
      setDetailLoading(false)
    }
  }

  async function handleReprintReceipt() {
    if (!selectedOrder) return
    setReprinting(true)
    try {
      const res = await ordersApi.reprint(selectedOrder.id)
      const updated: OrderFullDetail = res.data.data
      setSelectedOrder(updated)
      setReceiptData({
        order_id: updated.id,
        order_number: updated.order_number,
        opened_at: updated.opened_at,
        closed_at: updated.closed_at,
        table_name: updated.table_name,
        waitstaff_name: updated.waitstaff_name,
        cashier_name: updated.cashier_name,
        customer_name: updated.customer_name,
        customer_phone: updated.customer_phone,
        status: updated.status,
        total_amount: updated.total_amount,
        discount: updated.discount,
        discount_type: updated.discount_type,
        net_amount: updated.net_amount,
        vat_amount: updated.vat_amount,
        amount_paid: updated.amount_paid,
        effective_balance: updated.effective_balance,
        items: updated.items,
        payments: updated.payments,
        isCopy: true,
        bannerText: 'COPY / DUPLICATE RECEIPT',
      })
      toast.success('Reprint logged in audit trail')
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to reprint receipt')
    } finally {
      setReprinting(false)
    }
  }

  function openRefundForOrder() {
    if (!selectedOrder) return
    setRefundType('refund')
    setRefundMethod((selectedOrder.payments?.[0]?.method as any) || 'cash')
    setRefundAmount(String(selectedOrder.amount_paid > 0 ? selectedOrder.amount_paid : selectedOrder.total_amount))
    setRefundReason('')
    setRefundRestock(false)
    setShowRefundModal(true)
  }

  async function submitRefundRequest(e: React.FormEvent) {
    e.preventDefault()
    if (!selectedOrder) return
    const amt = parseFloat(refundAmount)
    if (!Number.isFinite(amt) || amt <= 0) return toast.error('Enter a valid amount')
    if (refundReason.trim().length < 3) return toast.error('Please enter a reason')
    setSubmittingRefund(true)
    try {
      await refundsApi.create({
        order_id: selectedOrder.id,
        request_type: refundType,
        amount: amt,
        refund_method: refundMethod,
        reason: refundReason.trim(),
        restock_items: refundRestock,
      })
      toast.success('Refund / reversal request submitted for Admin authorization')
      setShowRefundModal(false)
      openOrderDetail(selectedOrder.id)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to submit refund request')
    } finally {
      setSubmittingRefund(false)
    }
  }

  function clearFilters() {
    setSearch('')
    setStartDate('')
    setEndDate('')
    setStatusFilter('all')
    setPaymentStatusFilter('all')
    setTableFilter('')
    setStaffFilter('')
  }

  return (
    <Layout>
      <div className="print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <FileText className="w-6 h-6 text-brand-600" />
              Orders
            </h1>
            <p className="text-slate-500 text-sm">
              Complete history of all orders (paid, partial, tabs, open, voided, cancelled) — newest first.
            </p>
          </div>
          <div className="card px-4 py-2.5 flex items-center gap-3">
            <span className="text-xs uppercase tracking-wide text-slate-400">Matching Orders</span>
            <span className="text-lg font-bold text-slate-900">{total.toLocaleString()}</span>
          </div>
        </div>

        {/* Filters bar */}
        <div className="card p-4 mb-4 space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="relative md:col-span-2">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search by order # (e.g. #A1B2C3), customer, or table..."
                className="input pl-10"
              />
            </div>
            <div>
              <input
                type="date"
                value={startDate}
                onChange={e => setStartDate(e.target.value)}
                className="input"
                title="From date"
              />
            </div>
            <div>
              <input
                type="date"
                value={endDate}
                onChange={e => setEndDate(e.target.value)}
                className="input"
                title="To date"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-3 items-center">
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="input">
              <option value="all">All Order Statuses</option>
              <option value="paid">Paid</option>
              <option value="refunded">Refunded</option>
              <option value="partially_paid">Partially Paid</option>
              <option value="tab">Customer Tab</option>
              <option value="open">Open</option>
              <option value="voided">Voided</option>
              <option value="cancelled">Cancelled</option>
            </select>

            <select value={paymentStatusFilter} onChange={e => setPaymentStatusFilter(e.target.value)} className="input">
              <option value="all">All Payment Statuses</option>
              <option value="paid">Paid in Full</option>
              <option value="partial">Partial Payment</option>
              <option value="unpaid">Unpaid</option>
              <option value="voided">Voided</option>
            </select>

            <select value={tableFilter} onChange={e => setTableFilter(e.target.value)} className="input">
              <option value="">All Tables</option>
              {tables.map((t: any) => (
                <option key={t.id} value={t.name ?? t.table_number}>
                  {t.name ?? `Table ${t.table_number}`}
                </option>
              ))}
            </select>

            <select value={staffFilter} onChange={e => setStaffFilter(e.target.value)} className="input">
              <option value="">All Cashiers / Waitstaff</option>
              {staffList.map((s: any) => (
                <option key={s.id} value={s.id}>
                  {s.display_name ?? s.username}
                </option>
              ))}
            </select>

            <button onClick={clearFilters} className="btn-secondary text-xs py-2.5">
              Reset Filters
            </button>
          </div>
        </div>

        {/* Orders table */}
        <div className="card overflow-hidden">
          {loading ? (
            <div className="p-12 flex justify-center">
              <Spinner />
            </div>
          ) : rows.length === 0 ? (
            <div className="p-12 text-center text-slate-400">
              No orders match the current filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-semibold text-slate-500 uppercase tracking-wider">
                  <tr>
                    <th className="px-4 py-3">Order #</th>
                    <th className="px-4 py-3">Date / Time</th>
                    <th className="px-4 py-3">Table / Customer</th>
                    <th className="px-4 py-3">Cashier / Waiter</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Total</th>
                    <th className="px-4 py-3 text-right">Amount Paid</th>
                    <th className="px-4 py-3 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map(r => (
                    <tr
                      key={r.id}
                      onClick={() => openOrderDetail(r.id)}
                      className="hover:bg-slate-50 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-3 font-mono font-bold text-slate-900">
                        {r.order_number}
                      </td>
                      <td className="px-4 py-3 text-slate-600 whitespace-nowrap">
                        {formatPosDateTime(r.opened_at)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">
                          {r.customer_name || r.table_name || 'Takeaway'}
                        </div>
                        {r.customer_name && r.table_name && (
                          <div className="text-xs text-slate-400">{r.table_name}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-600 text-xs">
                        <div>Cashier: {r.cashier_name ?? r.cashier_id.slice(0, 8)}</div>
                        {r.waitstaff_name && <div className="text-slate-400">Served: {r.waitstaff_name}</div>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={clsx('px-2 py-0.5 rounded-full text-xs font-semibold uppercase', STATUS_BADGE[r.status] ?? 'bg-slate-100 text-slate-700')}>
                            {r.status}
                          </span>
                          <span className={clsx('px-2 py-0.5 rounded border text-[11px] font-medium capitalize', PAY_STATUS_BADGE[r.payment_status] ?? 'bg-slate-50 text-slate-600 border-slate-200')}>
                            {r.payment_status}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-slate-900 whitespace-nowrap">
                        KES {r.total_amount.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right text-emerald-700 font-medium whitespace-nowrap">
                        KES {r.amount_paid.toLocaleString()}
                      </td>
                      <td className={clsx('px-4 py-3 text-right font-bold whitespace-nowrap', r.balance_due > 0.01 ? 'text-amber-600' : 'text-slate-400')}>
                        KES {r.balance_due.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
              <span>
                Page <strong>{page}</strong> of <strong>{totalPages}</strong> · {total} total orders
              </span>
              <div className="flex items-center gap-2">
                <button
                  disabled={page <= 1 || loading}
                  onClick={() => loadOrders(page - 1)}
                  className="btn-secondary px-2.5 py-1.5 text-xs disabled:opacity-40"
                >
                  <ChevronLeft className="w-4 h-4" /> Prev
                </button>
                <button
                  disabled={page >= totalPages || loading}
                  onClick={() => loadOrders(page + 1)}
                  className="btn-secondary px-2.5 py-1.5 text-xs disabled:opacity-40"
                >
                  Next <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Loading overlay for order detail */}
        {detailLoading && (
          <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-40">
            <div className="bg-white rounded-xl p-6 shadow-xl">
              <Spinner />
            </div>
          </div>
        )}

        {/* Order Detail Modal */}
        {selectedOrder && !detailLoading && (
          <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-40 p-4">
            <div className="bg-white rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
                <div>
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-lg font-bold text-slate-900 font-mono">
                      Order {selectedOrder.order_number}
                    </h2>
                    <span className={clsx('px-2.5 py-0.5 rounded-full text-xs font-bold uppercase', STATUS_BADGE[selectedOrder.status] ?? 'bg-slate-200 text-slate-700')}>
                      {selectedOrder.status}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Opened {formatPosDateTime(selectedOrder.opened_at)}
                    {selectedOrder.closed_at ? ` · Closed ${formatPosDateTime(selectedOrder.closed_at)}` : ''}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canRequestRefund && !['open', 'voided', 'cancelled'].includes(selectedOrder.status) && selectedOrder.amount_paid > 0 && (
                    <button
                      onClick={openRefundForOrder}
                      className="btn-secondary text-rose-600 border-rose-200 hover:bg-rose-50 text-xs py-2"
                    >
                      <RotateCcw className="w-4 h-4" />
                      Request Refund
                    </button>
                  )}
                  <button
                    onClick={handleReprintReceipt}
                    disabled={reprinting}
                    className="btn-primary text-xs py-2"
                  >
                    <Printer className="w-4 h-4" />
                    {reprinting ? 'Preparing...' : 'Reprint Receipt (COPY)'}
                  </button>
                  <button
                    onClick={() => setSelectedOrder(null)}
                    className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              <div className="p-6 overflow-y-auto space-y-6">
                {/* Metadata cards */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <p className="text-slate-400 uppercase font-medium">Table / Service</p>
                    <p className="text-slate-900 font-semibold text-sm mt-0.5">
                      {selectedOrder.table_name ?? 'Takeaway'}
                    </p>
                    <p className="text-slate-500">Guests: {selectedOrder.guest_count}</p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <p className="text-slate-400 uppercase font-medium">Customer</p>
                    <p className="text-slate-900 font-semibold text-sm mt-0.5">
                      {selectedOrder.customer_name ?? 'Walk-in'}
                    </p>
                    {selectedOrder.customer_phone && (
                      <p className="text-slate-500">{selectedOrder.customer_phone}</p>
                    )}
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <p className="text-slate-400 uppercase font-medium">Cashier</p>
                    <p className="text-slate-900 font-semibold text-sm mt-0.5 flex items-center gap-1">
                      <User className="w-3.5 h-3.5 text-slate-400" />
                      {selectedOrder.cashier_name ?? selectedOrder.cashier_id.slice(0, 8)}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <p className="text-slate-400 uppercase font-medium">Waitstaff</p>
                    <p className="text-slate-900 font-semibold text-sm mt-0.5">
                      {selectedOrder.waitstaff_name ?? '—'}
                    </p>
                  </div>
                </div>

                {/* Line Items */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                    <Receipt className="w-4 h-4" /> Line Items ({selectedOrder.items.length})
                  </h3>
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50 text-xs text-slate-500 uppercase border-b border-slate-200">
                        <tr>
                          <th className="px-4 py-2.5 text-left">Item</th>
                          <th className="px-4 py-2.5 text-right">Qty</th>
                          <th className="px-4 py-2.5 text-right">Unit Price</th>
                          <th className="px-4 py-2.5 text-right">Discount</th>
                          <th className="px-4 py-2.5 text-right">Line Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedOrder.items.map(it => {
                          const lineGross = it.quantity * it.unit_price
                          const lineNet = lineGross - (it.discount || 0)
                          return (
                            <tr key={it.id}>
                              <td className="px-4 py-2.5">
                                <div className="font-medium text-slate-900">{it.name}</div>
                                {it.notes && <div className="text-xs text-slate-500">Note: {it.notes}</div>}
                              </td>
                              <td className="px-4 py-2.5 text-right font-medium">{it.quantity}</td>
                              <td className="px-4 py-2.5 text-right text-slate-600">
                                KES {it.unit_price.toLocaleString()}
                              </td>
                              <td className="px-4 py-2.5 text-right text-amber-600">
                                {it.discount > 0 ? `- KES ${it.discount.toLocaleString()}` : '—'}
                              </td>
                              <td className="px-4 py-2.5 text-right font-semibold text-slate-900">
                                KES {lineNet.toLocaleString()}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Totals, VAT breakdown & Discounts */}
                <div className="bg-slate-50 rounded-xl p-4 border border-slate-200 space-y-1.5 text-sm">
                  {selectedOrder.discount > 0 && (
                    <div className="flex justify-between text-amber-700">
                      <span>Order Discount</span>
                      <span>- KES {selectedOrder.discount.toLocaleString()}</span>
                    </div>
                  )}
                  {selectedOrder.discount_type && (
                    <div className="flex justify-between text-purple-700 font-medium">
                      <span>
                        Director Rate ({selectedOrder.discount_type.replace(/_/g, ' ')})
                        {selectedOrder.authorized_by_name ? ` · Auth by ${selectedOrder.authorized_by_name}` : ''}
                      </span>
                      <span>Applied</span>
                    </div>
                  )}
                  <div className="flex justify-between text-slate-600 text-xs">
                    <span>Net Amount (excl. VAT)</span>
                    <span>KES {selectedOrder.net_amount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-slate-600 text-xs">
                    <span>VAT (16% inclusive)</span>
                    <span>KES {selectedOrder.vat_amount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between font-bold text-slate-900 text-base pt-2 border-t border-slate-200">
                    <span>Total Amount</span>
                    <span>KES {selectedOrder.total_amount.toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between text-emerald-700 font-semibold">
                    <span>Amount Paid</span>
                    <span>KES {selectedOrder.amount_paid.toLocaleString()}</span>
                  </div>
                  <div className={clsx('flex justify-between font-bold', selectedOrder.effective_balance > 0.01 ? 'text-amber-600' : 'text-slate-500')}>
                    <span>Balance Due</span>
                    <span>KES {selectedOrder.effective_balance.toLocaleString()}</span>
                  </div>
                </div>

                {/* Payments */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                    <CreditCard className="w-4 h-4" /> Payments ({selectedOrder.payments.length})
                  </h3>
                  {selectedOrder.payments.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No payments recorded for this order.</p>
                  ) : (
                    <div className="border border-slate-200 rounded-xl divide-y divide-slate-100">
                      {selectedOrder.payments.map(p => (
                        <div key={p.id} className="px-4 py-2.5 flex items-center justify-between text-sm">
                          <div>
                            <span className="font-semibold uppercase text-slate-800">{p.method}</span>
                            {p.reference && <span className="ml-2 text-xs font-mono text-slate-500">Ref: {p.reference}</span>}
                            <div className="text-xs text-slate-400">
                              {formatPosDateTime(p.confirmed_at)}
                              {p.confirmed_by_name ? ` · Taken by ${p.confirmed_by_name}` : ''}
                            </div>
                          </div>
                          <span className={clsx('font-bold', p.amount < 0 ? 'text-rose-600' : 'text-emerald-700')}>
                            {p.amount < 0 ? `- KES ${Math.abs(p.amount).toLocaleString()}` : `KES ${p.amount.toLocaleString()}`}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Status History */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                    <Clock className="w-4 h-4" /> Status & Audit History
                  </h3>
                  <div className="border border-slate-200 rounded-xl divide-y divide-slate-100">
                    {selectedOrder.status_history.map((ev, idx) => (
                      <div key={idx} className="px-4 py-2.5 flex items-start justify-between gap-4 text-xs">
                        <div>
                          <span className="font-semibold text-slate-800">{ev.event}</span>
                          {ev.actor && <span className="text-slate-500"> · by {ev.actor}</span>}
                          {ev.details && <p className="text-slate-600 mt-0.5">{ev.details}</p>}
                        </div>
                        <span className="text-slate-400 whitespace-nowrap shrink-0">
                          {formatPosDateTime(ev.timestamp)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Printable COPY receipt modal */}
      {receiptData && (
        <ReceiptModal data={receiptData} onClose={() => setReceiptData(null)} />
      )}

      {/* Request Refund / Reversal modal */}
      {showRefundModal && selectedOrder && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4 print:hidden">
          <div className="bg-white rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <h2 className="font-bold text-lg">Request Refund / Reversal</h2>
              <button onClick={() => setShowRefundModal(false)} className="p-1 rounded-lg hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={submitRefundRequest} className="p-5 space-y-4">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                <p className="font-mono font-bold text-slate-900 text-sm">Order {selectedOrder.order_number}</p>
                <p className="text-slate-600 mt-0.5">Paid: KES {selectedOrder.amount_paid.toLocaleString()} · Total: KES {selectedOrder.total_amount.toLocaleString()}</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Type</label>
                  <select className="input" value={refundType} onChange={e => setRefundType(e.target.value as any)}>
                    <option value="refund">Full Refund</option>
                    <option value="partial_refund">Partial Refund</option>
                    <option value="reversal">Transaction Reversal</option>
                    <option value="void_paid">Void Paid Order</option>
                    <option value="adjustment">Adjustment</option>
                  </select>
                </div>
                <div>
                  <label className="label">Method</label>
                  <select className="input" value={refundMethod} onChange={e => setRefundMethod(e.target.value as any)}>
                    <option value="cash">Cash</option>
                    <option value="mpesa">M-Pesa</option>
                    <option value="card">Card</option>
                    <option value="tab_credit">Tab Credit</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="label">Amount (KES) *</label>
                <input type="number" step="0.01" min="0.01" className="input" value={refundAmount} onChange={e => setRefundAmount(e.target.value)} />
              </div>
              <div>
                <label className="label">Reason *</label>
                <textarea className="input min-h-[72px] resize-none" value={refundReason} onChange={e => setRefundReason(e.target.value)} placeholder="Explain why this refund or reversal is needed..." />
              </div>
              <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-700">
                <input type="checkbox" checked={refundRestock} onChange={e => setRefundRestock(e.target.checked)} className="w-4 h-4" />
                Restock items into inventory once Admin approves
              </label>
              <div className="flex gap-2">
                <button type="submit" disabled={submittingRefund} className="btn-primary flex-1">
                  {submittingRefund ? <Spinner size="sm" /> : 'Submit for Approval'}
                </button>
                <button type="button" onClick={() => setShowRefundModal(false)} className="btn-secondary">Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  )
}

