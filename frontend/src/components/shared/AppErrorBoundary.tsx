import React from 'react'
import { AlertTriangle, RotateCcw } from 'lucide-react'

interface State {
  hasError: boolean
  message: string
}

export class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, message: '' }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || 'Unexpected rendering error' }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[SMEazy UI ErrorBoundary]', error, info.componentStack)
  }

  render() {
    if (!this.state.hasError) return this.props.children
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-2xl border border-slate-200 shadow-lg p-6 space-y-4 text-center">
          <div className="w-12 h-12 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center mx-auto">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-900">Something went wrong on this screen</h2>
          <p className="text-xs text-slate-600 font-mono bg-slate-100 p-3 rounded-lg break-words">
            {this.state.message}
          </p>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, message: '' })
                if (import.meta.env.VITE_DEMO_MODE === 'true') {
                  window.location.hash = '#/dashboard'
                } else {
                  window.location.href = '/dashboard'
                }
              }}
              className="btn-primary inline-flex items-center gap-1.5 text-sm"
            >
              <RotateCcw className="w-4 h-4" /> Return to Dashboard
            </button>
          </div>
        </div>
      </div>
    )
  }
}
