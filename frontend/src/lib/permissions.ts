// Central role → permission mapping for SMEazy POS (v3.1.0).
// A staff member can hold multiple roles and inherits the union of their permissions.

export type Role =
  | 'entrepreneur'      // Business Owner — EVERYTHING (Executive Insights + all Admin/Operational views)
  | 'admin_staff'       // Admin — all operational & management views + refund authorization (NO Executive-only views)
  | 'executive_staff'   // Executive — Executive Insights & Reports dashboard ONLY (no operational clutter)
  | 'cashier'           // Operational dashboard + POS + can request refunds/reversals (cannot approve)
  | 'storekeeper'       // Inventory & Accommodation only
  | 'operational_staff' // Waitstaff — POS floor & Kitchen only
  | 'guest_contractor'  // Profile only

export const ROLE_LABELS: Record<string, string> = {
  entrepreneur:      'Owner',
  admin_staff:       'Admin Staff',
  executive_staff:   'Executive',
  cashier:           'Cashier',
  storekeeper:       'Storekeeper',
  operational_staff: 'Waitstaff',
  guest_contractor:  'Contractor',
}

// Which capabilities each role grants.
export type Capability =
  | 'executive_dashboard' // Reserved for Executives & Owner (Admin excluded)
  | 'dashboard'           // Operational dashboard shell
  | 'pos'                 // Floor plan + order screen
  | 'kitchen'             // Kitchen display
  | 'inventory'           // Inventory management (view; editing gated separately)
  | 'inventory_edit'      // Create/edit/import/export/adjust inventory
  | 'analytics'           // Operational analytics/reports
  | 'staff_analytics'     // Staff performance reports
  | 'staff'               // Staff management
  | 'registers'           // Register management
  | 'logs'                // Audit log view & export
  | 'settings'            // Business settings (clock, VAT, Supabase, receipts)
  | 'accommodation'       // Room status board
  | 'customers'           // Customer directory + tab settlement
  | 'members'             // Members' Loyalty & RFID Points Wallet Area (Cashiers and up)
  | 'orders'              // Orders history, detail, receipt reprint
  | 'refund_request'      // Cashier & up (except Executives): request refunds / reversals
  | 'refund_approve'      // Admin & Owner only: authorize / reject refund requests

const ROLE_CAPS: Record<string, Capability[]> = {
  entrepreneur: [
    'executive_dashboard',
    'dashboard','pos','kitchen','inventory','inventory_edit','analytics','staff_analytics',
    'staff','registers','logs','settings','accommodation','customers','members','orders',
    'refund_request','refund_approve',
  ],
  admin_staff: [
    // All operational & management views, EXCLUDING executive_dashboard
    'dashboard','pos','kitchen','inventory','inventory_edit','analytics','staff_analytics',
    'staff','registers','logs','settings','accommodation','customers','members','orders',
    'refund_request','refund_approve',
  ],
  executive_staff: [
    // Deep Executive Insights & Reports ONLY — no operational views
    'executive_dashboard',
  ],
  cashier: [
    'dashboard','pos','kitchen','analytics','staff_analytics','inventory','inventory_edit',
    'registers','staff','logs','settings','accommodation','customers','members','orders',
    'refund_request',
  ],
  storekeeper:       ['dashboard','inventory','inventory_edit','accommodation'],
  operational_staff: ['pos','kitchen'],          // NO dashboard
  guest_contractor:  [],                         // profile only
}

/** Union of capabilities across all a user's roles. */
export function capabilitiesOf(roles: string[] | undefined): Set<Capability> {
  const caps = new Set<Capability>()
  for (const r of roles ?? []) {
    for (const c of (ROLE_CAPS[r] ?? [])) caps.add(c)
  }
  return caps
}

export function can(roles: string[] | undefined, cap: Capability): boolean {
  return capabilitiesOf(roles).has(cap)
}

/** True if the user's ONLY role is Waitstaff (operational_staff). */
export function isWaitstaffOnly(roles: string[] | undefined): boolean {
  const r = (roles ?? []).filter(Boolean)
  return r.length > 0 && r.every(x => x === 'operational_staff')
}

/** True if the user's ONLY role is Executive (executive_staff). */
export function isExecutiveOnly(roles: string[] | undefined): boolean {
  const r = (roles ?? []).filter(Boolean)
  return r.length > 0 && r.every(x => x === 'executive_staff')
}

/** Default landing route after login for a user's roles. */
export function defaultHomeForRoles(roles: string[] | undefined): string {
  if (isExecutiveOnly(roles)) return '/executive'
  if (isWaitstaffOnly(roles)) return '/floor'
  if (can(roles, 'dashboard')) return '/dashboard'
  if (can(roles, 'executive_dashboard')) return '/executive'
  if (can(roles, 'pos')) return '/floor'
  return '/profile'
}

/** True if the user has any dashboard-capable role (so a "Go to Dashboard" button should show). */
export function hasDashboardAccess(roles: string[] | undefined): boolean {
  return can(roles, 'dashboard') || can(roles, 'executive_dashboard')
}

/** Departments used to tag inventory categories and scope registers. */
export const DEPARTMENTS = ['Kitchen','Bar','Accommodation','Pool','Games','Toys'] as const
export type Department = typeof DEPARTMENTS[number]
