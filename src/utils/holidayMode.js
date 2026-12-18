/**
 * holidayMode.js (web) — PHMC autopsy holiday mode (2026-27).
 *
 * Mirrors discord-bot/services/holidayMode.js (separate deploy trees).
 * Window (UTC): 2026-12-20 00:01 UTC through 2027-01-01 17:00 UTC.
 * Auto-expires by date — no runtime toggle needed.
 *
 * Pure module (no React/Firebase), unit-tested.
 */

export const HOLIDAY_START_MS = Date.UTC(2026, 11, 20, 0, 1, 0); // 2026-12-20 00:01 UTC
export const HOLIDAY_END_MS = Date.UTC(2027, 0, 1, 17, 0, 0); // 2027-01-01 17:00 UTC
export const HOLIDAY_WARNING_SECONDS = 10;

const FORCE_STORAGE_KEY = 'phmc_force_holiday_mode';

/**
 * Dev-only override so the modal can be previewed before/after the window:
 *   VITE_FORCE_HOLIDAY_MODE=1  (dev server env)
 *   ?holiday=1                 (persists in localStorage for this origin)
 *   ?holiday=0                 (clears the local override)
 * Production builds ignore all of these (import.meta.env.DEV is false).
 */
function isHolidayForced() {
    try {
        const meta = import.meta.env || {};
        if (!meta.DEV) return false;
        if (meta.VITE_FORCE_HOLIDAY_MODE === '1') return true;
        if (typeof window === 'undefined') return false;
        const param = new URLSearchParams(window.location.search).get('holiday');
        if (param === '1') {
            try { localStorage.setItem(FORCE_STORAGE_KEY, '1'); } catch { /* ignore */ }
            return true;
        }
        if (param === '0') {
            try { localStorage.removeItem(FORCE_STORAGE_KEY); } catch { /* ignore */ }
            return false;
        }
        return localStorage.getItem(FORCE_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

export function isHolidayMode(atMs) {
    const explicit = atMs !== undefined;
    if (!explicit && isHolidayForced()) return true;
    const ms = explicit ? (typeof atMs === 'number' ? atMs : new Date(atMs).getTime()) : Date.now();
    return Number.isFinite(ms) && ms >= HOLIDAY_START_MS && ms < HOLIDAY_END_MS;
}

export function effectiveDeadlineMs(baseMs, limitHours) {
    const base = typeof baseMs === 'number' ? baseMs : new Date(baseMs).getTime();
    const hours = Number(limitHours);
    if (!Number.isFinite(base) || !Number.isFinite(hours) || hours <= 0) return NaN;
    if (isHolidayMode(base)) return HOLIDAY_END_MS + hours * 3600000;
    return base + hours * 3600000;
}

export function effectiveDeadlineUnix(baseMs, limitHours) {
    const ms = effectiveDeadlineMs(baseMs, limitHours);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export const HOLIDAY_WARNING_TITLE = 'PHMC Holiday Mode — Please Read Before Submitting';
export const HOLIDAY_WARNING_BUTTON = 'I UNDERSTAND';
export const HOLIDAY_DISCORD_URL = 'https://discord.gg/x3hQJ3NTn';
export const HOLIDAY_WARNING_PARAGRAPHS = [
    'Please note that PHMC Coroners are under HOLIDAY MODE. Your autopsy will be ACKNOWLEDGED, but it will be handled in the NEW YEAR.',
    'Rare exemptions may be given for cases of critical urgency; these will be handled on a case-by-case basis, subject to PHMC Coroner Command review.',
    'HOLIDAY PERIOD: 20th of December 2026 (00:01 UTC) until 1st of January 2027 (5:00 PM UTC). Autopsies submitted during this time will be ACKNOWLEDGED, but PROCESSED AFTER the 1st of January.',
    'Requests for exemptions shall be forwarded to either Jade Stewart or Alyson Frost.',
];
