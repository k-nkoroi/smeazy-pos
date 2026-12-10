import { useEffect, useState, useRef } from 'react'
import { Plus, Upload, Download, AlertTriangle, Search, Edit2, Package, Tag, ClipboardList, ShoppingCart, Truck, Printer, CheckCircle2, Building, Soup, ChefHat, X, Trash2, Layers, PlayCircle, CheckSquare, RefreshCw, Lock, Power, RotateCcw } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { inventoryApi } from '../lib/api'
import { saveBlob } from '../lib/download'
import { DEPARTMENTS, can } from '../lib/permissions'
import { useAuthStore } from '../hooks/useAuth'
import { Spinner } from '../components/shared/Spinner'
import { syncPublicMenuItemsToSupabase } from '../lib/tableServiceRealtime'
import { formatPosDateTime } from '../lib/clock'

type Tab = 'items' | 'ingredients' | 'categories' | 'processing' | 'expiry' | 'stocktake' | 'orders' | 'suppliers' | 'alerts'

const EMPTY_ITEM = { name: '', sku: '', category_id: '', sale_price: '', cost_price: '', purchase_cost: '', units_per_cost: '1', quantity: '', reorder_level: '5', unit_of_measure: 'unit', image_url: '', tags: '', production_type: 'one_step' }
const EMPTY_SUPPLIER = { name: '', contact_name: '', phone: '', email: '', address: '', notes: '' }

export default function InventoryPage() {
  const roles = useAuthStore(s => s.user?.roles)
  const canEdit = can(roles, 'inventory_edit')
  const [tab, setTab] = useState<Tab>('items')
  const [spoilItem, setSpoilItem] = useState<any | null>(null)
  const [spoilQty, setSpoilQty] = useState('')
  const [spoilReason, setSpoilReason] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [categories, setCategories] = useState<any[]>([])
  const [items, setItems] = useState<any[]>([])
  const [ingredients, setIngredients] = useState<any[]>([])
  const [recipeProduct, setRecipeProduct] = useState<any | null>(null)
  const [recipeData, setRecipeData] = useState<{ is_assembled: boolean; components: any[] }>({ is_assembled: false, components: [] })
  const [recipeLoading, setRecipeLoading] = useState(false)
  const [alerts, setAlerts] = useState<any[]>([])
  const [suppliers, setSuppliers] = useState<any[]>([])
  const [stockTakes, setStockTakes] = useState<any[]>([])
  const [requisitions, setRequisitions] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [activeCat, setActiveCat] = useState('all')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [importLoading, setImportLoading] = useState(false)
  const [syncingCloudMenu, setSyncingCloudMenu] = useState(false)

  // Modals
  const [showAddItem, setShowAddItem] = useState(false)
  const [editItem, setEditItem] = useState<any | null>(null)
  const [itemForm, setItemForm] = useState({ ...EMPTY_ITEM })
  const [showAddCat, setShowAddCat] = useState(false)
  const [editCat, setEditCat] = useState<any | null>(null)
  const [catForm, setCatForm] = useState({ name: '', color: '#6366f1', department: '' })
  const [showAddSupplier, setShowAddSupplier] = useState(false)
  const [editSupplier, setEditSupplier] = useState<any | null>(null)
  const [supplierForm, setSupplierForm] = useState({ ...EMPTY_SUPPLIER })

  // Stock take state
  const [activeStockTake, setActiveStockTake] = useState<any | null>(null)
  const [stCounts, setStCounts] = useState<Record<string, string>>({})

  // Purchase order state
  const [showNewPO, setShowNewPO] = useState(false)
  const [poSupplier, setPoSupplier] = useState('')
  const [poLines, setPoLines] = useState<Record<string, { checked: boolean; qty: string }>>({})
  const [poSelectedItems, setPoSelectedItems] = useState<Record<string, any>>({})
  const [poSearch, setPoSearch] = useState('')
  const [poNotes, setPoNotes] = useState('')
  const [activePO, setActivePO] = useState<any | null>(null)
  const [receiveQtys, setReceiveQtys] = useState<Record<string, string>>({})
  const [receiveExpiries, setReceiveExpiries] = useState<Record<string, string>>({})

  // Batch tracking state
  const [batchesItem, setBatchesItem] = useState<any | null>(null)
  const [batches, setBatches] = useState<any[]>([])
  const [batchesLoading, setBatchesLoading] = useState(false)
  const [newBatchQty, setNewBatchQty] = useState('')
  const [newBatchExpiry, setNewBatchExpiry] = useState('')
  const [editingBatchId, setEditingBatchId] = useState<string | null>(null)
  const [editingBatchExpiry, setEditingBatchExpiry] = useState('')

  // Staged kitchen production state
  const [processItem, setProcessItem] = useState<any | null>(null)
  const [processQty, setProcessQty] = useState('')
  const [completeQty, setCompleteQty] = useState('')
  const [processBusy, setProcessBusy] = useState(false)

  // Inline price editing (Products / Ingredients tables)
  const [priceEdit, setPriceEdit] = useState<{ id: string; field: 'sale_price' | 'cost_price'; value: string } | null>(null)
  const [savingPrice, setSavingPrice] = useState(false)

  // Processing board (dedicated two-stage production screen)
  const [procInputs, setProcInputs] = useState<Record<string, { start: string; done: string }>>({})
  const [procBusyId, setProcBusyId] = useState<string | null>(null)

  // Expiry Check screen
  const [expiryDays, setExpiryDays] = useState('14')
  const [expiring, setExpiring] = useState<any[]>([])
  const [expiryLoading, setExpiryLoading] = useState(false)
  const [expirySearch, setExpirySearch] = useState('')
  const [expiryItem, setExpiryItem] = useState<any | null>(null)
  const [expiryBatches, setExpiryBatches] = useState<any[]>([])
  const [expiryBatchesLoading, setExpiryBatchesLoading] = useState(false)
  const [exNewQty, setExNewQty] = useState('')
  const [exNewExpiry, setExNewExpiry] = useState('')
  const [exEditId, setExEditId] = useState<string | null>(null)
  const [exEditExpiry, setExEditExpiry] = useState('')

  async function load() {
    setLoading(true)
    const [catR, itemR, ingR, alertR, supR, stR, reqR] = await Promise.allSettled([
      inventoryApi.listCategories(true),
      inventoryApi.listItems(undefined, 'product', true),
      inventoryApi.listItems(undefined, 'assembly', true),
      inventoryApi.alerts(),
      inventoryApi.listSuppliers(), inventoryApi.listStockTakes(), inventoryApi.listRequisitions(),
    ])
    if (catR.status === 'fulfilled') setCategories(catR.value.data.data ?? [])
    if (itemR.status === 'fulfilled') setItems(itemR.value.data.data ?? [])
    if (ingR.status === 'fulfilled') setIngredients(ingR.value.data.data ?? [])
    if (alertR.status === 'fulfilled') setAlerts(alertR.value.data.data ?? [])
    if (supR.status === 'fulfilled') setSuppliers(supR.value.data.data ?? [])
    if (stR.status === 'fulfilled') setStockTakes(stR.value.data.data ?? [])
    if (reqR.status === 'fulfilled') setRequisitions(reqR.value.data.data ?? [])
    setLoading(false)
  }

  // Active non-system categories usable for products & filter pills (Accommodation is managed via Accommodation tab)
  const activeProductCategories = categories.filter(
    c => c.is_active !== 0 && !c.is_system && c.department !== 'Accommodation'
  )
  useEffect(() => { load() }, [])
  // Refresh the "expiring soon" list when the Expiry tab is open or its window changes.
  useEffect(() => { if (tab === 'expiry') loadExpiring() /* eslint-disable-next-line */ }, [tab, expiryDays])

  const filtered = items.filter(item => {
    const matchCat = activeCat === 'all' || item.category_id === activeCat
    const matchSearch = !search || item.name.toLowerCase().includes(search.toLowerCase()) || item.sku.toLowerCase().includes(search.toLowerCase())
    return matchCat && matchSearch
  })
  const ingredientsFiltered = ingredients.filter(i => !search || i.name.toLowerCase().includes(search.toLowerCase()) || i.sku?.toLowerCase().includes(search.toLowerCase()))

  const stockStatus = (item: any) => {
    if (item.quantity_on_hand <= 0) return { label: 'Out of stock', cls: 'bg-red-100 text-red-700' }
    if (item.quantity_on_hand <= item.reorder_level) return { label: 'Low stock', cls: 'bg-amber-100 text-amber-700' }
    return { label: 'In stock', cls: 'bg-emerald-100 text-emerald-700' }
  }

  // ── Item handlers ────────────────────────────────────────────────────────
  async function saveItem() {
    if (!itemForm.name.trim()) return toast.error('Item name required')
    // Creating from the Ingredients tab makes an assembly item; otherwise a product.
    const itemType = (editItem as any)?.item_type || (itemForm as any).item_type || (tab === 'ingredients' ? 'assembly' : 'product')
    const isAssembly = itemType === 'assembly'
    const purchaseCostVal = itemForm.purchase_cost !== '' ? parseFloat(itemForm.purchase_cost) : undefined
    const unitsPerCostVal = itemForm.units_per_cost !== '' ? parseFloat(itemForm.units_per_cost) : 1
    if (isAssembly && (!Number.isFinite(unitsPerCostVal) || unitsPerCostVal <= 0)) {
      return toast.error('Per Unit must be greater than 0')
    }
    const payload: any = {
      name: itemForm.name.trim(),
      sku: itemForm.sku.trim() || undefined,
      category_id: itemForm.category_id || undefined,
      item_type: itemType,
      sale_price: isAssembly ? undefined : (itemForm.sale_price !== '' ? parseFloat(itemForm.sale_price) : undefined),
      cost_price: isAssembly
        ? (purchaseCostVal != null && Number.isFinite(purchaseCostVal) ? Number((purchaseCostVal / unitsPerCostVal).toFixed(2)) : undefined)
        : (itemForm.cost_price !== '' ? parseFloat(itemForm.cost_price) : undefined),
      purchase_cost: isAssembly ? purchaseCostVal : undefined,
      units_per_cost: isAssembly ? unitsPerCostVal : undefined,
      quantity: itemForm.quantity ? parseFloat(itemForm.quantity) : 0,
      reorder_level: parseFloat(itemForm.reorder_level || '5'),
      unit_of_measure: itemForm.unit_of_measure,
      image_url: itemForm.image_url || undefined,
      tags: itemForm.tags || undefined,
      production_type: !isAssembly ? (itemForm.production_type || 'one_step') : undefined,
    }
    try {
      if (editItem) { await inventoryApi.updateItem(editItem.id, payload); toast.success('Saved'); setEditItem(null) }
      else { await inventoryApi.createItem(payload); toast.success(isAssembly ? 'Ingredient added' : 'Product added'); setShowAddItem(false) }
      setItemForm({ ...EMPTY_ITEM }); load()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to save item') }
  }
  function openEditItem(it: any) {
    setEditItem(it)
    const pCost = it.purchase_cost ?? it.cost_price
    const upc = it.units_per_cost != null && it.units_per_cost > 0 ? it.units_per_cost : 1
    setItemForm({
      name: it.name,
      sku: it.sku,
      category_id: it.category_id ?? '',
      sale_price: it.sale_price?.toString() ?? '',
      cost_price: it.cost_price?.toString() ?? '',
      purchase_cost: pCost != null ? String(pCost) : '',
      units_per_cost: String(upc),
      quantity: it.quantity_on_hand.toString(),
      reorder_level: it.reorder_level.toString(),
      unit_of_measure: it.unit_of_measure,
      image_url: it.image_url ?? '',
      tags: it.tags ?? '',
      production_type: it.production_type || 'one_step',
    })
  }

  // ── Batch handlers ───────────────────────────────────────────────────────
  async function openBatches(item: any) {
    setBatchesItem(item); setBatchesLoading(true); setNewBatchQty(''); setNewBatchExpiry('')
    const res = await inventoryApi.listBatches(item.id).catch(() => null)
    setBatches(res?.data.data ?? [])
    setBatchesLoading(false)
  }
  async function createBatch() {
    const q = parseFloat(newBatchQty)
    if (isNaN(q) || q <= 0) return toast.error('Enter a valid quantity')
    try {
      await inventoryApi.createBatch(batchesItem.id, { quantity: q, expiry_date: newBatchExpiry || undefined })
      toast.success('Batch recorded'); setNewBatchQty(''); setNewBatchExpiry('')
      openBatches(batchesItem); load()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to record batch') }
  }
  async function saveBatchExpiry(batchId: string) {
    try {
      await inventoryApi.updateBatch(batchId, { expiry_date: editingBatchExpiry || undefined })
      setEditingBatchId(null)
      openBatches(batchesItem)
    } catch { toast.error('Failed to update batch') }
  }

  // ── Inline price editing ─────────────────────────────────────────────────
  function commitPrice() {
    if (!priceEdit) return
    const v = parseFloat(priceEdit.value)
    const { id, field } = priceEdit
    setPriceEdit(null)
    if (isNaN(v) || v < 0) return
    setSavingPrice(true)
    inventoryApi.updatePrice(id, { [field]: v } as any)
      .then(res => {
        const updated = res.data.data
        setItems(list => list.map(it => it.id === updated.id ? { ...it, ...updated } : it))
        setIngredients(list => list.map(it => it.id === updated.id ? { ...it, ...updated } : it))
        toast.success('Price updated')
      })
      .catch((e: any) => toast.error(e.response?.data?.error?.message ?? 'Failed to update price'))
      .finally(() => setSavingPrice(false))
  }
  function renderPrice(item: any, field: 'sale_price' | 'cost_price') {
    const val = item[field]
    const display = val != null ? `KES ${val.toLocaleString()}` : '—'
    if (!canEdit) return <span className={field === 'cost_price' ? 'text-slate-500' : ''}>{display}</span>
    const editing = priceEdit && priceEdit.id === item.id && priceEdit.field === field
    if (editing) {
      return <input autoFocus type="number" min="0" step="any" className="input py-1 w-24 text-sm"
        value={priceEdit!.value}
        onChange={e => setPriceEdit(p => p ? { ...p, value: e.target.value } : p)}
        onBlur={commitPrice}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitPrice() } if (e.key === 'Escape') setPriceEdit(null) }} />
    }
    return <button disabled={savingPrice} onClick={() => setPriceEdit({ id: item.id, field, value: val != null ? String(val) : '' })}
      className={clsx('hover:underline decoration-dotted text-left', field === 'cost_price' && 'text-slate-500')} title="Click to edit price (logged)">{display}</button>
  }

  // ── Two-stage Processing board ───────────────────────────────────────────
  const stagedItems = items.filter(i => i.is_assembled && i.production_type === 'staged')
  function setProcInput(id: string, key: 'start' | 'done', v: string) {
    setProcInputs(p => {
      const cur = p[id] ?? { start: '', done: '' }
      return { ...p, [id]: { ...cur, [key]: v } }
    })
  }
  async function procStart(item: any) {
    const q = parseFloat(procInputs[item.id]?.start ?? '')
    if (isNaN(q) || q <= 0) return toast.error('Enter a quantity to start')
    setProcBusyId(item.id)
    try { await inventoryApi.processBatch(item.id, { quantity: q }); toast.success(`Started ${q} × ${item.name}`); setProcInput(item.id, 'start', ''); load() }
    catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to start processing') }
    finally { setProcBusyId(null) }
  }
  async function procComplete(item: any) {
    const q = parseFloat(procInputs[item.id]?.done ?? '')
    if (isNaN(q) || q <= 0) return toast.error('Enter a quantity to complete')
    setProcBusyId(item.id)
    try { await inventoryApi.completeProcessing(item.id, { quantity: q }); toast.success(`${q} × ${item.name} now ready to sell`); setProcInput(item.id, 'done', ''); load() }
    catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to complete processing') }
    finally { setProcBusyId(null) }
  }

  // ── Expiry Check ─────────────────────────────────────────────────────────
  async function loadExpiring() {
    setExpiryLoading(true)
    const r = await inventoryApi.expiringBatches(parseInt(expiryDays) || 14).catch(() => null)
    setExpiring(r?.data.data ?? [])
    setExpiryLoading(false)
  }
  async function openExpiryItem(item: any) {
    setExpiryItem(item); setExpiryBatchesLoading(true); setExNewQty(''); setExNewExpiry(''); setExEditId(null)
    const r = await inventoryApi.listBatches(item.id).catch(() => null)
    setExpiryBatches(r?.data.data ?? [])
    setExpiryBatchesLoading(false)
  }
  async function exAddBatch() {
    if (!expiryItem) return
    const q = parseFloat(exNewQty)
    if (isNaN(q) || q <= 0) return toast.error('Enter a valid quantity')
    try {
      await inventoryApi.createBatch(expiryItem.id, { quantity: q, expiry_date: exNewExpiry || undefined })
      toast.success('Batch recorded'); setExNewQty(''); setExNewExpiry('')
      openExpiryItem(expiryItem); loadExpiring()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to record batch') }
  }
  async function exSaveExpiry(id: string) {
    try { await inventoryApi.updateBatch(id, { expiry_date: exEditExpiry || undefined }); setExEditId(null); openExpiryItem(expiryItem); loadExpiring() }
    catch { toast.error('Failed to update batch') }
  }

  // ── Staged production handlers ───────────────────────────────────────────
  function openProcess(item: any) { setProcessItem(item); setProcessQty(''); setCompleteQty('') }
  async function submitProcess() {
    const q = parseFloat(processQty)
    if (isNaN(q) || q <= 0) return toast.error('Enter a valid quantity')
    setProcessBusy(true)
    try {
      const res = await inventoryApi.processBatch(processItem.id, { quantity: q })
      toast.success(`Started processing ${q} × ${processItem.name}`)
      setProcessItem(res.data.data); setProcessQty(''); load()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to start processing') }
    finally { setProcessBusy(false) }
  }
  async function submitCompleteProcessing() {
    const q = parseFloat(completeQty)
    if (isNaN(q) || q <= 0) return toast.error('Enter a valid quantity')
    setProcessBusy(true)
    try {
      const res = await inventoryApi.completeProcessing(processItem.id, { quantity: q })
      toast.success(`${q} × ${processItem.name} now ready to sell`)
      setProcessItem(res.data.data); setCompleteQty(''); load()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to complete processing') }
    finally { setProcessBusy(false) }
  }
  async function adjustStock(item: any) {
    const delta = prompt(`Adjust stock for "${item.name}" (current: ${item.quantity_on_hand})\nEnter +/- amount:`)
    if (!delta) return
    const n = parseFloat(delta)
    if (isNaN(n)) return toast.error('Invalid number')
    await inventoryApi.adjustStock(item.id, { delta: n, reason: 'manual adjustment' })
    toast.success('Stock adjusted'); load()
  }
  async function submitSpoil() {
    if (!spoilItem) return
    const q = parseFloat(spoilQty)
    if (isNaN(q) || q <= 0) return toast.error('Enter a valid quantity')
    try {
      await inventoryApi.recordSpoil(spoilItem.id, { quantity: q, reason: spoilReason || 'spoilage' })
      toast.success('Spoilage recorded')
      setSpoilItem(null); setSpoilQty(''); setSpoilReason(''); load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to record spoilage')
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  function toggleSelectAll(list: any[]) {
    const listIds = list.map(i => i.id)
    const allSelected = listIds.length > 0 && listIds.every(id => selectedIds.has(id))
    setSelectedIds(prev => {
      const n = new Set(prev)
      if (allSelected) listIds.forEach(id => n.delete(id))
      else listIds.forEach(id => n.add(id))
      return n
    })
  }
  async function bulkDelete() {
    if (selectedIds.size === 0) return
    if (!confirm(`Delete ${selectedIds.size} selected item(s)? They'll be removed from the list and POS, but past sales/stock history is kept.`)) return
    setBulkDeleting(true)
    try {
      const res = await inventoryApi.bulkDeleteItems(Array.from(selectedIds))
      toast.success(`${res.data.data.deactivated} item(s) deleted`)
      setSelectedIds(new Set())
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to delete items')
    } finally { setBulkDeleting(false) }
  }

  async function openRecipe(product: any) {
    setRecipeProduct(product); setRecipeLoading(true)
    try {
      const res = await inventoryApi.getRecipe(product.id)
      const r = res.data.data
      setRecipeData({ is_assembled: r.is_assembled, components: r.components.map((c: any) => ({ ingredient_id: c.ingredient_id, quantity: c.quantity })) })
    } catch { setRecipeData({ is_assembled: false, components: [] }) }
    finally { setRecipeLoading(false) }
  }
  async function saveRecipe() {
    if (!recipeProduct) return
    try {
      await inventoryApi.setRecipe(recipeProduct.id, recipeData)
      toast.success('Recipe saved'); setRecipeProduct(null); load()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to save recipe') }
  }
  function addComponent() { setRecipeData(p => ({ ...p, components: [...p.components, { ingredient_id: '', quantity: 1 }] })) }
  function updateComponent(i: number, field: string, value: any) {
    setRecipeData(p => ({ ...p, components: p.components.map((c, idx) => idx === i ? { ...c, [field]: value } : c) }))
  }
  function removeComponent(i: number) { setRecipeData(p => ({ ...p, components: p.components.filter((_, idx) => idx !== i) })) }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; if (!file) return
    setImportLoading(true)
    try {
      const text = await file.text()
      const res = await inventoryApi.importCsv(text)
      const d = res.data.data
      toast.success(`${d.imported} new, ${d.updated} updated${d.skipped ? `, ${d.skipped} skipped` : ''}`)
      load()
    } catch { toast.error('Import failed') }
    finally { setImportLoading(false); if (fileInputRef.current) fileInputRef.current.value = '' }
  }
  async function handleExport() {
    const res = await inventoryApi.exportCsv().catch(() => null); if (!res) return toast.error('Export failed')
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: 'text/csv' })
    const ok = await saveBlob('smeazy_inventory.csv', blob)
    if (ok) toast.success('Inventory exported')
  }

  async function handleSyncMenuToCloud() {
    setSyncingCloudMenu(true)
    try {
      const sellable = items.filter((it: any) => it.sale_price != null && it.sale_price > 0)
      const payload = sellable.map((it: any) => ({
        pos_item_id: String(it.id),
        name: String(it.name),
        category: String(it.category_name || 'General'),
        description: it.tags || null,
        price_kes: Number(it.sale_price || 0),
        is_available: it.is_assembled && it.production_type === 'one_step' ? true : Number(it.quantity_on_hand || 0) > 0,
        image_url: it.image_url || null,
      }))
      const result = await syncPublicMenuItemsToSupabase(payload)
      if (!result.configured) {
        toast.error(result.error || 'Supabase env vars not configured')
      } else if (result.error) {
        toast.error(`Cloud menu sync failed: ${result.error}`)
      } else {
        toast.success(`Synced ${result.synced} menu items to QR Cloud!`)
      }
    } catch (e: any) {
      toast.error(e?.message || 'Failed to sync menu to cloud')
    } finally {
      setSyncingCloudMenu(false)
    }
  }

  // ── Supplier handlers ────────────────────────────────────────────────────
  async function saveSupplier() {
    if (!supplierForm.name.trim()) return toast.error('Supplier name required')
    try {
      if (editSupplier) { await inventoryApi.updateSupplier(editSupplier.id, supplierForm); toast.success('Supplier updated'); setEditSupplier(null) }
      else { await inventoryApi.createSupplier(supplierForm); toast.success('Supplier created'); setShowAddSupplier(false) }
      setSupplierForm({ ...EMPTY_SUPPLIER }); load()
    } catch { toast.error('Failed to save supplier') }
  }

  // ── Stock take handlers ──────────────────────────────────────────────────
  async function startStockTake(scope: 'counter' | 'kitchen') {
    try {
      const res = await inventoryApi.startStockTake({ scope, notes: undefined })
      toast.success(
        scope === 'kitchen'
          ? `Started Kitchen stock take (${res.data.data.lines.length} ingredient(s))`
          : `Started Counter stock take (${res.data.data.lines.length} product(s))`
      )
      setActiveStockTake(res.data.data); setStCounts({}); load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to start stock take')
    }
  }
  async function openStockTake(id: string) {
    const res = await inventoryApi.getStockTake(id).catch(() => null)
    if (res) {
      setActiveStockTake(res.data.data)
      const counts: Record<string, string> = {}
      for (const l of res.data.data.lines) if (l.counted_qty != null) counts[l.id] = String(l.counted_qty)
      setStCounts(counts)
    }
  }
  async function saveCount(lineId: string) {
    const v = parseFloat(stCounts[lineId])
    if (isNaN(v)) return
    await inventoryApi.countLine(lineId, { counted_qty: v }).catch((e: any) => {
      toast.error(e.response?.data?.error?.message ?? 'Failed to save count')
    })
    const res = await inventoryApi.getStockTake(activeStockTake.id).catch(() => null)
    if (res) setActiveStockTake(res.data.data)
  }
  async function completeStockTake() {
    const isKitchen = activeStockTake?.scope === 'kitchen'
    const msg = isKitchen
      ? 'Complete this Kitchen stock take? Counted ingredient quantities will update and automatically recalculate all recipe-linked Kitchen products.'
      : 'Complete this Counter stock take? Counted quantities will replace current product stock levels.'
    if (!confirm(msg)) return
    try {
      const res = await inventoryApi.completeStockTake(activeStockTake.id)
      const d = res.data.data
      if (isKitchen && d.synced_kitchen_products != null) {
        toast.success(`Kitchen stock take completed — ${d.synced_kitchen_products} recipe-linked kitchen product(s) recalculated`)
      } else {
        toast.success('Stock take completed — inventory updated')
      }
      setActiveStockTake(d); load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to complete stock take')
    }
  }

  // ── Category deactivate / delete handlers ────────────────────────────────
  async function toggleCategoryActive(cat: any) {
    const nextActive = cat.is_active === 0
    if (!nextActive && !confirm(`Deactivate category "${cat.name}"? It will be hidden from active filters and POS until reactivated.`)) return
    try {
      await inventoryApi.updateCategory(cat.id, { is_active: nextActive })
      toast.success(nextActive ? `Category "${cat.name}" reactivated` : `Category "${cat.name}" deactivated`)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to update category')
    }
  }

  async function deleteCategory(cat: any) {
    const count = items.filter(i => i.category_id === cat.id).length
    const msg = count > 0
      ? `Permanently delete category "${cat.name}"? Its ${count} item(s) will become uncategorized.`
      : `Permanently delete category "${cat.name}"?`
    if (!confirm(msg)) return
    try {
      await inventoryApi.deleteCategory(cat.id)
      toast.success(`Deleted category "${cat.name}"`)
      if (activeCat === cat.id) setActiveCat('all')
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to delete category')
    }
  }
  async function deleteDraftStockTake(stId: string, e?: React.MouseEvent) {
    e?.stopPropagation()
    if (!confirm('Delete this pending draft stock take? Any unfinalised counts in this draft will be discarded.')) return
    try {
      await inventoryApi.deleteStockTake(stId)
      toast.success('Draft stock take deleted')
      if (activeStockTake?.id === stId) setActiveStockTake(null)
      load()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to delete draft stock take')
    }
  }

  // ── PO handlers ──────────────────────────────────────────────────────────
  function openNewPO() {
    // Start empty — the user searches for exactly what they want to order,
    // rather than being pre-populated with every low-stock item.
    setPoLines({}); setPoSelectedItems({}); setPoSearch(''); setPoSupplier(''); setPoNotes(''); setShowNewPO(true)
  }
  // Search across both products and ingredients (kitchen POs are for ingredients).
  const poSearchPool = [...items, ...ingredients]
  const poSearchResults = poSearch.trim().length === 0 ? [] : poSearchPool
    .filter(i => !poLines[i.id] && (i.name.toLowerCase().includes(poSearch.toLowerCase()) || i.sku?.toLowerCase().includes(poSearch.toLowerCase())))
    .slice(0, 8)
  function addPoLine(item: any) {
    setPoLines(p => ({ ...p, [item.id]: { checked: true, qty: '1' } }))
    setPoSelectedItems(p => ({ ...p, [item.id]: item }))
    setPoSearch('')
  }
  function removePoLine(id: string) {
    setPoLines(p => { const n = { ...p }; delete n[id]; return n })
    setPoSelectedItems(p => { const n = { ...p }; delete n[id]; return n })
  }
  async function createPO() {
    const selectedIds = Object.keys(poLines).filter(id => poLines[id]?.checked)
    if (selectedIds.length === 0) return toast.error('Search for and add at least one item')
    const lines = selectedIds.map(id => {
      const it = poSelectedItems[id]
      return {
        item_id: id, item_name: it.name, item_sku: it.sku,
        unit_of_measure: it.unit_of_measure,
        requested_qty: parseFloat(poLines[id].qty) || 1,
        unit_cost: it.cost_price ?? undefined,
      }
    })
    try {
      const res = await inventoryApi.createRequisition({ supplier_id: poSupplier || undefined, notes: poNotes || undefined, lines })
      await inventoryApi.submitRequisition(res.data.data.id)
      toast.success(`Purchase order ${res.data.data.ref_number} created`)
      setShowNewPO(false); load()
    } catch { toast.error('Failed to create PO') }
  }
  async function openPO(id: string) {
    const res = await inventoryApi.getRequisition(id).catch(() => null)
    if (res) {
      setActivePO(res.data.data)
      const qtys: Record<string, string> = {}
      for (const l of res.data.data.lines) qtys[l.id] = String(l.received_qty || l.requested_qty)
      setReceiveQtys(qtys)
      setReceiveExpiries({})
    }
  }
  async function receivePOLine(lineId: string) {
    const qty = parseFloat(receiveQtys[lineId])
    if (isNaN(qty) || qty < 0) return toast.error('Invalid quantity')
    await inventoryApi.receiveLine(lineId, { received_qty: qty, expiry_date: receiveExpiries[lineId] || undefined }).catch(() => null)
    toast.success('Stock updated' + (receiveExpiries[lineId] ? ' · batch recorded with expiry' : ' · batch recorded'))
    openPO(activePO.id); load()
  }

  const TABS: { key: Tab; label: string; icon: any; badge?: number }[] = [
    { key: 'items', label: 'Products', icon: Package },
    { key: 'ingredients', label: 'Ingredients', icon: Soup },
    { key: 'categories', label: 'Categories', icon: Tag },
    { key: 'processing', label: 'Processing', icon: PlayCircle, badge: stagedItems.filter(i => i.wip_quantity > 0).length },
    { key: 'expiry', label: 'Expiry', icon: Layers, badge: expiring.length },
    { key: 'stocktake', label: 'Stock Take', icon: ClipboardList },
    { key: 'orders', label: 'Purchase Orders', icon: ShoppingCart },
    { key: 'suppliers', label: 'Suppliers', icon: Building },
    { key: 'alerts', label: 'Alerts', icon: AlertTriangle, badge: alerts.length },
  ]

  return (
    <Layout>
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold">Inventory</h1>
          <p className="text-slate-500 text-sm mt-0.5">{items.length} items · {suppliers.length} suppliers · {alerts.length} low stock</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          {canEdit && <>
            <input type="file" ref={fileInputRef} accept=".csv" onChange={handleImport} className="hidden" />
            <button onClick={() => fileInputRef.current?.click()} disabled={importLoading} className="btn-secondary flex items-center gap-2">
              {importLoading ? <Spinner size="sm" /> : <Upload className="w-4 h-4" />} Import CSV
            </button>
            <button onClick={handleExport} className="btn-secondary flex items-center gap-2"><Download className="w-4 h-4" /> Export CSV</button>
            <button onClick={handleSyncMenuToCloud} disabled={syncingCloudMenu} className="btn-secondary flex items-center gap-2 border-emerald-300 text-emerald-700 hover:bg-emerald-50" title="Push current POS menu items, prices, and stock availability to Supabase public_menu_items for the QR Digital Menu">
              {syncingCloudMenu ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />} Sync Menu to QR Cloud
            </button>
            <button onClick={() => setShowAddItem(true)} className="btn-primary flex items-center gap-2"><Plus className="w-4 h-4" /> Add Item</button>
          </>}
          {!canEdit && <span className="text-xs text-slate-400 self-center">View-only · levels adjust via sales &amp; spoils</span>}
        </div>
      </div>

      <div className="flex gap-1 mb-5 flex-wrap">
        {TABS.map(({ key, label, icon: Icon, badge }) => (
          <button key={key} onClick={() => { setTab(key); setActiveStockTake(null); setActivePO(null); setSelectedIds(new Set()) }}
            className={clsx('flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors',
              tab === key ? 'bg-brand-600 text-white' : 'text-slate-600 hover:bg-slate-200')}>
            <Icon className="w-4 h-4" />{label}
            {badge != null && badge > 0 && <span className="bg-red-500 text-white text-xs px-1.5 rounded-full">{badge}</span>}
          </button>
        ))}
      </div>

      {loading ? <div className="flex justify-center pt-12"><Spinner size="lg" /></div> : (
        <>
          {/* ═══ ITEMS ═══ */}
          {tab === 'items' && (
            <>
              <div className="flex gap-3 mb-5 flex-wrap">
                <div className="relative flex-1 max-w-xs">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input value={search} onChange={e => setSearch(e.target.value)} className="input pl-9" placeholder="Search items, SKU..." />
                </div>
                <div className="flex gap-1 flex-wrap">
                  <button onClick={() => setActiveCat('all')} className={clsx('px-3 py-1.5 rounded-lg text-sm', activeCat === 'all' ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600')}>All</button>
                  {activeProductCategories.map(cat => (
                    <button key={cat.id} onClick={() => setActiveCat(cat.id)} className={clsx('px-3 py-1.5 rounded-lg text-sm', activeCat === cat.id ? 'text-white' : 'text-slate-600')}
                      style={activeCat === cat.id ? { backgroundColor: cat.color } : { backgroundColor: '#f1f5f9' }}>{cat.name}</button>
                  ))}
                  {canEdit && (
                    <button onClick={() => { setEditCat(null); setCatForm({ name: '', color: '#6366f1', department: '' }); setShowAddCat(true) }} className="px-3 py-1.5 rounded-lg text-sm bg-slate-100 text-slate-600 hover:bg-slate-200">+ Category</button>
                  )}
                </div>
              </div>
              {canEdit && selectedIds.size > 0 && (
                <div className="flex items-center gap-3 mb-4 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5">
                  <span className="text-sm font-medium text-red-700">{selectedIds.size} selected</span>
                  <button onClick={bulkDelete} disabled={bulkDeleting} className="flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white text-sm font-medium px-3 py-1.5 rounded-lg disabled:opacity-50">
                    {bulkDeleting ? <Spinner size="sm" /> : <Trash2 className="w-3.5 h-3.5" />} Delete Selected
                  </button>
                  <button onClick={() => setSelectedIds(new Set())} className="text-sm text-slate-500 hover:text-slate-700">Clear</button>
                </div>
              )}
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {canEdit && <th className="px-4 py-3 w-8"><input type="checkbox" checked={filtered.length > 0 && filtered.every(i => selectedIds.has(i.id))} onChange={() => toggleSelectAll(filtered)} className="w-4 h-4 rounded cursor-pointer" /></th>}
                    {['Item', 'SKU', 'Category', 'Price', 'Cost', 'Stock', 'Status', 'Actions'].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {filtered.map(item => {
                      const ss = stockStatus(item); return (
                        <tr key={item.id} className={clsx('hover:bg-slate-50', selectedIds.has(item.id) && 'bg-brand-50/50')}>
                          {canEdit && <td className="px-4 py-3"><input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleSelect(item.id)} className="w-4 h-4 rounded cursor-pointer" /></td>}
                          <td className="px-4 py-3 font-medium">{item.name}</td>
                          <td className="px-4 py-3 text-slate-500 font-mono text-xs">{item.sku}</td>
                          <td className="px-4 py-3">{item.category_name ? <span className="px-2 py-1 rounded-full text-xs bg-slate-100 text-slate-700">{item.category_name}</span> : '—'}</td>
                          <td className="px-4 py-3 font-semibold">{renderPrice(item, 'sale_price')}</td>
                          <td className="px-4 py-3">{renderPrice(item, 'cost_price')}</td>
                          <td className="px-4 py-3">
                            {item.is_unmanaged ? (
                              <button
                                type="button"
                                onClick={() => canEdit && openRecipe(item)}
                                title="Kitchen item has no recipe linked — click to link ingredients"
                                className={clsx(
                                  'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-300',
                                  canEdit && 'hover:bg-amber-200 cursor-pointer'
                                )}
                              >
                                <AlertTriangle className="w-3 h-3" /> Unmanaged
                              </button>
                            ) : item.is_assembled && item.production_type === 'one_step' ? (
                              <div>
                                <span className="font-semibold text-slate-800">{item.quantity_on_hand} {item.unit_of_measure}</span>
                                <span className="block text-[10px] text-orange-600 font-medium">via recipe</span>
                              </div>
                            ) : canEdit ? (
                              <button onClick={() => adjustStock(item)} className="font-semibold hover:underline">{item.quantity_on_hand} {item.unit_of_measure}</button>
                            ) : (
                              <button onClick={() => setSpoilItem(item)} title="Record spoilage" className="font-semibold hover:underline decoration-dotted">{item.quantity_on_hand} {item.unit_of_measure}</button>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-col gap-1 items-start">
                              {item.is_unmanaged ? (
                                <span className="px-2 py-1 rounded-full text-xs font-medium bg-amber-100 text-amber-800">Link recipe</span>
                              ) : item.is_assembled
                                ? <span className="px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-700">{item.production_type === 'staged' ? 'Staged' : 'Recipe-linked'}</span>
                                : <span className={clsx('px-2 py-1 rounded-full text-xs font-medium', ss.cls)}>{ss.label}</span>}
                              {item.is_assembled && item.production_type === 'staged' && item.wip_quantity > 0 &&
                                <span className="text-xs text-blue-600">{item.wip_quantity} processing</span>}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1">
                              <button onClick={() => openEditItem(item)} className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700" title="Edit"><Edit2 className="w-4 h-4" /></button>
                              {canEdit && <button onClick={() => openRecipe(item)} className="p-1.5 rounded hover:bg-orange-100 text-slate-400 hover:text-orange-600" title="Recipe / ingredients"><ChefHat className="w-4 h-4" /></button>}
                              <button onClick={() => openBatches(item)} className="p-1.5 rounded hover:bg-indigo-100 text-slate-400 hover:text-indigo-600" title="Batches &amp; expiry"><Layers className="w-4 h-4" /></button>
                              {item.is_assembled && item.production_type === 'staged' &&
                                <button onClick={() => openProcess(item)} className="p-1.5 rounded hover:bg-blue-100 text-slate-400 hover:text-blue-600" title="Process / complete production"><PlayCircle className="w-4 h-4" /></button>}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                    {filtered.length === 0 && <tr><td colSpan={canEdit ? 9 : 8} className="px-4 py-12 text-center text-slate-400">No items found</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* ═══ INGREDIENTS (assembly items) ═══ */}
          {tab === 'ingredients' && (
            <>
              <div className="flex items-center justify-between mb-4">
                <p className="text-sm text-slate-500">Raw kitchen stock. Ingredients are consumed automatically when assembled products are sold or spoiled. Purchase orders restock ingredients.</p>
                {canEdit && (
                  <button onClick={() => { setItemForm({ ...EMPTY_ITEM, item_type: 'assembly' } as any); setShowAddItem(true) }} className="btn-primary flex items-center gap-2 shrink-0">
                    <Plus className="w-4 h-4" /> Add Ingredient
                  </button>
                )}
              </div>
              {canEdit && selectedIds.size > 0 && (
                <div className="flex items-center gap-3 mb-4 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5">
                  <span className="text-sm font-medium text-red-700">{selectedIds.size} selected</span>
                  <button onClick={bulkDelete} disabled={bulkDeleting} className="flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white text-sm font-medium px-3 py-1.5 rounded-lg disabled:opacity-50">
                    {bulkDeleting ? <Spinner size="sm" /> : <Trash2 className="w-3.5 h-3.5" />} Delete Selected
                  </button>
                  <button onClick={() => setSelectedIds(new Set())} className="text-sm text-slate-500 hover:text-slate-700">Clear</button>
                </div>
              )}
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {canEdit && <th className="px-4 py-3 w-8"><input type="checkbox" checked={ingredientsFiltered.length > 0 && ingredientsFiltered.every(i => selectedIds.has(i.id))} onChange={() => toggleSelectAll(ingredientsFiltered)} className="w-4 h-4 rounded cursor-pointer" /></th>}
                    {['Ingredient', 'SKU', 'Unit', 'Cost / Pack', 'CoG / Unit', 'On Hand', 'Status', 'Actions'].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {ingredientsFiltered.map(item => {
                      const ss = stockStatus(item)
                      const pCost = item.purchase_cost ?? item.cost_price
                      const upc = item.units_per_cost && item.units_per_cost > 0 ? item.units_per_cost : 1
                      return (
                        <tr key={item.id} className={clsx('hover:bg-slate-50', selectedIds.has(item.id) && 'bg-brand-50/50')}>
                          {canEdit && <td className="px-4 py-3"><input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleSelect(item.id)} className="w-4 h-4 rounded cursor-pointer" /></td>}
                          <td className="px-4 py-3 font-medium">{item.name}</td>
                          <td className="px-4 py-3 text-slate-500 font-mono text-xs">{item.sku}</td>
                          <td className="px-4 py-3 text-slate-500">{item.unit_of_measure}</td>
                          <td className="px-4 py-3 text-slate-600 text-xs">
                            {pCost != null ? `KES ${Number(pCost).toLocaleString()} / ${upc} ${item.unit_of_measure}` : '—'}
                          </td>
                          <td className="px-4 py-3 font-semibold text-emerald-700">
                            {item.cost_price != null ? `KES ${Number(item.cost_price).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}
                          </td>
                          <td className="px-4 py-3">
                            {canEdit
                              ? <button onClick={() => adjustStock(item)} className="font-semibold hover:underline">{item.quantity_on_hand} {item.unit_of_measure}</button>
                              : <button onClick={() => setSpoilItem(item)} title="Record spoilage" className="font-semibold hover:underline decoration-dotted">{item.quantity_on_hand} {item.unit_of_measure}</button>}
                          </td>
                          <td className="px-4 py-3"><span className={clsx('px-2 py-1 rounded-full text-xs font-medium', ss.cls)}>{ss.label}</span></td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1">
                              {canEdit && <button onClick={() => openEditItem(item)} className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700" title="Edit"><Edit2 className="w-4 h-4" /></button>}
                              <button onClick={() => openBatches(item)} className="p-1.5 rounded hover:bg-indigo-100 text-slate-400 hover:text-indigo-600" title="Batches &amp; expiry"><Layers className="w-4 h-4" /></button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                    {ingredientsFiltered.length === 0 && <tr><td colSpan={canEdit ? 9 : 8} className="px-4 py-12 text-center text-slate-400">No ingredients yet. Add raw kitchen stock here, then attach it to products via recipes.</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* ═══ CATEGORIES ═══ */}
          {tab === 'categories' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {categories.map(cat => {
                const count = items.filter(i => i.category_id === cat.id).length
                const isSystemAccom = !!cat.is_system || cat.department === 'Accommodation' || cat.name?.toLowerCase() === 'accommodation'
                const isInactive = cat.is_active === 0
                return (
                  <div key={cat.id} className={clsx('card p-5 flex items-center gap-3', isInactive && 'opacity-60 bg-slate-50')}>
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0" style={{ backgroundColor: (cat.color || '#6366f1') + '22' }}>
                      {isSystemAccom ? <Lock className="w-5 h-5" style={{ color: cat.color || '#0ea5e9' }} /> : <Tag className="w-5 h-5" style={{ color: cat.color || '#6366f1' }} />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="font-semibold truncate">{cat.name}</p>
                        {isInactive && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-600 uppercase">Inactive</span>}
                      </div>
                      <p className="text-xs text-slate-400">
                        {isSystemAccom
                          ? 'Managed via Accommodation tab'
                          : `${count} items${cat.department ? ` · ${cat.department}` : ' · All registers'}`}
                      </p>
                    </div>
                    {canEdit && !isSystemAccom && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          onClick={() => { setEditCat(cat); setCatForm({ name: cat.name, color: cat.color || '#6366f1', department: cat.department || '' }); setShowAddCat(true) }}
                          className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700"
                          title="Edit category"
                        >
                          <Edit2 className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => toggleCategoryActive(cat)}
                          className={clsx('p-1.5 rounded', isInactive ? 'hover:bg-emerald-50 text-emerald-600' : 'hover:bg-amber-50 text-slate-400 hover:text-amber-600')}
                          title={isInactive ? 'Reactivate category' : 'Deactivate category'}
                        >
                          {isInactive ? <RotateCcw className="w-4 h-4" /> : <Power className="w-4 h-4" />}
                        </button>
                        <button
                          onClick={() => deleteCategory(cat)}
                          className="p-1.5 rounded hover:bg-red-50 text-slate-400 hover:text-red-600"
                          title="Delete category"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
              {canEdit && (
                <button onClick={() => { setEditCat(null); setCatForm({ name: '', color: '#6366f1', department: '' }); setShowAddCat(true) }} className="card p-5 border-dashed border-2 flex items-center justify-center gap-2 text-slate-400 hover:text-brand-600 hover:border-brand-300 transition-colors">
                  <Plus className="w-5 h-5" /> Add Category
                </button>
              )}
            </div>
          )}

          {/* ═══ PROCESSING (two-stage production board) ═══ */}
          {tab === 'processing' && (
            <>
              <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
                <p className="text-slate-500 text-sm max-w-2xl">Staged kitchen items have a "processing" stage between raw ingredients and ready-to-sell stock (e.g. samosas being formed, then fried). <strong>Start</strong> deducts the recipe's raw ingredients and moves units into processing; <strong>Complete</strong> moves finished units into sellable stock. Every step adjusts inventory in real time.</p>
              </div>
              {stagedItems.length === 0 ? (
                <div className="card p-12 text-center text-slate-400">
                  <PlayCircle className="w-12 h-12 mx-auto mb-3 opacity-30" />
                  <p className="font-medium text-slate-500">No staged items yet</p>
                  <p className="text-sm mt-1">In Products, edit an item and set its <em>Kitchen Production Type</em> to <em>Staged</em>, then give it a recipe. It'll appear here.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
                  {stagedItems.map(item => (
                    <div key={item.id} className="card p-5">
                      <div className="flex items-center justify-between mb-3">
                        <p className="font-semibold truncate">{item.name}</p>
                        <span className="text-xs text-slate-400">{item.category_name ?? '—'}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-3 mb-4">
                        <div className="bg-blue-50 rounded-xl p-3 text-center">
                          <p className="text-xs text-slate-500">Processing</p>
                          <p className="font-bold text-lg text-blue-700">{item.wip_quantity} {item.unit_of_measure}</p>
                        </div>
                        <div className="bg-emerald-50 rounded-xl p-3 text-center">
                          <p className="text-xs text-slate-500">Ready to sell</p>
                          <p className="font-bold text-lg text-emerald-700">{item.quantity_on_hand} {item.unit_of_measure}</p>
                        </div>
                      </div>
                      {canEdit ? (
                        <div className="space-y-2">
                          <div className="flex gap-2">
                            <input type="number" min="0" step="any" className="input py-1.5 flex-1 text-sm" placeholder="Start qty"
                              value={procInputs[item.id]?.start ?? ''} onChange={e => setProcInput(item.id, 'start', e.target.value)} />
                            <button onClick={() => procStart(item)} disabled={procBusyId === item.id} className="btn-primary py-1.5 px-3 text-sm shrink-0 flex items-center gap-1"><PlayCircle className="w-4 h-4" />Start</button>
                          </div>
                          <div className="flex gap-2">
                            <input type="number" min="0" step="any" max={item.wip_quantity} className="input py-1.5 flex-1 text-sm" placeholder={`Complete (≤ ${item.wip_quantity})`}
                              value={procInputs[item.id]?.done ?? ''} onChange={e => setProcInput(item.id, 'done', e.target.value)} />
                            <button onClick={() => procComplete(item)} disabled={procBusyId === item.id} className="btn-secondary py-1.5 px-3 text-sm shrink-0 flex items-center gap-1"><CheckSquare className="w-4 h-4" />Complete</button>
                          </div>
                        </div>
                      ) : <p className="text-xs text-slate-400">View-only · ask a manager to run production.</p>}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* ═══ EXPIRY CHECK ═══ */}
          {tab === 'expiry' && (() => {
            const nameById: Record<string, string> = {}
            for (const i of [...items, ...ingredients]) nameById[i.id] = i.name
            const expiryPool = [...items, ...ingredients]
            const expiryResults = expirySearch.trim().length === 0
              ? expiryPool.slice(0, 40)
              : expiryPool.filter(i => i.name.toLowerCase().includes(expirySearch.toLowerCase()) || i.sku?.toLowerCase().includes(expirySearch.toLowerCase())).slice(0, 40)
            return (
              <>
                {/* Expiring-soon overview */}
                <div className="card p-5 mb-5">
                  <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="w-5 h-5 text-amber-500" />
                      <h2 className="font-semibold">Expiring within</h2>
                      <select className="input py-1 w-auto text-sm" value={expiryDays} onChange={e => setExpiryDays(e.target.value)}>
                        {['7', '14', '30', '60', '90'].map(d => <option key={d} value={d}>{d} days</option>)}
                      </select>
                    </div>
                    <span className="text-xs text-slate-400">{expiring.length} batch{expiring.length !== 1 ? 'es' : ''}</span>
                  </div>
                  {expiryLoading ? <div className="flex justify-center py-6"><Spinner size="lg" /></div> : expiring.length === 0 ? (
                    <p className="text-sm text-slate-400 py-4 text-center">Nothing expiring in this window 🎉</p>
                  ) : (
                    <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-72 overflow-y-auto">
                      {expiring.map((b: any) => {
                        const daysLeft = Math.ceil((new Date(b.expiry_date).getTime() - Date.now()) / 86400000)
                        return (
                          <div key={b.id} className="flex items-center gap-3 px-4 py-2.5">
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-sm truncate">{nameById[b.item_id] ?? 'Item'}</p>
                              <p className="text-xs text-slate-400 font-mono">{b.batch_number} · {b.quantity} left</p>
                            </div>
                            <span className={clsx('text-xs font-semibold px-2 py-1 rounded-lg shrink-0', daysLeft < 0 ? 'bg-red-100 text-red-700' : daysLeft <= 3 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600')}>
                              {daysLeft < 0 ? `Expired ${-daysLeft}d ago` : daysLeft === 0 ? 'Expires today' : `${daysLeft}d left`} · {b.expiry_date}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Per-item batch management */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
                  <div className="card p-4 lg:col-span-1">
                    <p className="font-semibold text-sm mb-2">Pick an item</p>
                    <div className="relative mb-3">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input value={expirySearch} onChange={e => setExpirySearch(e.target.value)} className="input pl-9 py-2 text-sm" placeholder="Search products / ingredients..." />
                    </div>
                    <div className="border border-slate-100 rounded-xl divide-y divide-slate-50 max-h-96 overflow-y-auto">
                      {expiryResults.map((it: any) => (
                        <button key={it.id} onClick={() => openExpiryItem(it)}
                          className={clsx('w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center justify-between gap-2', expiryItem?.id === it.id && 'bg-brand-50')}>
                          <span className="min-w-0"><span className="text-sm font-medium truncate block">{it.name}</span><span className="text-xs text-slate-400">{it.item_type === 'assembly' ? 'Ingredient' : 'Product'} · {it.quantity_on_hand} {it.unit_of_measure}</span></span>
                          <Layers className="w-4 h-4 text-slate-300 shrink-0" />
                        </button>
                      ))}
                      {expiryResults.length === 0 && <p className="px-3 py-6 text-center text-slate-400 text-sm">No items</p>}
                    </div>
                  </div>

                  <div className="card p-5 lg:col-span-2">
                    {!expiryItem ? (
                      <div className="text-center text-slate-400 py-16">
                        <Layers className="w-12 h-12 mx-auto mb-3 opacity-30" />
                        <p>Select an item to view and record its batches.</p>
                        <p className="text-sm mt-1">Each batch has its own quantity and expiry date, so one product can carry several batches expiring on different days.</p>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-between mb-4">
                          <div>
                            <h3 className="font-bold text-lg">{expiryItem.name}</h3>
                            <p className="text-xs text-slate-400">On hand {expiryItem.quantity_on_hand} {expiryItem.unit_of_measure} · batch numbers are auto-generated</p>
                          </div>
                        </div>
                        {canEdit && (
                          <div className="flex items-end gap-2 bg-slate-50 rounded-xl p-3 mb-4">
                            <div className="flex-1"><label className="label">Quantity in batch</label>
                              <input type="number" min="0" step="any" className="input" value={exNewQty} onChange={e => setExNewQty(e.target.value)} placeholder="e.g. 24" /></div>
                            <div className="flex-1"><label className="label">Expiry date</label>
                              <input type="date" className="input" value={exNewExpiry} onChange={e => setExNewExpiry(e.target.value)} /></div>
                            <button onClick={exAddBatch} className="btn-primary shrink-0">Add Batch</button>
                          </div>
                        )}
                        {expiryBatchesLoading ? <div className="flex justify-center py-8"><Spinner size="lg" /></div> : (
                          <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-80 overflow-y-auto">
                            {expiryBatches.map((b: any) => {
                              const daysLeft = b.expiry_date ? Math.ceil((new Date(b.expiry_date).getTime() - Date.now()) / 86400000) : null
                              return (
                                <div key={b.id} className="px-4 py-3 flex items-center gap-3">
                                  <div className="flex-1 min-w-0">
                                    <p className="font-mono text-xs font-semibold">{b.batch_number}</p>
                                    <p className="text-xs text-slate-400">{b.quantity} {expiryItem.unit_of_measure} · {b.source === 'restock' ? 'From PO' : b.source === 'initial' ? 'Initial' : 'Manual'} · rec. {b.received_at}</p>
                                  </div>
                                  {exEditId === b.id ? (
                                    <div className="flex items-center gap-1">
                                      <input type="date" className="input py-1 w-36 text-sm" value={exEditExpiry} onChange={e => setExEditExpiry(e.target.value)} autoFocus />
                                      <button onClick={() => exSaveExpiry(b.id)} className="btn-primary py-1 px-2 text-xs">Save</button>
                                      <button onClick={() => setExEditId(null)} className="btn-secondary py-1 px-2 text-xs">Cancel</button>
                                    </div>
                                  ) : (
                                    <button onClick={() => { if (!canEdit) return; setExEditId(b.id); setExEditExpiry(b.expiry_date ?? '') }} disabled={!canEdit}
                                      className={clsx('text-xs font-medium px-2 py-1 rounded-lg', daysLeft != null && daysLeft < 0 ? 'bg-red-100 text-red-700' : daysLeft != null && daysLeft <= 3 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600', canEdit && 'hover:opacity-80 cursor-pointer')}>
                                      {b.expiry_date ? `Exp. ${b.expiry_date}${daysLeft != null ? ` (${daysLeft < 0 ? `${-daysLeft}d ago` : `${daysLeft}d`})` : ''}` : 'Set expiry'}
                                    </button>
                                  )}
                                </div>
                              )
                            })}
                            {expiryBatches.length === 0 && <p className="px-4 py-8 text-center text-slate-400 text-sm">No batches recorded for this item yet</p>}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </>
            )
          })()}

          {/* ═══ STOCK TAKE ═══ */}
          {tab === 'stocktake' && !activeStockTake && (
            <>
              <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
                <p className="text-slate-500 text-sm max-w-2xl">
                  <strong>Counter Stock Take</strong> counts Bar/Floor products directly (excludes Kitchen &amp; Accommodation rooms).{' '}
                  <strong>Kitchen Stock Take</strong> counts raw ingredients and automatically recalculates recipes &amp; Kitchen products.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => startStockTake('counter')} className="btn-primary flex items-center gap-2 text-sm">
                    <ClipboardList className="w-4 h-4" /> Counter Stock Take
                  </button>
                  <button onClick={() => startStockTake('kitchen')} className="bg-orange-600 hover:bg-orange-700 text-white font-medium px-4 py-2 rounded-xl flex items-center gap-2 text-sm transition-colors">
                    <Soup className="w-4 h-4" /> Kitchen Stock Take
                  </button>
                </div>
              </div>
              <div className="card overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[600px]">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {['Scope', 'Started', 'Performed By', 'Status', 'Completed', 'Actions'].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {stockTakes.map(st => (
                      <tr key={st.id} className="hover:bg-slate-50 cursor-pointer" onClick={() => openStockTake(st.id)}>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span className={clsx('px-2 py-0.5 rounded-full text-xs font-semibold capitalize',
                            st.scope === 'kitchen' ? 'bg-orange-100 text-orange-800' : 'bg-indigo-100 text-indigo-800')}>
                            {st.scope === 'kitchen' ? 'Kitchen (Ingredients)' : 'Counter (Products)'}
                          </span>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">{formatPosDateTime(st.started_at)}</td>
                        <td className="px-4 py-3">{st.performer_name ?? '—'}</td>
                        <td className="px-4 py-3"><span className={clsx('px-2 py-0.5 rounded-full text-xs font-medium', st.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700')}>{st.status}</span></td>
                        <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{st.completed_at ? formatPosDateTime(st.completed_at) : '—'}</td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-3">
                            <span className="text-brand-600 text-xs font-medium">Open →</span>
                            {st.status === 'draft' && (
                              <button
                                type="button"
                                onClick={(e) => deleteDraftStockTake(st.id, e)}
                                title="Delete pending draft stock take"
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50 border border-transparent hover:border-red-200 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" /> Delete
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {stockTakes.length === 0 && <tr><td colSpan={6} className="px-4 py-12 text-center text-slate-400">No stock takes yet</td></tr>}
                  </tbody>
                </table>
                </div>
              </div>
            </>
          )}

          {tab === 'stocktake' && activeStockTake && (
            <>
              <div className="flex justify-between items-center mb-4 flex-wrap gap-2">
                <div>
                  <button onClick={() => setActiveStockTake(null)} className="text-brand-600 text-sm hover:underline">← All stock takes</button>
                  <h2 className="font-bold text-lg mt-1 flex flex-wrap items-center gap-2">
                    <span>{activeStockTake.scope === 'kitchen' ? 'Kitchen Stock Take (Ingredients)' : 'Counter Stock Take (Products)'} · {formatPosDateTime(activeStockTake.started_at)}</span>
                    <span className={clsx('px-2 py-0.5 rounded-full text-xs font-medium', activeStockTake.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700')}>{activeStockTake.status}</span>
                  </h2>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => window.print()} className="btn-secondary flex items-center gap-2"><Printer className="w-4 h-4" /> Print / PDF</button>
                  {activeStockTake.status === 'draft' && (
                    <button onClick={() => deleteDraftStockTake(activeStockTake.id)} className="btn-danger flex items-center gap-2"><Trash2 className="w-4 h-4" /> Delete Draft</button>
                  )}
                  {activeStockTake.status !== 'completed' && (
                    <button onClick={completeStockTake} className="btn-primary flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> Complete Stock Take</button>
                  )}
                </div>
              </div>
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {['Item', 'SKU', 'Category', 'Expected', 'Counted', 'Variance', 'Restock?'].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {activeStockTake.lines.map((line: any) => {
                      const counted = line.counted_qty
                      const needsRestock = (counted ?? line.expected_qty) <= line.reorder_level
                      const outOfStock = (counted ?? line.expected_qty) <= 0
                      return (
                        <tr key={line.id} className={clsx('hover:bg-slate-50', line.variance != null && line.variance !== 0 && 'bg-amber-50')}>
                          <td className="px-4 py-2.5 font-medium">{line.item_name}</td>
                          <td className="px-4 py-2.5 font-mono text-xs text-slate-400">{line.item_sku}</td>
                          <td className="px-4 py-2.5 text-slate-500 text-xs">{line.category_name ?? '—'}</td>
                          <td className="px-4 py-2.5 font-semibold">{line.expected_qty} {line.unit_of_measure}</td>
                          <td className="px-4 py-2.5">
                            {activeStockTake.status === 'completed' ? (
                              <span className="font-semibold">{counted ?? '—'}</span>
                            ) : (
                              <input type="number" className="input py-1 w-24 text-sm"
                                value={stCounts[line.id] ?? ''}
                                onChange={e => setStCounts(p => ({ ...p, [line.id]: e.target.value }))}
                                onBlur={() => saveCount(line.id)}
                                placeholder="Count" />
                            )}
                          </td>
                          <td className="px-4 py-2.5">
                            {line.variance != null ? (
                              <span className={clsx('font-bold', line.variance === 0 ? 'text-emerald-600' : line.variance > 0 ? 'text-blue-600' : 'text-red-600')}>
                                {line.variance > 0 ? '+' : ''}{line.variance}
                              </span>
                            ) : <span className="text-slate-300">—</span>}
                          </td>
                          <td className="px-4 py-2.5">
                            {outOfStock ? <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700">OUT OF STOCK</span>
                              : needsRestock ? <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">Restock</span>
                                : <span className="text-slate-300 text-xs">OK</span>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* ═══ PURCHASE ORDERS ═══ */}
          {tab === 'orders' && !activePO && (
            <>
              <div className="flex justify-between items-center mb-4">
                <p className="text-slate-500 text-sm">Raise POs from low-stock items, tied to a supplier. Confirm received items to auto-restock inventory.</p>
                <button onClick={openNewPO} className="btn-primary flex items-center gap-2"><ShoppingCart className="w-4 h-4" /> New Purchase Order</button>
              </div>
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {['Ref', 'Supplier', 'Raised', 'Status', ''].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {requisitions.map(r => (
                      <tr key={r.id} className="hover:bg-slate-50 cursor-pointer" onClick={() => openPO(r.id)}>
                        <td className="px-4 py-3 font-mono font-semibold text-xs">{r.ref_number}</td>
                        <td className="px-4 py-3">{r.supplier_name ?? '—'}</td>
                        <td className="px-4 py-3 text-slate-500">{r.created_at}</td>
                        <td className="px-4 py-3">
                          <span className={clsx('px-2 py-0.5 rounded-full text-xs font-medium',
                            r.status === 'received' ? 'bg-emerald-100 text-emerald-700' :
                              r.status === 'partially_received' ? 'bg-blue-100 text-blue-700' :
                                r.status === 'submitted' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600')}>{r.status.replace(/_/g, ' ')}</span>
                        </td>
                        <td className="px-4 py-3 text-brand-600 text-xs font-medium">Open →</td>
                      </tr>
                    ))}
                    {requisitions.length === 0 && <tr><td colSpan={5} className="px-4 py-12 text-center text-slate-400">No purchase orders yet</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {tab === 'orders' && activePO && (
            <>
              <div className="flex justify-between items-center mb-4 flex-wrap gap-2">
                <div>
                  <button onClick={() => setActivePO(null)} className="text-brand-600 text-sm hover:underline">← All purchase orders</button>
                  <h2 className="font-bold text-lg mt-1 font-mono">{activePO.ref_number}
                    <span className="ml-3 text-sm font-sans font-normal text-slate-500">{activePO.supplier_name ? `Supplier: ${activePO.supplier_name}` : 'No supplier'}</span>
                  </h2>
                </div>
                <button onClick={() => window.print()} className="btn-secondary flex items-center gap-2"><Printer className="w-4 h-4" /> Print / PDF</button>
              </div>
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {['Item', 'SKU', 'Requested', 'Received Qty', 'Batch Expiry', 'Unit Cost', 'Status', 'Confirm'].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {activePO.lines.map((line: any) => (
                      <tr key={line.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-medium">{line.item_name}</td>
                        <td className="px-4 py-2.5 font-mono text-xs text-slate-400">{line.item_sku ?? '—'}</td>
                        <td className="px-4 py-2.5 font-semibold">{line.requested_qty} {line.unit_of_measure}</td>
                        <td className="px-4 py-2.5">
                          {line.received_at ? <span className="font-bold text-emerald-600">{line.received_qty}</span> : (
                            <input type="number" className="input py-1 w-24 text-sm"
                              value={receiveQtys[line.id] ?? ''}
                              onChange={e => setReceiveQtys(p => ({ ...p, [line.id]: e.target.value }))} />
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          {!line.received_at && (
                            <input type="date" className="input py-1 w-36 text-sm"
                              value={receiveExpiries[line.id] ?? ''}
                              onChange={e => setReceiveExpiries(p => ({ ...p, [line.id]: e.target.value }))}
                              title="Optional — can also be set later from the Inventory list" />
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-slate-500">{line.unit_cost != null ? `KES ${line.unit_cost.toLocaleString()}` : '—'}</td>
                        <td className="px-4 py-2.5">
                          {line.received_at
                            ? <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700">Received</span>
                            : <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">Pending</span>}
                        </td>
                        <td className="px-4 py-2.5">
                          {!line.received_at && (
                            <button onClick={() => receivePOLine(line.id)} className="flex items-center gap-1 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold px-3 py-1.5 rounded-lg">
                              <Truck className="w-3 h-3" /> Restock
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* ═══ SUPPLIERS ═══ */}
          {tab === 'suppliers' && (
            <>
              <div className="flex justify-end mb-4">
                <button onClick={() => setShowAddSupplier(true)} className="btn-primary flex items-center gap-2"><Plus className="w-4 h-4" /> Add Supplier</button>
              </div>
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-slate-100 bg-slate-50">
                    {['Supplier', 'Contact', 'Phone', 'Email', 'Address', ''].map(h => (<th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">{h}</th>))}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {suppliers.map(sup => (
                      <tr key={sup.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-medium">{sup.name}</td>
                        <td className="px-4 py-3 text-slate-500">{sup.contact_name ?? '—'}</td>
                        <td className="px-4 py-3 text-slate-500">{sup.phone ?? '—'}</td>
                        <td className="px-4 py-3 text-slate-500 text-xs">{sup.email ?? '—'}</td>
                        <td className="px-4 py-3 text-slate-500 text-xs">{sup.address ?? '—'}</td>
                        <td className="px-4 py-3">
                          <button onClick={() => { setEditSupplier(sup); setSupplierForm({ name: sup.name, contact_name: sup.contact_name ?? '', phone: sup.phone ?? '', email: sup.email ?? '', address: sup.address ?? '', notes: sup.notes ?? '' }) }}
                            className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700"><Edit2 className="w-4 h-4" /></button>
                        </td>
                      </tr>
                    ))}
                    {suppliers.length === 0 && <tr><td colSpan={6} className="px-4 py-12 text-center text-slate-400">No suppliers yet — add one to raise purchase orders</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* ═══ ALERTS ═══ */}
          {tab === 'alerts' && (
            <div className="space-y-2">
              {alerts.length > 0 && (
                <div className="flex justify-end mb-2">
                  <button onClick={() => { setTab('orders'); openNewPO() }} className="btn-primary flex items-center gap-2">
                    <ShoppingCart className="w-4 h-4" /> Raise PO for Low Stock
                  </button>
                </div>
              )}
              {alerts.map((alert: any) => (
                <div key={alert.item_id} className="card flex items-center gap-4 p-4 border-l-4 border-amber-400">
                  <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
                  <div className="flex-1"><p className="font-semibold">{alert.name}</p><p className="text-sm text-slate-500">SKU: {alert.sku} · {alert.category_name ?? 'Uncategorized'}</p></div>
                  <div className="text-right"><p className="font-bold text-amber-600">{alert.on_hand} remaining</p><p className="text-xs text-slate-400">Reorder at ≤ {alert.reorder}</p></div>
                </div>
              ))}
              {alerts.length === 0 && <div className="card p-12 text-center text-slate-400"><Package className="w-12 h-12 mx-auto mb-3 opacity-30" /><p>No low stock alerts</p></div>}
            </div>
          )}
        </>
      )}

      {/* ═══ MODALS — all inline JSX (input focus bug fixed) ═══ */}

      {(showAddItem || editItem) && (() => {
        const isIngredientModal = (((editItem as any)?.item_type ?? (itemForm as any).item_type ?? (tab === 'ingredients' ? 'assembly' : 'product')) === 'assembly')
        const pCostNum = parseFloat(itemForm.purchase_cost)
        const upcNum = parseFloat(itemForm.units_per_cost)
        const cogPerUnit = Number.isFinite(pCostNum) && pCostNum >= 0 && Number.isFinite(upcNum) && upcNum > 0
          ? pCostNum / upcNum
          : null
        return (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-slate-100">
              <h2 className="font-bold text-xl">
                {editItem ? (isIngredientModal ? 'Edit Ingredient' : 'Edit Product') : (isIngredientModal ? 'Add Ingredient' : 'Add Inventory Product')}
              </h2>
            </div>
            <div className="p-6 grid grid-cols-2 gap-4">
              <div className="col-span-2"><label className="label">Name *</label>
                <input className="input" value={itemForm.name} onChange={e => setItemForm(p => ({ ...p, name: e.target.value }))} placeholder={isIngredientModal ? 'e.g. Cooking Oil, Beef Steak, Flour' : 'Product name'} /></div>
              <div><label className="label">SKU</label>
                <input className="input" value={itemForm.sku} onChange={e => setItemForm(p => ({ ...p, sku: e.target.value }))} placeholder="Auto-generated" /></div>
              <div><label className="label">Category</label>
                <select className="input" value={itemForm.category_id} onChange={e => setItemForm(p => ({ ...p, category_id: e.target.value }))}>
                  <option value="">No category</option>
                  {activeProductCategories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select></div>

              {isIngredientModal ? (
                <>
                  <div>
                    <label className="label">Cost (KES)</label>
                    <input type="number" step="any" className="input" value={itemForm.purchase_cost} onChange={e => setItemForm(p => ({ ...p, purchase_cost: e.target.value }))} min="0" placeholder="e.g. 1200" />
                  </div>
                  <div>
                    <label className="label">Per Unit ({itemForm.unit_of_measure})</label>
                    <input type="number" step="any" className="input" value={itemForm.units_per_cost} onChange={e => setItemForm(p => ({ ...p, units_per_cost: e.target.value }))} min="0.0001" placeholder="e.g. 5" />
                  </div>
                  <div className="col-span-2 rounded-xl bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 flex items-center justify-between text-xs">
                    <span className="font-medium text-emerald-900">Calculated CoG / Unit</span>
                    <span className="font-bold text-emerald-700 text-sm">
                      {cogPerUnit != null
                        ? `KES ${cogPerUnit.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / ${itemForm.unit_of_measure}`
                        : 'Enter Cost & Per Unit'}
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div><label className="label">Sale Price (KES)</label>
                    <input type="number" step="any" className="input" value={itemForm.sale_price} onChange={e => setItemForm(p => ({ ...p, sale_price: e.target.value }))} min="0" /></div>
                  <div><label className="label">Cost Price (KES)</label>
                    <input type="number" step="any" className="input" value={itemForm.cost_price} onChange={e => setItemForm(p => ({ ...p, cost_price: e.target.value }))} min="0" /></div>
                </>
              )}

              <div><label className="label">Stock Qty</label>
                <input type="number" step="any" className="input" value={itemForm.quantity} onChange={e => setItemForm(p => ({ ...p, quantity: e.target.value }))} disabled={!!editItem} title={editItem ? 'Adjust stock via stock count or adjust button' : undefined} /></div>
              <div><label className="label">Reorder Level</label>
                <input type="number" step="any" className="input" value={itemForm.reorder_level} onChange={e => setItemForm(p => ({ ...p, reorder_level: e.target.value }))} min="0" /></div>
              <div><label className="label">Unit</label>
                <select className="input" value={itemForm.unit_of_measure} onChange={e => setItemForm(p => ({ ...p, unit_of_measure: e.target.value }))}>
                  {['unit', 'kg', 'g', 'litre', 'ml', 'bottle', 'glass', 'serving', 'pack', 'dozen'].map(u => <option key={u} value={u}>{u}</option>)}
                </select></div>
              <div><label className="label">Tags</label>
                <input className="input" value={itemForm.tags} onChange={e => setItemForm(p => ({ ...p, tags: e.target.value }))} placeholder={isIngredientModal ? 'meat, spice, dairy' : 'beer, cold'} /></div>
              {!isIngredientModal && (
                <div className="col-span-2">
                  <label className="label">Kitchen Production Type</label>
                  <select className="input" value={itemForm.production_type} onChange={e => setItemForm(p => ({ ...p, production_type: e.target.value }))}>
                    <option value="one_step">One-step — ingredients deduct directly when sold (e.g. Nyama Choma)</option>
                    <option value="staged">Staged — has a "processing" stage before it's ready-to-eat (e.g. Samosa)</option>
                  </select>
                  <p className="text-xs text-slate-400 mt-1">Kitchen items must be linked to a recipe with ingredients (otherwise they display as Unmanaged).</p>
                </div>
              )}
              <div className="col-span-2"><label className="label">Image URL</label>
                <input className="input" value={itemForm.image_url} onChange={e => setItemForm(p => ({ ...p, image_url: e.target.value }))} placeholder="https://..." /></div>
            </div>
            <div className="p-6 border-t border-slate-100 flex gap-3">
              <button className="btn-primary flex-1" onClick={saveItem}>{editItem ? (isIngredientModal ? 'Update Ingredient' : 'Update Product') : (isIngredientModal ? 'Add Ingredient' : 'Add Product')}</button>
              <button className="btn-secondary" onClick={() => { setShowAddItem(false); setEditItem(null); setItemForm({ ...EMPTY_ITEM }) }}>Cancel</button>
            </div>
          </div>
        </div>
        )
      })()}

      {/* Recipe editor modal */}
      {recipeProduct && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ChefHat className="w-5 h-5 text-orange-600" />
                <h2 className="font-bold text-xl">Recipe · {recipeProduct.name}</h2>
              </div>
              <button onClick={() => setRecipeProduct(null)} className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            {recipeLoading ? <div className="p-12 flex justify-center"><Spinner size="lg" /></div> : (
              <div className="p-6 space-y-4">
                <label className="flex items-center gap-3 p-3 rounded-xl bg-orange-50 border border-orange-200 cursor-pointer">
                  <input type="checkbox" checked={recipeData.is_assembled} onChange={e => setRecipeData(p => ({ ...p, is_assembled: e.target.checked }))} className="w-4 h-4" />
                  <div>
                    <p className="font-medium text-sm">Assembled product</p>
                    <p className="text-xs text-slate-500">When on, selling/spoiling this product depletes the ingredients below instead of its own stock.</p>
                  </div>
                </label>

                {recipeData.is_assembled && (
                  <>
                    <div className="flex items-center justify-between">
                      <p className="font-medium text-sm">Ingredients (per 1 {recipeProduct.unit_of_measure})</p>
                      <button onClick={addComponent} className="text-brand-600 text-sm font-medium hover:underline flex items-center gap-1"><Plus className="w-4 h-4" /> Add</button>
                    </div>
                    {recipeData.components.length === 0 && <p className="text-sm text-slate-400 text-center py-4">No ingredients yet. Add the raw items that make this product.</p>}
                    <div className="space-y-2">
                      {recipeData.components.map((c, i) => (
                        <div key={i} className="flex items-center gap-2">
                          <select className="input flex-1" value={c.ingredient_id} onChange={e => updateComponent(i, 'ingredient_id', e.target.value)}>
                            <option value="">Select ingredient...</option>
                            {ingredients.map(ing => <option key={ing.id} value={ing.id}>{ing.name} ({ing.unit_of_measure})</option>)}
                          </select>
                          <input type="number" className="input w-24" value={c.quantity} min="0" step="any"
                            onChange={e => updateComponent(i, 'quantity', parseFloat(e.target.value) || 0)} placeholder="Qty" />
                          <button onClick={() => removeComponent(i)} className="p-2 rounded hover:bg-red-50 text-slate-400 hover:text-red-500"><X className="w-4 h-4" /></button>
                        </div>
                      ))}
                    </div>
                    {ingredients.length === 0 && <p className="text-xs text-amber-600">No ingredients exist yet. Add them in the Ingredients tab first.</p>}
                  </>
                )}
              </div>
            )}
            <div className="p-6 border-t border-slate-100 flex gap-3">
              <button className="btn-primary flex-1" onClick={saveRecipe}>Save Recipe</button>
              <button className="btn-secondary" onClick={() => setRecipeProduct(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {spoilItem && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-2xl p-6 w-80">
            <h2 className="font-bold text-xl mb-1">Record Spoilage</h2>
            <p className="text-slate-500 text-sm mb-4">{spoilItem.name} · on hand {spoilItem.quantity_on_hand} {spoilItem.unit_of_measure}</p>
            <div className="mb-4">
              <label className="label">Quantity spoiled *</label>
              <input type="number" className="input" value={spoilQty} onChange={e => setSpoilQty(e.target.value)} placeholder="e.g. 2" min="0" step="any" autoFocus />
            </div>
            <div className="mb-5">
              <label className="label">Reason</label>
              <input className="input" value={spoilReason} onChange={e => setSpoilReason(e.target.value)} placeholder="e.g. expired, breakage" />
            </div>
            <div className="flex gap-3">
              <button className="btn-primary flex-1" onClick={submitSpoil}>Record Spoilage</button>
              <button className="btn-secondary" onClick={() => { setSpoilItem(null); setSpoilQty(''); setSpoilReason('') }}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showAddCat && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-2xl p-6 w-80">
            <h2 className="font-bold text-xl mb-4">{editCat ? 'Edit Category' : 'Add Category'}</h2>
            <div className="mb-4"><label className="label">Name *</label>
              <input className="input" value={catForm.name} onChange={e => setCatForm(p => ({ ...p, name: e.target.value }))} placeholder="e.g. Beverages" /></div>
            <div className="mb-4"><label className="label">Department</label>
              <select className="input" value={catForm.department} onChange={e => setCatForm(p => ({ ...p, department: e.target.value }))}>
                <option value="">None (shows on all registers)</option>
                {DEPARTMENTS.filter(d => d !== 'Accommodation').map(d => <option key={d} value={d}>{d}</option>)}
              </select>
              <p className="text-xs text-slate-400 mt-1">Registers scope POS items by department. Accommodation is system-managed via the Accommodation tab.</p>
            </div>
            <div className="mb-5"><label className="label">Color</label>
              <input type="color" value={catForm.color} onChange={e => setCatForm(p => ({ ...p, color: e.target.value }))} className="w-12 h-10 rounded-lg cursor-pointer border border-slate-200" /></div>
            <div className="flex gap-3">
              <button className="btn-primary flex-1" onClick={async () => {
                if (!catForm.name.trim()) return toast.error('Name required')
                try {
                  if (editCat) {
                    await inventoryApi.updateCategory(editCat.id, {
                      ...catForm,
                      department: catForm.department || undefined,
                      clear_department: !catForm.department,
                    })
                    toast.success('Category updated')
                  } else {
                    await inventoryApi.createCategory({ ...catForm, department: catForm.department || undefined })
                    toast.success('Category created')
                  }
                  setShowAddCat(false); setEditCat(null); setCatForm({ name: '', color: '#6366f1', department: '' }); load()
                } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to save category') }
              }}>{editCat ? 'Save' : 'Create'}</button>
              <button className="btn-secondary" onClick={() => { setShowAddCat(false); setEditCat(null) }}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {(showAddSupplier || editSupplier) && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md">
            <div className="p-6 border-b border-slate-100"><h2 className="font-bold text-xl">{editSupplier ? 'Edit Supplier' : 'Add Supplier'}</h2></div>
            <div className="p-6 space-y-4">
              <div><label className="label">Supplier Name *</label>
                <input className="input" value={supplierForm.name} onChange={e => setSupplierForm(p => ({ ...p, name: e.target.value }))} placeholder="e.g. Nairobi Beverages Ltd" /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label">Contact Person</label>
                  <input className="input" value={supplierForm.contact_name} onChange={e => setSupplierForm(p => ({ ...p, contact_name: e.target.value }))} /></div>
                <div><label className="label">Phone</label>
                  <input className="input" value={supplierForm.phone} onChange={e => setSupplierForm(p => ({ ...p, phone: e.target.value }))} placeholder="+254..." /></div>
              </div>
              <div><label className="label">Email</label>
                <input type="email" className="input" value={supplierForm.email} onChange={e => setSupplierForm(p => ({ ...p, email: e.target.value }))} /></div>
              <div><label className="label">Address</label>
                <input className="input" value={supplierForm.address} onChange={e => setSupplierForm(p => ({ ...p, address: e.target.value }))} /></div>
              <div><label className="label">Notes</label>
                <textarea className="input min-h-[60px] resize-none" value={supplierForm.notes} onChange={e => setSupplierForm(p => ({ ...p, notes: e.target.value }))} /></div>
            </div>
            <div className="p-6 border-t border-slate-100 flex gap-3">
              <button className="btn-primary flex-1" onClick={saveSupplier}>{editSupplier ? 'Update' : 'Create Supplier'}</button>
              <button className="btn-secondary" onClick={() => { setShowAddSupplier(false); setEditSupplier(null); setSupplierForm({ ...EMPTY_SUPPLIER }) }}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showNewPO && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-slate-100">
              <h2 className="font-bold text-xl">New Purchase Order</h2>
              <p className="text-slate-500 text-sm mt-1">Search for the products you want to order</p>
            </div>
            <div className="p-6 space-y-4">
              <div><label className="label">Supplier</label>
                <select className="input" value={poSupplier} onChange={e => setPoSupplier(e.target.value)}>
                  <option value="">No supplier (internal)</option>
                  {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                {suppliers.length === 0 && <p className="text-xs text-amber-600 mt-1">No suppliers yet — add one in the Suppliers tab first</p>}
              </div>

              <div className="relative">
                <label className="label">Search products &amp; ingredients</label>
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input className="input pl-9" placeholder="Type a product or ingredient name / SKU..."
                    value={poSearch} onChange={e => setPoSearch(e.target.value)} autoFocus />
                </div>
                {poSearchResults.length > 0 && (
                  <div className="absolute z-10 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg max-h-64 overflow-y-auto">
                    {poSearchResults.map((it: any) => (
                      <button key={it.id} onClick={() => addPoLine(it)}
                        className="w-full text-left px-4 py-2.5 hover:bg-slate-50 flex items-center justify-between gap-3 border-b border-slate-50 last:border-0">
                        <div className="min-w-0">
                          <p className="font-medium text-sm truncate">{it.name}</p>
                          <p className="text-xs text-slate-400">{it.sku} · {it.quantity_on_hand} {it.unit_of_measure} on hand{it.item_type === 'assembly' ? ' · Ingredient' : ''}</p>
                        </div>
                        <Plus className="w-4 h-4 text-brand-600 shrink-0" />
                      </button>
                    ))}
                  </div>
                )}
                {poSearch.trim() && poSearchResults.length === 0 && (
                  <p className="text-xs text-slate-400 mt-1">No matching items</p>
                )}
              </div>

              <div>
                <label className="label">Items in this PO ({Object.keys(poLines).filter(id => poLines[id]?.checked).length})</label>
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-64 overflow-y-auto">
                  {Object.keys(poLines).filter(id => poLines[id]?.checked).map(id => {
                    const it = poSelectedItems[id]; if (!it) return null
                    return (
                      <div key={id} className="flex items-center gap-3 px-4 py-2.5">
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-sm truncate">{it.name}</p>
                          <p className="text-xs text-slate-400">{it.quantity_on_hand} on hand · reorder at {it.reorder_level}</p>
                        </div>
                        <input type="number" className="input py-1 w-20 text-sm" min="1"
                          value={poLines[id]?.qty ?? '1'}
                          onChange={e => setPoLines(p => ({ ...p, [id]: { checked: true, qty: e.target.value } }))} />
                        <span className="text-xs text-slate-400 w-10">{it.unit_of_measure}</span>
                        <button onClick={() => removePoLine(id)} className="p-1 rounded hover:bg-red-50 text-slate-400 hover:text-red-500"><X className="w-4 h-4" /></button>
                      </div>
                    )
                  })}
                  {Object.keys(poLines).filter(id => poLines[id]?.checked).length === 0 && (
                    <p className="px-4 py-8 text-center text-slate-400 text-sm">Search above to add items to this order</p>
                  )}
                </div>
              </div>

              <div><label className="label">Notes</label>
                <input className="input" value={poNotes} onChange={e => setPoNotes(e.target.value)} placeholder="Delivery instructions, urgency, etc." /></div>
            </div>
            <div className="p-6 border-t border-slate-100 flex gap-3">
              <button className="btn-primary flex-1" onClick={createPO}>Create & Submit PO</button>
              <button className="btn-secondary" onClick={() => setShowNewPO(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Batch tracking modal */}
      {batchesItem && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-5 h-5 text-indigo-600" />
                <h2 className="font-bold text-xl">Batches · {batchesItem.name}</h2>
              </div>
              <button onClick={() => setBatchesItem(null)} className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-6 space-y-4">
              {canEdit && (
                <div className="flex items-end gap-2 bg-slate-50 rounded-xl p-3">
                  <div className="flex-1">
                    <label className="label">Quantity</label>
                    <input type="number" className="input" value={newBatchQty} onChange={e => setNewBatchQty(e.target.value)} min="0" step="any" placeholder="e.g. 20" />
                  </div>
                  <div className="flex-1">
                    <label className="label">Expiry date</label>
                    <input type="date" className="input" value={newBatchExpiry} onChange={e => setNewBatchExpiry(e.target.value)} />
                  </div>
                  <button onClick={createBatch} className="btn-primary shrink-0">Add Batch</button>
                </div>
              )}
              {batchesLoading ? <div className="flex justify-center py-8"><Spinner size="lg" /></div> : (
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-80 overflow-y-auto">
                  {batches.map((b: any) => {
                    const isExpiring = !!b.expiry_date && new Date(b.expiry_date).getTime() <= Date.now() + 7 * 86400000
                    return (
                      <div key={b.id} className="px-4 py-3 flex items-center gap-3">
                        <div className="flex-1 min-w-0">
                          <p className="font-mono text-xs font-semibold">{b.batch_number}</p>
                          <p className="text-xs text-slate-400">{b.quantity} {batchesItem.unit_of_measure} · {b.source === 'restock' ? 'From PO' : b.source === 'initial' ? 'Initial stock' : 'Manual'} · {b.received_at}</p>
                        </div>
                        {editingBatchId === b.id ? (
                          <div className="flex items-center gap-1">
                            <input type="date" className="input py-1 w-36 text-sm" value={editingBatchExpiry} onChange={e => setEditingBatchExpiry(e.target.value)} autoFocus />
                            <button onClick={() => saveBatchExpiry(b.id)} className="btn-primary py-1 px-2 text-xs">Save</button>
                            <button onClick={() => setEditingBatchId(null)} className="btn-secondary py-1 px-2 text-xs">Cancel</button>
                          </div>
                        ) : (
                          <button onClick={() => { if (!canEdit) return; setEditingBatchId(b.id); setEditingBatchExpiry(b.expiry_date ?? '') }} disabled={!canEdit}
                            className={clsx('text-xs font-medium px-2 py-1 rounded-lg', isExpiring ? 'bg-red-100 text-red-700' : 'bg-slate-100 text-slate-600', canEdit && 'hover:bg-slate-200 cursor-pointer')}>
                            {b.expiry_date ? `Exp. ${b.expiry_date}` : 'Set expiry'}
                          </button>
                        )}
                      </div>
                    )
                  })}
                  {batches.length === 0 && <p className="px-4 py-8 text-center text-slate-400 text-sm">No batches recorded yet</p>}
                </div>
              )}
            </div>
            <div className="p-6 border-t border-slate-100">
              <button className="btn-secondary w-full" onClick={() => setBatchesItem(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Staged kitchen production modal */}
      {processItem && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PlayCircle className="w-5 h-5 text-blue-600" />
                <h2 className="font-bold text-xl">Kitchen Production · {processItem.name}</h2>
              </div>
              <button onClick={() => setProcessItem(null)} className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-6 space-y-5">
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-blue-50 rounded-xl p-3 text-center">
                  <p className="text-xs text-slate-500">Processing (WIP)</p>
                  <p className="font-bold text-lg text-blue-700">{processItem.wip_quantity} {processItem.unit_of_measure}</p>
                </div>
                <div className="bg-emerald-50 rounded-xl p-3 text-center">
                  <p className="text-xs text-slate-500">Ready to sell</p>
                  <p className="font-bold text-lg text-emerald-700">{processItem.quantity_on_hand} {processItem.unit_of_measure}</p>
                </div>
              </div>

              <div className="border border-slate-200 rounded-xl p-4">
                <p className="font-medium text-sm mb-2 flex items-center gap-1.5"><PlayCircle className="w-4 h-4 text-blue-500" /> Start processing</p>
                <div className="flex gap-2">
                  <input type="number" className="input flex-1" value={processQty} onChange={e => setProcessQty(e.target.value)} min="0" step="any" placeholder={`Qty of ${processItem.name} to start`} />
                  <button onClick={submitProcess} disabled={processBusy} className="btn-primary shrink-0 disabled:opacity-50">{processBusy ? <Spinner size="sm" /> : 'Start'}</button>
                </div>
                <p className="text-xs text-slate-400 mt-1.5">Deducts this recipe's raw ingredients now and moves the quantity into "processing".</p>
              </div>

              <div className="border border-slate-200 rounded-xl p-4">
                <p className="font-medium text-sm mb-2 flex items-center gap-1.5"><CheckSquare className="w-4 h-4 text-emerald-500" /> Complete processing</p>
                <div className="flex gap-2">
                  <input type="number" className="input flex-1" value={completeQty} onChange={e => setCompleteQty(e.target.value)} min="0" step="any" max={processItem.wip_quantity} placeholder={`Up to ${processItem.wip_quantity}`} />
                  <button onClick={submitCompleteProcessing} disabled={processBusy} className="btn-primary shrink-0 disabled:opacity-50">{processBusy ? <Spinner size="sm" /> : 'Complete'}</button>
                </div>
                <p className="text-xs text-slate-400 mt-1.5">Moves finished, ready-to-eat quantity out of "processing" and into sellable stock.</p>
              </div>
            </div>
            <div className="p-6 border-t border-slate-100">
              <button className="btn-secondary w-full" onClick={() => setProcessItem(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </Layout>
  )
}
