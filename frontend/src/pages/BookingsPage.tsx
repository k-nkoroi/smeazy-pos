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
  Sparkles,
  Trash2,
  Users,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { Spinner } from '../components/shared/Spinner'
import { accommodationApi, bookingsApi, venuesApi } from '../lib/api'
import { useAuthStore } from '../hooks/useAuth'

interface Room {
  item_id: string
  room_name: string
  sku?: string
  nightly_rate: number
  description?: string
  status: string
}

interface EventVenue {
  id: string
  business_id: string
  item_id?: string | null
  name: string
  code: string
  description?: string | null
  capacity_pax: number
  pricing_unit: 'HOURLY' | 'HALF_DAY' | 'FULL_DAY' | 'PER_EVENT' | string
  rate_kes: number
  deposit_pct: number
  amenities: string[]
  status: 'READY' | 'BOOKED' | 'READYING' | 'MAINTENANCE' | string
  image_url?: string | null
  is_active: boolean
  sort_order: number
  notes?: string | null
  today_booking?: {
    id: string
    customer_name: string
    booking_date: string
    end_date: string
    status: string
    source: string
  } | null
}

interface Booking {
  id: string
  booking_type: 'room' | 'conference_hall' | 'venue'
  item_id?: string | null
  venue_id?: string | null
  space_name: string
  venue_name_snapshot?: string | null
  pricing_unit?: string | null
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

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const PRICING_UNIT_LABELS: Record<string, { short: string; plural: string; full: string }> = {
  HOURLY:    { short: 'hour',  plural: 'hours',  full: 'Hourly' },
  HALF_DAY:  { short: 'slot',  plural: 'slots',  full: 'Half Day' },
  FULL_DAY:  { short: 'day',   plural: 'days',   full: 'Full Day' },
  PER_EVENT: { short: 'event', plural: 'events', full: 'Per Event' },
}

const VENUE_STATUS_INFO: Record<string, { label: string; card: string; badge: string }> = {
  READY:       { label: 'Ready',       card: 'border-emerald-200 bg-emerald-50/60', badge: 'bg-emerald-100 text-emerald-800 border border-emerald-200' },
  BOOKED:      { label: 'Booked',      card: 'border-violet-200 bg-violet-50/60',   badge: 'bg-violet-100 text-violet-800 border border-violet-200' },
  READYING:    { label: 'Readying',    card: 'border-amber-200 bg-amber-50/60',     badge: 'bg-amber-100 text-amber-800 border border-amber-200' },
  MAINTENANCE: { label: 'Maintenance', card: 'border-slate-300 bg-slate-100/80',    badge: 'bg-slate-200 text-slate-700 border border-slate-300' },
}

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

function unitMeta(unit?: string | null) {
  return PRICING_UNIT_LABELS[unit || 'FULL_DAY'] ?? PRICING_UNIT_LABELS.FULL_DAY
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
  const roles = useAuthStore((s) => s.user?.roles ?? [])
  const canManageVenues = roles.some((r) => ['entrepreneur', 'admin_staff', 'cashier'].includes(r))
  const canOverrideRate = roles.some((r) => ['entrepreneur', 'admin_staff', 'cashier'].includes(r))

  const now = new Date()
  const todayIso = toIsoDate(now)

  const [activeTab, setActiveTab] = useState<'calendar' | 'venues'>('calendar')
  const [year, setYear] = useState(now.getFullYear())
  const [monthIdx, setMonthIdx] = useState(now.getMonth())
  const [selectedDate, setSelectedDate] = useState<string>(todayIso)
  const [spaceFilter, setSpaceFilter] = useState<'all' | 'room' | 'conference_hall'>('all')
  const [venueStatusFilter, setVenueStatusFilter] = useState<'ALL' | 'READY' | 'BOOKED' | 'READYING' | 'MAINTENANCE'>('ALL')
  const [showCancelled, setShowCancelled] = useState(false)

  const [rooms, setRooms] = useState<Room[]>([])
  const [venues, setVenues] = useState<EventVenue[]>([])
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
    venue_id: '',
    booking_date: todayIso,
    nights: 1,
    rate_override_kes: '',
    customer_name: '',
    customer_phone: '',
    customer_email: '',
    guests_count: 1,
    notes: '',
  })

  // Modal for Create / Edit Event Venue
  const [showVenueModal, setShowVenueModal] = useState(false)
  const [editingVenue, setEditingVenue] = useState<EventVenue | null>(null)
  const [savingVenue, setSavingVenue] = useState(false)
  const [venueForm, setVenueForm] = useState({
    name: '',
    code: '',
    description: '',
    capacity_pax: '50',
    pricing_unit: 'FULL_DAY',
    rate_kes: '',
    deposit_pct: '0',
    amenities_csv: '',
    status: 'READY',
    notes: '',
  })

  const currentMonth = monthKey(year, monthIdx)

  const loadAll = useCallback(async () => {
    try {
      const [roomsRes, venuesRes, bookingsRes] = await Promise.all([
        accommodationApi.listRooms(),
        venuesApi.list(),
        bookingsApi.list({
          month: currentMonth,
          booking_type: spaceFilter === 'all' ? undefined : spaceFilter,
          include_cancelled: showCancelled,
        }),
      ])
      setRooms(roomsRes.data?.data ?? [])
      setVenues(venuesRes.data?.data ?? bookingsRes.data?.data?.venues ?? [])
      const bData = bookingsRes.data?.data
      setBookings(bData?.items ?? [])
      setUnreadCount(bData?.unread_count ?? 0)
    } catch {
      toast.error('Failed to load bookings and venues')
    } finally {
      setLoading(false)
    }
  }, [currentMonth, spaceFilter, showCancelled])

  useEffect(() => {
    loadAll()
    const timer = setInterval(loadAll, 30000)
    return () => clearInterval(timer)
  }, [loadAll])

  // Load live unavailable dates for the currently selected room or venue in the modal
  useEffect(() => {
    if (!showModal) return
    if (form.booking_type === 'room' && !form.item_id) {
      setBookedDatesForSelection([])
      return
    }
    if (form.booking_type === 'conference_hall' && !form.venue_id) {
      setBookedDatesForSelection([])
      return
    }
    const m = form.booking_date?.slice(0, 7) || currentMonth
    bookingsApi
      .availability({
        booking_type: form.booking_type,
        item_id: form.booking_type === 'room' ? form.item_id : undefined,
        venue_id: form.booking_type === 'conference_hall' ? form.venue_id : undefined,
        month: m,
      })
      .then((r) => setBookedDatesForSelection(r.data?.data?.booked_dates ?? []))
      .catch(() => setBookedDatesForSelection([]))
  }, [showModal, form.booking_type, form.item_id, form.venue_id, form.booking_date, currentMonth])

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

  function openNewBooking(presetDate?: string, presetType?: 'room' | 'conference_hall', presetVenueId?: string) {
    setEditing(null)
    const defaultType = presetType ?? 'room'
    const firstBookableVenue =
      venues.find((v) => v.id === presetVenueId) ??
      venues.find((v) => v.is_active && v.status !== 'MAINTENANCE') ??
      venues[0]
    setForm({
      booking_type: defaultType,
      item_id: rooms[0]?.item_id ?? '',
      venue_id: firstBookableVenue?.id ?? '',
      booking_date: presetDate || selectedDate || todayIso,
      nights: 1,
      rate_override_kes: '',
      customer_name: '',
      customer_phone: '',
      customer_email: '',
      guests_count: defaultType === 'conference_hall' ? Math.min(20, firstBookableVenue?.capacity_pax ?? 20) : 1,
      notes: '',
    })
    setShowModal(true)
  }

  function openEditBooking(b: Booking) {
    setEditing(b)
    const normalizedType: 'room' | 'conference_hall' =
      b.booking_type === 'room' ? 'room' : 'conference_hall'
    setForm({
      booking_type: normalizedType,
      item_id: b.item_id ?? rooms[0]?.item_id ?? '',
      venue_id: b.venue_id ?? venues[0]?.id ?? '',
      booking_date: b.booking_date,
      nights: b.nights,
      rate_override_kes: '',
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
    if (form.booking_type === 'conference_hall' && !form.venue_id) {
      return toast.error('Select an event venue (or create one in the Venues Manager tab first)')
    }

    const overrideNum =
      canOverrideRate && form.rate_override_kes.trim() !== ''
        ? parseFloat(form.rate_override_kes)
        : undefined
    if (overrideNum !== undefined && (!Number.isFinite(overrideNum) || overrideNum < 0)) {
      return toast.error('Enter a valid non-negative rate override')
    }

    setSaving(true)
    try {
      if (editing) {
        await bookingsApi.update(editing.id, {
          item_id: form.booking_type === 'room' ? form.item_id : undefined,
          venue_id: form.booking_type === 'conference_hall' ? form.venue_id : undefined,
          booking_date: form.booking_date,
          nights: Math.max(1, Number(form.nights) || 1),
          rate_override_kes: overrideNum,
          customer_name: form.customer_name.trim(),
          customer_phone: form.customer_phone.trim() || undefined,
          customer_email: form.customer_email.trim() || undefined,
          guests_count: Math.max(1, Number(form.guests_count) || 1),
          notes: form.notes.trim() || undefined,
        })
        toast.success('Booking updated')
      } else {
        const res = await bookingsApi.create({
          booking_type: form.booking_type === 'conference_hall' ? 'venue' : 'room',
          item_id: form.booking_type === 'room' ? form.item_id : undefined,
          venue_id: form.booking_type === 'conference_hall' ? form.venue_id : undefined,
          booking_date: form.booking_date,
          nights: Math.max(1, Number(form.nights) || 1),
          rate_override_kes: overrideNum,
          customer_name: form.customer_name.trim(),
          customer_phone: form.customer_phone.trim() || undefined,
          customer_email: form.customer_email.trim() || undefined,
          guests_count: Math.max(1, Number(form.guests_count) || 1),
          notes: form.notes.trim() || undefined,
        })
        const created = res.data?.data
        toast.success(
          `${created?.space_name ?? 'Space'} booked for ${form.booking_date} (KES ${Number(created?.rate_kes ?? estimatedTotalKes).toLocaleString()})`,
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

  // ── Event Venue CRUD handlers ───────────────────────────────────────────────

  function openNewVenue() {
    setEditingVenue(null)
    setVenueForm({
      name: '',
      code: '',
      description: '',
      capacity_pax: '50',
      pricing_unit: 'FULL_DAY',
      rate_kes: '',
      deposit_pct: '0',
      amenities_csv: 'Projector, Wi-Fi, PA System',
      status: 'READY',
      notes: '',
    })
    setShowVenueModal(true)
  }

  function openEditVenue(v: EventVenue) {
    setEditingVenue(v)
    setVenueForm({
      name: v.name,
      code: v.code,
      description: v.description ?? '',
      capacity_pax: String(v.capacity_pax ?? 50),
      pricing_unit: v.pricing_unit || 'FULL_DAY',
      rate_kes: String(v.rate_kes ?? 0),
      deposit_pct: String(v.deposit_pct ?? 0),
      amenities_csv: (v.amenities ?? []).join(', '),
      status: v.status || 'READY',
      notes: v.notes ?? '',
    })
    setShowVenueModal(true)
  }

  async function saveVenue(e: React.FormEvent) {
    e.preventDefault()
    const name = venueForm.name.trim()
    if (!name) return toast.error('Venue name is required')
    const rate = parseFloat(venueForm.rate_kes || '0')
    if (!Number.isFinite(rate) || rate < 0) return toast.error('Enter a valid non-negative rate in KES')
    const capacity = Math.max(1, parseInt(venueForm.capacity_pax || '50', 10) || 50)
    const deposit = Math.min(100, Math.max(0, parseFloat(venueForm.deposit_pct || '0') || 0))
    const amenities = venueForm.amenities_csv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    setSavingVenue(true)
    try {
      if (editingVenue) {
        await venuesApi.update(editingVenue.id, {
          name,
          code: venueForm.code.trim() || undefined,
          description: venueForm.description.trim() || undefined,
          capacity_pax: capacity,
          pricing_unit: venueForm.pricing_unit,
          rate_kes: rate,
          deposit_pct: deposit,
          amenities,
          notes: venueForm.notes.trim(),
        })
        toast.success(`Updated venue "${name}"`)
      } else {
        await venuesApi.create({
          name,
          code: venueForm.code.trim() || undefined,
          description: venueForm.description.trim() || undefined,
          capacity_pax: capacity,
          pricing_unit: venueForm.pricing_unit,
          rate_kes: rate,
          deposit_pct: deposit,
          amenities,
          status: venueForm.status,
          notes: venueForm.notes.trim() || undefined,
        })
        toast.success(`Created venue "${name}" (synced to POS Events & Venues category)`)
      }
      setShowVenueModal(false)
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not save venue')
    } finally {
      setSavingVenue(false)
    }
  }

  async function changeVenueStatus(v: EventVenue, nextStatus: 'READY' | 'BOOKED' | 'READYING' | 'MAINTENANCE') {
    setBusyId(v.id)
    try {
      await venuesApi.setStatus(v.id, nextStatus)
      toast.success(`${v.name} marked ${VENUE_STATUS_INFO[nextStatus]?.label ?? nextStatus}`)
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not update venue status')
    } finally {
      setBusyId(null)
    }
  }

  async function removeVenue(v: EventVenue) {
    if (!confirm(`Deactivate venue "${v.name}"? Past bookings remain intact, and the venue will be hidden from new bookings and POS.`)) return
    setBusyId(v.id)
    try {
      await venuesApi.remove(v.id)
      toast.success(`Removed venue "${v.name}"`)
      loadAll()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Could not deactivate venue')
    } finally {
      setBusyId(null)
    }
  }

  // ── Booking action handlers ─────────────────────────────────────────────────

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

  const selectedVenue = useMemo(
    () => venues.find((v) => v.id === form.venue_id) ?? null,
    [venues, form.venue_id],
  )

  const estimatedTotalKes = useMemo(() => {
    if (canOverrideRate && form.rate_override_kes.trim() !== '') {
      const parsed = parseFloat(form.rate_override_kes)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
    const n = Math.max(1, Number(form.nights) || 1)
    if (form.booking_type === 'conference_hall') {
      return (selectedVenue?.rate_kes ?? 0) * n
    }
    const rm = rooms.find((r) => r.item_id === form.item_id)
    return (rm?.nightly_rate ?? 0) * n
  }, [form.booking_type, form.item_id, form.nights, form.rate_override_kes, rooms, selectedVenue, canOverrideRate])

  const dateHasConflict =
    !editing &&
    Boolean(form.booking_date) &&
    bookedDatesForSelection.includes(form.booking_date)

  const venueCounts = useMemo(() => {
    const c: Record<string, number> = { READY: 0, BOOKED: 0, READYING: 0, MAINTENANCE: 0 }
    for (const v of venues) c[v.status] = (c[v.status] ?? 0) + 1
    return c
  }, [venues])

  const visibleVenues = useMemo(
    () => (venueStatusFilter === 'ALL' ? venues : venues.filter((v) => v.status === venueStatusFilter)),
    [venues, venueStatusFilter],
  )

  return (
    <Layout>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2 text-slate-900">
            <CalendarIcon className="w-6 h-6 text-brand-600" /> Bookings &amp; Event Venues
            {unreadCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500 text-slate-950 animate-pulse">
                <Bell className="w-3.5 h-3.5" /> {unreadCount} New Web Booking{unreadCount > 1 ? 's' : ''}
              </span>
            )}
          </h1>
          <p className="text-slate-500 text-sm mt-0.5">
            Manage {venues.length} Event Venue{venues.length === 1 ? '' : 's'} &amp; {rooms.length} Accommodation Room{rooms.length === 1 ? '' : 's'} · Dynamic per-venue rates &amp; live Supabase reservations
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={loadAll} className="btn-secondary p-2.5" title="Refresh bookings & venues">
            <RefreshCw className="w-4 h-4" />
          </button>
          {activeTab === 'venues' ? (
            canManageVenues && (
              <button
                onClick={openNewVenue}
                className="btn-primary inline-flex items-center gap-1.5 text-sm"
              >
                <Plus className="w-4 h-4" /> Add Event Venue
              </button>
            )
          ) : (
            <>
              <button
                onClick={() => openNewBooking(selectedDate, 'conference_hall')}
                className="px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold inline-flex items-center gap-1.5"
              >
                <Building2 className="w-4 h-4" /> Book Event Venue
              </button>
              <button
                onClick={() => openNewBooking(selectedDate, 'room')}
                className="btn-primary inline-flex items-center gap-1.5 text-sm"
              >
                <Plus className="w-4 h-4" /> Book Room
              </button>
            </>
          )}
        </div>
      </div>

      {/* Primary Section Tabs: Bookings Calendar vs Venues Manager */}
      <div className="flex items-center gap-2 border-b border-slate-200 mb-5">
        <button
          type="button"
          onClick={() => setActiveTab('calendar')}
          className={clsx(
            'px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px inline-flex items-center gap-2 transition-colors',
            activeTab === 'calendar'
              ? 'border-brand-600 text-brand-700'
              : 'border-transparent text-slate-500 hover:text-slate-800',
          )}
        >
          <CalendarIcon className="w-4 h-4" /> Bookings Calendar
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('venues')}
          className={clsx(
            'px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px inline-flex items-center gap-2 transition-colors',
            activeTab === 'venues'
              ? 'border-violet-600 text-violet-700'
              : 'border-transparent text-slate-500 hover:text-slate-800',
          )}
        >
          <Building2 className="w-4 h-4" /> Venues Manager
          <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-100 text-slate-700 font-bold">
            {venues.length}
          </span>
        </button>
      </div>

      {/* Unread Remote Website Bookings Notification Flag Banner */}
      {unreadBookings.length > 0 && activeTab === 'calendar' && (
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

      {loading ? (
        <div className="flex justify-center pt-12">
          <Spinner size="lg" />
        </div>
      ) : activeTab === 'venues' ? (
        /* ── VENUES MANAGER TAB (mirrors Accommodation Room board) ── */
        <div>
          <div className="mb-4 rounded-xl bg-violet-50 border border-violet-200 px-4 py-2.5 text-xs text-violet-950 flex flex-wrap items-center justify-between gap-2">
            <span>
              Event &amp; Conference Venues created here automatically sync to the POS <strong>Events &amp; Venues</strong> category, the Bookings Calendar, and your online WordPress Booking widget. Venues are non-stocked and excluded from Stock Takes.
            </span>
          </div>

          <div className="flex flex-wrap gap-2 mb-5">
            {([
              ['ALL', `All (${venues.length})`],
              ['READY', `Ready (${venueCounts.READY ?? 0})`],
              ['BOOKED', `Booked (${venueCounts.BOOKED ?? 0})`],
              ['READYING', `Readying (${venueCounts.READYING ?? 0})`],
              ['MAINTENANCE', `Maintenance (${venueCounts.MAINTENANCE ?? 0})`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setVenueStatusFilter(key)}
                className={clsx(
                  'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                  venueStatusFilter === key
                    ? 'bg-slate-900 text-white'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {visibleVenues.map((v) => {
              const info = VENUE_STATUS_INFO[v.status] ?? VENUE_STATUS_INFO.READY
              const busy = busyId === v.id
              const u = unitMeta(v.pricing_unit)
              return (
                <div key={v.id} className={clsx('card p-5 border-2 flex flex-col justify-between', info.card)}>
                  <div>
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <div className="w-10 h-10 rounded-xl bg-white flex items-center justify-center shadow-sm shrink-0">
                        <Building2 className="w-5 h-5 text-violet-700" />
                      </div>
                      <div className="flex items-center gap-1">
                        <span className={clsx('px-2 py-0.5 rounded-full text-[11px] font-semibold', info.badge)}>
                          {info.label}
                        </span>
                        {canManageVenues && (
                          <button
                            type="button"
                            onClick={() => openEditVenue(v)}
                            className="p-1.5 rounded-lg hover:bg-white/80 text-slate-500 hover:text-slate-800"
                            title="Edit venue"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {canManageVenues && (
                          <button
                            type="button"
                            onClick={() => removeVenue(v)}
                            disabled={busy}
                            className="p-1.5 rounded-lg hover:bg-white/80 text-slate-400 hover:text-rose-600"
                            title="Deactivate venue"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="font-bold text-slate-900 text-base">{v.name}</p>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span className="text-xs text-slate-500 font-mono">{v.code}</span>
                      <span className="text-sm font-bold text-violet-700">
                        KES {Number(v.rate_kes || 0).toLocaleString()} / {u.short}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 mt-2 text-xs text-slate-600">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/80 border border-slate-200 font-medium">
                        <Users className="w-3 h-3 text-slate-500" /> Up to {v.capacity_pax} pax
                      </span>
                      <span className="px-2 py-0.5 rounded bg-white/80 border border-slate-200 font-medium">
                        {u.full}
                      </span>
                      {v.deposit_pct > 0 && (
                        <span className="px-2 py-0.5 rounded bg-white/80 border border-slate-200 font-medium">
                          {v.deposit_pct}% deposit
                        </span>
                      )}
                    </div>

                    {v.description && (
                      <p className="text-xs text-slate-600 mt-2">{v.description}</p>
                    )}

                    {v.amenities && v.amenities.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-2.5">
                        {v.amenities.map((a) => (
                          <span
                            key={a}
                            className="px-2 py-0.5 rounded-md bg-white/90 border border-slate-200 text-[11px] text-slate-600"
                          >
                            {a}
                          </span>
                        ))}
                      </div>
                    )}

                    {v.today_booking && (
                      <div className="mt-2.5 text-xs text-violet-900 bg-violet-100/80 rounded-lg p-2 border border-violet-300 space-y-0.5">
                        <p className="font-bold">Reserved Today: {v.today_booking.customer_name}</p>
                        <p className="text-[11px] text-violet-800">
                          {v.today_booking.booking_date}
                          {v.today_booking.end_date !== v.today_booking.booking_date ? ` → ${v.today_booking.end_date}` : ''} ({v.today_booking.source.toUpperCase()})
                        </p>
                      </div>
                    )}

                    {v.notes && (
                      <p className="text-[11px] text-slate-500 mt-2 italic">Note: {v.notes}</p>
                    )}
                  </div>

                  <div className="mt-4 pt-3 border-t border-black/5 space-y-1.5">
                    <button
                      type="button"
                      disabled={busy || v.status === 'MAINTENANCE'}
                      onClick={() => openNewBooking(selectedDate, 'conference_hall', v.id)}
                      className="w-full flex items-center justify-center gap-1.5 bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold py-2 rounded-lg transition-colors disabled:opacity-45"
                    >
                      <CalendarIcon className="w-3.5 h-3.5" /> Book This Venue
                    </button>
                    {canManageVenues && (
                      <div className="grid grid-cols-3 gap-1">
                        {v.status !== 'READY' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => changeVenueStatus(v, 'READY')}
                            className="px-2 py-1.5 rounded-lg bg-white border border-emerald-200 hover:bg-emerald-50 text-emerald-700 text-[11px] font-semibold"
                          >
                            Mark Ready
                          </button>
                        )}
                        {v.status !== 'READYING' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => changeVenueStatus(v, 'READYING')}
                            className="px-2 py-1.5 rounded-lg bg-white border border-amber-200 hover:bg-amber-50 text-amber-700 text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                          >
                            <Sparkles className="w-3 h-3" /> Readying
                          </button>
                        )}
                        {v.status !== 'MAINTENANCE' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => changeVenueStatus(v, 'MAINTENANCE')}
                            className="px-2 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                          >
                            <Wrench className="w-3 h-3" /> Maint.
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}

            {visibleVenues.length === 0 && (
              <div className="col-span-full card p-14 text-center text-slate-400">
                <Building2 className="w-12 h-12 mx-auto mb-3 opacity-30" />
                <p className="mb-3">
                  {venues.length === 0
                    ? 'No event venues configured yet. Add your conference halls, boardrooms, gardens, or lawns.'
                    : 'No venues match this status filter.'}
                </p>
                {venues.length === 0 && canManageVenues && (
                  <button onClick={openNewVenue} className="btn-primary text-sm inline-flex items-center gap-1.5">
                    <Plus className="w-4 h-4" /> Add First Event Venue
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* ── BOOKINGS CALENDAR TAB ── */
        <>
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
                ['conference_hall', 'Event Venues'],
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

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            {/* Monthly Calendar Grid */}
            <div className="xl:col-span-8 card p-4">
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-500 mb-3">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-violet-500" /> Event / Conference Venue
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
                                : b.booking_type !== 'room'
                                  ? 'bg-violet-100 text-violet-900 border border-violet-200'
                                  : b.status === 'checked_in'
                                    ? 'bg-emerald-100 text-emerald-900 border border-emerald-200'
                                    : 'bg-sky-100 text-sky-900 border border-sky-200',
                            )}
                            title={`${b.space_name} — ${b.customer_name}`}
                          >
                            {b.space_name}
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
                    <p>All rooms &amp; event venues are open on {selectedDate}.</p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {selectedDayBookings.map((b) => {
                      const isVenueBooking = b.booking_type !== 'room'
                      const u = unitMeta(b.pricing_unit)
                      return (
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
                                {isVenueBooking ? (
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
                                {isVenueBooking ? (b.nights > 1 ? u.plural : u.short) : b.nights > 1 ? 'nights' : 'night'}
                                ) ·{' '}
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
                      )
                    })}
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
        </>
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
                  <p className="text-[11px] text-slate-500">{rooms.length} configured room{rooms.length === 1 ? '' : 's'}</p>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setForm((p) => ({
                      ...p,
                      booking_type: 'conference_hall',
                      venue_id: p.venue_id || venues.find((v) => v.status !== 'MAINTENANCE')?.id || venues[0]?.id || '',
                      guests_count: Math.max(p.guests_count, 10),
                    }))
                  }
                  className={clsx(
                    'p-3 rounded-xl border-2 text-left transition-all',
                    form.booking_type === 'conference_hall'
                      ? 'border-violet-500 bg-violet-50 text-violet-950'
                      : 'border-slate-200 hover:border-slate-300 text-slate-600',
                  )}
                >
                  <Building2 className="w-5 h-5 text-violet-600 mb-1" />
                  <p className="font-bold text-sm">Event / Conference Venue</p>
                  <p className="text-[11px] text-slate-500">{venues.length} managed venue{venues.length === 1 ? '' : 's'}</p>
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

            {/* Dynamic Venue selector */}
            {form.booking_type === 'conference_hall' && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="label mb-0">Select Event Venue *</label>
                  {canManageVenues && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowModal(false)
                        setActiveTab('venues')
                        openNewVenue()
                      }}
                      className="text-xs font-semibold text-violet-600 hover:text-violet-800"
                    >
                      + Add Venue
                    </button>
                  )}
                </div>
                <select
                  className="input"
                  value={form.venue_id}
                  onChange={(e) => setForm((p) => ({ ...p, venue_id: e.target.value }))}
                  required
                >
                  <option value="">— Choose an event venue —</option>
                  {venues.map((v) => (
                    <option key={v.id} value={v.id} disabled={v.status === 'MAINTENANCE'}>
                      {v.name} ({v.capacity_pax} pax) — KES {v.rate_kes.toLocaleString()}/{unitMeta(v.pricing_unit).short} [{v.status}]
                    </option>
                  ))}
                </select>
                {selectedVenue && (
                  <p className="text-[11px] text-slate-500 mt-1">
                    {unitMeta(selectedVenue.pricing_unit).full} pricing · Capacity {selectedVenue.capacity_pax} pax
                    {selectedVenue.deposit_pct > 0 ? ` · ${selectedVenue.deposit_pct}% deposit` : ''}
                  </p>
                )}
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
                  {form.booking_type === 'conference_hall'
                    ? `Units (${unitMeta(selectedVenue?.pricing_unit).plural})`
                    : 'Nights'}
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
                This space is already booked on {form.booking_date}. Choose another date or space.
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

            {canOverrideRate && (
              <div>
                <label className="label">Custom Rate Override (KES — optional, audit logged)</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  className="input"
                  placeholder="Leave blank to use default space rate"
                  value={form.rate_override_kes}
                  onChange={(e) => setForm((p) => ({ ...p, rate_override_kes: e.target.value }))}
                />
              </div>
            )}

            <div>
              <label className="label">Notes</label>
              <textarea
                className="input min-h-[64px] resize-none"
                placeholder="Special requests, projector setup, seating layout..."
                value={form.notes}
                onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
              />
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between text-sm">
              <span className="text-slate-600 font-medium">
                {form.rate_override_kes.trim() ? 'Overridden Total' : 'Estimated Rate'}
              </span>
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

      {/* Create / Edit Event Venue Modal */}
      {showVenueModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <form onSubmit={saveVenue} className="bg-white rounded-2xl p-6 w-full max-w-lg shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg text-slate-900">
                {editingVenue ? 'Edit Event Venue' : 'Add Event / Conference Venue'}
              </h2>
              <button type="button" onClick={() => setShowVenueModal(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="label">Venue Name *</label>
                <input
                  className="input"
                  required
                  placeholder="e.g. Baobab Conference Hall, Garden Lawn"
                  value={venueForm.name}
                  onChange={(e) => setVenueForm((p) => ({ ...p, name: e.target.value }))}
                  autoFocus
                />
              </div>
              <div>
                <label className="label">Venue Code</label>
                <input
                  className="input font-mono uppercase"
                  placeholder="Auto if blank"
                  value={venueForm.code}
                  onChange={(e) => setVenueForm((p) => ({ ...p, code: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="label">Rate (KES) *</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  required
                  className="input"
                  placeholder="e.g. 15000"
                  value={venueForm.rate_kes}
                  onChange={(e) => setVenueForm((p) => ({ ...p, rate_kes: e.target.value }))}
                />
              </div>
              <div>
                <label className="label">Pricing Unit</label>
                <select
                  className="input"
                  value={venueForm.pricing_unit}
                  onChange={(e) => setVenueForm((p) => ({ ...p, pricing_unit: e.target.value }))}
                >
                  <option value="FULL_DAY">Full Day</option>
                  <option value="HALF_DAY">Half Day</option>
                  <option value="HOURLY">Hourly</option>
                  <option value="PER_EVENT">Per Event</option>
                </select>
              </div>
              <div>
                <label className="label">Capacity (pax)</label>
                <input
                  type="number"
                  min="1"
                  className="input"
                  value={venueForm.capacity_pax}
                  onChange={(e) => setVenueForm((p) => ({ ...p, capacity_pax: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">Deposit Required (%)</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="any"
                  className="input"
                  value={venueForm.deposit_pct}
                  onChange={(e) => setVenueForm((p) => ({ ...p, deposit_pct: e.target.value }))}
                />
              </div>
              {!editingVenue && (
                <div>
                  <label className="label">Initial Status</label>
                  <select
                    className="input"
                    value={venueForm.status}
                    onChange={(e) => setVenueForm((p) => ({ ...p, status: e.target.value }))}
                  >
                    <option value="READY">Ready</option>
                    <option value="READYING">Readying</option>
                    <option value="MAINTENANCE">Maintenance</option>
                  </select>
                </div>
              )}
            </div>

            <div>
              <label className="label">Amenities (comma-separated)</label>
              <input
                className="input"
                placeholder="Projector, Wi-Fi, PA System, AC, Catering Deck"
                value={venueForm.amenities_csv}
                onChange={(e) => setVenueForm((p) => ({ ...p, amenities_csv: e.target.value }))}
              />
            </div>

            <div>
              <label className="label">Description</label>
              <input
                className="input"
                placeholder="e.g. Open-air manicured lawn ideal for weddings & team building"
                value={venueForm.description}
                onChange={(e) => setVenueForm((p) => ({ ...p, description: e.target.value }))}
              />
            </div>

            <div>
              <label className="label">Setup / Operations Notes</label>
              <textarea
                className="input min-h-[60px] resize-none"
                placeholder="Optional venue notes..."
                value={venueForm.notes}
                onChange={(e) => setVenueForm((p) => ({ ...p, notes: e.target.value }))}
              />
            </div>

            <div className="flex gap-2 pt-1">
              <button type="submit" disabled={savingVenue} className="btn-primary flex-1 flex items-center justify-center gap-2">
                {savingVenue ? <Spinner size="sm" /> : editingVenue ? 'Save Venue' : 'Create Venue'}
              </button>
              <button type="button" onClick={() => setShowVenueModal(false)} className="btn-secondary">
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </Layout>
  )
}
