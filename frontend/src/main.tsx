import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router-dom'
import { Toaster } from 'react-hot-toast'
import App from './App'
import './index.css'

const IS_DEMO = import.meta.env.VITE_DEMO_MODE === 'true'

async function mount() {
  if (IS_DEMO) {
    const { initDemoRuntime } = await import('./demo/demoRouter')
    await initDemoRuntime()
  }

  const Router = IS_DEMO ? HashRouter : BrowserRouter

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <Router>
        <App />
        <Toaster position="top-right" toastOptions={{ duration: 4000 }} />
      </Router>
    </React.StrictMode>,
  )
}

mount()
