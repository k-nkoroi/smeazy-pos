import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Bell,
  BedDouble,
  Building2,
  Calendar as CalendarIcon,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  DoorOpen,
  Edit2,
  Globe,
  Plus,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { Spinner } from '../components/shared/Spinner'
import { accommodationApi, bookingsApi } from '../lib/api'

interface Room {
  item_id: string
  room_name: string
  sku?: string
  nightly_rate: number
  description?: string
  status: string
}

interface Booking {
  id: string
  booking_type: 'room' | 'conference_hall'
  item_id?: string | null
  space_name: string
  booking_date: string
  end_date: string
  nights: number
  rate_kes: number
  customer_name: string
  customer_phone?: string | null
  customer_email?: string | null
  guests_count: number
  notes?: string | null
  status: 'pending' | 'confirmed' | 'checked_in' | 'completed' | 'cancelled'
  source: 'pos' | 'web'
  is_read: number
  order_id?: string | null
  created_at: string
}

const CONFERENCE_HALL_RATE = 3000
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function toIsoDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function monthKey(year: number, monthIdx: number): string {
  return `${year}-${String(monthIdx + 1).padStart(2, '0')}`
}

function monthLabel(year: number, monthIdx: number): string {
  return new Date(year, monthIdx, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

function statusPill(status: string) {
  switch (status) {
    case 'pending':
      return 'bg-amber-100 text-amber-800 border border-amber-300'
    case 'confirmed':
      return 'bg-sky-100 text-sky-800 border border-sky-300'
    case 'checked_in':
      return 'bg-emerald-100 text-emerald-800 border border-emerald-300'
    case 'completed':
      return 'bg-slate-100 text-slate-600 border border-slate-200'
    case 'cancelled':
      return 'bg-rose-100 text-rose-700 border border-rose-200'
    default:
      return 'bg-slate-100 text-slate-700'
  }
}

export default function BookingsPage() {
  const navigate = useNavigate()
  const now = new Date()
  const todayIso = toIsoDate(now)

  const [year, setYear] = useState(now.getFullYear())
  const [monthIdx, setMonthIdx] = useState(now.getMonth())
  const [selectedDate, setSelectedDate] = useState<string>(todayIso)
  const [spaceFilter, setSpaceFilter] = useState<'all' | 'room' | 'conference_hall'>('all')
  const [showCancelled, setShowCancelled] = useState(false)

  const [rooms, setRooms] = useState<Room[]>([])
  const [bookings, setBookings] = useState<Booking[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)

  // Modal for Create / Edit Booking
  const [showModal, setShowModal] = useState(false)
  const [editing, setEditing] = useState<Booking | null>(null)
  const [saving, setSaving] = useState(false)
  const [bookedDatesForSelection, setBookedDatesForSelection] = useState<string[]>([])
  const [form, setForm] = useState({
    booking_type: 'room' as 'room' | 'conference_hall',
    item_id: '',
    booking_date: todayIso,
    nights: 1,
    customer_name: '',
    customer_phone: '',
    customer_email: '',
    guests_count: 1,
    notes: '',
  })

  const currentMonth = monthKey(year, monthIdx)

  const loadAll = useCallback(async () => {
    try {
      const [roomsRes, bookingsRes] = await Promise.all([
        accommodationApi.listRooms(),
        bookingsApi.list({
          month: currentMonth,
          booking_type: spaceFilter === 'all' ? undefined : spaceFilter,
          include_cancelled: showCancelled,
        }),
      ])
      setRooms(roomsRes.data?.data ?? [])
      const bData = bookingsRes.data?.data
      setBookings(bData?.items ?? [])
      setUnreadCount(bData?.unread_count ?? 0)
    } catch {
      toast.error('Failed to load bookings')
    } finally {
      setLoading(false)
    }
  }, [currentMonth, spaceFilter, showCancelled])

  useEffect(() => {
    loadAll()
    const timer = setInterval(loadAll, 30000)
    return () => clearInterval(timer)
  }, [loadAll])

  // Load live unavailable dates for the currently selected space in the modal
  useEffect(() => {
    if (!showModal) return
    if (form.booking_type === 'room' && !form.item_id) {
      setBookedDatesForSelection([])
      return
    }
    const m = form.booking_date?.slice(0, 7) || currentMonth
    bookingsApi
      .availability({
        booking_type: form.booking_type,
        item_id: form.booking_type === 'room' ? form.item_id : undefined,
        month: m,
      })
      .then((r) => setBookedDatesForSelection(r.data?.data?.booked_dates ?? []))
      .catch(() => setBookedDatesForSelection([]))
  }, [showModal, form.booking_type, form.item_id, form.booking_date, currentMonth])

  function prevMonth() {
    if (monthIdx === 0) {
      setYear((y) => y - 1)
      setMonthIdx(11)
    } else {
      setMonthIdx((m) => m - 1)
    }
  }

  function nextMonth() {
    if (monthIdx === 11) {
      setYear((y) => y + 1)
      setMonthIdx(0)
    } else {
      setMonthIdx((m) => m + 1)
    }
  }

  function openNewBooking(presetDate?: string, presetType?: 'room' | 'conference_hall') {
    setEditing(null)
    const defaultType = presetType ?? 'room'
    setForm({
      booking_type: defaultType,
      item_id: rooms[0]?.item_id ?? '',
      booking_date: presetDate || selectedDate || todayIso,
      nights: 1,
      customer_name: '',
      customer_phone: '',
      customer_email: '',
      guests_count: defaultType === 'conference_hall' ? 20 : 1,
      notes: '',
    })
    setShowModal(true)
  }

  function openEditBooking(b: Booking) {
    setEditing(b)
    setForm({
      booking_type: b.booking_type,
      item_id: b.item_id ?? rooms[0]?.item_id ?? '',
      booking_date: b.booking_date,
      nights: b.nights,
      customer_name: b.customer_name,
      customer_phone: b.customer_phone ?? '',
      customer_email: b.customer_email ?? '',
      guests_count: b.guests_count,
      notes: b.notes ?? '',
    })
    setShowModal(true)
  }

  async function saveBooking(e: React.FormEvent) {
    e.preventDefault()
    if (!form.customer_name.trim()) return toast.error('Guest / Customer name is required')
    if (form.booking_type === 'room' && !form.item_id) return toast.error('Select a room to book')
    setSaving(true)
    try {
      if (editing) {
        await bookingsApi.update(editing.id, {
          item_id: form.booking_type === 'room' ? form.item_id : undefined,
          booking_date: form.booking_date,
          nights: Math.max(1, Number(form.nights) || 1),
          customer_name: form.customer_name.trim(),
          customer_phone: form.customer_phone.trim() || undefined,
          customer_email: form.customer_email.trim() || undefined,
          guests_count: Math.max(1, Number(form.guests_count) || 1),
          notes: form.notes.trim() || undefined,
        })
        toast.success('Booking updated')
      } else {
        await bookingsApi.create({
          booking_type: form.booking_type,
          item_id: form.booking_type === 'room' ? form.item_id : undefined,
          booking_date: form.booking_date,
          nights: Math.max(1, Number(form.nights) || 1),
          customer_name: form.customer_name.trim(),
          customer_phone: form.customer_phone.trim() || undefined,
          customer_email: form.customer_email.trim() || undefined,
          guests_count: Math.max(1, Number(form.guests_count) || 1),
          notes: form.notes.trim() || undefined,
        })
        toast.success(
          form.booking_type === 'conference_hall'
            ? `Conference Hall booked for ${form.booking_date} (KES ${(CONFERENCE_HALL_RATE * (Number(form.nights) || 1)).toLocaleString()})`
            : `Room booked for ${form.customer_name.trim()}`,
        )
      }
      setShowModal(false)
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not save booking')
    } finally {
      setSaving(false)
    }
  }

  async function handleCheckIn(b: Booking) {
    setBusyId(b.id)
    try {
      const res = await bookingsApi.checkIn(b.id)
      const orderId = res.data?.data?.order_id
      toast.success(`Checked in ${b.space_name} — POS order opened`)
      loadAll()
      if (orderId) navigate(`/pos/${orderId}`)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Check-in failed')
    } finally {
      setBusyId(null)
    }
  }

  async function handleAcknowledge(b: Booking) {
    setBusyId(b.id)
    try {
      await bookingsApi.acknowledge(b.id)
      toast.success(`Confirmed web booking for ${b.customer_name}`)
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not acknowledge booking')
    } finally {
      setBusyId(null)
    }
  }

  async function handleAcknowledgeAll() {
    try {
      await bookingsApi.acknowledgeAll()
      toast.success('All new web booking notifications marked as read')
      loadAll()
    } catch {
      toast.error('Failed to mark notifications read')
    }
  }

  async function handleCancel(b: Booking) {
    if (!confirm(`Cancel ${b.space_name} booking for ${b.customer_name} (${b.booking_date})?`)) return
    setBusyId(b.id)
    try {
      await bookingsApi.cancel(b.id)
      toast.success('Booking cancelled')
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not cancel booking')
    } finally {
      setBusyId(null)
    }
  }

  // Build calendar cells for current month
  const calendarDays = useMemo(() => {
    const first = new Date(year, monthIdx, 1)
    const startPad = first.getDay()
    const daysInMonth = new Date(year, monthIdx + 1, 0).getDate()
    const cells: Array<{ iso: string | null; dayNum: number | null }> = []
    for (let i = 0; i < startPad; i++) cells.push({ iso: null, dayNum: null })
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({
        iso: `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        dayNum: d,
      })
    }
    return cells
  }, [year, monthIdx])

  // Map every active booking onto each calendar date it covers
  const bookingsByDate = useMemo(() => {
    const map: Record<string, Booking[]> = {}
    for (const b of bookings) {
      if (b.status === 'cancelled' && !showCancelled) continue
      const start = new Date(`${b.booking_date}T00:00:00`)
      const end = new Date(`${b.end_date}T00:00:00`)
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue
      const cur = new Date(start)
      let guard = 0
      while (cur <= end && guard < 90) {
        const key = toIsoDate(cur)
        if (!map[key]) map[key] = []
        map[key].push(b)
        cur.setDate(cur.getDate() + 1)
        guard++
      }
    }
    return map
  }, [bookings, showCancelled])

  const unreadBookings = useMemo(
    () => bookings.filter((b) => b.is_read === 0 && b.status !== 'cancelled'),
    [bookings],
  )

  const selectedDayBookings = selectedDate ? (bookingsByDate[selectedDate] ?? []) : []

  const estimatedTotalKes = useMemo(() => {
    const n = Math.max(1, Number(form.nights) || 1)
    if (form.booking_type === 'conference_hall') return CONFERENCE_HALL_RATE * n
    const rm = rooms.find((r) => r.item_id === form.item_id)
    return (rm?.nightly_rate ?? 0) * n
  }, [form.booking_type, form.item_id, form.nights, rooms])

  const dateHasConflict =
    !editing &&
    Boolean(form.booking_date) &&
    bookedDatesForSelection.includes(form.booking_date)

  return (
    <Layout>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2 text-slate-900">
            <CalendarIcon className="w-6 h-6 text-brand-600" /> Bookings Calendar
            {unreadCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500 text-slate-950 animate-pulse">
                <Bell className="w-3.5 h-3.5" /> {unreadCount} New Web Booking{unreadCount > 1 ? 's' : ''}
              </span>
            )}
          </h1>
          <p className="text-slate-500 text-sm mt-0.5">
            Plan Accommodation Rooms &amp; Conference Hall (KES {CONFERENCE_HALL_RATE.toLocaleString()} flat/day) · Live website reservations via Supabase
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={loadAll} className="btn-secondary p-2.5" title="Refresh bookings">
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            onClick={() => openNewBooking(selectedDate, 'conference_hall')}
            className="px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold inline-flex items-center gap-1.5"
          >
            <Building2 className="w-4 h-4" /> Book Conference Hall
          </button>
          <button
            onClick={() => openNewBooking(selectedDate, 'room')}
            className="btn-primary inline-flex items-center gap-1.5 text-sm"
          >
            <Plus className="w-4 h-4" /> Book Room
          </button>
        </div>
      </div>

      {/* Unread Remote Website Bookings Notification Flag Banner */}
      {unreadBookings.length > 0 && (
        <div className="mb-5 rounded-2xl bg-amber-50 border-2 border-amber-400 p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-950 font-bold text-sm">
              <Bell className="w-5 h-5 text-amber-600 shrink-0" />
              <span>
                {unreadBookings.length} New Website Booking{unreadBookings.length > 1 ? 's' : ''} Received
              </span>
            </div>
            <button
              type="button"
              onClick={handleAcknowledgeAll}
              className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-bold"
            >
              Mark All Read
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {unreadBookings.map((b) => (
              <div
                key={b.id}
                className="bg-white rounded-xl p-3 border border-amber-200 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 text-[10px] font-bold">
                      <Globe className="w-3 h-3" /> WEB
                    </span>
                    <p className="font-bold text-sm text-slate-900 truncate">{b.space_name}</p>
                  </div>
                  <p className="text-xs text-slate-600 truncate">
                    {b.customer_name} {b.customer_phone ? `· ${b.customer_phone}` : ''}
                  </p>
                  <p className="text-xs font-semibold text-amber-800">
                    {b.booking_date}{b.end_date !== b.booking_date ? ` → ${b.end_date}` : ''} · KES {b.rate_kes.toLocaleString()}
                  </p>
                </div>
                <div className="flex flex-col gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busyId === b.id}
                    onClick={() => handleAcknowledge(b)}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Check className="w-3 h-3" /> Confirm
                  </button>
                  <button
                    type="button"
                    disabled={busyId === b.id}
                    onClick={() => handleCheckIn(b)}
                    className="px-2.5 py-1 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <DoorOpen className="w-3 h-3" /> Check In
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Calendar Controls & Legend */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2">
          <button type="button" onClick={prevMonth} className="btn-secondary p-2" title="Previous month">
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-base font-bold text-slate-900 min-w-[170px] text-center">
            {monthLabel(year, monthIdx)}
          </span>
          <button type="button" onClick={nextMonth} className="btn-secondary p-2" title="Next month">
            <ChevronRight className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setYear(now.getFullYear())
              setMonthIdx(now.getMonth())
              setSelectedDate(todayIso)
            }}
            className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
          >
            Today
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {([
            ['all', 'All Spaces'],
            ['room', 'Rooms'],
            ['conference_hall', 'Conference Hall'],
          ] as const).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              onClick={() => setSpaceFilter(val)}
              className={clsx(
                'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                spaceFilter === val ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50',
              )}
            >
              {lbl}
            </button>
          ))}
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 ml-1 cursor-pointer">
            <input
              type="checkbox"
              checked={showCancelled}
              onChange={(e) => setShowCancelled(e.target.checked)}
              className="rounded"
            />
            Show cancelled
          </label>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center pt-12">
          <Spinner size="lg" />
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          {/* Monthly Calendar Grid */}
          <div className="xl:col-span-8 card p-4">
            <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-500 mb-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-violet-500" /> Conference Hall (KES 3,000)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-sky-500" /> Accommodation Room
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-500" /> New Web Booking
              </span>
            </div>

            <div className="grid grid-cols-7 gap-1 mb-1">
              {WEEKDAYS.map((w) => (
                <div key={w} className="text-center text-[11px] font-bold uppercase text-slate-400 py-1">
                  {w}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-1">
              {calendarDays.map((cell, idx) => {
                if (!cell.iso) {
                  return <div key={`pad-${idx}`} className="min-h-[82px] rounded-lg bg-slate-50/50" />
                }
                const dayBookings = bookingsByDate[cell.iso] ?? []
                const isToday = cell.iso === todayIso
                const isSelected = cell.iso === selectedDate
                const hasUnread = dayBookings.some((b) => b.is_read === 0)
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    onClick={() => setSelectedDate(cell.iso!)}
                    className={clsx(
                      'min-h-[86px] p-1.5 rounded-xl border text-left flex flex-col transition-all',
                      isSelected
                        ? 'border-brand-600 ring-2 ring-brand-500/30 bg-brand-50/40'
                        : dayBookings.length > 0
                          ? 'border-slate-200 bg-white hover:border-brand-400'
                          : 'border-slate-100 bg-slate-50/40 hover:bg-white hover:border-slate-300',
                    )}
                  >
                    <div className="flex items-center justify-between w-full mb-1">
                      <span
                        className={clsx(
                          'text-xs font-bold w-6 h-6 rounded-full flex items-center justify-center',
                          isToday ? 'bg-brand-600 text-white' : 'text-slate-700',
                        )}
                      >
                        {cell.dayNum}
                      </span>
                      {hasUnread && <span className="w-2 h-2 rounded-full bg-amber-500" title="New unread web booking" />}
                    </div>
                    <div className="space-y-0.5 w-full overflow-hidden">
                      {dayBookings.slice(0, 3).map((b) => (
                        <div
                          key={b.id}
                          className={clsx(
                            'px-1.5 py-0.5 rounded text-[10px] font-semibold truncate',
                            b.status === 'cancelled'
                              ? 'bg-slate-200 text-slate-500 line-through'
                              : b.booking_type === 'conference_hall'
                                ? 'bg-violet-100 text-violet-900 border border-violet-200'
                                : b.status === 'checked_in'
                                  ? 'bg-emerald-100 text-emerald-900 border border-emerald-200'
                                  : 'bg-sky-100 text-sky-900 border border-sky-200',
                          )}
                          title={`${b.space_name} — ${b.customer_name}`}
                        >
                          {b.booking_type === 'conference_hall' ? '🏛 Hall' : b.space_name}
                        </div>
                      ))}
                      {dayBookings.length > 3 && (
                        <div className="text-[10px] text-slate-500 font-semibold pl-1">
                          +{dayBookings.length - 3} more
                        </div>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Selected Date Details & Quick Actions */}
          <div className="xl:col-span-4 space-y-4">
            <div className="card p-4">
              <div className="flex items-center justify-between gap-2 mb-3">
                <div>
                  <h2 className="font-bold text-slate-900 text-base">{selectedDate}</h2>
                  <p className="text-xs text-slate-500">
                    {selectedDayBookings.length} booked space{selectedDayBookings.length === 1 ? '' : 's'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => openNewBooking(selectedDate)}
                  className="px-3 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Add
                </button>
              </div>

              {selectedDayBookings.length === 0 ? (
                <div className="py-8 text-center text-slate-400 text-xs space-y-2">
                  <CalendarIcon className="w-8 h-8 mx-auto opacity-30" />
                  <p>All rooms &amp; Conference Hall are available on {selectedDate}.</p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {selectedDayBookings.map((b) => (
                    <div
                      key={b.id}
                      className={clsx(
                        'p-3 rounded-xl border space-y-2',
                        b.is_read === 0 ? 'border-amber-400 bg-amber-50/50' : 'border-slate-200 bg-slate-50/60',
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {b.booking_type === 'conference_hall' ? (
                              <Building2 className="w-4 h-4 text-violet-600 shrink-0" />
                            ) : (
                              <BedDouble className="w-4 h-4 text-sky-600 shrink-0" />
                            )}
                            <p className="font-bold text-sm text-slate-900 truncate">{b.space_name}</p>
                            {b.source === 'web' && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px] font-bold">
                                WEB
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-medium text-slate-700 mt-0.5">{b.customer_name}</p>
                          {(b.customer_phone || b.customer_email) && (
                            <p className="text-[11px] text-slate-500">
                              {[b.customer_phone, b.customer_email].filter(Boolean).join(' · ')}
                            </p>
                          )}
                          <p className="text-[11px] text-slate-600 mt-0.5">
                            {b.booking_date}
                            {b.end_date !== b.booking_date ? ` → ${b.end_date}` : ''} ({b.nights}{' '}
                            {b.booking_type === 'conference_hall' ? 'day' : 'night'}
                            {b.nights > 1 ? 's' : ''}) ·{' '}
                            <strong className="text-slate-900">KES {b.rate_kes.toLocaleString()}</strong>
                          </p>
                          {b.notes && <p className="text-[11px] text-slate-500 italic mt-0.5">{b.notes}</p>}
                        </div>
                        <span className={clsx('px-2 py-0.5 rounded-full text-[10px] font-bold capitalize shrink-0', statusPill(b.status))}>
                          {b.status.replace('_', ' ')}
                        </span>
                      </div>

                      {b.status !== 'cancelled' && b.status !== 'completed' && (
                        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-slate-200/70">
                          {b.is_read === 0 && (
                            <button
                              type="button"
                              disabled={busyId === b.id}
                              onClick={() => handleAcknowledge(b)}
                              className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-bold inline-flex items-center gap-1"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" /> Acknowledge
                            </button>
                          )}
                          {b.status !== 'checked_in' ? (
                            <button
                              type="button"
                              disabled={busyId === b.id}
                              onClick={() => handleCheckIn(b)}
                              className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <DoorOpen className="w-3.5 h-3.5" /> Check In → POS
                            </button>
                          ) : b.order_id ? (
                            <button
                              type="button"
                              onClick={() => navigate(`/pos/${b.order_id}`)}
                              className="px-2.5 py-1 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <DoorOpen className="w-3.5 h-3.5" /> Open Bill
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => openEditBooking(b)}
                            className="px-2 py-1 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs inline-flex items-center gap-1"
                          >
                            <Edit2 className="w-3 h-3" /> Edit
                          </button>
                          <button
                            type="button"
                            disabled={busyId === b.id}
                            onClick={() => handleCancel(b)}
                            className="px-2 py-1 rounded-lg bg-white border border-rose-200 hover:bg-rose-50 text-rose-600 text-xs inline-flex items-center gap-1 ml-auto"
                          >
                            <XCircle className="w-3 h-3" /> Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Monthly Summary List */}
            <div className="card p-4">
              <h3 className="font-bold text-sm text-slate-900 mb-2">
                All Bookings in {monthLabel(year, monthIdx)} ({bookings.length})
              </h3>
              <div className="space-y-1.5 max-h-[260px] overflow-y-auto pr-1">
                {bookings.length === 0 ? (
                  <p className="text-xs text-slate-400 py-4 text-center">No bookings recorded this month yet.</p>
                ) : (
                  bookings.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => setSelectedDate(b.booking_date)}
                      className="w-full text-left p-2 rounded-lg hover:bg-slate-50 border border-slate-100 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-800 truncate">
                          {b.booking_date} · {b.space_name}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">{b.customer_name}</p>
                      </div>
                      <span className={clsx('px-2 py-0.5 rounded-full text-[10px] font-semibold capitalize shrink-0', statusPill(b.status))}>
                        {b.status.replace('_', ' ')}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Create / Edit Booking Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <form onSubmit={saveBooking} className="bg-white rounded-2xl p-6 w-full max-w-lg shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg text-slate-900">
                {editing ? 'Edit Booking' : 'New Space Booking'}
              </h2>
              <button type="button" onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Step 1: Booking Type */}
            {!editing && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setForm((p) => ({ ...p, booking_type: 'room', item_id: p.item_id || rooms[0]?.item_id || '' }))}
                  className={clsx(
                    'p-3 rounded-xl border-2 text-left transition-all',
                    form.booking_type === 'room'
                      ? 'border-sky-500 bg-sky-50 text-sky-950'
                      : 'border-slate-200 hover:border-slate-300 text-slate-600',
                  )}
                >
                  <BedDouble className="w-5 h-5 text-sky-600 mb-1" />
                  <p className="font-bold text-sm">Accommodation Room</p>
                  <p className="text-[11px] text-slate-500">Per-night room rate</p>
                </button>
                <button
                  type="button"
                  onClick={() => setForm((p) => ({ ...p, booking_type: 'conference_hall', guests_count: Math.max(p.guests_count, 10) }))}
                  className={clsx(
                    'p-3 rounded-xl border-2 text-left transition-all',
                    form.booking_type === 'conference_hall'
                      ? 'border-violet-500 bg-violet-50 text-violet-950'
                      : 'border-slate-200 hover:border-slate-300 text-slate-600',
                  )}
                >
                  <Building2 className="w-5 h-5 text-violet-600 mb-1" />
                  <p className="font-bold text-sm">Conference Hall</p>
                  <p className="text-[11px] text-slate-500">Flat rate KES 3,000 / day</p>
                </button>
              </div>
            )}

            {/* Dynamic Room selector */}
            {form.booking_type === 'room' && (
              <div>
                <label className="label">Select Room *</label>
                <select
                  className="input"
                  value={form.item_id}
                  onChange={(e) => setForm((p) => ({ ...p, item_id: e.target.value }))}
                  required
                >
                  <option value="">— Choose a room —</option>
                  {rooms.map((r) => (
                    <option key={r.item_id} value={r.item_id}>
                      {r.room_name} — KES {r.nightly_rate.toLocaleString()}/night ({r.status})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">
                  {form.booking_type === 'conference_hall' ? 'Event Date *' : 'Check-in Date *'}
                </label>
                <input
                  type="date"
                  className="input"
                  required
                  value={form.booking_date}
                  onChange={(e) => setForm((p) => ({ ...p, booking_date: e.target.value }))}
                />
              </div>
              <div>
                <label className="label">
                  {form.booking_type === 'conference_hall' ? 'Days' : 'Nights'}
                </label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  className="input"
                  value={form.nights}
                  onChange={(e) => setForm((p) => ({ ...p, nights: Math.max(1, parseInt(e.target.value || '1', 10)) }))}
                />
              </div>
            </div>

            {dateHasConflict && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-300 text-rose-800 text-xs font-semibold">
                This space is already booked on {form.booking_date}. Choose another date or room.
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Guest / Organization Name *</label>
                <input
                  className="input"
                  required
                  placeholder="e.g. Jane Wanjiku / Adira Ltd"
                  value={form.customer_name}
                  onChange={(e) => setForm((p) => ({ ...p, customer_name: e.target.value }))}
                />
              </div>
              <div>
                <label className="label">Phone Number</label>
                <input
                  className="input"
                  placeholder="e.g. 0712 345 678"
                  value={form.customer_phone}
                  onChange={(e) => setForm((p) => ({ ...p, customer_phone: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Email (optional)</label>
                <input
                  type="email"
                  className="input"
                  placeholder="guest@example.com"
                  value={form.customer_email}
                  onChange={(e) => setForm((p) => ({ ...p, customer_email: e.target.value }))}
                />
              </div>
              <div>
                <label className="label">Guests / Attendees</label>
                <input
                  type="number"
                  min={1}
                  className="input"
                  value={form.guests_count}
                  onChange={(e) => setForm((p) => ({ ...p, guests_count: Math.max(1, parseInt(e.target.value || '1', 10)) }))}
                />
              </div>
            </div>

            <div>
              <label className="label">Notes</label>
              <textarea
                className="input min-h-[64px] resize-none"
                placeholder="Special requests, projector setup, early check-in..."
                value={form.notes}
                onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
              />
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between text-sm">
              <span className="text-slate-600 font-medium">Estimated Rate</span>
              <span className="font-black text-brand-700 text-base">
                KES {estimatedTotalKes.toLocaleString()}
              </span>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="submit"
                disabled={saving || dateHasConflict}
                className="btn-primary flex-1 flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {saving ? <Spinner size="sm" /> : editing ? 'Save Changes' : 'Confirm Booking'}
              </button>
              <button type="button" onClick={() => setShowModal(false)} className="btn-secondary">
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </Layout>
  )
}
