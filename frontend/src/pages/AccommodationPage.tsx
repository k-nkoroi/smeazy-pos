import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { BedDouble, CalendarDays, Key, Sparkles, RefreshCw, Clock, Plus, Edit2, Trash2, KeyRound, DoorOpen, X } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { accommodationApi } from '../lib/api'
import { Spinner } from '../components/shared/Spinner'
import { useAuthStore } from '../hooks/useAuth'
import { formatPosDateTime } from '../lib/clock'

interface Room {
  item_id: string
  room_name: string
  sku?: string
  nightly_rate: number
  description?: string
  status: 'ready' | 'occupied' | 'readying' | string
  current_order_id?: string
  guest_label?: string
  occupied_at?: string
  readying_at?: string
  notes?: string
  next_readying_at?: string
  today_booking?: {
    id: string
    customer_name: string
    booking_date: string
    end_date: string
    status: string
    source: string
  } | null
}

const STATUS_INFO: Record<string, { label: string; icon: any; card: string; badge: string }> = {
  ready:    { label: 'Ready',                   icon: Key,       card: 'border-emerald-200 bg-emerald-50/70', badge: 'bg-emerald-100 text-emerald-800' },
  occupied: { label: 'Occupied',                icon: BedDouble, card: 'border-red-200 bg-red-50/70',          badge: 'bg-red-100 text-red-800' },
  readying: { label: 'Readying (Key Returned)', icon: Sparkles,  card: 'border-amber-200 bg-amber-50/70',      badge: 'bg-amber-100 text-amber-800' },
}

function fmtTime(iso?: string) {
  if (!iso) return null
  return formatPosDateTime(iso)
}

export default function AccommodationPage() {
  const roles = useAuthStore(s => s.user?.roles)
  const canManageRooms = (roles ?? []).some(r => ['entrepreneur', 'admin_staff', 'cashier', 'storekeeper'].includes(r))
  const canDeleteRooms = (roles ?? []).some(r => ['entrepreneur', 'admin_staff', 'cashier'].includes(r))

  const [rooms, setRooms] = useState<Room[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | 'ready' | 'occupied' | 'readying'>('all')

  // Create / Edit Room modal state
  const [showModal, setShowModal] = useState(false)
  const [editingRoom, setEditingRoom] = useState<Room | null>(null)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({ name: '', sku: '', nightly_rate: '', description: '', notes: '' })

  async function load() {
    const res = await accommodationApi.listRooms().catch(() => null)
    if (res) setRooms(res.data.data ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
    const t = setInterval(load, 30000)
    return () => clearInterval(t)
  }, [])

  function openNewRoom() {
    setEditingRoom(null)
    setForm({ name: '', sku: '', nightly_rate: '', description: '', notes: '' })
    setShowModal(true)
  }

  function openEditRoom(room: Room) {
    setEditingRoom(room)
    setForm({
      name: room.room_name,
      sku: room.sku ?? '',
      nightly_rate: String(room.nightly_rate ?? 0),
      description: room.description ?? '',
      notes: room.notes ?? '',
    })
    setShowModal(true)
  }

  async function saveRoom(e: React.FormEvent) {
    e.preventDefault()
    const name = form.name.trim()
    if (!name) return toast.error('Room name is required')
    const rate = parseFloat(form.nightly_rate || '0')
    if (!Number.isFinite(rate) || rate < 0) return toast.error('Enter a valid nightly rate')
    setSaving(true)
    try {
      if (editingRoom) {
        await accommodationApi.updateRoom(editingRoom.item_id, {
          name,
          sku: form.sku.trim() || undefined,
          nightly_rate: rate,
          description: form.description.trim() || undefined,
          notes: form.notes.trim(),
        })
        toast.success(`Updated room "${name}"`)
      } else {
        await accommodationApi.createRoom({
          name,
          sku: form.sku.trim() || undefined,
          nightly_rate: rate,
          description: form.description.trim() || undefined,
          notes: form.notes.trim() || undefined,
        })
        toast.success(`Created room "${name}" (added to system Accommodation category)`)
      }
      setShowModal(false)
      load()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to save room')
    } finally {
      setSaving(false)
    }
  }

  async function removeRoom(room: Room) {
    if (!confirm(`Remove room "${room.room_name}"? It will no longer appear on the POS or Accommodation board.`)) return
    setBusyId(room.item_id)
    try {
      await accommodationApi.deleteRoom(room.item_id)
      toast.success(`Removed room "${room.room_name}"`)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to remove room')
    } finally { setBusyId(null) }
  }

  async function markReady(room: Room) {
    setBusyId(room.item_id)
    try {
      await accommodationApi.setReady(room.item_id)
      toast.success(`${room.room_name} marked Ready (key at reception)`)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to update room')
    } finally { setBusyId(null) }
  }

  async function markKeyReturned(room: Room) {
    setBusyId(room.item_id)
    try {
      await accommodationApi.setReadying(room.item_id, 'Key returned to reception — housekeeping notified')
      toast.success(`${room.room_name} moved to Readying (Key Returned)`)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to log key return')
    } finally { setBusyId(null) }
  }

  async function markOccupied(room: Room) {
    setBusyId(room.item_id)
    try {
      await accommodationApi.setOccupied(room.item_id)
      toast.success(`${room.room_name} checked in (Occupied)`)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to check in room')
    } finally { setBusyId(null) }
  }

  const counts = rooms.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1
    return acc
  }, {} as Record<string, number>)

  const visibleRooms = filter === 'all' ? rooms : rooms.filter(r => r.status === filter)

  return (
    <Layout>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <BedDouble className="w-6 h-6 text-brand-600" /> Accommodation
          </h1>
          <p className="text-slate-500 text-sm mt-0.5">
            {rooms.length} room(s) · {counts.ready ?? 0} ready · {counts.occupied ?? 0} occupied · {counts.readying ?? 0} readying (key returned)
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/bookings" className="btn-secondary inline-flex items-center gap-1.5 text-sm">
            <CalendarDays className="w-4 h-4 text-brand-600" /> Bookings Calendar
          </Link>
          <button onClick={load} className="btn-secondary p-2.5" title="Refresh rooms">
            <RefreshCw className="w-4 h-4" />
          </button>
          {canManageRooms && (
            <button onClick={openNewRoom} className="btn-primary flex items-center gap-1.5 text-sm">
              <Plus className="w-4 h-4" /> Add Room
            </button>
          )}
        </div>
      </div>

      {/* Info banner explaining system-managed Accommodation category */}
      <div className="mb-4 rounded-xl bg-sky-50 border border-sky-200 px-4 py-2.5 text-xs text-sky-900 flex flex-wrap items-center justify-between gap-2">
        <span>
          Rooms created or edited here automatically sync to the system-managed <strong>Accommodation</strong> POS category. Rooms do not hold stock quantity and are excluded from Stock Takes.
        </span>
      </div>

      {/* Status Filter Pills */}
      <div className="flex flex-wrap gap-2 mb-5">
        {([
          ['all', `All (${rooms.length})`],
          ['ready', `Ready (${counts.ready ?? 0})`],
          ['occupied', `Occupied (${counts.occupied ?? 0})`],
          ['readying', `Readying · Key Returned (${counts.readying ?? 0})`],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setFilter(key)}
            className={clsx(
              'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
              filter === key ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? <div className="flex justify-center pt-12"><Spinner size="lg" /></div> : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4">
          {visibleRooms.map(room => {
            const info = STATUS_INFO[room.status] ?? STATUS_INFO.ready
            const Icon = info.icon
            const busy = busyId === room.item_id
            return (
              <div key={room.item_id} className={clsx('card p-5 border-2 flex flex-col justify-between', info.card)}>
                <div>
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <div className="w-10 h-10 rounded-xl bg-white flex items-center justify-center shadow-sm shrink-0">
                      <Icon className="w-5 h-5 text-slate-700" />
                    </div>
                    <div className="flex items-center gap-1">
                      <span className={clsx('px-2 py-0.5 rounded-full text-[11px] font-semibold', info.badge)}>
                        {info.label}
                      </span>
                      {canManageRooms && (
                        <button
                          type="button"
                          onClick={() => openEditRoom(room)}
                          className="p-1.5 rounded-lg hover:bg-white/80 text-slate-500 hover:text-slate-800"
                          title="Edit room"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {canDeleteRooms && room.status !== 'occupied' && (
                        <button
                          type="button"
                          onClick={() => removeRoom(room)}
                          disabled={busy}
                          className="p-1.5 rounded-lg hover:bg-white/80 text-slate-400 hover:text-red-600"
                          title="Remove room"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="font-bold text-slate-900 text-base">{room.room_name}</p>
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    {room.sku && <span className="text-xs text-slate-400 font-mono">{room.sku}</span>}
                    <span className="text-sm font-bold text-brand-700">
                      KES {Number(room.nightly_rate || 0).toLocaleString()}/night
                    </span>
                  </div>
                  {room.description && (
                    <p className="text-xs text-slate-600 mt-1.5">{room.description}</p>
                  )}

                  {room.status === 'occupied' && (
                    <div className="mt-2.5 space-y-1 text-xs text-slate-600 bg-white/70 rounded-lg p-2 border border-red-100">
                      {room.guest_label && <p className="font-medium text-slate-800">Guest / Bill: {room.guest_label}</p>}
                      {room.occupied_at && <p className="text-slate-500">Checked in: {fmtTime(room.occupied_at)}</p>}
                      {room.next_readying_at && (
                        <p className="text-red-700 font-medium flex items-center gap-1">
                          <Clock className="w-3 h-3" /> Auto-readying at {fmtTime(room.next_readying_at)}
                        </p>
                      )}
                    </div>
                  )}

                  {room.status === 'readying' && (
                    <div className="mt-2.5 text-xs text-amber-800 bg-white/70 rounded-lg p-2 border border-amber-200 space-y-0.5">
                      <p className="font-semibold">Key returned — housekeeping required</p>
                      {room.readying_at && <p className="text-amber-700/80">Since: {fmtTime(room.readying_at)}</p>}
                    </div>
                  )}

                  {room.today_booking && room.status === 'ready' && (
                    <div className="mt-2.5 text-xs text-sky-900 bg-sky-100/80 rounded-lg p-2 border border-sky-300 space-y-0.5">
                      <p className="font-bold flex items-center gap-1">
                        <CalendarDays className="w-3.5 h-3.5" /> Reserved Today: {room.today_booking.customer_name}
                      </p>
                      <p className="text-[11px] text-sky-800">
                        {room.today_booking.booking_date}{room.today_booking.end_date !== room.today_booking.booking_date ? ` → ${room.today_booking.end_date}` : ''} ({room.today_booking.source.toUpperCase()})
                      </p>
                    </div>
                  )}

                  {room.notes && (
                    <p className="text-[11px] text-slate-500 mt-2 italic">Note: {room.notes}</p>
                  )}
                </div>

                {canManageRooms && (
                  <div className="mt-4 pt-3 border-t border-black/5 space-y-1.5">
                    {room.status === 'ready' && (
                      <button
                        onClick={() => markOccupied(room)}
                        disabled={busy}
                        className="w-full flex items-center justify-center gap-1.5 bg-white border border-slate-200 hover:border-red-300 hover:text-red-700 text-slate-600 text-xs font-medium py-2 rounded-lg transition-colors disabled:opacity-50"
                      >
                        {busy ? <Spinner size="sm" /> : <><DoorOpen className="w-3.5 h-3.5" /> Check In (Mark Occupied)</>}
                      </button>
                    )}

                    {room.status === 'occupied' && (
                      <>
                        <button
                          onClick={() => markKeyReturned(room)}
                          disabled={busy}
                          className="w-full flex items-center justify-center gap-1.5 bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold py-2 rounded-lg transition-colors disabled:opacity-50"
                        >
                          {busy ? <Spinner size="sm" /> : <><KeyRound className="w-3.5 h-3.5" /> Key Returned (Start Readying)</>}
                        </button>
                        <button
                          onClick={() => markReady(room)}
                          disabled={busy}
                          className="w-full flex items-center justify-center gap-1.5 bg-white border border-slate-200 hover:border-emerald-400 hover:text-emerald-700 text-slate-600 text-xs font-medium py-1.5 rounded-lg transition-colors disabled:opacity-50"
                        >
                          <Key className="w-3.5 h-3.5" /> Mark Ready Directly
                        </button>
                      </>
                    )}

                    {room.status === 'readying' && (
                      <button
                        onClick={() => markReady(room)}
                        disabled={busy}
                        className="w-full flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold py-2 rounded-lg transition-colors disabled:opacity-50"
                      >
                        {busy ? <Spinner size="sm" /> : <><Key className="w-3.5 h-3.5" /> Mark Ready (Key at Reception)</>}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {visibleRooms.length === 0 && (
            <div className="col-span-full card p-16 text-center text-slate-400">
              <BedDouble className="w-12 h-12 mx-auto mb-3 opacity-30" />
              <p className="mb-3">
                {rooms.length === 0
                  ? 'No accommodation rooms yet. Click "Add Room" to create your first room.'
                  : 'No rooms match this status filter.'}
              </p>
              {rooms.length === 0 && canManageRooms && (
                <button onClick={openNewRoom} className="btn-primary text-sm inline-flex items-center gap-1.5">
                  <Plus className="w-4 h-4" /> Add First Room
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Room Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <form onSubmit={saveRoom} className="bg-white rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg text-slate-900">
                {editingRoom ? 'Edit Room' : 'Add Accommodation Room'}
              </h2>
              <button type="button" onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div>
              <label className="label">Room Name *</label>
              <input
                className="input"
                placeholder="e.g. Cottage 1, Deluxe Double 4"
                value={form.name}
                onChange={e => setForm(p => ({ ...p, name: e.target.value }))}
                autoFocus
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">Nightly Rate (KES) *</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  className="input"
                  placeholder="e.g. 5000"
                  value={form.nightly_rate}
                  onChange={e => setForm(p => ({ ...p, nightly_rate: e.target.value }))}
                />
              </div>
              <div>
                <label className="label">Room Code / SKU</label>
                <input
                  className="input font-mono"
                  placeholder="Auto-generated if blank"
                  value={form.sku}
                  onChange={e => setForm(p => ({ ...p, sku: e.target.value }))}
                />
              </div>
            </div>
            <div>
              <label className="label">Room Type / Description</label>
              <input
                className="input"
                placeholder="e.g. En-suite King Bed, Pool View"
                value={form.description}
                onChange={e => setForm(p => ({ ...p, description: e.target.value }))}
              />
            </div>
            <div>
              <label className="label">Housekeeping / Reception Notes</label>
              <textarea
                className="input min-h-[70px] resize-none"
                placeholder="Optional room notes..."
                value={form.notes}
                onChange={e => setForm(p => ({ ...p, notes: e.target.value }))}
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button type="submit" disabled={saving} className="btn-primary flex-1 flex items-center justify-center gap-2">
                {saving ? <Spinner size="sm" /> : editingRoom ? 'Save Changes' : 'Create Room'}
              </button>
              <button type="button" onClick={() => setShowModal(false)} className="btn-secondary">Cancel</button>
            </div>
          </form>
        </div>
      )}
    </Layout>
  )
}
