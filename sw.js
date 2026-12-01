/**
 * Unregister stub (2026-12-01).
 *
 * The app no longer uses a service worker (map-tile cache and kill-switch
 * fetch removed; the kill-switch lives in-page in src/App.jsx). Previously
 * installed workers fetch this file on their update check, install it, and
 * then remove themselves plus every Cache API store they created. No fetch
 * handler here by design: after unregister, nothing intercepts requests.
 *
 * Keep serving this file at the same URL until the old worker population has
 * drained (at least one release cycle). Belt-and-braces removal also runs
 * in-page in src/index.jsx.
 */
self.addEventListener('install', (event) => {
    event.waitUntil(
        (async () => {
            try {
                const keys = await caches.keys();
                await Promise.all(
                    keys
                        .filter((key) => key.startsWith('phmc-'))
                        .map((key) => caches.delete(key))
                );
            } catch (err) {
                console.warn('[SW-stub] Cache purge failed:', err);
            }
            try {
                await self.registration.unregister();
            } catch (err) {
                console.warn('[SW-stub] Unregister failed:', err);
            }
        })()
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});
