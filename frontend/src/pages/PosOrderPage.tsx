import { useEffect, useState, useCallback, useRef } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Search, Trash2, ChefHat, CreditCard, CheckCircle, Truck, Users, UserPlus, Printer, Minus, Plus as PlusIcon, ClipboardList, Percent, Smartphone, Nfc } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { posApi, inventoryApi, authApi, customersApi, receiptTemplatesApi, accommodationApi, venuesApi, fiscalApi } from '../lib/api'
import { QrCodeSvg } from '../lib/qrSvg'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { Spinner } from '../components/shared/Spinner'
import { TableAlertsWidget } from '../components/shared/TableAlertsWidget'
import { PosClock } from '../components/shared/PosClock'
import { useClockStore, getPosNow, formatPosDateTime, formatPosTime } from '../lib/clock'
import { isMembersProgramEnabled } from '../lib/membersBridge'
import { MemberPointsModal } from '../components/pos/MemberPointsModal'

interface OrderItem {
  id: string; name: string; quantity: number; unit_price: number; discount: number; status: string; item_id?: string
  added_at?: string; dispatched_at?: string | null; sku?: string; notes?: string
}
interface PaymentLine { method: string; amount: string; confirmed: boolean; reference: string }

const STATUS_STYLE: Record<string, string> = { new: 'border-l-4 border-amber-400', processing: 'border-l-4 border-blue-400', dispatched: 'border-l-4 border-emerald-400' }
const METHOD_COLORS: Record<string, string> = { cash: 'bg-emerald-600', mpesa: 'bg-green-500', card: 'bg-blue-600' }
// Print-template formatting knobs, driven by the business's saved receipt/order-note template.
const FONT_FAMILY_CLASS: Record<string, string> = { mono: 'font-mono', sans: 'font-sans', serif: 'font-serif' }
const FONT_WEIGHT_CLASS: Record<string, string> = { normal: 'font-normal', medium: 'font-medium', bold: 'font-bold' }
const FONT_SIZE_CLASS: Record<string, string> = { xs: 'text-xs', sm: 'text-sm', base: 'text-base' }
function templateClasses(tpl: any) {
  return clsx(
    FONT_FAMILY_CLASS[tpl?.font_family] ?? 'font-mono',
    FONT_WEIGHT_CLASS[tpl?.font_weight] ?? 'font-normal',
    FONT_SIZE_CLASS[tpl?.font_size] ?? 'text-sm',
  )
}

export default function PosOrderPage() {
  const { orderId } = useParams<{ orderId: string }>()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const business = useDeviceStore(s => s.business)
  const registerDepartments = useDeviceStore(s => s.registerDepartments)
  const [order, setOrder] = useState<any | null>(null)
  const [items, setItems] = useState<OrderItem[]>([])
  const [categories, setCategories] = useState<any[]>([])
  const [products, setProducts] = useState<any[]>([])
  const [search, setSearch] = useState('')
  const [activeCategory, setActiveCategory] = useState('All')
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'order' | 'checkout'>('order')
  const [mobilePane, setMobilePane] = useState<'menu' | 'bill'>('menu')
  const [paymentLines, setPaymentLines] = useState<PaymentLine[]>([{ method: 'cash', amount: '', confirmed: false, reference: '' }])
  const [cartDiscount, setCartDiscount] = useState('')
  const [processingPayment, setProcessingPayment] = useState(false)
  const [sendingKitchen, setSendingKitchen] = useState(false)
  const [showWaitstaffModal, setShowWaitstaffModal] = useState(false)
  const [staffList, setStaffList] = useState<any[]>([])
  const [showCustomerModal, setShowCustomerModal] = useState(false)
  const [customerQuery, setCustomerQuery] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [customerSuggestions, setCustomerSuggestions] = useState<any[]>([])
  const [attachingCustomer, setAttachingCustomer] = useState(false)
  const [partialMode, setPartialMode] = useState(false)
  const [receipt, setReceipt] = useState<any | null>(null)   // checkout result for printable receipt
  const [qtyBusy, setQtyBusy] = useState<string | null>(null)
  const [removingItemId, setRemovingItemId] = useState<string | null>(null)
  const [editingQtyId, setEditingQtyId] = useState<string | null>(null)
  const [editingQtyValue, setEditingQtyValue] = useState('')
  const [directorRate, setDirectorRate] = useState<null | 'directors_promo' | 'directors_discount'>(null)
  const [receiptTemplate, setReceiptTemplate] = useState<any | null>(null)
  const [orderNoteTemplate, setOrderNoteTemplate] = useState<any | null>(null)
  const [showOrderNote, setShowOrderNote] = useState(false)
  // Per-item discount editor
  const [discountItem, setDiscountItem] = useState<OrderItem | null>(null)
  const [discountMode, setDiscountMode] = useState<'amount' | 'percent'>('amount')
  const [discountValue, setDiscountValue] = useState('')
  const [savingDiscount, setSavingDiscount] = useState(false)
  const user = useAuthStore(s => s.user)
  const vatRate = 0.16 // display rate; server is authoritative
  const [darajaEnabled, setDarajaEnabled] = useState(false)
  const [showMemberPointsModal, setShowMemberPointsModal] = useState(false)
  const [roomStates, setRoomStates] = useState<Record<string, any>>({})
  const [venueStates, setVenueStates] = useState<Record<string, any>>({})
  const [darajaShortcode, setDarajaShortcode] = useState('')
  const [stkPhoneInput, setStkPhoneInput] = useState('')
  const [sendingStk, setSendingStk] = useState(false)
  const handledActionRef = useRef<string | null>(null)
  const canAuthorizeDirector = (user?.roles ?? []).some(r => ['entrepreneur', 'admin_staff', 'cashier'].includes(r))

  const loadSpaceAvailability = useCallback(async () => {
    const [roomsRes, venuesRes] = await Promise.all([
      accommodationApi.listRooms().catch(() => null),
      venuesApi.list().catch(() => null),
    ])
    if (roomsRes?.data?.data) {
      const map: Record<string, any> = {}
      for (const rm of roomsRes.data.data) map[rm.item_id] = rm
      setRoomStates(map)
    }
    if (venuesRes?.data?.data) {
      const vmap: Record<string, any> = {}
      for (const vn of venuesRes.data.data) {
        if (vn.item_id) vmap[vn.item_id] = vn
      }
      setVenueStates(vmap)
    }
  }, [])

  const reload = useCallback(async () => {
    if (!orderId) return
    const res = await posApi.getOrder(orderId).catch(() => null)
    if (res) { setOrder(res.data.data); setItems(res.data.data.items ?? []) }
    loadSpaceAvailability()
  }, [orderId, loadSpaceAvailability])

  // Ghost-discount root-cause fix: strictly reset ALL ephemeral per-order UI state whenever
  // navigating to a different orderId so stale cartDiscount / directorRate / item-discount modal
  // values from a previous table can NEVER bleed into a newly opened order.
  useEffect(() => {
    setCartDiscount('')
    setDirectorRate(null)
    setDiscountItem(null)
    setDiscountMode('amount')
    setDiscountValue('')
    setPaymentLines([{ method: 'cash', amount: '', confirmed: false, reference: '' }])
    setPartialMode(false)
    setTab('order')
    setReceipt(null)
    setShowOrderNote(false)
    setStkPhoneInput('')
    setEditingQtyId(null)
    setEditingQtyValue('')
    setRemovingItemId(null)
  }, [orderId])

  useEffect(() => {
    reload().then(() => setLoading(false))
    inventoryApi.listCategories().then(r => setCategories([{ id: 'All', name: 'All' }, ...(r.data.data ?? [])]))
    inventoryApi.listItems(undefined, 'product').then(r => setProducts(r.data.data ?? []))
    authApi.listStaffPos().then(r => setStaffList(r.data.data ?? [])).catch(() => { })
    authApi.paymentConfig().then(r => {
      const d = r.data.data
      setDarajaEnabled(!!d.daraja_enabled)
      setDarajaShortcode(d.daraja_shortcode || '')
      useClockStore.getState().syncFromSettings(d)
    }).catch(() => { })
    receiptTemplatesApi.list('receipt').then(r => { const list = r.data.data ?? []; setReceiptTemplate(list.find((t: any) => t.is_default) ?? list[0] ?? null) }).catch(() => { })
    receiptTemplatesApi.list('order_note').then(r => { const list = r.data.data ?? []; setOrderNoteTemplate(list.find((t: any) => t.is_default) ?? list[0] ?? null) }).catch(() => { })
  }, [reload])

  const total = (order?.total_amount ?? 0) - (order?.discount ?? 0)
  const totalPaid = paymentLines.filter(p => p.confirmed).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0)
  const remaining = Math.max(0, total - (parseFloat(cartDiscount) || 0) - totalPaid)
  const changeDue = Math.max(0, totalPaid - total + (parseFloat(cartDiscount) || 0))
  const canOpenTab = partialMode && !!order?.customer_id
  const canComplete = remaining <= 0.01 || canOpenTab

  // Handle deep-link actions from <TableAlertsWidget /> (e.g. ?action=print_bill or ?action=checkout_mpesa)
  useEffect(() => {
    if (!order || loading) return
    const action = searchParams.get('action')
    const stkRef = searchParams.get('stk_ref') || ''
    if (!action || handledActionRef.current === `${order.id}:${action}:${stkRef}`) return
    handledActionRef.current = `${order.id}:${action}:${stkRef}`

    if (action === 'print_bill') {
      if (items.length > 0) {
        const explicitDisc = Math.round((items.reduce((s, it) => s + Math.max(0, it.discount || 0), 0) + Math.max(0, order.discount || 0)) * 100) / 100
        setReceipt({
          preview: true,
          items: [...items],
          total, net_amount: total * (1 - vatRate), vat_amount: total * vatRate,
          table_name: order.table_name, waitstaff_name: order.waitstaff_name, customer_name: order.customer_name,
          payments: [], change_due: 0, balance_due: 0, status: 'unpaid',
          total_discount: explicitDisc,
          paid_at: getPosNow(),
        })
      }
    } else if (action === 'checkout_mpesa') {
      setTab('checkout')
      setPaymentLines([{ method: 'mpesa', amount: total > 0 ? total.toFixed(2) : '', confirmed: false, reference: stkRef }])
      if (order.customer_phone && !stkPhoneInput) setStkPhoneInput(order.customer_phone)
    } else if (action === 'checkout') {
      setTab('checkout')
      setPaymentLines([{ method: 'cash', amount: total > 0 ? total.toFixed(2) : '', confirmed: false, reference: '' }])
    }

    const next = new URLSearchParams(searchParams)
    next.delete('action')
    next.delete('stk_ref')
    setSearchParams(next, { replace: true })
  }, [order, items, loading, searchParams, setSearchParams, total, vatRate, stkPhoneInput])

  // Register scoping: if a register is selected, show products whose category department
  // is in the register's allowed departments OR uncategorized/no-department ("All registers").
  const inRegister = (p: any) =>
    registerDepartments.length === 0 || !p.category_department || registerDepartments.includes(p.category_department)

  const filteredProducts = products.filter((p: any) => {
    const matchCat = activeCategory === 'All' || p.category_id === activeCategory || p.category_name === activeCategory
    const matchSearch = !search || p.name.toLowerCase().includes(search.toLowerCase()) || p.sku?.toLowerCase().includes(search.toLowerCase())
    return matchCat && matchSearch && inRegister(p) && p.sale_price != null && p.sale_price > 0
  })

  // Only show category tabs that have at least one product visible under the current register.
  const visibleCategories = categories.filter((cat: any) =>
    cat.id === 'All' || products.some((p: any) => (p.category_id === cat.id || p.category_name === cat.name) && inRegister(p)))

  async function addProduct(product: any) {
    if (!orderId) return
    try {
      await posApi.addItem(orderId, { item_id: product.id, name: product.name, sku: product.sku, quantity: 1, unit_price: product.sale_price ?? 0 })
      reload()
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? 'Failed to add item')
      loadSpaceAvailability()
    }
  }
  async function removeItem(itemId: string) {
    if (!orderId || removingItemId === itemId) return
    setRemovingItemId(itemId)
    try {
      await posApi.removeItem(orderId, itemId).catch(() => null)
    } finally {
      setRemovingItemId(null)
      reload()
    }
  }
  async function changeQuantity(itemId: string, newQty: number) {
    if (newQty < 0) return
    setQtyBusy(itemId)
    try { await posApi.updateItemQuantity(orderId!, itemId, newQty) }
    catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to update quantity') }
    finally { setQtyBusy(null); reload() }
  }
  async function commitQuantity(itemId: string) {
    const n = parseInt(editingQtyValue)
    setEditingQtyId(null)
    if (isNaN(n)) return
    await changeQuantity(itemId, n)
  }
  async function updateItemStatus(itemId: string, status: string) { await posApi.updateItemStatus(itemId, { status }).catch(() => null); reload() }

  async function sendToKitchen() {
    if (!orderId || items.filter(i => i.status === 'new').length === 0) return toast.error('No new items to send')
    setSendingKitchen(true)
    try { await posApi.sendToKitchen(orderId, {}); toast.success('🍽 Sent to kitchen!'); reload() }
    catch { toast.error('Failed to send') } finally { setSendingKitchen(false) }
  }

  async function assignWaitstaff(staffId: string, staffName: string) {
    await posApi.updateWaitstaff(orderId!, { waitstaff_id: staffId, waitstaff_name: staffName })
    setShowWaitstaffModal(false); reload(); toast.success(`Assigned to ${staffName}`)
  }

  // Live suggestions as the waiter types a customer's name into the search bar.
  useEffect(() => {
    if (!showCustomerModal || !customerQuery.trim()) { setCustomerSuggestions([]); return }
    let cancelled = false
    customersApi.search(customerQuery.trim()).then(r => { if (!cancelled) setCustomerSuggestions(r.data.data ?? []) }).catch(() => { })
    return () => { cancelled = true }
  }, [customerQuery, showCustomerModal])

  async function attachCustomer(customerId?: string) {
    if (!customerQuery.trim()) return toast.error('Enter a customer name')
    setAttachingCustomer(true)
    try {
      await posApi.attachCustomer(orderId!, { customer_id: customerId, name: customerQuery.trim(), phone: customerPhone.trim() || undefined })
      setShowCustomerModal(false); reload()
      toast.success(customerId ? 'Customer attached' : `New customer "${customerQuery.trim()}" created`)
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to attach customer') }
    finally { setAttachingCustomer(false) }
  }

  async function triggerMpesaStkForLine(idx: number) {
    if (!orderId) return
    const phone = stkPhoneInput.trim() || order?.customer_phone || ''
    if (!phone) return toast.error('Enter the customer Safaricom phone number for STK Push')
    const lineAmt = parseFloat(paymentLines[idx]?.amount || '') || remaining
    setSendingStk(true)
    try {
      const res = await posApi.initiateMpesaStk(orderId, {
        phone,
        amount: lineAmt > 0 ? lineAmt : undefined,
        account_reference: order?.table_name || undefined,
      })
      const d = res.data?.data
      toast.success(d?.message || 'STK Push sent to customer phone!')
      setPaymentLines(prev => {
        const u = [...prev]
        u[idx] = {
          ...u[idx],
          amount: String((d?.amount ?? lineAmt).toFixed(2)),
          reference: u[idx].reference || d?.checkout_request_id || '',
        }
        return u
      })
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to send M-Pesa STK Push')
    } finally {
      setSendingStk(false)
    }
  }

  function confirmPaymentLine(idx: number) {
    const line = paymentLines[idx]
    const amt = parseFloat(line.amount)
    if (isNaN(amt) || amt <= 0) return toast.error('Enter a valid amount')
    setPaymentLines(prev => {
      const u = [...prev]; u[idx] = { ...u[idx], confirmed: true }
      if (idx === prev.length - 1 && remaining - amt > 0.01)
        u.push({ method: 'cash', amount: String((remaining - amt).toFixed(2)), confirmed: false, reference: '' })
      return u
    })
  }

  async function processCheckout() {
    if (!orderId || !canComplete) return
    setProcessingPayment(true)
    try {
      const payments = paymentLines.filter(p => p.confirmed && parseFloat(p.amount) > 0).map(p => ({ method: p.method, amount: parseFloat(p.amount), reference: p.reference || undefined }))
      const disc = parseFloat(cartDiscount) || 0
      const res = await posApi.checkout(orderId, {
        payments,
        discount: disc > 0 ? disc : undefined,
        discount_type: directorRate ?? undefined,
        authorized_by: directorRate ? user?.id : undefined,
        allow_partial: canOpenTab ? true : undefined,
      })
      const explicitItemDiscounts = items.reduce((s, it) => s + Math.max(0, it.discount || 0), 0)
      const explicitOrderDiscount = Math.max(0, order?.discount || 0) + Math.max(0, disc)
      const explicitTotalDiscount = directorRate
        ? Math.max(0, items.reduce((s, it) => s + it.unit_price * it.quantity, 0) - (res.data.data.total ?? 0))
        : Math.round((explicitItemDiscounts + explicitOrderDiscount) * 100) / 100
      const fiscalRes = await fiscalApi.getOrderFiscal(orderId).catch(() => null)
      setReceipt({
        ...res.data.data, items: [...items], table_name: order.table_name, waitstaff_name: order.waitstaff_name, customer_name: order.customer_name, paid_at: getPosNow(), directorRate,
        total_discount: explicitTotalDiscount,
        fiscal: fiscalRes?.data?.data ?? null,
      })
    } catch (err: any) { toast.error(err.response?.data?.error?.message ?? 'Payment failed') }
    finally { setProcessingPayment(false) }
  }

  // ── Per-item discounts ────────────────────────────────────────────────────
  function openDiscount(item: OrderItem) {
    setDiscountItem(item); setDiscountMode('amount'); setDiscountValue(item.discount > 0 ? String(item.discount) : '')
  }
  async function saveItemDiscount(forceAmount?: number) {
    if (!discountItem || !orderId) return
    const line = discountItem.unit_price * discountItem.quantity
    let amount: number
    if (forceAmount != null) amount = forceAmount
    else { const raw = parseFloat(discountValue) || 0; amount = discountMode === 'percent' ? Math.round(line * raw) / 100 : raw }
    if (amount < 0) return toast.error('Discount cannot be negative')
    if (amount > line + 0.001) return toast.error('Discount is more than the line total')
    setSavingDiscount(true)
    try {
      await posApi.setItemDiscount(orderId, discountItem.id, amount)
      toast.success(amount > 0 ? 'Discount applied' : 'Discount cleared')
      setDiscountItem(null); reload()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to set discount') }
    finally { setSavingDiscount(false) }
  }

  // ── Print a pre-payment "bill" (proforma) from the live order, so the
  // customer can be handed the amount to pay before cash/M-Pesa is captured
  // and the order completed. Reuses the receipt modal in preview mode. ───────
  function openBill() {
    if (!order || items.length === 0) return toast.error('Add items to the order first')
    const explicitDisc = Math.round((items.reduce((s, it) => s + Math.max(0, it.discount || 0), 0) + Math.max(0, order.discount || 0)) * 100) / 100
    const t = total // order.total_amount - order.discount (already net of item discounts)
    setReceipt({
      preview: true,
      items: [...items],
      total: t, net_amount: t * (1 - vatRate), vat_amount: t * vatRate,
      table_name: order.table_name, waitstaff_name: order.waitstaff_name, customer_name: order.customer_name,
      payments: [], change_due: 0, balance_due: 0, status: 'unpaid',
      total_discount: explicitDisc,
      paid_at: getPosNow(),
    })
  }

  if (loading) return <div className="min-h-dvh-screen bg-slate-900 flex items-center justify-center"><Spinner size="lg" /></div>
  if (!order) return <div className="min-h-dvh-screen bg-slate-900 flex items-center justify-center text-white">Order not found</div>

  return (
    <div className="h-dvh-screen bg-slate-900 flex flex-col overflow-hidden">
      <div className="bg-slate-800 border-b border-slate-700 px-3 sm:px-4 py-2.5 flex flex-wrap items-center gap-2 sm:gap-3 shrink-0 safe-top print:hidden">
        <button onClick={() => navigate('/floor')} className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-slate-700 shrink-0"><ArrowLeft className="w-5 h-5" /></button>
        <div className="flex items-center gap-1.5 sm:gap-2.5 text-xs sm:text-sm flex-1 min-w-0 overflow-x-auto">
          <span className="font-bold text-white text-base sm:text-lg whitespace-nowrap">{order.table_name ?? 'Takeaway'}</span>
          <span className="text-slate-600 hidden sm:inline">|</span>
          <span className="text-slate-300 whitespace-nowrap">👥 {order.guest_count}</span>
          <button onClick={() => setShowWaitstaffModal(true)} className="flex items-center gap-1 text-slate-300 hover:text-white hover:bg-slate-700 px-2 py-1 rounded-lg transition-colors whitespace-nowrap">
            <Users className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span>{order.waitstaff_name ?? 'Staff'}</span>
          </button>
          <button onClick={() => { setShowCustomerModal(true); setCustomerQuery(order.customer_name ?? ''); setCustomerPhone(order.customer_phone ?? '') }} className="flex items-center gap-1 text-slate-300 hover:text-white hover:bg-slate-700 px-2 py-1 rounded-lg transition-colors whitespace-nowrap">
            <UserPlus className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span>{order.customer_name ?? 'Customer'}</span>
          </button>
          <button onClick={() => setShowOrderNote(true)} className="flex items-center gap-1 text-slate-300 hover:text-white hover:bg-slate-700 px-2 py-1 rounded-lg transition-colors whitespace-nowrap" title="Print an internal kitchen/floor tracking ticket">
            <ClipboardList className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span className="hidden md:inline">Order Note</span>
          </button>
          <button onClick={openBill} className="flex items-center gap-1 text-slate-300 hover:text-white hover:bg-slate-700 px-2 py-1 rounded-lg transition-colors whitespace-nowrap" title="Print a pre-payment bill for the customer (order stays open)">
            <Printer className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span className="hidden md:inline">Print Bill</span>
          </button>
        </div>
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 flex-wrap justify-end w-full sm:w-auto">
          <PosClock compact showDate={false} />
          <TableAlertsWidget />
          <button onClick={() => setTab('order')} className={clsx('px-3 py-1.5 sm:px-4 sm:py-2 rounded-lg text-xs sm:text-sm font-medium', tab === 'order' ? 'bg-brand-600 text-white' : 'text-slate-400 hover:bg-slate-700 hover:text-white')}>Order</button>
          <button onClick={() => setTab('checkout')} className={clsx('px-3 py-1.5 sm:px-4 sm:py-2 rounded-lg text-xs sm:text-sm font-medium', tab === 'checkout' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:bg-slate-700 hover:text-white')}>Checkout · KES {total.toLocaleString()}</button>
        </div>
      </div>

      {/* Mobile Menu / Bill pane switcher (visible on phones & small tablets < lg) */}
      {tab === 'order' && (
        <div className="lg:hidden bg-slate-800/90 border-b border-slate-700 px-3 py-2 flex gap-2 shrink-0 print:hidden">
          <button
            type="button"
            onClick={() => setMobilePane('menu')}
            className={clsx('flex-1 py-2 rounded-lg text-xs font-bold transition-colors', mobilePane === 'menu' ? 'bg-brand-600 text-white' : 'bg-slate-700 text-slate-300')}
          >
            Menu ({filteredProducts.length})
          </button>
          <button
            type="button"
            onClick={() => setMobilePane('bill')}
            className={clsx('flex-1 py-2 rounded-lg text-xs font-bold transition-colors', mobilePane === 'bill' ? 'bg-emerald-600 text-white' : 'bg-slate-700 text-slate-300')}
          >
            Bill ({items.length}) · KES {total.toLocaleString()}
          </button>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden print:hidden">
        {tab === 'order' ? (
          <>
            <div className={clsx('flex-col w-full lg:w-3/5 lg:border-r border-slate-700 overflow-hidden', mobilePane === 'menu' ? 'flex' : 'hidden lg:flex')}>
              <div className="p-3 border-b border-slate-700">
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input value={search} onChange={e => setSearch(e.target.value)}
                    className="w-full bg-slate-700 border border-slate-600 rounded-lg pl-9 pr-4 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                    placeholder="Search product / SKU..." />
                </div>
              </div>
              <div className="flex gap-1 px-3 py-2 border-b border-slate-700 overflow-x-auto shrink-0">
                {visibleCategories.map((cat: any) => (
                  <button key={cat.id} onClick={() => setActiveCategory(cat.id === 'All' ? 'All' : cat.name)}
                    className={clsx('px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap',
                      activeCategory === (cat.id === 'All' ? 'All' : cat.name) ? 'bg-brand-600 text-white' : 'text-slate-400 hover:bg-slate-700 hover:text-white')}>{cat.name}</button>
                ))}
              </div>
              <div className="flex-1 overflow-y-auto p-3 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 content-start">
                {filteredProducts.map((product: any) => {
                  const isRoom = product.category_department === 'Accommodation'
                  const isVenue = product.category_department === 'Events' || Boolean(venueStates[product.id])
                  const roomState = isRoom ? roomStates[product.id] : null
                  const venueState = isVenue ? venueStates[product.id] : null
                  const sameOrderRoom = roomState?.status === 'occupied' && roomState?.current_order_id === orderId
                  const roomBlockedByStatus = isRoom && roomState && ((roomState.status === 'occupied' && !sameOrderRoom) || roomState.status === 'readying')
                  const roomBlockedByBooking = isRoom && roomState?.today_booking && roomState.today_booking.order_id !== orderId
                  const venueSameOrder = Boolean(venueState?.today_booking && venueState.today_booking.order_id === orderId)
                  const venueBlockedByStatus = isVenue && venueState && !venueSameOrder && ['BOOKED', 'READYING', 'MAINTENANCE'].includes(venueState.status)
                  const venueBlockedByBooking = isVenue && venueState?.today_booking && venueState.today_booking.order_id !== orderId
                  const isBlocked = Boolean(roomBlockedByStatus || roomBlockedByBooking || venueBlockedByStatus || venueBlockedByBooking)
                  const pricingUnitLabel = (u?: string) => {
                    switch (u) {
                      case 'HOURLY': return 'Per hour'
                      case 'HALF_DAY': return 'Half day'
                      case 'PER_EVENT': return 'Per event'
                      default: return 'Full day'
                    }
                  }
                  return (
                  <button key={product.id} onClick={() => addProduct(product)}
                    disabled={isBlocked}
                    className={clsx(
                      'border rounded-xl p-3 transition-all text-left',
                      isBlocked
                        ? 'bg-slate-900/70 border-rose-800/60 opacity-65 cursor-not-allowed'
                        : 'bg-slate-800 border-slate-600 hover:border-brand-500 hover:bg-slate-700 active:scale-95',
                    )}>
                    {product.image_url ? (
                      <img src={product.image_url} alt="" className="w-full h-14 object-contain rounded-lg mb-2 bg-slate-900" onError={e => (e.currentTarget.style.display = 'none')} />
                    ) : <div className="w-full h-14 bg-slate-700 rounded-lg mb-2 flex items-center justify-center text-slate-400 text-[11px] font-bold uppercase tracking-wider">{isRoom ? 'ROOM' : isVenue ? 'VENUE' : 'ITEM'}</div>}
                    <p className="text-white text-xs font-medium line-clamp-2 leading-tight">{product.name}</p>
                    <p className="text-brand-400 font-bold text-sm mt-1">KES {product.sale_price?.toLocaleString()}</p>
                    {isRoom ? (
                      roomState?.status === 'occupied' && !sameOrderRoom ? (
                        <p className="text-rose-400 text-[11px] font-bold">Occupied{roomState.guest_label ? ` · ${roomState.guest_label}` : ''}</p>
                      ) : roomState?.status === 'readying' ? (
                        <p className="text-amber-400 text-[11px] font-bold">Readying · Housekeeping</p>
                      ) : roomBlockedByBooking ? (
                        <p className="text-amber-300 text-[11px] font-bold">Reserved · {roomState.today_booking.customer_name}</p>
                      ) : sameOrderRoom ? (
                        <p className="text-emerald-400 text-[11px] font-semibold">On this bill (+night)</p>
                      ) : (
                        <p className="text-sky-400 text-[11px] font-medium">Ready · Per night</p>
                      )
                    ) : isVenue ? (
                      venueBlockedByBooking ? (
                        <p className="text-rose-400 text-[11px] font-bold">Booked · {venueState.today_booking.customer_name}</p>
                      ) : venueState?.status === 'MAINTENANCE' ? (
                        <p className="text-slate-400 text-[11px] font-bold">Maintenance</p>
                      ) : venueState?.status === 'READYING' ? (
                        <p className="text-amber-400 text-[11px] font-bold">Readying · Setup</p>
                      ) : venueState?.status === 'BOOKED' && !venueSameOrder ? (
                        <p className="text-rose-400 text-[11px] font-bold">Booked</p>
                      ) : venueSameOrder ? (
                        <p className="text-emerald-400 text-[11px] font-semibold">On this bill</p>
                      ) : (
                        <p className="text-violet-300 text-[11px] font-medium">
                          {venueState ? `${venueState.capacity_pax} pax · ${pricingUnitLabel(venueState.pricing_unit)}` : 'Event Venue'}
                        </p>
                      )
                    ) : product.is_unmanaged ? (
                      <p className="text-amber-400 text-[11px] font-semibold">Unmanaged</p>
                    ) : product.quantity_on_hand > 0 ? (
                      <p className="text-slate-500 text-xs">{product.quantity_on_hand} in stock</p>
                    ) : null}
                  </button>
                  )
                })}
                {filteredProducts.length === 0 && <div className="col-span-full text-center py-12 text-slate-500">No products found</div>}
              </div>
            </div>

            <div className={clsx('w-full lg:w-2/5 flex-col bg-slate-800 overflow-hidden', mobilePane === 'bill' ? 'flex' : 'hidden lg:flex')}>
              <div className="p-3 border-b border-slate-700 shrink-0">
                <p className="text-slate-400 text-xs font-medium uppercase tracking-wide">Active Order · {items.length} item{items.length !== 1 ? 's' : ''}</p>
              </div>
              <div className="flex-1 overflow-y-auto divide-y divide-slate-700 min-h-0">
                {items.length === 0 ? (
                  <div className="p-8 text-center text-slate-500"><p className="text-4xl mb-3">🛒</p><p>Select items from the menu</p></div>
                ) : items.map(item => (
                  <div key={item.id} className={clsx('flex items-start gap-3 p-3 pl-4', STATUS_STYLE[item.status] ?? '')}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-white text-sm font-medium truncate">{item.name}</p>
                        {item.status !== 'new' && (
                          <span className={clsx('text-xs px-1.5 py-0.5 rounded-full font-medium shrink-0',
                            item.status === 'processing' ? 'bg-blue-900 text-blue-300' : item.status === 'dispatched' ? 'bg-emerald-900 text-emerald-300' : 'bg-slate-700 text-slate-400')}>{item.status}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-1">
                        <div className="flex items-center gap-1 bg-slate-800 rounded-lg px-1">
                          <button onClick={() => changeQuantity(item.id, item.quantity - 1)} disabled={qtyBusy === item.id}
                            className="w-5 h-5 flex items-center justify-center text-slate-400 hover:text-white disabled:opacity-40" title="Decrease quantity">
                            <Minus className="w-3 h-3" />
                          </button>
                          {editingQtyId === item.id ? (
                            <input autoFocus type="number" min="0" value={editingQtyValue}
                              onChange={e => setEditingQtyValue(e.target.value)}
                              onBlur={() => commitQuantity(item.id)}
                              onKeyDown={e => { if (e.key === 'Enter') commitQuantity(item.id); if (e.key === 'Escape') setEditingQtyId(null) }}
                              className="w-10 bg-slate-700 text-white text-xs text-center rounded outline-none border border-brand-500" />
                          ) : (
                            <button onClick={() => { setEditingQtyId(item.id); setEditingQtyValue(String(item.quantity)) }}
                              className="text-white text-xs font-semibold w-5 text-center hover:text-brand-400" title="Click to enter exact quantity">
                              {item.quantity}
                            </button>
                          )}
                          <button onClick={() => changeQuantity(item.id, item.quantity + 1)} disabled={qtyBusy === item.id}
                            className="w-5 h-5 flex items-center justify-center text-slate-400 hover:text-white disabled:opacity-40" title="Increase quantity">
                            <PlusIcon className="w-3 h-3" />
                          </button>
                        </div>
                        <span className="text-slate-300 text-xs">KES {item.unit_price.toLocaleString()}</span>
                        <span className="ml-auto text-right">
                          {item.discount > 0 && <span className="block text-[10px] text-slate-500 line-through leading-none">KES {(item.quantity * item.unit_price).toLocaleString()}</span>}
                          <span className="text-brand-400 text-xs font-bold">KES {(item.quantity * item.unit_price - item.discount).toLocaleString()}</span>
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1 shrink-0">
                      <button onClick={() => openDiscount(item)} className={clsx('hover:text-amber-400', item.discount > 0 ? 'text-amber-400' : 'text-slate-500')} title={item.discount > 0 ? `Discount: KES ${item.discount.toLocaleString()}` : 'Discount this item'}><Percent className="w-3.5 h-3.5" /></button>
                      {item.status === 'dispatched' ? <CheckCircle className="w-4 h-4 text-emerald-400" /> : (
                        <button onClick={() => updateItemStatus(item.id, 'dispatched')} className="text-slate-500 hover:text-emerald-400" title="Mark dispatched"><Truck className="w-4 h-4" /></button>
                      )}
                      <button onClick={() => removeItem(item.id)} disabled={removingItemId === item.id} className="text-slate-500 hover:text-red-400 disabled:opacity-40"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                  </div>
                ))}
              </div>
              {/* Sticky action bar */}
              <div className="shrink-0 border-t border-slate-600 bg-slate-800 p-3 space-y-2 safe-bottom">
                <div className="flex items-center justify-between text-white">
                  <span className="text-sm text-slate-300">Subtotal</span><span className="font-bold">KES {order.total_amount.toLocaleString()}</span>
                </div>
                {order.discount > 0 && <div className="flex items-center justify-between text-emerald-400 text-sm"><span>Discount</span><span>- KES {order.discount.toLocaleString()}</span></div>}
                <div className="flex items-center justify-between text-white border-t border-slate-600 pt-2">
                  <span className="font-semibold">Total</span><span className="font-bold text-xl text-brand-400">KES {total.toLocaleString()}</span>
                </div>
                <div className="flex gap-2 pt-1">
                  <button onClick={sendToKitchen} disabled={sendingKitchen || items.filter(i => i.status === 'new').length === 0}
                    className="flex-1 flex items-center justify-center gap-2 bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white py-3 rounded-xl text-sm font-bold">
                    {sendingKitchen ? <Spinner size="sm" /> : <><ChefHat className="w-4 h-4" />Send to Kitchen</>}
                  </button>
                  <button onClick={() => setTab('checkout')} className="flex-1 flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white py-3 rounded-xl text-sm font-bold">
                    <CreditCard className="w-4 h-4" />Pay
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col lg:flex-row overflow-auto p-3 sm:p-6 gap-4 sm:gap-6 safe-bottom">
            <div className="flex-1 min-w-0">
              <h2 className="text-white font-bold text-xl mb-1">Checkout</h2>
              <p className="text-slate-400 text-sm mb-6">Confirm payment for {order.table_name ?? 'Takeaway'}</p>
              <div className="bg-slate-800 rounded-xl p-5 mb-5">
                <div className="flex justify-between items-center mb-1"><span className="text-slate-400">Subtotal</span><span className="text-white font-semibold">KES {order.total_amount.toLocaleString()}</span></div>
                <div className="flex justify-between items-center mb-1">
                  <span className="text-slate-400">Cart discount</span>
                  <input type="number" autoComplete="off" value={cartDiscount} onChange={e => setCartDiscount(e.target.value)}
                    onWheel={e => e.currentTarget.blur()}
                    className="w-24 bg-slate-700 border border-slate-600 rounded-lg px-2 py-1 text-white text-sm text-right focus:outline-none focus:border-brand-500" placeholder="0" min="0" />
                </div>
                <div className="flex justify-between items-center pt-3 border-t border-slate-600">
                  <span className="text-white font-bold text-lg">Total Due</span>
                  <span className="text-brand-400 font-bold text-2xl">KES {(directorRate === 'directors_promo' ? 0 : (total - (parseFloat(cartDiscount) || 0))).toLocaleString()}</span>
                </div>
                {/* VAT breakdown (inclusive) */}
                {directorRate !== 'directors_promo' && (
                  <div className="mt-2 pt-2 border-t border-slate-700 text-xs text-slate-400 space-y-0.5">
                    <div className="flex justify-between"><span>Net (excl. VAT)</span><span>KES {((total - (parseFloat(cartDiscount) || 0)) * (1 - vatRate)).toFixed(2)}</span></div>
                    <div className="flex justify-between"><span>VAT (16%)</span><span>KES {((total - (parseFloat(cartDiscount) || 0)) * vatRate).toFixed(2)}</span></div>
                  </div>
                )}
                {/* Director subsidised rates — only for admins/managers */}
                {canAuthorizeDirector && (
                  <div className="mt-3 pt-3 border-t border-slate-700">
                    <p className="text-slate-400 text-xs mb-2">Director's rate (authorised)</p>
                    <div className="flex gap-2">
                      <button onClick={() => setDirectorRate(directorRate === 'directors_promo' ? null : 'directors_promo')}
                        className={clsx('flex-1 px-2 py-1.5 rounded-lg text-xs font-medium border',
                          directorRate === 'directors_promo' ? 'bg-purple-600 border-purple-500 text-white' : 'border-slate-600 text-slate-300 hover:border-purple-500')}>
                        Promo (100% off)
                      </button>
                      <button onClick={() => setDirectorRate(directorRate === 'directors_discount' ? null : 'directors_discount')}
                        className={clsx('flex-1 px-2 py-1.5 rounded-lg text-xs font-medium border',
                          directorRate === 'directors_discount' ? 'bg-purple-600 border-purple-500 text-white' : 'border-slate-600 text-slate-300 hover:border-purple-500')}>
                        At cost price
                      </button>
                    </div>
                    {directorRate && <p className="text-purple-300 text-xs mt-2">Inventory is still deducted; this is logged as a director consumption.</p>}
                  </div>
                )}
              </div>
              <div className="flex items-center justify-between mb-3 gap-2">
                <h3 className="text-white font-semibold">Payment breakdown</h3>
                {isMembersProgramEnabled() && orderId && (
                  <button
                    type="button"
                    onClick={() => setShowMemberPointsModal(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold"
                  >
                    <Nfc className="w-3.5 h-3.5" /> Pay with Member Points (NFC)
                  </button>
                )}
              </div>
              <div className="space-y-3">
                {paymentLines.map((line, idx) => (
                  <div key={idx} className={clsx('bg-slate-800 rounded-xl p-4 border-2', line.confirmed ? 'border-emerald-500' : 'border-slate-600')}>
                    {line.confirmed ? (
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <span className={clsx('text-white font-bold uppercase text-xs px-3 py-1.5 rounded-lg', METHOD_COLORS[line.method] ?? 'bg-slate-600')}>{line.method}</span>
                          {line.reference && <span className="text-slate-400 text-xs">Ref: {line.reference}</span>}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-emerald-400 font-bold">KES {parseFloat(line.amount).toLocaleString()}</span>
                          <CheckCircle className="w-5 h-5 text-emerald-400" />
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="flex gap-2">
                          <select value={line.method} onChange={e => setPaymentLines(prev => { const u = [...prev]; u[idx] = { ...u[idx], method: e.target.value }; return u })}
                            className="bg-slate-700 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-brand-500">
                            <option value="cash">💵 Cash</option><option value="mpesa">📱 M-Pesa</option><option value="card">💳 Card</option>
                          </select>
                          <input type="number" value={line.amount}
                            onChange={e => setPaymentLines(prev => { const u = [...prev]; u[idx] = { ...u[idx], amount: e.target.value }; return u })}
                            onFocus={() => { if (!line.amount) setPaymentLines(prev => { const u = [...prev]; u[idx] = { ...u[idx], amount: remaining.toFixed(2) }; return u }) }}
                            className="flex-1 bg-slate-700 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-brand-500" placeholder="Amount (KES)" />
                        </div>
                        {line.method === 'mpesa' && (
                          <div className="space-y-2">
                            <div className="flex items-center gap-2 bg-emerald-950/40 border border-emerald-800/80 rounded-lg p-2">
                              <input
                                type="tel"
                                value={stkPhoneInput}
                                onChange={e => setStkPhoneInput(e.target.value)}
                                placeholder={order?.customer_phone || 'Safaricom phone (07... / 2547...)'}
                                className="flex-1 bg-slate-800 border border-slate-600 rounded-lg px-2.5 py-1.5 text-white text-xs focus:outline-none focus:border-emerald-500"
                              />
                              <button
                                type="button"
                                disabled={sendingStk}
                                onClick={() => triggerMpesaStkForLine(idx)}
                                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                              >
                                <Smartphone className="w-3.5 h-3.5" />
                                {sendingStk ? 'Sending...' : `Send STK${darajaEnabled && darajaShortcode ? ` (${darajaShortcode})` : ''}`}
                              </button>
                            </div>
                            <input value={line.reference} onChange={e => setPaymentLines(prev => { const u = [...prev]; u[idx] = { ...u[idx], reference: e.target.value }; return u })}
                              className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-brand-500"
                              placeholder="M-Pesa confirmation code or STK ref (e.g. SLJ7XK2ABC)" />
                          </div>
                        )}
                        {line.method === 'card' && (
                          <input value={line.reference} onChange={e => setPaymentLines(prev => { const u = [...prev]; u[idx] = { ...u[idx], reference: e.target.value }; return u })}
                            className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-brand-500"
                            placeholder="Card reference (optional)" />
                        )}
                        <button onClick={() => confirmPaymentLine(idx)} className="w-full bg-brand-600 hover:bg-brand-700 text-white py-2.5 rounded-lg text-sm font-semibold">Confirm Receipt</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {!canComplete && totalPaid > 0 && <div className="mt-4 bg-slate-800 rounded-xl p-4 flex justify-between"><span className="text-slate-400">Remaining</span><span className="text-amber-400 font-bold">KES {remaining.toFixed(2)}</span></div>}
              {changeDue > 0.01 && <div className="mt-3 bg-emerald-900 border border-emerald-500 rounded-xl p-4 flex justify-between"><span className="text-emerald-300 font-semibold">💵 Change due</span><span className="text-emerald-300 font-bold text-xl">KES {changeDue.toFixed(2)}</span></div>}
              {remaining > 0.01 && (
                order.customer_id ? (
                  <label className="mt-4 flex items-start gap-3 bg-slate-800 border border-amber-600/50 rounded-xl p-4 cursor-pointer">
                    <input type="checkbox" checked={partialMode} onChange={e => setPartialMode(e.target.checked)} className="w-4 h-4 mt-0.5" />
                    <div>
                      <p className="text-amber-300 text-sm font-semibold">Open a tab for {order.customer_name}</p>
                      <p className="text-slate-400 text-xs mt-0.5">Accept a partial payment now and carry the KES {remaining.toFixed(2)} balance on {order.customer_name}'s account, to be settled later from the Customers page.</p>
                    </div>
                  </label>
                ) : (
                  <div className="mt-4 bg-slate-800 border border-slate-700 rounded-xl p-4 text-xs text-slate-400">
                    Attach a customer (top of screen) to accept a partial payment and open a tab.
                  </div>
                )
              )}
            </div>
            <div className="w-full lg:w-80 shrink-0 flex flex-col">
              <h3 className="text-white font-semibold mb-3">Order summary</h3>
              <div className="bg-slate-800 rounded-xl divide-y divide-slate-700 mb-4 max-h-64 overflow-y-auto">
                {items.map(item => (
                  <div key={item.id} className="flex justify-between items-center px-4 py-2.5">
                    <div><p className="text-white text-sm">{item.name}</p><p className="text-slate-400 text-xs">×{item.quantity} @ KES {item.unit_price.toLocaleString()}</p></div>
                    <span className="text-slate-300 text-sm font-medium">KES {(item.quantity * item.unit_price).toLocaleString()}</span>
                  </div>
                ))}
              </div>
              <button onClick={processCheckout} disabled={!canComplete || processingPayment}
                className={clsx('w-full py-4 rounded-xl text-white font-bold text-lg mt-auto', canComplete ? (canOpenTab && remaining > 0.01 ? 'bg-amber-600 hover:bg-amber-500 shadow-lg' : 'bg-emerald-600 hover:bg-emerald-500 shadow-lg') : 'bg-slate-700 cursor-not-allowed opacity-50')}>
                {processingPayment ? <Spinner size="sm" /> : canComplete ? (canOpenTab && remaining > 0.01 ? `📒 Open Tab (KES ${remaining.toFixed(2)} owing)` : '✅ Complete Order') : `Remaining: KES ${remaining.toFixed(2)}`}
              </button>
              <button onClick={() => setTab('order')} className="w-full mt-2 text-slate-400 hover:text-white py-2 text-sm">← Back to order</button>
            </div>
          </div>
        )}
      </div>

      {/* Waitstaff modal */}
      {showWaitstaffModal && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50 print:hidden">
          <div className="bg-slate-800 rounded-2xl p-6 w-80 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-4 flex items-center gap-2"><Users className="w-5 h-5" />Assign Waitstaff</h2>
            <div className="space-y-2 max-h-64 overflow-y-auto mb-4">
              {staffList.map((s: any) => (
                <button key={s.id} onClick={() => assignWaitstaff(s.id, s.display_name ?? s.username)}
                  className={clsx('w-full text-left px-4 py-3 rounded-xl border-2 transition-colors',
                    order.waitstaff_id === s.id ? 'border-brand-500 bg-brand-900' : 'border-slate-600 hover:border-slate-400 bg-slate-700')}>
                  <p className="text-white font-medium">{s.display_name ?? s.username}</p>
                  <p className="text-slate-400 text-xs capitalize">{s.role?.replace(/_/g, ' ')}</p>
                </button>
              ))}
              {staffList.length === 0 && <p className="text-slate-400 text-sm text-center py-4">No staff found — add staff from the Staff page.</p>}
            </div>
            <button onClick={() => setShowWaitstaffModal(false)} className="btn-secondary w-full">Cancel</button>
          </div>
        </div>
      )}

      {/* Customer modal — search-as-you-type, or create a new customer */}
      {showCustomerModal && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50 print:hidden">
          <div className="bg-slate-800 rounded-2xl p-6 w-96 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-1 flex items-center gap-2"><UserPlus className="w-5 h-5" />Customer</h2>
            <p className="text-slate-400 text-xs mb-4">Type a name to search existing customers, or enter a new one — they'll be created automatically.</p>
            <div className="relative mb-3">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input autoFocus value={customerQuery} onChange={e => setCustomerQuery(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg pl-9 pr-4 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="Customer name..." />
            </div>
            <input value={customerPhone} onChange={e => setCustomerPhone(e.target.value)}
              className="w-full bg-slate-700 border border-slate-600 rounded-lg px-4 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500 mb-4"
              placeholder="Phone (optional)" />
            {customerSuggestions.length > 0 && (
              <div className="mb-4 max-h-48 overflow-y-auto space-y-1.5">
                <p className="text-slate-500 text-xs uppercase tracking-wide">Matching customers</p>
                {customerSuggestions.map((c: any) => (
                  <button key={c.id} onClick={() => attachCustomer(c.id)} disabled={attachingCustomer}
                    className="w-full text-left px-3 py-2 rounded-lg border border-slate-600 hover:border-brand-500 hover:bg-slate-700 transition-colors">
                    <p className="text-white text-sm font-medium">{c.name}</p>
                    <div className="flex items-center justify-between">
                      <p className="text-slate-400 text-xs">{c.phone ?? 'no phone on file'}</p>
                      {c.balance_due > 0.01 && <p className="text-amber-400 text-xs font-semibold">Owes KES {c.balance_due.toLocaleString()}</p>}
                    </div>
                  </button>
                ))}
              </div>
            )}
            <div className="flex gap-3">
              <button onClick={() => attachCustomer(undefined)} disabled={attachingCustomer || !customerQuery.trim()} className="btn-primary flex-1">
                {attachingCustomer ? <Spinner size="sm" /> : 'Use this customer'}
              </button>
              <button onClick={() => setShowCustomerModal(false)} className="btn-secondary">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ═══ RECEIPT — printable, shown after successful checkout ═══ */}
      {receipt && (
        <div className="fixed inset-0 bg-black bg-opacity-80 flex items-center justify-center z-50 print:bg-white print:relative print:inset-auto">
          <div className="bg-white rounded-2xl w-80 max-h-[92vh] overflow-y-auto print:rounded-none print:w-full print:max-h-none print:shadow-none" id="receipt">
            {receipt.preview && (
              <div className="bg-amber-100 text-amber-900 text-center text-[11px] font-bold py-1.5 tracking-wide print:bg-white">PROFORMA · NOT A RECEIPT OF PAYMENT</div>
            )}
            <div className="p-6 text-center border-b border-dashed border-slate-300">
              {(receiptTemplate?.show_logo ?? true) && business?.logo_url && (
                <img
                  src={business.logo_url}
                  alt=""
                  className="object-contain mx-auto mb-2"
                  style={{ width: `${Math.min(240, Math.max(24, Number(receiptTemplate?.logo_width_px) || 64))}px`, maxWidth: '100%', height: 'auto' }}
                />
              )}
              <h2 className="font-black text-lg">{business?.name ?? 'SMEazy POS'}</h2>
              {receiptTemplate?.header_text && <p className="receipt-sub mt-1 whitespace-pre-wrap">{receiptTemplate.header_text}</p>}
              <p className="receipt-sub mt-1">{formatPosDateTime(receipt.paid_at)}</p>
              <p className="receipt-sub">{receipt.table_name ?? 'Takeaway'}{receipt.waitstaff_name ? ` · Served by ${receipt.waitstaff_name}` : ''}</p>
            </div>
            <div className={clsx('p-6 space-y-1.5 border-b border-dashed border-slate-300', templateClasses(receiptTemplate))}>
              {receipt.items.map((it: any) => {
                const line = it.quantity * it.unit_price
                return (
                  <div key={it.id}>
                    <div className="flex justify-between gap-2">
                      <span className="truncate">{it.quantity}× {it.name}</span>
                      <span className="shrink-0">{(line - (it.discount || 0)).toLocaleString()}</span>
                    </div>
                    {it.discount > 0 && (
                      <div className="flex justify-between gap-2 receipt-sub">
                        <span className="truncate pl-3">discount (was {line.toLocaleString()})</span>
                        <span className="shrink-0">-{it.discount.toLocaleString()}</span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            <div className={clsx('p-6 space-y-1.5 border-b border-dashed border-slate-300', templateClasses(receiptTemplate))}>
              {receipt.directorRate && (
                <div className="flex justify-between text-purple-700 font-semibold">
                  <span>{receipt.directorRate === 'directors_promo' ? "DIRECTOR'S PROMO" : "DIRECTOR'S RATE"}</span>
                  <span>{receipt.directorRate === 'directors_promo' ? '100% OFF' : 'AT COST'}</span>
                </div>
              )}
              {receipt.total_discount > 0.009 && (
                <div className="flex justify-between font-semibold"><span>Total discount</span><span>- KES {Math.round(receipt.total_discount).toLocaleString()}</span></div>
              )}
              <div className="flex justify-between receipt-sub"><span>Net (excl. VAT)</span><span>KES {(receipt.net_amount ?? (receipt.total * (1 - vatRate))).toFixed(2)}</span></div>
              <div className="flex justify-between receipt-sub"><span>VAT (16%)</span><span>KES {(receipt.vat_amount ?? (receipt.total * vatRate)).toFixed(2)}</span></div>
              <div className="flex justify-between font-bold text-base pt-1 border-t border-slate-200"><span>TOTAL</span><span>KES {receipt.total.toLocaleString()}</span></div>
              {!receipt.preview && receipt.payments.map((p: any) => (
                <div key={p.id} className="flex justify-between receipt-sub"><span className="uppercase">{p.method}{p.reference ? ` (${p.reference})` : ''}</span><span>{p.amount.toLocaleString()}</span></div>
              ))}
              {!receipt.preview && receipt.change_due > 0.01 && <div className="flex justify-between font-bold"><span>CHANGE</span><span>KES {receipt.change_due.toFixed(2)}</span></div>}
              {!receipt.preview && receipt.status === 'tab' && receipt.balance_due > 0.01 && (
                <div className="flex justify-between font-bold text-amber-700"><span>ON TAB · {receipt.customer_name}</span><span>KES {receipt.balance_due.toFixed(2)}</span></div>
              )}
              {receipt.preview && <div className="flex justify-between font-bold text-amber-700 pt-1"><span>AMOUNT DUE</span><span>KES {receipt.total.toLocaleString()}</span></div>}
            </div>
            {(receiptTemplate?.show_vat_note ?? true) && <div className="px-6 pb-2 text-center receipt-sub font-mono">Price inclusive of 16% VAT</div>}
            {!receipt.preview && receipt.fiscal && (receipt.fiscal.etims_qr_url || receipt.fiscal.offline_qr_url) && (
              <div className="px-6 py-3 border-t border-dashed border-slate-300 text-center space-y-1">
                <p className="font-bold text-xs tracking-wide uppercase">KRA eTIMS Verification</p>
                {receipt.fiscal.catering_levy_amount > 0 && (
                  <p className="receipt-sub font-mono">Catering Levy: KES {Number(receipt.fiscal.catering_levy_amount).toFixed(2)}</p>
                )}
                {receipt.fiscal.service_charge_amount > 0 && (
                  <p className="receipt-sub font-mono">Service Charge: KES {Number(receipt.fiscal.service_charge_amount).toFixed(2)}</p>
                )}
                <div className="py-1">
                  <QrCodeSvg value={receipt.fiscal.etims_qr_url || receipt.fiscal.offline_qr_url} size={104} />
                </div>
                {receipt.fiscal.trader_invoice_number && (
                  <p className="receipt-sub font-mono">Inv: {receipt.fiscal.trader_invoice_number}</p>
                )}
                {receipt.fiscal.kra_receipt_number ? (
                  <p className="receipt-sub font-mono font-bold">KRA Receipt: {receipt.fiscal.kra_receipt_number}</p>
                ) : (
                  <p className="receipt-sub font-mono">Offline eTIMS QR · Queued for KRA sync</p>
                )}
              </div>
            )}
            <div className="p-4 text-center receipt-sub whitespace-pre-wrap">{receipt.preview ? 'This is a bill, not proof of payment.' : (receiptTemplate?.footer_text || 'Thank you! Powered by SMEazy POS')}</div>
            <div className="p-4 flex gap-2 print:hidden">
              <button onClick={() => window.print()} className="btn-secondary flex-1 flex items-center justify-center gap-2"><Printer className="w-4 h-4" />Print</button>
              {receipt.preview
                ? <button onClick={() => setReceipt(null)} className="btn-primary flex-1">Close</button>
                : <button onClick={() => navigate('/floor')} className="btn-primary flex-1">Done</button>}
            </div>
          </div>
        </div>
      )}

      {/* ═══ ORDER NOTE — small internal kitchen/floor ticket, printable anytime before checkout ═══ */}
      {showOrderNote && (
        <div className="fixed inset-0 bg-black bg-opacity-80 flex items-center justify-center z-50 print:bg-white print:relative print:inset-auto">
          <div className="bg-white rounded-2xl w-72 max-h-[92vh] overflow-y-auto print:rounded-none print:w-full print:max-h-none print:shadow-none" id="order-note">
            <div className={clsx('p-4 text-center border-b border-dashed border-slate-300', templateClasses(orderNoteTemplate))}>
              {(orderNoteTemplate?.show_logo ?? false) && business?.logo_url && (
                <img
                  src={business.logo_url}
                  alt=""
                  className="object-contain mx-auto mb-1.5"
                  style={{ width: `${Math.min(240, Math.max(24, Number(orderNoteTemplate?.logo_width_px) || 40))}px`, maxWidth: '100%', height: 'auto' }}
                />
              )}
              <p className="receipt-sub uppercase tracking-wide font-sans">{orderNoteTemplate?.header_text || 'Internal — Not a Receipt'}</p>
              <h2 className="font-black">Order #{(order.id ?? '').slice(-6).toUpperCase()}</h2>
              <p className="receipt-sub mt-0.5">{order.table_name ?? 'Takeaway'}{order.waitstaff_name ? ` · ${order.waitstaff_name}` : ''}</p>
              <p className="receipt-sub">{formatPosDateTime(order.opened_at)}</p>
            </div>
            <div className={clsx('p-4 space-y-1.5', templateClasses(orderNoteTemplate))}>
              {items.map(item => (
                <div key={item.id} className={clsx('flex justify-between gap-2', item.status === 'dispatched' && 'line-through')}>
                  <span className="truncate">
                    {item.quantity}× {item.name}
                    {item.status === 'new' && <span className="ml-1 text-amber-600 font-bold">●NEW</span>}
                  </span>
                  <span className="shrink-0 receipt-sub">{item.added_at ? formatPosTime(item.added_at) : ''}</span>
                </div>
              ))}
              {items.length === 0 && <p className="receipt-sub text-center py-2">No items on this order yet</p>}
            </div>
            <div className="px-4 pb-2 receipt-sub font-sans">● NEW = not yet sent to kitchen · strikethrough = dispatched</div>
            <div className="p-3 text-center receipt-sub font-sans whitespace-pre-wrap">{orderNoteTemplate?.footer_text || 'Kitchen / floor control copy'}</div>
            <div className="p-4 flex gap-2 print:hidden">
              <button onClick={() => window.print()} className="btn-secondary flex-1 flex items-center justify-center gap-2"><Printer className="w-4 h-4" />Print</button>
              <button onClick={() => setShowOrderNote(false)} className="btn-primary flex-1">Close</button>
            </div>
          </div>
        </div>
      )}

      {/* ═══ PER-ITEM DISCOUNT ═══ */}
      {discountItem && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50 print:hidden">
          <div className="bg-slate-800 rounded-2xl p-6 w-80 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-1 flex items-center gap-2"><Percent className="w-5 h-5" />Item Discount</h2>
            <p className="text-slate-400 text-xs mb-4">{discountItem.quantity}× {discountItem.name} · line KES {(discountItem.unit_price * discountItem.quantity).toLocaleString()}</p>
            <div className="flex gap-2 mb-3">
              <button onClick={() => setDiscountMode('amount')} className={clsx('flex-1 py-2 rounded-lg text-sm font-medium', discountMode === 'amount' ? 'bg-brand-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600')}>KES amount</button>
              <button onClick={() => setDiscountMode('percent')} className={clsx('flex-1 py-2 rounded-lg text-sm font-medium', discountMode === 'percent' ? 'bg-brand-600 text-white' : 'bg-slate-700 text-slate-300 hover:bg-slate-600')}>Percent %</button>
            </div>
            <input autoFocus type="number" min="0" value={discountValue} onChange={e => setDiscountValue(e.target.value)}
              placeholder={discountMode === 'percent' ? 'e.g. 10 (%)' : 'e.g. 50 (KES)'}
              onKeyDown={e => { if (e.key === 'Enter') saveItemDiscount() }}
              className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm mb-2 focus:outline-none focus:border-brand-500" />
            {!!discountValue && (
              <p className="text-slate-400 text-xs mb-3">New line total: KES {Math.max(0, (discountItem.unit_price * discountItem.quantity) - (discountMode === 'percent' ? Math.round(discountItem.unit_price * discountItem.quantity * (parseFloat(discountValue) || 0)) / 100 : (parseFloat(discountValue) || 0))).toLocaleString()}</p>
            )}
            <div className="flex gap-2">
              <button onClick={() => saveItemDiscount()} disabled={savingDiscount} className="btn-primary flex-1">{savingDiscount ? <Spinner size="sm" /> : 'Apply'}</button>
              {discountItem.discount > 0 && <button onClick={() => saveItemDiscount(0)} disabled={savingDiscount} className="btn-secondary">Clear</button>}
              <button onClick={() => { setDiscountItem(null); setDiscountValue(''); setDiscountMode('amount') }} className="btn-secondary">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ═══ MEMBERS POINTS NFC MODAL (Feature-flagged: ENABLE_MEMBERS_PROGRAM) ═══ */}
      {isMembersProgramEnabled() && showMemberPointsModal && orderId && (
        <MemberPointsModal
          orderId={orderId}
          onClose={() => setShowMemberPointsModal(false)}
          onOrderClosed={() => {
            setShowMemberPointsModal(false)
            navigate('/floor')
          }}
        />
      )}
    </div>
  )
}
