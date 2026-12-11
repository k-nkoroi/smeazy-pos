import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const cfg = window.__SMEAZY_MEMBERS_PORTAL_CONFIG__;
  const swUrl = cfg?.swUrl ?? (cfg?.embedded ? undefined : '/sw.js');
  if (swUrl) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register(swUrl).catch(() => {});
    });
  }
}

const mountEl =
  document.getElementById('smeazy-members-portal-root') || document.getElementById('root');

if (mountEl) {
  ReactDOM.createRoot(mountEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
