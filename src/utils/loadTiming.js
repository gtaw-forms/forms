/**
 * loadTiming.js — localhost-only load timing.
 *
 * Every function is a no-op off localhost/127.0.0.1, so production is
 * unaffected: no marks, no logs, negligible bundle cost. Used to break down
 * the "Loading Application, one moment" window: bundle evaluation ->
 * loading screen paint -> splash-gate clear -> route ready.
 */

const enabled =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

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
