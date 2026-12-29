/**
 * Sliding 6-hour GTAW sessions (2026-12-10): the session persists across
 * tabs in localStorage but dies after 6h without app activity. Last
 * activity refreshes at login, on every successful restore/validation,
 * and via a heartbeat while the app is open.
 *
 * Contract:
 *  - storeUser writes localStorage (+ activity clock) and sweeps stale
 *    sessionStorage copies; readers prefer localStorage with a one-time
 *    sessionStorage migration fallback (tabs open across the upgrade);
 *  - tryRestoreSession / validateStoredSession refuse an expired window
 *    and clear the session; success refreshes the countdown;
 *  - clearUser wipes both storages + the activity clock;
 *  - enforceSessionMigration runs once per browser: wipes pre-sliding
 *    credentials and signs GTAW Firebase users out once (email untouched).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase/functions', () => ({
    httpsCallable: vi.fn(),
}));
vi.mock('firebase/auth', () => ({
    signInWithCustomToken: vi.fn(async () => ({})),
    signOut: vi.fn(async () => {}),
    onAuthStateChanged: vi.fn(() => () => {}),
    setPersistence: vi.fn(async () => {}),
    browserSessionPersistence: 'session',
    browserLocalPersistence: 'local',
}));
vi.mock('../src/firebase.js', () => ({
    auth: {},
    database: {},
    functions: {},
    app: {},
}));
vi.mock('../src/services/firebaseFunctions.js', () => ({
    triggerValidateGtaWorldToken: vi.fn(async () => ({ valid: true })),
    triggerCheckFactionMembership: vi.fn(async () => ({})),
    triggerRefreshGtawUser: vi.fn(async () => ({})),
    triggerWebhookProxy: vi.fn(async () => ({})),
    triggerGetPublicConfig: vi.fn(async () => ({})),
}));

const {
    storeUser,
    getCurrentUser,
    getAccessToken,
    tryRestoreSession,
    validateStoredSession,
    clearUser,
    touchSessionActivity,
    isSessionExpired,
    enforceSessionMigration,
    SESSION_WINDOW_MS,
} = await import('../src/services/gtaWorldAuth.js');
const { triggerValidateGtaWorldToken } = await import('../src/services/firebaseFunctions.js');
const { signOut } = await import('firebase/auth');

const USER = { id: '43132', username: 'ItsMitch', characterName: 'Kelly Rhodes' };
const SIX_H = 6 * 60 * 60 * 1000;

beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    triggerValidateGtaWorldToken.mockResolvedValue({ valid: true });
});

describe('sliding 6h GTAW storage', () => {
    it('storeUser writes localStorage and starts the activity clock (never sweeps the live token)', () => {
        sessionStorage.setItem('gta-user-data', JSON.stringify({ id: 'old' }));
        sessionStorage.setItem('gta-access-token', 'old-token');

        storeUser({ ...USER });

        expect(JSON.parse(localStorage.getItem('gta-user-data'))).toMatchObject(USER);
        expect(Number(localStorage.getItem('gta-last-active'))).toBeLessThanOrEqual(Date.now());
        // Session copies are left alone here (a background refresh must not
        // drop the live token); they migrate forward on read instead.
        expect(sessionStorage.getItem('gta-access-token')).toBe('old-token');
    });

    it('getCurrentUser migrates a sessionStorage copy forward once', () => {
        sessionStorage.setItem('gta-user-data', JSON.stringify(USER));

        expect(getCurrentUser()).toMatchObject(USER);
        expect(JSON.parse(localStorage.getItem('gta-user-data'))).toMatchObject(USER);
        expect(sessionStorage.getItem('gta-user-data')).toBeNull();
    });

    it('getAccessToken reads localStorage with the same one-time fallback', () => {
        expect(getAccessToken()).toBeNull();
        sessionStorage.setItem('gta-access-token', 'tab-token');
        expect(getAccessToken()).toBe('tab-token');
        expect(localStorage.getItem('gta-access-token')).toBe('tab-token');
        expect(sessionStorage.getItem('gta-access-token')).toBeNull();
    });

    it('tryRestoreSession restores inside the window and refreshes the countdown', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'tab-token');
        localStorage.setItem('gta-last-active', String(Date.now() - 3600 * 1000));
        const before = Number(localStorage.getItem('gta-last-active'));

        const res = await tryRestoreSession();

        expect(res).toMatchObject({ restored: true, accessToken: 'tab-token' });
        expect(res.user).toMatchObject(USER);
        expect(Number(localStorage.getItem('gta-last-active'))).toBeGreaterThan(before);
    });

    it('tryRestoreSession refuses an expired window and clears the session', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'tab-token');
        localStorage.setItem('gta-last-active', String(Date.now() - SIX_H - 1000));

        expect(await tryRestoreSession()).toBeNull();
        expect(triggerValidateGtaWorldToken).not.toHaveBeenCalled();
        expect(localStorage.getItem('gta-user-data')).toBeNull();
        expect(localStorage.getItem('gta-access-token')).toBeNull();
    });

    it('validateStoredSession enforces the window and touches on success', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'tab-token');
        localStorage.setItem('gta-last-active', String(Date.now() - 1000));

        const ok = await validateStoredSession();
        expect(ok.valid).toBe(true);

        localStorage.setItem('gta-last-active', String(Date.now() - SIX_H - 1000));
        const expired = await validateStoredSession();
        expect(expired.valid).toBe(false);
        expect(expired.reason).toMatch(/6h/);
        expect(localStorage.getItem('gta-user-data')).toBeNull();
    });

    it('validateStoredSession keeps the session when validation throws (UCP outage)', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'tab-token');
        localStorage.setItem('gta-last-active', String(Date.now() - 1000));
        triggerValidateGtaWorldToken.mockRejectedValueOnce(
            Object.assign(new Error('GTA World login servers are not responding right now.'), { code: 'functions/unavailable' })
        );

        const res = await validateStoredSession();

        expect(res.valid).toBe(true);
        expect(res.warning).toMatch(/Token validation skipped/);
        expect(localStorage.getItem('gta-user-data')).not.toBeNull();
        expect(localStorage.getItem('gta-access-token')).toBe('tab-token');
    });

    it('isSessionExpired starts the clock when no timestamp exists', () => {
        expect(isSessionExpired()).toBe(false);
        expect(localStorage.getItem('gta-last-active')).not.toBeNull();
        localStorage.setItem('gta-last-active', String(Date.now() - SIX_H - 1));
        expect(isSessionExpired()).toBe(true);
        expect(SESSION_WINDOW_MS).toBe(SIX_H);
    });

    it('touchSessionActivity refreshes the countdown', () => {
        localStorage.setItem('gta-last-active', String(Date.now() - SIX_H - 1));
        expect(isSessionExpired()).toBe(true);
        touchSessionActivity();
        expect(isSessionExpired()).toBe(false);
    });

    it('clearUser wipes both storages and the activity clock', () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'tab-token');
        localStorage.setItem('gta-last-active', String(Date.now()));

        clearUser();

        expect(localStorage.getItem('gta-user-data')).toBeNull();
        expect(localStorage.getItem('gta-access-token')).toBeNull();
        expect(localStorage.getItem('gta-last-active')).toBeNull();
    });
});

describe('one-time sliding migration (evidence-based)', () => {
    it('wipes a pre-sliding session and signs GTAW users out exactly once', async () => {
        // Pre-sliding shape: user data but no activity stamp.
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-access-token', 'old-token');

        expect(await enforceSessionMigration({ uid: 'gtaw:43132' })).toBe(true);
        expect(signOut).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem('gta-user-data')).toBeNull();

        expect(await enforceSessionMigration({ uid: 'gtaw:43132' })).toBe(false);
        expect(signOut).toHaveBeenCalledTimes(1);
    });

    it('leaves a current sliding session alone (stamp present)', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        localStorage.setItem('gta-last-active', String(Date.now()));

        expect(await enforceSessionMigration({ uid: 'gtaw:43132' })).toBe(false);
        expect(signOut).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem('gta-user-data'))).toMatchObject(USER);
    });

    it('does nothing without legacy evidence — even for GTAW users', async () => {
        // No stored user data: nothing to migrate, so no sign-out. This is
        // the broken-storage guard: a flag that can't persist must never
        // trigger a sign-out loop.
        expect(await enforceSessionMigration({ uid: 'gtaw:43132' })).toBe(false);
        expect(signOut).not.toHaveBeenCalled();
    });

    it('leaves email/admin sessions untouched', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        expect(await enforceSessionMigration({ uid: 'abc123', email: 'admin@example.com' })).toBe(false);
        expect(signOut).not.toHaveBeenCalled();
    });

    it('sweeps stale credentials even with no live user', async () => {
        localStorage.setItem('gta-user-data', JSON.stringify(USER));
        expect(await enforceSessionMigration(null)).toBe(false);
        expect(localStorage.getItem('gta-user-data')).toBeNull();
        expect(signOut).not.toHaveBeenCalled();
    });
});
