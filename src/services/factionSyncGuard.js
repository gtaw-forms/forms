/**
 * Per-browser-session debounce guard for the `triggerFactionSync` Cloud Function.
 *
 * Background: triggerFactionSync was the heaviest callable (725 invocations/7d)
 * because automatic paths (post-login, Firebase-auth recovery, identity-refresh
 * follow-up) re-ran it on every revisit. This module owns the session flag so
 * every call site shares one rule:
 *
 * - At most ONE automatic sync per browser session (sessionStorage flag).
 * - `{ force: true }` bypasses the guard: fresh OAuth login, explicit user
 *   Reload, manual admin Cloud Sync, or stale/missing faction data.
 * - Manual/admin triggers mark the flag on success so later automatic paths
 *   skip their duplicates.
 *
 * sessionStorage is per-tab lifetime: a fresh tab/profile = fresh session = one
 * sync allowed. All access is try/catch-guarded (private mode / SSR safety).
 */

export const FACTION_SYNC_SESSION_KEY = 'phmc_faction_sync_done';

export const hasSyncedFactionThisSession = () => {
    try {
        return sessionStorage.getItem(FACTION_SYNC_SESSION_KEY) === '1';
    } catch {
        return false;
    }
};

export const markFactionSyncedThisSession = () => {
    try {
        sessionStorage.setItem(FACTION_SYNC_SESSION_KEY, '1');
    } catch {
        // Storage unavailable (private mode/SSR) — sync proceeds unguarded.
    }
};

export const clearFactionSyncSessionFlag = () => {
    try {
        sessionStorage.removeItem(FACTION_SYNC_SESSION_KEY);
    } catch {
        // No-op when storage is unavailable.
    }
};

/**
 * Permission / pre-auth rejections are skips, not failures. Callable errors
 * carry the `functions/` prefix ("functions/permission-denied"), so match by
 * suffix/inclusion rather than exact code.
 */
export const isFactionSyncPermissionSkip = (err) => {
    const code = String(err?.code || '');
    return code === 'permission-denied' || code === 'unauthenticated'
        || code.includes('permission-denied') || code.includes('unauthenticated');
};

/**
 * Build the single-flight `triggerFactionSync` wrapper.
 *
 * 2026-12-16 duplicate-embed incident: the session flag was only written
 * after `await callSync()`, so two automatic paths (auth recovery + an
 * effect re-fire on an authLoading/user flap) both passed the guard while
 * the first call was still in flight and fired two parallel sync RPCs (each
 * posting a "Faction Member Sync Successful" Discord embed). The flag is
 * now claimed synchronously before awaiting, and concurrent callers share
 * one in-flight promise. A transient (non-permission) failure releases the
 * claim so later automatic paths can retry as before; permission skips keep
 * the flag set so non-members don't re-invoke on every path.
 */
export const createFactionSyncTrigger = (callSync) => {
    let inFlight = null;
    let inFlightToken = null;

    return async (options = {}) => {
        const { force = false } = options || {};
        if (!force && hasSyncedFactionThisSession()) {
            console.log('[GtaWorldAuthContext] Skipping duplicate faction sync (already synced this browser session).');
            return { skipped: true };
        }
        if (inFlight) {
            return inFlight;
        }

        const hadSessionFlag = hasSyncedFactionThisSession();
        if (!hadSessionFlag) {
            markFactionSyncedThisSession();
        }

        const token = {};
        inFlightToken = token;
        const run = (async () => {
            try {
                const result = await callSync();
                markFactionSyncedThisSession();
                return result;
            } catch (err) {
                if (isFactionSyncPermissionSkip(err)) {
                    console.warn('[GtaWorldAuthContext] Faction sync not permitted (non-member or pre-auth) — skipping.');
                    // Remember the skip for this browser session so non-members do
                    // not re-invoke the callable on every automatic path.
                    markFactionSyncedThisSession();
                    return { skipped: true, reason: String(err?.code || '') };
                }
                // Transient failure: release the claim this call took so a
                // later automatic path can retry.
                if (!hadSessionFlag) {
                    clearFactionSyncSessionFlag();
                }
                console.error('[GtaWorldAuthContext] triggerFactionSync failed:', err);
                throw err;
            }
        })();
        const tracked = run.finally(() => {
            if (inFlightToken === token) {
                inFlightToken = null;
                inFlight = null;
            }
        });
        inFlight = tracked;
        return tracked;
    };
};
