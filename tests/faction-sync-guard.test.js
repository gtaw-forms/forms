/**
 * Faction sync duplicate-embed guard (2026-12-16):
 *  - the per-session flag is claimed synchronously before awaiting, and
 *  - concurrent callers share one in-flight promise (force included), so an
 *    auth-recovery sync + effect re-fire cannot fire two parallel RPCs;
 *  - transient failures release the claim so later paths can retry;
 *  - permission skips keep the flag set (non-members stay quiet);
 *  - sequential force calls still run (explicit login/admin refresh).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    createFactionSyncTrigger,
    hasSyncedFactionThisSession,
    markFactionSyncedThisSession,
    clearFactionSyncSessionFlag,
} from '../src/services/factionSyncGuard.js';

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});

beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
});

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

describe('createFactionSyncTrigger single-flight + session claim', () => {
    it('claims the session flag before the call resolves, so a second automatic caller is skipped', async () => {
        const pending = deferred();
        const callSync = vi.fn(() => pending.promise);
        const trigger = createFactionSyncTrigger(callSync);

        const first = trigger();
        expect(hasSyncedFactionThisSession()).toBe(true);
        const second = await trigger();
        expect(second).toEqual({ skipped: true });
        expect(callSync).toHaveBeenCalledTimes(1);

        pending.resolve({ data: { success: true } });
        await expect(first).resolves.toEqual({ data: { success: true } });
    });

    it('dedupes concurrent calls sharing one in-flight promise (including force)', async () => {
        const pending = deferred();
        const callSync = vi.fn(() => pending.promise);
        const trigger = createFactionSyncTrigger(callSync);

        const a = trigger({ force: true });
        const b = trigger({ force: true });
        const c = trigger({ force: true });
        expect(callSync).toHaveBeenCalledTimes(1);

        pending.resolve({ data: { success: true } });
        const results = await Promise.all([a, b, c]);
        expect(results).toEqual([
            { data: { success: true } },
            { data: { success: true } },
            { data: { success: true } },
        ]);
    });

    it('skips a second automatic call after a successful sync, but allows a later forced sync', async () => {
        const callSync = vi.fn(async () => ({ data: { success: true } }));
        const trigger = createFactionSyncTrigger(callSync);

        await trigger();
        await expect(trigger()).resolves.toEqual({ skipped: true });
        expect(callSync).toHaveBeenCalledTimes(1);

        await trigger({ force: true });
        expect(callSync).toHaveBeenCalledTimes(2);
    });

    it('releases the claim and in-flight slot on a transient failure so a retry can run', async () => {
        const firstAttempt = deferred();
        const callSync = vi.fn()
            .mockImplementationOnce(() => firstAttempt.promise)
            .mockResolvedValueOnce({ data: { success: true } });
        const trigger = createFactionSyncTrigger(callSync);

        const first = trigger();
        // A concurrent automatic caller sees the synchronously claimed flag.
        await expect(trigger()).resolves.toEqual({ skipped: true });
        firstAttempt.reject(new Error('network blip'));
        await expect(first).rejects.toThrow('network blip');
        expect(callSync).toHaveBeenCalledTimes(1);
        expect(hasSyncedFactionThisSession()).toBe(false);

        await expect(trigger()).resolves.toEqual({ data: { success: true } });
        expect(callSync).toHaveBeenCalledTimes(2);
        expect(hasSyncedFactionThisSession()).toBe(true);
    });

    it('joins an in-flight forced sync from a concurrent caller instead of firing a second RPC', async () => {
        const pending = deferred();
        const callSync = vi.fn(() => pending.promise);
        const trigger = createFactionSyncTrigger(callSync);

        const first = trigger({ force: true });
        const second = trigger({ force: true });
        // A non-forced automatic caller is skipped by the claimed flag.
        await expect(trigger()).resolves.toEqual({ skipped: true });
        expect(callSync).toHaveBeenCalledTimes(1);

        pending.reject(new Error('network blip'));
        await expect(first).rejects.toThrow('network blip');
        await expect(second).rejects.toThrow('network blip');
        expect(hasSyncedFactionThisSession()).toBe(false);
    });

    it('treats permission-denied/unauthenticated as a session skip and keeps the flag', async () => {
        const trigger = createFactionSyncTrigger(vi.fn(async () => {
            throw { code: 'functions/permission-denied' };
        }));

        await expect(trigger()).resolves.toEqual({
            skipped: true,
            reason: 'functions/permission-denied',
        });
        expect(hasSyncedFactionThisSession()).toBe(true);
    });

    it('does not clear an already-set session flag when a forced call fails transiently', async () => {
        markFactionSyncedThisSession();
        const trigger = createFactionSyncTrigger(vi.fn(async () => {
            throw new Error('boom');
        }));

        await expect(trigger({ force: true })).rejects.toThrow('boom');
        expect(hasSyncedFactionThisSession()).toBe(true);
    });

    it('logout clears the flag for the next login', () => {
        markFactionSyncedThisSession();
        clearFactionSyncSessionFlag();
        expect(hasSyncedFactionThisSession()).toBe(false);
    });
});
