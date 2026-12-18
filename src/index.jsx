import React, { useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import 'bootstrap/dist/css/bootstrap.min.css';
import '@fortawesome/fontawesome-free/css/all.min.css';
import './App.css';
import './buttons.css';
// New PHMC platform theme (route /migration-ui). Loaded last and namespaced
// under `.pmc`, so it cannot restyle the legacy handler/prototype/admin UIs.
import './platform/theme.css';
import './platform/components.css';
import App from './App';
import { init, getClient } from "@sentry/react";
import { AuthProvider } from './contexts/AuthContext.jsx';
import { NotificationProvider } from './contexts/NotificationContext.jsx';
import { GtaWorldAuthProvider } from './contexts/GtaWorldAuthContext.jsx';
import { DataProvider } from './contexts/DataContext.jsx';
import { ModalProvider } from './contexts/ModalProvider.jsx';
import { useNotification } from './contexts/NotificationContext';
import { useAuth } from './contexts/AuthContext.jsx';
import useGtaWorldAuth from './hooks/useGtaWorldAuth';
import { useData } from './contexts/DataContext';
import * as Sentry from "@sentry/react";
import ErrorBoundary from './components/UI/ErrorBoundary';
import { loadMark } from './utils/loadTiming';
import { initAnalyticsDeferred } from './firebase';
import { sendDiscordErrorWebhook, getLastInputInteraction, getCurrentFormType, initConsoleInterceptor, getUserOAuthIdentity, isIndexedDBCascadeError } from './utils/logging';
import { checkIndexedDBAvailability, clearSiteData } from './utils/idbCache';

// --- Navigation Tracking ---
// Earliest JS-executed mark (bundle parsed + evaluating). Also signals the
// deploy-injected boot watchdog (inline script in index.html) that the entry
// bundle loaded — without this, a stale tab whose entry 404s (Pages serves
// HTML for the deleted bundle -> MIME error) would sit on a blank page.
window.__PHMC_BOOTED = true;
loadMark('bundle-evaluated');
// Deferred to idle: analytics must never contend with Auth for storage at boot.
initAnalyticsDeferred();

// Stale-deploy lazy-chunk recovery: every deploy deletes old hashed chunks,
// so a tab running the previous build can fail background preloads ("Unable
// to preload ..." -> Discord-logged console error, no UI). Vite fires
// vite:preloadError for exactly this — surface the same reload banner as the
// boot watchdog (click-to-reload only, never automatic, so an offline client
// can't reload-loop). Single-shot per page load.
window.addEventListener('vite:preloadError', () => {
  try {
    if (document.getElementById('phmc-boot-watch')) return;
    const d = document.createElement('div');
    d.id = 'phmc-boot-watch';
    d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0f1419;color:#e8edf2;display:flex;align-items:center;justify-content:center;font-family:sans-serif;text-align:center;padding:24px';
    d.innerHTML = '<div><h2 style="margin:0 0 8px">A new version was published</h2><p style="opacity:.7">This tab is running an older build and a file it needs is gone.</p><button onclick="location.reload()" style="background:#1f9d63;color:#fff;border:0;border-radius:8px;padding:10px 22px;font-weight:700;cursor:pointer;font-size:15px">Reload now</button></div>';
    document.body.appendChild(d);
  } catch { /* banner is best-effort; the console error already reported it */ }
});
const navigationHistory = [];
window.navigationHistory = navigationHistory; // Expose for error reporting
const recordNavigation = (url, type = 'push') => {
    try {
        const path = url || window.location.pathname + window.location.search;
        // Don't record duplicate paths if they are the last entry
        if (navigationHistory.length > 0 && navigationHistory[0].path === path) return;
        
        const entry = {
            path: path,
            type,
            timestamp: new Date().toLocaleTimeString(),
        };
        navigationHistory.unshift(entry);
        if (navigationHistory.length > 15) navigationHistory.pop();
    } catch {
        // Silent fail for navigation tracking
    }
};

// Monkey-patch history methods to track navigation
const originalPushState = window.history.pushState;
const originalReplaceState = window.history.replaceState;

window.history.pushState = function (...args) {
    originalPushState.apply(this, args);
    recordNavigation(args[2], 'push');
};

window.history.replaceState = function (...args) {
    originalReplaceState.apply(this, args);
    recordNavigation(args[2], 'replace');
};

window.addEventListener('popstate', () => recordNavigation(window.location.pathname + window.location.search, 'pop'));
recordNavigation(window.location.pathname + window.location.search, 'initial');

// --- START: Chunk Loading Error Handler ---
const chunkRetryMap = new Map();
const MAX_CHUNK_RETRIES = 2;

const handleChunkError = (error) => {
    const chunkFailedMessage = /Loading chunk [\d]+ failed/;
    const isChunkError = error?.message && chunkFailedMessage.test(error.message);
    
    if (isChunkError) {
        const chunkId = error.message.match(/Loading chunk ([\d]+) failed/)?.[1];
        const retryCount = chunkRetryMap.get(chunkId) || 0;
        
        if (retryCount < MAX_CHUNK_RETRIES) {
            chunkRetryMap.set(chunkId, retryCount + 1);
            setTimeout(() => {
                window.location.reload();
            }, 1000);
            return true;
        } else {
            chunkRetryMap.delete(chunkId);
            if (window.confirm('Unable to load part of the application. Reload?')) {
                window.location.reload(true);
            }
            return true;
        }
    }
    return false;
};

let isSentryBlocked = false;
const appStartTime = Date.now();

// Once-per-session guard for the IndexedDB health probe (see Root's probe effect).
const IDB_PROBE_SESSION_KEY = 'phmc-idb-probe-run';

// Initialize console interceptor to redirect to Discord when Sentry is blocked
initConsoleInterceptor(() => isSentryBlocked);

init({
  dsn: "https://5dfa5683e8dc9adbc7f30e44757995c7@o4509126124765184.ingest.de.sentry.io/4509126125813840",
  sendDefaultPii: true,
  environment: import.meta.env.MODE,
  integrations: [
    Sentry.browserTracingIntegration(),
    Sentry.replayIntegration({
      maskAllText: false,
      blockAllMedia: false,
    }),
  ],
  // P2 (n) cost plan: traces 1.0 → 0.05 and session replays 0.1 → 0.02.
  // Full-fidelity tracing on every transaction was the largest client-side
  // telemetry volume knob; on-error replays stay at 1.0 (low error volume).
  tracesSampleRate: 0.05,
  replaysSessionSampleRate: 0.02,
  replaysOnErrorSampleRate: 1.0,
  tracePropagationTargets: ["localhost", "https://forms.phmc.io", /^\//],
  beforeSend(event) {
    if (event.exception) {
      // Drop the Firebase IndexedDB cascade (quota/disk-full fallout). The
      // startup probe reports the root cause once as a tagged event instead.
      const excValue = event.exception.values?.[0]?.value || '';
      if (isIndexedDBCascadeError(excValue)) return null;

      const userIdentity = getUserOAuthIdentity();
      event.tags = {
        ...event.tags,
        form_type: getCurrentFormType(),
        sentry_blocked: isSentryBlocked,
      };
      event.extra = {
          ...event.extra,
          navigation_history: navigationHistory,
          time_since_start: `${Math.round((Date.now() - appStartTime) / 1000)}s`,
          user_identity: userIdentity || 'Not authenticated'
      };
    }
    return event;
  },
});

// Use addEventListener to avoid overwriting Sentry's handlers
window.addEventListener('error', (event) => {
    const { message, filename, lineno, colno, error } = event;
    
    if (typeof message === 'string') {
        if (message.includes("ResizeObserver loop limit exceeded")) return;
        if (message.includes("Loading chunk") && message.includes("failed")) return;
    }

    const lastInputInteraction = getLastInputInteraction();
    const errorDetails = {
        message, 
        source: filename, 
        lineno, 
        colno, 
        error: error,
        stack: error ? error.stack : 'N/A',
        currentFormType: getCurrentFormType(),
        lastInputInteraction,
        url: window.location.href,
        navigationHistory,
        timeSinceStart: `${Math.round((Date.now() - appStartTime) / 1000)}s`
    };
    sendDiscordErrorWebhook(errorDetails, isSentryBlocked);
});

window.addEventListener('unhandledrejection', (event) => {
    // Handle chunk errors specifically
    if (handleChunkError(event.reason)) {
        event.preventDefault();
        return;
    }

    const lastInputInteraction = getLastInputInteraction();
    const errorDetails = {
        message: event.reason?.message || String(event.reason),
        source: 'Promise Rejection',
        lineno: 0,
        colno: 0,
        error: event.reason,
        stack: event.reason?.stack || 'N/A',
        currentFormType: getCurrentFormType(),
        lastInputInteraction,
        url: window.location.href,
        navigationHistory,
        timeSinceStart: `${Math.round((Date.now() - appStartTime) / 1000)}s`
    };
    sendDiscordErrorWebhook(errorDetails, isSentryBlocked);
});

const Root = () => {
    const { showNotification, removeNotification } = useNotification();
    const { isLoading: authLoading } = useAuth();
    const { isLoading: gtawLoading, credentialsLoading } = useGtaWorldAuth();
    const { isLoadingData } = useData();
    const bootLoading = authLoading || gtawLoading || credentialsLoading || isLoadingData;

    // Boot loading notice (2026-12-18): a cached-session arrival paints the app
    // shell immediately while auth restores and DataContext loads in the
    // background; without this the user briefly sees an empty sidebar /
    // "Select a form from the sidebar". Show a clear sticky spinner toast until
    // auth + data are ready. One owner for the message — DataContext's old
    // per-segment loading toast was folded into this.
    useEffect(() => {
        if (!bootLoading) return undefined;
        const id = showNotification('Data Loading, please wait...', 'spinner fa-spin', 0, { key: 'boot-data-loading' });
        return () => removeNotification(id);
    }, [bootLoading, showNotification, removeNotification]);

    useEffect(() => {
        const checkSentryConnectivity = async () => {
            await new Promise(resolve => setTimeout(resolve, 100));
            const client = getClient();
            if (!client || !client.getDsn()) {
                isSentryBlocked = true;
                return;
            }
            const dsn = client.getDsn();
            // Probe a static asset on the ingest host, not the envelope
            // endpoint: envelope/ only answers POST, so HEAD/GET there returns
            // 404 and Chrome logs a red "Failed to load resource" on every
            // load. robots.txt is 200, and an adblocker filtering the ingest
            // host blocks it just the same — the signal we actually want.
            const probeUrl = `${dsn.protocol}://${dsn.host}/robots.txt`;

            try {
                await fetch(probeUrl, { method: 'HEAD', mode: 'no-cors' });
                isSentryBlocked = false;
            } catch {
                // Silent (2026-12-12): the banner nagged every adblock user
                // on every load, but nothing functional is lost — error
                // telemetry already fails over to the Discord webhook via the
                // console interceptor, and analytics left the boot path. The
                // flag still routes errors to Discord; no banner.
                isSentryBlocked = true;
            }
        };
        checkSentryConnectivity();
    }, []);

    // IndexedDB health probe — run once per browser session, and only after
    // Firebase Auth has settled.
    //
    // It must not run at mount: the probe opens, writes and deletes a throwaway
    // database, and in Firefox those requests queue in the origin's storage
    // backend behind Firebase Auth's persisted-session read — the read that
    // gates the login UI. A profiled 2026-12-01 load showed the probe competing
    // with that read for ~10.5 s (docs/firefox-boot-stall-2026-12-01.md).
    // Nothing awaits this probe; it only feeds the storage-full warning, and a
    // full/unavailable store stays that way, so checking later loses nothing.
    useEffect(() => {
        try {
            if (sessionStorage.getItem(IDB_PROBE_SESSION_KEY)) return;
        } catch { /* private mode: fall through and run it */ }

        let cancelled = false;

        const runProbe = () => {
            if (cancelled) return;
            try { sessionStorage.setItem(IDB_PROBE_SESSION_KEY, '1'); } catch { /* ignore */ }

            checkIndexedDBAvailability().then(({ available, error }) => {
                if (cancelled || available) return;
                // Dismissed once this session — don't nag on every reload.
                if (sessionStorage.getItem('idbWarningDismissed')) return;

                const id = showNotification(
                    "Your browser storage appears to be full or unavailable. Offline caches and auto-login may not work until it's fixed. Free up disk space, or clear this site's cached data.",
                    'warning',
                    0,
                    {
                        key: 'idb-unavailable',
                        actions: [
                            {
                                label: 'Clear site data',
                                handler: async () => {
                                    try {
                                        await clearSiteData();
                                    } catch (clearError) {
                                        console.warn('[Storage] Failed to clear site data:', clearError);
                                    }
                                    window.location.reload();
                                },
                            },
                            {
                                label: 'Dismiss',
                                handler: () => {
                                    sessionStorage.setItem('idbWarningDismissed', '1');
                                    removeNotification(id);
                                },
                            },
                        ],
                    }
                );

                // Single, tagged root-cause event (the cascade is filtered in beforeSend).
                Sentry.captureMessage('[Storage] IndexedDB unavailable', {
                    level: 'warning',
                    tags: { storage: 'idb_unavailable' },
                    extra: {
                        error: error?.message || String(error),
                        action_offered: 'clear_site_data',
                    },
                });
            }).catch(() => {});
        };

        // While auth is still restoring, hold well clear of it. If auth never
        // settles (storage is what's broken), the fallback still fires so the
        // warning is not lost.
        const delay = authLoading ? 15000 : 800;
        const timer = setTimeout(() => {
            if (typeof window.requestIdleCallback === 'function') {
                window.requestIdleCallback(runProbe, { timeout: 4000 });
            } else {
                runProbe();
            }
        }, delay);

        return () => { cancelled = true; clearTimeout(timer); };
    }, [authLoading, showNotification, removeNotification]);

    return <App />;
};

const container = document.getElementById('root');
const root = ReactDOM.createRoot(container);
root.render(
      <ErrorBoundary>
        <AuthProvider>
          <NotificationProvider>
            <GtaWorldAuthProvider>
              <DataProvider>
                <ModalProvider>
                      <Root />
                </ModalProvider>
              </DataProvider>
            </GtaWorldAuthProvider>
          </NotificationProvider>
        </AuthProvider>
      </ErrorBoundary>
);

// Service worker removed (2026-12-01): tile cache + kill-switch fetch are
// gone (kill-switch lives in-page in App.jsx). Unregister any previously
// installed worker and purge its caches. Runs unconditionally at startup —
// no login needed — so returning users shed the old worker on next visit.
// The matching self-unregistering stub in public/sw.js covers workers whose
// update check fires before this page code runs.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    registrations.forEach((registration) => {
      registration.unregister().catch(() => {});
    });
  }).catch(() => {});
  if ('caches' in window) {
    caches.keys().then((keys) => {
      keys
        .filter((key) => key.startsWith('phmc-'))
        .forEach((key) => caches.delete(key).catch(() => {}));
    }).catch(() => {});
  }
}
