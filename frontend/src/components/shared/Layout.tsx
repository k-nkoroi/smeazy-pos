import { Sidebar } from './Sidebar'
import { TableAlertsWidget } from './TableAlertsWidget'

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-100 print:bg-white">
      <Sidebar />
      <main className="ml-56 min-h-screen print:ml-0">
        <div className="bg-slate-900 border-b border-slate-800 px-6 py-2.5 flex items-center justify-between print:hidden">
          <div className="text-xs text-slate-400 font-medium">
            SMEazy POS · Live QR Table Service &amp; Digital Menu
          </div>
          <TableAlertsWidget />
        </div>
        <div className="p-6 max-w-screen-xl print:p-0 print:max-w-none">{children}</div>
      </main>
    </div>
  )
}
