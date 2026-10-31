import { Sidebar } from './Sidebar'
export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-100 print:bg-white">
      <Sidebar />
      <main className="ml-56 min-h-screen print:ml-0">
        <div className="p-6 max-w-screen-xl print:p-0 print:max-w-none">{children}</div>
      </main>
    </div>
  )
}
