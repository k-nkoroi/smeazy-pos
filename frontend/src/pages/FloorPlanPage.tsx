import { useEffect, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, RefreshCw, ArrowRight, LayoutDashboard, Trash2, CreditCard, MoreVertical, Pencil } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { tablesApi, posApi, authApi } from '../lib/api'
import { Spinner } from '../components/shared/Spinner'
import { TableAlertsWidget } from '../components/shared/TableAlertsWidget'
import { PosClock } from '../components/shared/PosClock'
import { useClockStore } from '../lib/clock'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { useTableAlertsStore } from '../hooks/useTableAlertsStore'
import { matchesTableNumber, TableServiceAlert } from '../lib/tableServiceRealtime'
import { isWaitstaffOnly } from '../lib/permissions'

interface TableStatus {
  id: string; area_name: string; table_name: string;
  capacity: number; status: string; order_id?: string;
  order_total?: number; waitstaff_name?: string; guest_count?: number; opened_at?: string;
}

export default function FloorPlanPage() {
  const navigate = useNavigate()
  const { user } = useAuthStore()
  const alerts = useTableAlertsStore(s => s.alerts)
  const [tables, setTables] = useState<TableStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [activeArea, setActiveArea] = useState<string>('All')
  const [contextMenu, setContextMenu] = useState<{ table: TableStatus; x: number; y: number } | null>(null)
  const [openModal, setOpenModal] = useState<TableStatus | null>(null)
  const [guestCount, setGuestCount] = useState(2)
  const [waitstaff, setWaitstaff] = useState<any[]>([])
  const [selectedWaiter, setSelectedWaiter] = useState('')
  const [selectedWaiterName, setSelectedWaiterName] = useState('')
  const [newTableName, setNewTableName] = useState('')
  const [newTableArea, setNewTableArea] = useState('Main Hall')
  const [newTableCapacity, setNewTableCapacity] = useState('')
  const [showAddTable, setShowAddTable] = useState(false)
  const [editTableModal, setEditTableModal] = useState<TableStatus | null>(null)
  const [editTableName, setEditTableName] = useState('')
  const [editTableArea, setEditTableArea] = useState('')
  const [editTableCapacity, setEditTableCapacity] = useState('')
  const [savingTable, setSavingTable] = useState(false)
  const [opening, setOpening] = useState(false)
  const intervalRef = useRef<any>(null)
  const [assignWaitstaffOrder, setAssignWaitstaffOrder] = useState<string|null>(null)
  const { registerName, setRegister } = useDeviceStore()
  const [registers, setRegisters] = useState<any[]>([])
  const [showRegisterPicker, setShowRegisterPicker] = useState(false)

  const areas = ['All', ...Array.from(new Set(tables.map(t => t.area_name)))]

  async function load() {
    const res = await tablesApi.list().catch(() => null)
    if (res) setTables(res.data.data ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
    // listStaffPos returns UserPublic {id,...} — the id matches users(id) FK on pos_orders.
    authApi.listStaffPos().then(r => setWaitstaff(r.data.data ?? [])).catch(() => {})
    authApi.listRegisters().then(r => setRegisters(r.data.data ?? [])).catch(() => {})
    authApi.paymentConfig().then(r => useClockStore.getState().syncFromSettings(r.data.data)).catch(() => {})
    intervalRef.current = setInterval(load, 15000) // auto-refresh every 15s
    return () => clearInterval(intervalRef.current)
  }, [])

  const filtered = activeArea === 'All' ? tables : tables.filter(t => t.area_name === activeArea)

  function handleContextMenu(e: React.MouseEvent, table: TableStatus) {
    e.preventDefault()
    setContextMenu({ table, x: e.clientX, y: e.clientY })
  }

  async function openTable(table: TableStatus, alertContext?: TableServiceAlert) {
    if (table.status === 'occupied' && table.order_id) {
      const params = new URLSearchParams()
      if (alertContext?.request_type === 'REQUEST_BILL') {
        params.set('action', alertContext.payment_method === 'MPESA' ? 'checkout_mpesa' : 'checkout')
      }
      if (alertContext?.id) params.set('alert_id', alertContext.id)
      const qs = params.toString()
      navigate(`/pos/${table.order_id}${qs ? `?${qs}` : ''}`)
      return
    }
    setOpenModal(table)
    setGuestCount(2)
  }

  function handleOpenTableFromAlert(tableNumber: number, alert: TableServiceAlert) {
    const matched = tables.find(t => matchesTableNumber(t.table_name, tableNumber))
    if (matched) {
      openTable(matched, alert)
    } else {
      toast.error(`Table #${tableNumber} was not found on the floor plan`)
    }
  }

  async function createOrder() {
    if (!openModal) return
    setOpening(true)
    try {
      // Waitstaff-only staff cannot assign the table to someone else — it always
      // defaults to their own account. Cashiers/managers/admins may pick anyone.
      const forceSelf = isWaitstaffOnly(user?.roles)
      const res = await posApi.createOrder({
        table_id: openModal.id,
        table_name: openModal.table_name,
        guest_count: guestCount,
        waitstaff_id: forceSelf ? user?.id : (selectedWaiter || user?.id),
        waitstaff_name: forceSelf ? (user?.display_name || user?.username) : (selectedWaiterName || user?.display_name || user?.username),
      })
      toast.success(`Table ${openModal.table_name} opened`)
      setOpenModal(null)
      navigate(`/pos/${res.data.data.id}`)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to open table')
    } finally { setOpening(false) }
  }

  async function addTable() {
    if (!newTableName.trim()) return toast.error('Table name required')
    try {
      await tablesApi.create({ table_name: newTableName.trim(), area_name: newTableArea.trim() || 'Main Hall', capacity: newTableCapacity ? parseInt(newTableCapacity) : undefined })
      toast.success('Table added')
      setShowAddTable(false); setNewTableName(''); setNewTableCapacity(''); load()
    } catch (err: any) { toast.error(err.response?.data?.error?.message ?? 'Failed to add table') }
  }

  function openRenameModal(table: TableStatus) {
    setContextMenu(null)
    setEditTableModal(table)
    setEditTableName(table.table_name)
    setEditTableArea(table.area_name)
    setEditTableCapacity(table.capacity ? String(table.capacity) : '4')
  }

  async function saveTableChanges(e?: React.FormEvent) {
    e?.preventDefault()
    if (!editTableModal) return
    const trimmedName = editTableName.trim()
    if (!trimmedName) return toast.error('Table name is required')
    const trimmedArea = editTableArea.trim() || editTableModal.area_name
    const parsedCap = editTableCapacity ? parseInt(editTableCapacity, 10) : editTableModal.capacity
    if (!Number.isFinite(parsedCap) || parsedCap < 1) return toast.error('Max guests must be at least 1')
    setSavingTable(true)
    try {
      await tablesApi.update(editTableModal.id, {
        table_name: trimmedName,
        area_name: trimmedArea,
        capacity: parsedCap,
      })
      toast.success(
        trimmedName !== editTableModal.table_name
          ? `Table renamed to "${trimmedName}"`
          : `Updated table "${trimmedName}"`
      )
      setEditTableModal(null)
      load()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to update table')
    } finally {
      setSavingTable(false)
    }
  }

  return (
    <div className="min-h-dvh-screen bg-slate-900 safe-bottom">
      {/* Header */}
      <div className="bg-slate-800 border-b border-slate-700 px-3 sm:px-6 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3 safe-top">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-white font-bold text-base sm:text-lg whitespace-nowrap">🍽 Floor Plan</span>
            <div className="lg:hidden"><PosClock compact showDate={false} /></div>
          </div>
          <div className="flex gap-1 overflow-x-auto pb-0.5">
            {areas.map(area => (
              <button key={area} onClick={() => setActiveArea(area)}
                className={clsx('px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors',
                  activeArea === area ? 'bg-brand-600 text-white' : 'text-slate-400 hover:text-white hover:bg-slate-700')}>
                {area}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-between sm:justify-end">
          <div className="hidden lg:block"><PosClock compact /></div>
          <TableAlertsWidget onOpenTableOrder={handleOpenTableFromAlert} />
          <button onClick={() => setShowRegisterPicker(true)}
            className="flex items-center gap-1.5 bg-slate-700 hover:bg-slate-600 text-white px-2.5 sm:px-3 py-2 rounded-lg text-xs sm:text-sm font-medium">
            <CreditCard className="w-4 h-4 shrink-0" /> <span className="truncate max-w-[120px] sm:max-w-none">{registerName ?? 'All Depts'}</span>
          </button>
          {!isWaitstaffOnly(user?.roles) && (
            <button onClick={() => navigate('/dashboard')}
              className="flex items-center gap-1.5 bg-slate-700 hover:bg-slate-600 text-white px-2.5 sm:px-3 py-2 rounded-lg text-xs sm:text-sm font-medium">
              <LayoutDashboard className="w-4 h-4 shrink-0" /> <span className="hidden sm:inline">Dashboard</span>
            </button>
          )}
          <button onClick={load} className="text-slate-400 hover:text-white p-2 rounded-lg hover:bg-slate-700" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </button>
          <button onClick={() => setShowAddTable(true)} className="flex items-center gap-1.5 bg-brand-600 hover:bg-brand-700 text-white px-2.5 sm:px-3 py-2 rounded-lg text-xs sm:text-sm font-medium">
            <Plus className="w-4 h-4 shrink-0" /> <span className="hidden sm:inline">Add Table</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center pt-20"><Spinner size="lg" /></div>
      ) : (
        <div className="p-3 sm:p-6 pb-24 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8 gap-3 sm:gap-4">
          {filtered.map(table => {
            const tableAlerts = alerts.filter(a => matchesTableNumber(table.table_name, a.table_number))
            const billAlert = tableAlerts.find(a => a.request_type === 'REQUEST_BILL')
            const waiterAlert = tableAlerts.find(a => a.request_type === 'CALL_WAITER')
            const primaryAlert = billAlert || waiterAlert

            return (
              <div key={table.id}
                className={clsx('rounded-xl p-4 cursor-pointer select-none transition-all duration-200 relative',
                  'border-2 hover:scale-105',
                  billAlert
                    ? 'bg-amber-950 border-amber-400 ring-2 ring-amber-400/60 hover:bg-amber-900'
                    : waiterAlert
                      ? 'bg-indigo-950 border-indigo-400 ring-2 ring-indigo-400/60 hover:bg-indigo-900'
                      : table.status === 'occupied'
                        ? 'bg-red-900 border-red-500 hover:bg-red-800'
                        : 'bg-emerald-900 border-emerald-500 hover:bg-emerald-800'
                )}
                onClick={() => openTable(table, primaryAlert)}
                onContextMenu={e => handleContextMenu(e, table)}>
                {/* Touch-friendly options button (replaces right-click on Android/tablets) */}
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setContextMenu({ table, x: Math.min(e.clientX, window.innerWidth - 210), y: Math.min(e.clientY, window.innerHeight - 240) }) }}
                  className="absolute top-2 right-2 p-1 rounded-lg bg-black/25 hover:bg-black/45 text-white/80 hover:text-white"
                  title="Table options"
                >
                  <MoreVertical className="w-3.5 h-3.5" />
                </button>
                {billAlert && (
                  <div className={clsx(
                    'mb-2 px-2 py-1 rounded-lg text-[11px] font-extrabold text-center shadow animate-pulse',
                    billAlert.payment_method === 'MPESA'
                      ? 'bg-emerald-500 text-slate-950'
                      : 'bg-amber-400 text-slate-950'
                  )}>
                    🧾 Bill Requested ({billAlert.payment_method === 'MPESA' ? 'M-Pesa' : 'Cash/Card'})
                  </div>
                )}
                {!billAlert && waiterAlert && (
                  <div className="mb-2 px-2 py-1 rounded-lg text-[11px] font-extrabold text-center bg-amber-500 text-slate-950 shadow animate-pulse">
                    🛎️ Calling Waiter
                  </div>
                )}
                <div className="text-center">
                  <div className="text-white font-bold text-lg">{table.table_name}</div>
                  <div className="text-xs mt-1" style={{ color: table.status === 'occupied' ? '#fca5a5' : '#86efac' }}>
                    {table.status === 'occupied' ? '● Occupied' : '○ Available'}
                  </div>
                  {table.status === 'occupied' && (
                    <>
                      <div className="mt-2 bg-black bg-opacity-30 rounded-lg px-2 py-1">
                        <div className="text-yellow-300 font-bold text-sm">
                          KES {(table.order_total ?? 0).toLocaleString()}
                        </div>
                      </div>
                      {table.waitstaff_name && (
                        <div className="text-xs text-red-200 mt-1 truncate">{table.waitstaff_name}</div>
                      )}
                      {table.guest_count && (
                        <div className="text-xs text-red-300">👥 {table.guest_count}</div>
                      )}
                    </>
                  )}
                  {table.capacity && table.status === 'available' && (
                    <div className="text-xs text-emerald-300 mt-1">👥 {table.capacity} max</div>
                  )}
                </div>
              </div>
            )
          })}

          {filtered.length === 0 && (
            <div className="col-span-full text-center text-slate-500 py-16">
              <p className="text-lg">No tables in this area</p>
              <button onClick={() => setShowAddTable(true)} className="mt-4 text-brand-400 hover:underline">Add your first table →</button>
            </div>
          )}
        </div>
      )}

      {/* Responsive Legend */}
      <div className="fixed bottom-3 inset-x-3 sm:inset-x-6 flex flex-wrap items-center justify-center sm:justify-start gap-2 text-[11px] sm:text-xs pointer-events-none safe-bottom">
        <div className="flex items-center gap-1.5 bg-slate-800/95 border border-slate-700 rounded-lg px-2.5 py-1.5 shadow">
          <div className="w-2.5 h-2.5 rounded bg-emerald-500" /><span className="text-slate-300">Available</span>
        </div>
        <div className="flex items-center gap-1.5 bg-slate-800/95 border border-slate-700 rounded-lg px-2.5 py-1.5 shadow">
          <div className="w-2.5 h-2.5 rounded bg-red-500" /><span className="text-slate-300">Occupied</span>
        </div>
        <div className="flex items-center gap-1.5 bg-slate-800/95 border border-slate-700 rounded-lg px-2.5 py-1.5 shadow">
          <div className="w-2.5 h-2.5 rounded bg-amber-400 animate-pulse" /><span className="text-slate-300">QR Call / Bill</span>
        </div>
        <div className="hidden md:block bg-slate-800/95 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-300 shadow">
          Right-click or tap ⋮ for table options
        </div>
      </div>

      {/* Context menu */}
      {contextMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setContextMenu(null)} />
          <div className="fixed z-50 bg-slate-800 border border-slate-600 rounded-xl shadow-xl py-1 min-w-[180px]"
            style={{ left: contextMenu.x, top: contextMenu.y }}>
            <div className="px-4 py-2 text-xs font-semibold text-slate-400 border-b border-slate-700">
              Table {contextMenu.table.table_name}
            </div>
            <button className="w-full text-left px-4 py-2.5 text-sm text-white hover:bg-slate-700 flex items-center gap-2"
              onClick={() => openRenameModal(contextMenu.table)}>
              <Pencil className="w-4 h-4 text-brand-400" /> Rename / Edit Table
            </button>
            {contextMenu.table.status === 'occupied' && (
              <>
                <button className="w-full text-left px-4 py-2.5 text-sm text-white hover:bg-slate-700 flex items-center gap-2"
                  onClick={() => { navigate(`/pos/${contextMenu.table.order_id}`); setContextMenu(null) }}>
                  <ArrowRight className="w-4 h-4" /> Open Order
                </button>
                <button className="w-full text-left px-4 py-2.5 text-sm text-white hover:bg-slate-700 flex items-center gap-2"
                  onClick={async () => {
                    const to = filtered.find(t => t.status === 'available' && t.id !== contextMenu.table.id)
                    if (!to) return toast.error('No available tables to transfer to')
                    await tablesApi.transfer({ from_table_id: contextMenu.table.id, to_table_id: to.id })
                    toast.success('Table transferred'); setContextMenu(null); load()
                  }}>
                  <ArrowRight className="w-4 h-4" /> Transfer Table
                </button>
                {!isWaitstaffOnly(user?.roles) && (
                  <button className="w-full text-left px-4 py-2.5 text-sm text-white hover:bg-slate-700 flex items-center gap-2"
                    onClick={() => { setAssignWaitstaffOrder(contextMenu.table.order_id ?? null); setContextMenu(null) }}>
                    <ArrowRight className="w-4 h-4" /> Assign Waitstaff
                  </button>
                )}
                <button className="w-full text-left px-4 py-2.5 text-sm text-red-300 hover:bg-red-900/40 flex items-center gap-2 border-t border-slate-700"
                  onClick={async () => {
                    const oid = contextMenu.table.order_id
                    setContextMenu(null)
                    if (!oid) return
                    if (!confirm(`Clear table ${contextMenu.table.table_name}? This voids the open order (use only if opened by mistake).`)) return
                    try {
                      await posApi.voidOrder(oid)
                      toast.success('Table cleared')
                      load()
                    } catch (err: any) {
                      toast.error(err.response?.data?.error?.message ?? 'Failed to clear table')
                    }
                  }}>
                  <Trash2 className="w-4 h-4" /> Clear Table
                </button>
              </>
            )}
          </div>
        </>
      )}

      {/* Open table modal */}
      {openModal && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50">
          <div className="bg-slate-800 rounded-2xl p-6 w-96 border border-slate-600">
            <h2 className="text-white font-bold text-xl mb-1">Open Table {openModal.table_name}</h2>
            <p className="text-slate-400 text-sm mb-5">{openModal.area_name}</p>
            <div className="mb-4">
              <label className="block text-sm font-medium text-slate-300 mb-2">Number of guests</label>
              <div className="flex items-center gap-3">
                <button onClick={() => setGuestCount(g => Math.max(1, g-1))} className="w-10 h-10 rounded-lg bg-slate-700 text-white font-bold text-xl hover:bg-slate-600">-</button>
                <span className="text-white font-bold text-2xl w-10 text-center">{guestCount}</span>
                <button onClick={() => setGuestCount(g => g+1)} className="w-10 h-10 rounded-lg bg-slate-700 text-white font-bold text-xl hover:bg-slate-600">+</button>
              </div>
            </div>
            {waitstaff.length > 0 && !isWaitstaffOnly(user?.roles) && (
              <div className="mb-5">
                <label className="block text-sm font-medium text-slate-300 mb-2">Assign waitstaff</label>
                <select className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm"
                  value={selectedWaiter} onChange={e => {
                    setSelectedWaiter(e.target.value)
                    const w = waitstaff.find((s: any) => s.id === e.target.value)
                    setSelectedWaiterName(w?.display_name ?? w?.username ?? '')
                  }}>
                  <option value="">Use my account ({user?.username})</option>
                  {waitstaff.map((s: any) => <option key={s.id} value={s.id}>{s.display_name ?? s.username}</option>)}
                </select>
              </div>
            )}
            {isWaitstaffOnly(user?.roles) && (
              <p className="text-slate-400 text-xs mb-5">This table will be assigned to you.</p>
            )}
            <div className="flex gap-3">
              <button className="flex-1 btn-primary" onClick={createOrder} disabled={opening}>
                {opening ? <Spinner size="sm" /> : 'Open Table'}
              </button>
              <button className="btn-secondary" onClick={() => setOpenModal(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Assign waitstaff modal */}
      {assignWaitstaffOrder && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50">
          <div className="bg-slate-800 rounded-2xl p-6 w-80 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-4">Assign Waitstaff</h2>
            <div className="space-y-2 max-h-64 overflow-y-auto mb-4">
              {waitstaff.map((s: any) => (
                <button key={s.id} onClick={async () => {
                    await posApi.updateWaitstaff(assignWaitstaffOrder, { waitstaff_id: s.id, waitstaff_name: s.display_name ?? s.username })
                    toast.success(`Assigned to ${s.display_name ?? s.username}`)
                    setAssignWaitstaffOrder(null); load()
                  }}
                  className="w-full text-left px-4 py-3 rounded-xl border border-slate-600 hover:border-brand-500 bg-slate-700 hover:bg-slate-600 transition-colors">
                  <p className="text-white font-medium">{s.display_name ?? s.username}</p>
                  <p className="text-slate-400 text-xs capitalize">{s.role?.replace(/_/g,' ')}</p>
                </button>
              ))}
              {waitstaff.length === 0 && <p className="text-slate-400 text-sm text-center py-4">No staff found. Add staff from the Staff page.</p>}
            </div>
            <button onClick={() => setAssignWaitstaffOrder(null)} className="btn-secondary w-full">Cancel</button>
          </div>
        </div>
      )}

      {/* Register picker modal */}
      {showRegisterPicker && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50">
          <div className="bg-slate-800 rounded-2xl p-6 w-80 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-1">Select Register</h2>
            <p className="text-slate-400 text-sm mb-4">Scopes the POS to a register's departments</p>
            <div className="space-y-2 max-h-72 overflow-y-auto mb-4">
              <button onClick={() => { setRegister(null); setShowRegisterPicker(false) }}
                className={clsx('w-full text-left px-4 py-3 rounded-xl border-2 transition-colors',
                  !registerName ? 'border-brand-500 bg-brand-900' : 'border-slate-600 hover:border-slate-400 bg-slate-700')}>
                <p className="text-white font-medium">All Departments</p>
                <p className="text-slate-400 text-xs">Show every product</p>
              </button>
              {registers.map((r: any) => (
                <button key={r.id} onClick={() => { setRegister({ id: r.id, name: r.name, departments: r.departments }); setShowRegisterPicker(false) }}
                  className={clsx('w-full text-left px-4 py-3 rounded-xl border-2 transition-colors',
                    registerName === r.name ? 'border-brand-500 bg-brand-900' : 'border-slate-600 hover:border-slate-400 bg-slate-700')}>
                  <p className="text-white font-medium">{r.name}</p>
                  <p className="text-slate-400 text-xs">{r.departments.join(', ') || 'No departments'}</p>
                </button>
              ))}
              {registers.length === 0 && <p className="text-slate-400 text-sm text-center py-4">No registers configured. Create them from the Registers page.</p>}
            </div>
            <button onClick={() => setShowRegisterPicker(false)} className="btn-secondary w-full">Close</button>
          </div>
        </div>
      )}

      {/* Add table modal */}
      {showAddTable && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50">
          <div className="bg-slate-800 rounded-2xl p-6 w-80 border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-4">Add New Table</h2>
            <div className="mb-4">
              <label className="block text-sm font-medium text-slate-300 mb-2">Table name / number</label>
              <input className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm placeholder:text-slate-500"
                placeholder="e.g. T9, VIP1, Bar" value={newTableName} onChange={e => setNewTableName(e.target.value)} />
            </div>
            <div className="mb-5">
              <label className="block text-sm font-medium text-slate-300 mb-2">Area</label>
              <input className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm"
                placeholder="Main Hall" value={newTableArea} onChange={e => setNewTableArea(e.target.value)} />
            </div>
            <div className="mb-5">
              <label className="block text-sm font-medium text-slate-300 mb-2">Max guests</label>
              <input type="number" min="1" className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm"
                placeholder="4" value={newTableCapacity} onChange={e => setNewTableCapacity(e.target.value)} />
              <p className="text-xs text-slate-500 mt-1">Set higher for large-party tables (e.g. 25+ for group bookings).</p>
            </div>
            <div className="flex gap-3">
              <button className="flex-1 btn-primary" onClick={addTable}>Add Table</button>
              <button className="btn-secondary" onClick={() => setShowAddTable(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Rename / Edit table modal */}
      {editTableModal && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-50 p-4">
          <form onSubmit={saveTableChanges} className="bg-slate-800 rounded-2xl p-6 w-full max-w-sm border border-slate-600">
            <h2 className="text-white font-bold text-lg mb-1">Rename / Edit Table</h2>
            <p className="text-slate-400 text-xs mb-4">
              {editTableModal.status === 'occupied'
                ? 'Active open order and kitchen tickets will automatically update to the new name.'
                : 'Update the display name, floor area, or guest capacity.'}
            </p>
            <div className="mb-4">
              <label className="block text-sm font-medium text-slate-300 mb-2">Table name / number</label>
              <input
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="e.g. T9, VIP Lounge, Terrace 1"
                value={editTableName}
                onChange={e => setEditTableName(e.target.value)}
                autoFocus
                onFocus={e => e.currentTarget.select()}
              />
            </div>
            <div className="mb-4">
              <label className="block text-sm font-medium text-slate-300 mb-2">Area</label>
              <input
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm focus:outline-none focus:border-brand-500"
                placeholder="Main Hall"
                value={editTableArea}
                onChange={e => setEditTableArea(e.target.value)}
              />
            </div>
            <div className="mb-5">
              <label className="block text-sm font-medium text-slate-300 mb-2">Max guests</label>
              <input
                type="number"
                min="1"
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm focus:outline-none focus:border-brand-500"
                value={editTableCapacity}
                onChange={e => setEditTableCapacity(e.target.value)}
              />
            </div>
            <div className="flex gap-3">
              <button type="submit" disabled={savingTable} className="flex-1 btn-primary flex items-center justify-center">
                {savingTable ? <Spinner size="sm" /> : 'Save Changes'}
              </button>
              <button type="button" className="btn-secondary" onClick={() => setEditTableModal(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
