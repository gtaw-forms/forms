/**
 * loadTiming.js — boot timing.
 *
 * Localhost: always on (as before). Production: on ONLY when the
 * `phmc_boot_timing` flag is set — via `?boottiming=1` (which persists it to
 * localStorage) or `localStorage.setItem('phmc_boot_timing','1')` + reload.
 * TEMP-DEBUG — added 2026-12-10 to diagnose the ~10 s Firefox session-restore
 * stall; remove once the root cause is found.
 */

const flagEnabled = (() => {
    try {
        const q = new URLSearchParams(window.location.search);
        if (q.get('boottiming') === '1') {
            try { localStorage.setItem('phmc_boot_timing', '1'); } catch { /* ignore */ }
            return true;
        }
        return localStorage.getItem('phmc_boot_timing') === '1';
    } catch { return false; }
})();

const enabled =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || flagEnabled);

const seen = new Set();
const entries = [];

/** Record a timestamped mark (once per name) and log elapsed ms since navigation. */
export function loadMark(name) {
    if (!enabled) return;
    if (seen.has(name)) return;
    seen.add(name);
    const elapsed = Math.round(performance.now());
    entries.push({ name, elapsed });
    try {
        performance.mark(`phmc:${name}`);
    } catch { /* ignore */ }
    // eslint-disable-next-line no-console
    console.log(`[LoadTiming] ${name}: ${elapsed}ms`);
}

/** Log the full breakdown table. Call once the page is ready. */
export function loadSummary() {
    if (!enabled || entries.length === 0) return;
    // eslint-disable-next-line no-console
    console.log('[LoadTiming] summary (ms since navigation start):');
    let prev = 0;
    for (const { name, elapsed } of entries) {
        // eslint-disable-next-line no-console
        console.log(`[LoadTiming]   ${name}: ${elapsed}ms (+${elapsed - prev}ms)`);
        prev = elapsed;
    }
}

/**
 * TEMP-DEBUG (2026-12-10): verbose boot trace for the Firefox restore stall.
 * Unlike loadMark (once per name), every call logs — sequences stay visible.
 * No-op unless the boottiming flag is on. Filter console with `[BootT+`.
 */
export function bootLog(tag, msg) {
    if (!enabled) return;
    // eslint-disable-next-line no-console
    console.log(`[BootT+${Math.round(performance.now())}ms] ${tag}: ${msg}`);
}

/** Wall-clock ISO for correlating client marks with Cloud Function logs. */
export function bootNow() {
    return new Date().toISOString();
}
