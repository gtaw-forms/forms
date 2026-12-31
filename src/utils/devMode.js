/**
 * devMode.js — localhost-only developer preview helpers.
 *
 * Never active in production builds (`import.meta.env.DEV` is false there).
 * Enable the auth bypass with:
 *   - VITE_DEV_BYPASS_AUTH=1 in the dev server env, or
 *   - ?dev=1 in the URL (persists in localStorage for this origin)
 *   - ?dev=0 clears the local override.
 * Purpose: preview screens that normally sit behind login/OAuth without
 * running the real GTAW OAuth flow.
 */

const BYPASS_KEY = 'phmc_dev_bypass_auth';

export function isLocalDevHost() {
    try {
        return import.meta.env?.DEV === true
            && typeof window !== 'undefined'
            && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    } catch {
        return false;
    }
}

export function isDevAuthBypassEnabled() {
    try {
        if (!isLocalDevHost()) return false;
        const param = new URLSearchParams(window.location.search).get('dev');
        // ?dev=0 always wins (even when VITE_DEV_BYPASS_AUTH=1 is set) so the
        // real login/OAuth flow can still be tested locally.
        if (param === '0') {
            try { localStorage.removeItem(BYPASS_KEY); } catch { /* ignore */ }
            return false;
        }
        if (param === '1') {
            try { localStorage.setItem(BYPASS_KEY, '1'); } catch { /* ignore */ }
            return true;
        }
        if (import.meta.env?.VITE_DEV_BYPASS_AUTH === '1') return true;
        return localStorage.getItem(BYPASS_KEY) === '1';
    } catch {
        return false;
    }
}

const DEV_CHARACTER = {
    id: '156863',
    characterId: '156863',
    characterName: 'Alyson Frost',
    name: 'Alyson Frost',
    firstname: 'Alyson',
    lastname: 'Frost',
    rank: 'Supervisor Medical Examiner',
    scriptRank: 4,
    isFactionMember: true,
};

/** Fake GTAW user for local preview only (never used in production). */
export const DEV_FAKE_USER = {
    id: 'dev-local-user',
    username: 'dev',
    gtawUsername: 'dev',
    loginRole: 'employee',
    isFactionMember: true,
    accessLevel: 'member',
    faction: DEV_CHARACTER,
    activeCharacter: DEV_CHARACTER,
    character: [DEV_CHARACTER],
    allFactionCharacters: [{ character: DEV_CHARACTER, ...DEV_CHARACTER }],
    affiliation: { dept: 'PHMC', rank: 'Supervisor Medical Examiner' },
};
