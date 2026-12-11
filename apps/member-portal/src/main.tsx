import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { setPortalRuntimeConfig, type WindowPortalRuntimeConfig } from './lib/cognito';
import './index.css';

/**
 * Clean up any legacy root-scoped `?smeazy_members_sw=1` service worker from v3.3.0
 * so it can never interfere with WordPress admin or frontend navigation.
 */
function cleanupLegacyWordPressServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => {
      for (const reg of regs) {
        const scriptUrl = reg.active?.scriptURL || reg.installing?.scriptURL || reg.waiting?.scriptURL || '';
        if (scriptUrl.includes('smeazy_members_sw')) {
          reg.unregister().catch(() => {});
        }
      }
    })
    .catch(() => {});
}

function mountWordPressShadowHosts(): boolean {
  const hosts = document.querySelectorAll<HTMLElement>('[data-smzm-host="1"]');
  if (hosts.length === 0) return false;

  hosts.forEach((host) => {
    if (host.getAttribute('data-smzm-mounted') === '1') return;
    host.setAttribute('data-smzm-mounted', '1');

    let parsedCfg: WindowPortalRuntimeConfig = {};
    try {
      const raw = host.getAttribute('data-smzm-config');
      if (raw) parsedCfg = JSON.parse(raw) as WindowPortalRuntimeConfig;
    } catch {
      parsedCfg = window.__SMEAZY_MEMBERS_PORTAL_CONFIG__ ?? {};
    }
    parsedCfg.embedded = true;
    setPortalRuntimeConfig(parsedCfg);

    const cssUrl = host.getAttribute('data-smzm-css') || '';
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '';

    if (cssUrl) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = cssUrl;
      shadow.appendChild(link);
    }

    const appContainer = document.createElement('div');
    shadow.appendChild(appContainer);

    ReactDOM.createRoot(appContainer).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });

  return true;
}

function bootstrap(): void {
  cleanupLegacyWordPressServiceWorker();

  if (mountWordPressShadowHosts()) {
    return;
  }

  // Standalone PWA hosting (outside WordPress)
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    const cfg = window.__SMEAZY_MEMBERS_PORTAL_CONFIG__;
    if (!cfg?.embedded) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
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
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}
