import { setGlobalOptions } from "firebase-functions/v2";
import { onCall } from "firebase-functions/v2/https";
import * as functions from "firebase-functions";
import { getDatabase } from "firebase-admin/database";
import { initializeApp, getApps } from "firebase-admin/app";
import { syncFactionMembers } from './src/maintenance/factionSync.js';
import { createRateLimiter } from './src/utils/rateLimit.js';
import { isShareSegment, newShareCode } from './src/utils/shareCode.js';

// Burst guard for full-dump reads (2026-10-01: a client render loop fired
// 4,534 getMorgueRecords calls in one hour): 10 calls per rolling 60s per
// UID, fail-closed, no retry. Human use (session load + explicit lookups) is
// far below this; a loop trips it within seconds.
const checkMorgueRecordsRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 10 });

// LEO forwarded-report limits: the list is cheap and polled on tab focus;
// opens are audited per report, so cap both per UID to stop log flooding.
const checkLeoListRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 30 });
const checkLeoViewRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 60 });
// Panel opens are one per navigation; 20/min per UID is generous while still
// stopping embed spam from a scripted client.
const checkLeoPanelRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 20 });
// Every report open writes one audit line; 120/min per UID is far above human use.
const checkReportViewRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 120 });
// "Request morgue update" is one click; 5/min per UID absorbs double-taps while
// still stopping a scripted client from churning the request node.
const checkMorgueUpdateRequestRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 5 });
// Share links are minted once per report; 20/min per UID is far above human use.
const checkShareCodeRateLimit = createRateLimiter({ windowMs: 60000, maxCalls: 20 });

const MORGUE_API_URL = process.env.MORGUE_API_URL || 'https://api.frosty-dev.uk';
const MORGUE_API_KEY = process.env.MORGUE_API_KEY;
// Write key for mutating VPS calls (PUT/DELETE). The VPS rejects those methods
// without it — the read key alone yields 403 and surfaces as 500 to clients.
const MORGUE_WRITE_API_KEY = process.env.MORGUE_WRITE_API_KEY || null;

// Website Developer/Maintainer allowlist (server-side gate for maintainer-only
// data such as the LSPD character-id lookup). Comma-separated UCP usernames,
// `gtaw:<accountId>` uids or emails; empty = nobody.
const MAINTAINER_ID_SET = new Set(
    String(process.env.MAINTAINER_IDS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
);
function isMaintainerCaller(request) {
    if (MAINTAINER_ID_SET.size === 0) return false;
    const token = request?.auth?.token || {};
    const candidates = [token.gtawUsername, token.oauthName, request?.auth?.uid, token.email]
        .map((v) => String(v ?? '').trim().toLowerCase())
        .filter(Boolean);
    return candidates.some((id) => MAINTAINER_ID_SET.has(id));
}

// Identity headers are set server-side from Firebase Auth claims. The browser
// cannot spoof these values when the callable function proxies to morgue-api.
function morgueRequesterHeaders(request) {
    const token = request.auth?.token || {};
    // eslint-disable-next-line no-control-regex -- strips control chars from Auth-derived requester headers proxied to morgue-api (log-injection defense)
    const clean = (value, max = 120) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
    return {
        'x-api-key': MORGUE_API_KEY,
        'x-phmc-requester-uid': clean(request.auth?.uid, 160),
        'x-phmc-requester-character': clean(token.displayCharacterName || token.characterName),
        'x-phmc-requester-oauth': clean(token.oauthName || token.gtawUsername),
        // Platform-observed client IP (the VPS otherwise sees Cloud Functions
        // egress). Trustworthy because it is set server-side, like the claims.
        'x-phmc-requester-ip': clean(request.rawRequest?.ip, 64),
    };
}

// Ensure Admin SDK is initialized for Firebase cleanup in delete/purge functions
if (!getApps().length) {
    initializeApp();
}
const adminDb = getDatabase();

// Set global options for all v2 functions in this file
setGlobalOptions({
    region: "europe-west2"
});

// Export all functions from sub-modules
export * from './src/auth/index.js';
export * from './src/maintenance/index.js';
export * from './src/reports/index.js';
export * from './src/utils/proxy.js';
export * from './src/webhooks/index.js';

/**
 * Returns public configuration values needed by the client at startup.
 * Keeps env-var dependencies server-side so no VITE_* vars ship in the bundle.
 */
export const getPublicConfig = onCall({
    region: "europe-west2",
    memory: "256MiB",
    secrets: ["PHMC_CONFIG"],
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173',
        'http://127.0.0.1:5173'
    ]
}, async () => {
    const { getConfigValue } = await import('./src/utils/config.js');
    const gtaWorldClientId = getConfigValue("GTAWORLD_CLIENT_ID");
    return {
        gtaWorldClientId: gtaWorldClientId || null
    };
});

/**
 * Triggers a faction sync - refreshes faction data from GTA World API
 * Defined here directly to ensure Firebase CLI detects it
 * Explicitly set to europe-west2 for frontend compatibility
 */
export const triggerFactionSync = onCall({
    region: "europe-west2",
    memory: "512MiB",
    secrets: ["PHMC_CONFIG"],
    timeoutSeconds: 300,
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    // Only faction members or super admins may trigger a sync
    const isSuperAdmin = request.auth.token.isSuperAdmin === true || request.auth.token.accessLevel === 'superadmin';
    const isFactionMember = request.auth.token.isFactionMember === true;
    if (!isSuperAdmin && !isFactionMember) {
        throw new functions.https.HttpsError('permission-denied', 'Only Faction Members or Super Admins can trigger a faction sync.');
    }

    console.log('[triggerFactionSync] Starting faction sync for UID:', request.auth.uid);

    const syncResult = await syncFactionMembers('manual');
    if (!syncResult.success) {
        throw new functions.https.HttpsError('internal', `Faction sync failed: ${syncResult.error}`);
    }

    return {
        success: true,
        message: `Faction sync triggered successfully (${syncResult.count} members synced)`,
        timestamp: new Date().toISOString()
    };
});

/**
 * Fetches morgue records from the VPS API instead of Firebase RTDB.
 * The VPS serves from a local JSON file, eliminating Firebase read bandwidth.
 *
 * Replaces the direct Firebase RTDB read that was in DataContext.jsx.
 *
 * Request data:
 *   { q?: string, limit?: number, offset?: number, days?: number }
 *     q      — search term (name, caseId, location)
 *     limit  — max records to return (default 100, max 500)
 *     offset — skip the first N records (newest-first paging, default 0)
 *     days   — only records with a death date in the trailing N days
 */
export const getMorgueRecords = onCall({
    region: "europe-west2",
    memory: "256MiB",
    // Localhost 5173 is the Vite dev server. It is an origin allowlist only —
    // the function still requires Firebase Auth, so this does not grant
    // unsigned-in browsers access (see the /dev-morgue dev proxy in vite.config.js).
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173',
        'http://127.0.0.1:5173'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!checkMorgueRecordsRateLimit(request.auth.uid)) {
        console.warn(`[getMorgueRecords] Rate limit exceeded for uid ${request.auth.uid}`);
        throw new functions.https.HttpsError('resource-exhausted', 'Morgue lookup rate limit exceeded. Try again in a minute.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[getMorgueRecords] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const { q, limit, offset, days } = request.data || {};
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (limit) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    if (days) params.set('days', String(days));
    params.set('source', 'FirebaseFunction');

    const url = `${MORGUE_API_URL}/api/morgue?${params.toString()}`;

    const t0 = Date.now();
    try {
        const response = await fetch(url, {
            headers: morgueRequesterHeaders(request),
        });

        if (!response.ok) {
            const text = await response.text();
            console.error(`[getMorgueRecords] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to fetch morgue records from data source.');
        }

        const data = await response.json();
        // Access attribution: who pulled what (Cloud Logging retains 30d; the
        // VPS appends the same identity to data/morgue-access.log).
        const via = morgueRequesterHeaders(request);
        // eslint-disable-next-line no-control-regex -- strips control chars from untrusted search term before logging (log-injection defense)
        const safeQ = String(q || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80);
        const count = Array.isArray(data?.records) ? data.records.length : 0;
        console.log(`[getMorgueRecords] uid=${request.auth.uid} character="${via['x-phmc-requester-character']}" oauth="${via['x-phmc-requester-oauth']}" q="${safeQ}" limit=${limit || '-'} offset=${offset || 0} days=${days || '-'} -> ${count} records (${Date.now() - t0}ms)`);
        return data;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[getMorgueRecords] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to fetch morgue records: ${err.message}`);
    }
});

/**
 * getFormsData — Returns the cached `forms` / `forms_staging` node from the
 * VPS (data/forms.json / data/forms-staging.json), seeded via
 * tools/seed-forms-vps.mjs. Cuts per-client RTDB egress (N client reads become
 * 1 server-side read + N cheap VPS GETs).
 *
 * Request data: { staging?: boolean } — true selects the forms_staging blob.
 * Security: any signed-in user may fetch it.
 */
export const getFormsData = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }
    if (!MORGUE_API_KEY) {
        console.error('[getFormsData] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const staging = request.data && request.data.staging;
    const url = `${MORGUE_API_URL}/api/${staging ? 'forms-staging' : 'forms'}`;
    try {
        const response = await fetch(url, {
            headers: { 'x-api-key': MORGUE_API_KEY },
        });
        if (!response.ok) {
            const text = await response.text();
            console.error(`[getFormsData] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to fetch forms data.');
        }
        return await response.json();
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[getFormsData] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to fetch forms data: ${err.message}`);
    }
});

/**
 * Deletes a single morgue record from both the VPS local file and Firebase.
 * Called from the Morgue Manager admin panel.
 *
 * Request data: { caseId: string }
 */
export const deleteMorgueRecord = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const { caseId } = request.data || {};
    if (!caseId) {
        throw new functions.https.HttpsError('invalid-argument', 'caseId is required.');
    }

    const url = `${MORGUE_API_URL}/api/morgue/records/${caseId}`;

    try {
        const response = await fetch(url, {
            method: 'DELETE',
            headers: { 'x-api-key': MORGUE_WRITE_API_KEY || MORGUE_API_KEY },
        });

        // 404 from VPS means record was already deleted from local file.
        // Still clean up Firebase in case it exists there.
        if (response.status === 404) {
            console.log(`[deleteMorgueRecord] Record ${caseId} not found on VPS (already deleted). Cleaning up Firebase.`);
            try {
                await adminDb.ref(`morgue-records/${caseId}`).remove();
            } catch (fbErr) {
                console.warn(`[deleteMorgueRecord] Firebase cleanup warning: ${fbErr.message}`);
            }
            return { success: true, note: 'already_gone_from_vps' };
        }

        if (!response.ok) {
            const text = await response.text();
            console.error(`[deleteMorgueRecord] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to delete record.');
        }

        return await response.json();
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[deleteMorgueRecord] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to delete record: ${err.message}`);
    }
});

/**
 * Deletes MULTIPLE morgue records in one invocation (P1 (d) cost plan: the
 * admin batch path was N serial callable invocations for N rows).
 *
 * Request data: { caseIds: string[] } (capped at 100 per call)
 */
export const deleteMorgueRecords = onCall({
    region: "europe-west2",
    memory: "256MiB",
    timeoutSeconds: 300,
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const { caseIds } = request.data || {};
    if (!Array.isArray(caseIds) || caseIds.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'caseIds must be a non-empty array.');
    }
    if (caseIds.length > 100) {
        throw new functions.https.HttpsError('invalid-argument', 'caseIds is capped at 100 per call.');
    }

    const apiKey = MORGUE_WRITE_API_KEY || MORGUE_API_KEY;
    const deleted = [];
    const failed = [];
    for (const rawId of caseIds) {
        const caseId = String(rawId || '').trim();
        if (!caseId) {
            failed.push({ caseId: rawId, error: 'empty id' });
            continue;
        }
        try {
            const response = await fetch(`${MORGUE_API_URL}/api/morgue/records/${caseId}`, {
                method: 'DELETE',
                headers: { 'x-api-key': apiKey },
                signal: AbortSignal.timeout(15000),
            });
            // 404 = already gone from VPS; still clean Firebase below.
            if (response.status !== 404 && !response.ok) {
                const text = await response.text();
                throw new Error(`VPS returned ${response.status}: ${text.slice(0, 200)}`);
            }
            try {
                await adminDb.ref(`morgue-records/${caseId}`).remove();
            } catch (fbErr) {
                console.warn(`[deleteMorgueRecords] Firebase cleanup warning for ${caseId}: ${fbErr.message}`);
            }
            deleted.push(caseId);
        } catch (err) {
            console.error(`[deleteMorgueRecords] Failed ${caseId}:`, err.message);
            failed.push({ caseId, error: err.message });
        }
    }
    return { success: failed.length === 0, deleted, deletedCount: deleted.length, failed };
});

/**
 * Purges ALL morgue records from both the VPS local file and Firebase.
 * Requires the caller to send a confirmation flag.
 *
 * Request data: { confirmed: true }
 */
export const purgeMorgueRecords = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!request.data?.confirmed) {
        throw new functions.https.HttpsError('invalid-argument', 'Confirmation required.');
    }

    if (!MORGUE_API_KEY) {
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    try {
        const response = await fetch(`${MORGUE_API_URL}/api/morgue/purge`, {
            method: 'POST',
            headers: {
                'x-api-key': MORGUE_API_KEY,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ confirmed: true }),
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`VPS API returned ${response.status}: ${text}`);
        }

        return { success: true };
    } catch (err) {
        console.error('[purgeMorgueRecords] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to purge records: ${err.message}`);
    }
});

/**
 * Syncs the VPS local morgue data file from Firebase after an admin panel write.
 * Called by the MorgueManager after any save/delete/upload operation so the
 * VPS morgue API (which serves all lookups) stays in sync with Firebase.
 *
 * Calls the VPS API's /api/morgue/export endpoint, which pulls all records
 * from Firebase into morgue-data.json on the VPS.
 */
export const syncMorgueFile = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[syncMorgueFile] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    console.log('[syncMorgueFile] Syncing VPS local morgue file from Firebase...');

    try {
        const response = await fetch(`${MORGUE_API_URL}/api/morgue/export`, {
            method: 'POST',
            headers: {
                'x-api-key': MORGUE_API_KEY,
            },
        });

        if (!response.ok) {
            const text = await response.text();
            console.error(`[syncMorgueFile] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', `VPS export failed: ${response.status}`);
        }

        const data = await response.json();
        console.log(`[syncMorgueFile] VPS local file synced — ${data.count || 0} records exported`);
        return { success: true, count: data.count || 0 };
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[syncMorgueFile] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to sync morgue file: ${err.message}`);
    }
});

/**
 * requestMorgueUpdate — a signed-in user asks the morgue maintainer to import
 * the latest in-game morgue logs (the records are transcribed by hand, roughly
 * every 48 hours). The panel is the only requester-facing entry point, so this
 * is the one manual "please refresh" path.
 *
 * Behaviour:
 *   - Writes the request to `appMetadata/morgueUpdateRequest` so every client
 *     can show "last requested <when> by <who>" without polling Discord.
 *   - Pings the maintainer in the bot's admin channel via morgue-api
 *     /api/notify (same transport as the tow audit; no webhook URLs).
 *   - One request per MORGUE_UPDATE_COOLDOWN_MS window: further clicks return
 *     the existing request instead of pinging again (staff are not spammed by
 *     every user who opens the panel).
 *
 * Request data: {} (identity comes from the Auth claims, never the client)
 * Returns: { success, posted, notified, at, by, cooldownRemainingMs, ... }
 */
const MORGUE_UPDATE_REQUEST_PATH = 'appMetadata/morgueUpdateRequest';
const MORGUE_UPDATE_VERSION_PATH = 'appMetadata/morgueDataVersion';
const MORGUE_UPDATE_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours
// Same maintainer the system monitor pings for "morgue overdue".
const MORGUE_UPDATE_OWNER_MENTION = '<@228306972204597248>';

export const requestMorgueUpdate = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Sign in to request a morgue update.');
    }
    if (!checkMorgueUpdateRequestRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many update requests — try again in a minute.');
    }

    const now = Date.now();

    // Existing request inside the cooldown window: report it, ping nothing.
    let prev = null;
    try {
        prev = (await adminDb.ref(MORGUE_UPDATE_REQUEST_PATH).once('value')).val() || null;
    } catch (err) {
        console.warn('[requestMorgueUpdate] Could not read previous request:', err.message);
    }
    const lastAt = Number(prev?.at) || 0;
    const cooldownRemainingMs = lastAt ? MORGUE_UPDATE_COOLDOWN_MS - (now - lastAt) : 0;
    if (cooldownRemainingMs > 0) {
        return {
            success: true,
            posted: false,
            at: lastAt,
            by: prev?.by || null,
            cooldownRemainingMs,
        };
    }

    const token = request.auth.token || {};
    const cleanName = (v) => String(v || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80);
    const by = cleanName(token.displayCharacterName || token.characterName
        || token.oauthName || token.gtawUsername || token.name || token.email) || 'Unknown';

    // Freshness snapshot: the panel shows the same timestamp, so staff can see
    // age at request time even if the request is read hours later. The API is
    // authoritative (records sorted by lastUpdated desc); appMetadata's version
    // is an epoch in morgue-api paths but a counter in the MorgueManager path,
    // so it is only a fallback when it is epoch-sized (1e12 ≈ Sep 2001).
    let versionAt = 0;
    if (MORGUE_API_KEY) {
        try {
            const res = await fetch(`${MORGUE_API_URL}/api/morgue?limit=1`, {
                headers: { 'x-api-key': MORGUE_API_KEY },
                signal: AbortSignal.timeout(4000),
            });
            if (res.ok) {
                const body = await res.json();
                versionAt = Number(body?.records?.[0]?.lastUpdated) || 0;
            }
        } catch (err) {
            console.warn('[requestMorgueUpdate] Could not read morgue freshness:', err.message);
        }
    }
    if (!versionAt) {
        try {
            const stored = Number((await adminDb.ref(MORGUE_UPDATE_VERSION_PATH).once('value')).val()) || 0;
            if (stored > 1e12) versionAt = stored;
        } catch (err) {
            console.warn('[requestMorgueUpdate] Could not read morgueDataVersion:', err.message);
        }
    }

    const entry = {
        at: now,
        by,
        uid: String(request.auth.uid || '').slice(0, 128),
        dataVersionAt: versionAt || null,
        source: 'morgue-panel',
    };

    // Persist first: the cooldown and the panel note must reflect the request
    // even when the Discord transport is down.
    try {
        await adminDb.ref(MORGUE_UPDATE_REQUEST_PATH).set(entry);
    } catch (err) {
        console.warn('[requestMorgueUpdate] Could not record request:', err.message);
    }

    let notified = false;
    if (MORGUE_API_KEY) {
        const ageHours = versionAt ? Math.max(0, Math.floor((now - versionAt) / 3600000)) : null;
        const embed = {
            title: 'Morgue records — update requested',
            color: 0x2a9d8f,
            description: `**${by}** asked for a morgue records refresh from the web panel.`,
            fields: [
                {
                    name: 'Data last updated',
                    value: versionAt
                        ? `${new Date(versionAt).toISOString().replace('T', ' ').slice(0, 16)} UTC (${ageHours}h ago)`
                        : 'unknown',
                    inline: true,
                },
                { name: 'Requested at', value: `${new Date(now).toISOString().replace('T', ' ').slice(0, 16)} UTC`, inline: true },
            ],
            footer: { text: 'PHMC Forms — Morgue Records panel' },
            timestamp: new Date(now).toISOString(),
        };
        try {
            const res = await fetch(`${MORGUE_API_URL}/api/notify`, {
                method: 'POST',
                headers: { 'x-api-key': MORGUE_API_KEY, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    channel: 'admin',
                    content: `${MORGUE_UPDATE_OWNER_MENTION} — morgue records refresh requested from the app.`,
                    embeds: [embed],
                }),
                signal: AbortSignal.timeout(5000),
            });
            notified = res.ok;
            if (!res.ok) {
                console.warn(`[requestMorgueUpdate] notify transport returned ${res.status}`);
            }
        } catch (err) {
            console.warn('[requestMorgueUpdate] notify transport failed:', err.message);
        }
    }

    return {
        success: true,
        posted: true,
        notified,
        ...entry,
        cooldownRemainingMs: MORGUE_UPDATE_COOLDOWN_MS,
    };
});

/**
 * getCctvData -- Returns CCTV camera data from the VPS.
 *
 * Proxies to the morgue-api's /api/cctv/* endpoints.
 *
 * Request data:
 *   { cameraId?: number | 'cameras' | 'stats' }
 *     omitted / 'cameras'  --  list all cameras with metadata
 *     'stats'              --  aggregate statistics
 *     <number>             --  logs for a specific camera
 */
export const getCctvData = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[getCctvData] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const { cameraId, search } = request.data || {};
    let url;

    if (search) {
        url = `${MORGUE_API_URL}/api/cctv/search?q=${encodeURIComponent(search)}`;
    } else if (cameraId === 'stats') {
        url = `${MORGUE_API_URL}/api/cctv/stats`;
    } else if (cameraId && cameraId !== 'cameras') {
        url = `${MORGUE_API_URL}/api/cctv/cameras/${cameraId}`;
    } else {
        url = `${MORGUE_API_URL}/api/cctv/cameras`;
    }

    const t0 = Date.now();
    console.log(`[getCctvData] Fetching: ${url}`);

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000); // 15s timeout

        const response = await fetch(url, {
            headers: { 'x-api-key': MORGUE_API_KEY },
            signal: controller.signal,
        });
        clearTimeout(timeout);

        const t1 = Date.now();
        console.log(`[getCctvData] VPS responded in ${t1 - t0}ms with status ${response.status}`);

        if (!response.ok) {
            const text = await response.text();
            console.error(`[getCctvData] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to fetch CCTV data from data source.');
        }

        const data = await response.json();
        console.log(`[getCctvData] Parsed JSON, total ${Date.now() - t0}ms`);
        return data;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        if (err.name === 'AbortError') {
            console.error(`[getCctvData] VPS API timed out after 15s`);
            throw new functions.https.HttpsError('deadline-exceeded', 'CCTV data source timed out.');
        }
        console.error(`[getCctvData] Error after ${Date.now() - t0}ms:`, err.message);
        throw new functions.https.HttpsError('internal', `Failed to fetch CCTV data: ${err.message}`);
    }
});

/**
 * triggerCctvFetch -- Triggers a manual CCTV data fetch on the VPS.
 * Calls POST /api/cctv/fetch which spawns fetch-all.cjs --headless in the
 * background and returns immediately.
 */
export const triggerCctvFetch = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[triggerCctvFetch] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    console.log('[triggerCctvFetch] Triggering manual CCTV fetch...');

    const t0 = Date.now();
    console.log('[triggerCctvFetch] Calling VPS...');

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

        const response = await fetch(`${MORGUE_API_URL}/api/cctv/fetch`, {
            method: 'POST',
            headers: { 'x-api-key': MORGUE_API_KEY },
            signal: controller.signal,
        });
        clearTimeout(timeout);

        console.log(`[triggerCctvFetch] VPS responded in ${Date.now() - t0}ms with status ${response.status}`);

        if (!response.ok) {
            const text = await response.text();
            console.error(`[triggerCctvFetch] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to trigger CCTV fetch.');
        }

        const data = await response.json();
        return data;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        if (err.name === 'AbortError') {
            console.error('[triggerCctvFetch] VPS API timed out after 10s');
            throw new functions.https.HttpsError('deadline-exceeded', 'CCTV fetch trigger timed out.');
        }
        console.error(`[triggerCctvFetch] Error after ${Date.now() - t0}ms:`, err.message);
        throw new functions.https.HttpsError('internal', `Failed to trigger CCTV fetch: ${err.message}`);
    }
});

/**
 * checkOfficerName — Checks a requesting officer name against LSPD/LSSD rosters.
 * Proxies to the VPS morgue-api's /api/roster/check endpoint.
 *
 * Request data: { name: string, department?: string }
 *   name       — officer name to look up (required)
 *   department — optional hint ("lspd", "lssd", "sadcr" or "dao"). If omitted,
 *                all rosters are checked and ALL matches are returned.
 *
 * Returns (with dept):
 *   { found: bool, department: string, name: string, altMatch: object|null }
 *
 * Returns (auto-detect, no dept):
 *   { found: bool, count: number, matches: Array<{ name: string, department: string }> }
 */
export const checkOfficerName = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[checkOfficerName] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const { name, department } = request.data || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
        throw new functions.https.HttpsError('invalid-argument', 'name is required (min 2 chars)');
    }

    // Build URL — include dept only if provided and valid
    const dept = (department || '').toLowerCase().trim();
    const hasDept = dept === 'lspd' || dept === 'lssd' || dept === 'sadcr' || dept === 'dao';
    let url;
    if (hasDept) {
        url = `${MORGUE_API_URL}/api/roster/check?name=${encodeURIComponent(name.trim())}&dept=${dept}`;
    } else {
        url = `${MORGUE_API_URL}/api/roster/check?name=${encodeURIComponent(name.trim())}`;
    }

    try {
        const response = await fetch(url, {
            headers: { 'x-api-key': MORGUE_API_KEY },
        });

        if (!response.ok) {
            const text = await response.text();
            console.error(`[checkOfficerName] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to check officer name.');
        }

        const data = await response.json();
        return data;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[checkOfficerName] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to check officer name: ${err.message}`);
    }
});

/**
 * getOfficerRoster — Returns every LSPD/LSSD/SADCR/DAO roster name, grouped by
 * department. Backs the web app's daily IndexedDB snapshot so officer-name
 * autocomplete keeps working when a callable round trip is slow or unavailable
 * (and stops costing one invocation per keystroke).
 *
 * Proxies the VPS morgue-api's /api/roster/:faction routes with the API key.
 * Response: { departments: { lspd: string[], lssd: [...], sadcr: [...], dao: [...] },
 *             count, fetchedAt, departmentsFailed: string[] }
 */
export const getOfficerRoster = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[getOfficerRoster] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    const departments = ['lspd', 'lssd', 'sadcr', 'dao'];
    const result = {};
    const ranks = {};
    const departmentsFailed = [];
    let lspdCharacterIds = null;

    await Promise.all(departments.map(async (faction) => {
        try {
            const response = await fetch(`${MORGUE_API_URL}/api/roster/${faction}`, {
                headers: { 'x-api-key': MORGUE_API_KEY },
            });
            if (!response.ok) {
                console.error(`[getOfficerRoster] VPS roster/${faction} returned ${response.status}`);
                departmentsFailed.push(faction);
                return;
            }
            const data = await response.json();
            const members = Array.isArray(data?.members) ? data.members : [];
            const names = members
                .map((member) => String(member?.name || '').replace(/\s+/g, ' ').trim().slice(0, 120))
                .filter(Boolean);
            if (names.length > 0) result[faction] = names;
            // UCP-sourced rosters (LSPD) carry ranks — ship them as a sidecar
            // so the requesting-officer dropdown can show credentials. Names
            // stay the contract; ranks are additive.
            const rankMap = {};
            for (const member of members) {
                const name = String(member?.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
                const rank = String(member?.rank || '').trim().slice(0, 120);
                if (name && rank) rankMap[name] = rank;
            }
            if (Object.keys(rankMap).length > 0) ranks[faction] = rankMap;
            // LSPD character-id map (id → name/rank) — only returned to the
            // Website Developer/Maintainer; backs the developer-only LSPD
            // lookup in the Forensic Medicine Lab - Casings directory.
            if (faction === 'lspd') {
                const idMap = {};
                for (const member of members) {
                    const id = String(member?.characterId ?? '').trim();
                    if (!/^\d{1,7}$/.test(id)) continue;
                    const name = String(member?.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
                    if (!name) continue;
                    const rank = String(member?.rank || '').trim().slice(0, 120);
                    idMap[id] = { name, ...(rank ? { rank } : {}) };
                }
                if (Object.keys(idMap).length > 0) lspdCharacterIds = idMap;
            }
        } catch (err) {
            console.error(`[getOfficerRoster] roster/${faction} failed:`, err.message);
            departmentsFailed.push(faction);
        }
    }));

    const count = Object.values(result).reduce((total, names) => total + names.length, 0);
    if (count === 0) {
        throw new functions.https.HttpsError('internal', 'Officer roster is unavailable.');
    }

    console.log(`[getOfficerRoster] Returning ${count} names across ${Object.keys(result).length} department(s)`
        + (departmentsFailed.length ? `; failed: ${departmentsFailed.join(',')}` : ''));

    return {
        departments: result,
        ranks,
        ...(isMaintainerCaller(request) && lspdCharacterIds ? { lspdCharacterIds } : {}),
        count,
        fetchedAt: Date.now(),
        departmentsFailed,
    };
});

/**
 * getAgencyCredentials — Returns the shared faction-forum account credentials
 * (keyed by forum hostname, e.g. "lspd.gta.world").
 *
 * Security: the credentials are stored ONLY on the VPS (data/agency-credentials.json)
 * and served via the morgue-api with the API key. The web client never ships them;
 * it calls this function, which requires a PHMC employee (isFactionMember claim).
 */
export const getAgencyCredentials = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    // PHMC staff only. The isFactionMember / isSuperAdmin / accessLevel claims
    // are set at GTA World auth time. Super admins & any staff (accessLevel >= 1)
    // are allowed so elevated accounts can also fetch the shared credentials.
    // @gmail.com accounts are treated as PHMC members (matches the web app's
    // access model in AuthContext — Gmail users get member access).
    const t = request.auth.token || {};
    const email = String(t.email || '').toLowerCase();
    const isPhmcStaff = t.isFactionMember === true
        || t.isSuperAdmin === true
        || (t.accessLevel || 0) >= 1
        || email.endsWith('@gmail.com');
    console.log('[getAgencyCredentials] access check:', JSON.stringify({
        uid: request.auth.uid,
        email: t.email || null,
        isFactionMember: t.isFactionMember,
        isSuperAdmin: t.isSuperAdmin,
        accessLevel: t.accessLevel,
        permissions: Array.isArray(t.permissions) ? t.permissions.slice(0, 8) : t.permissions,
        granted: isPhmcStaff,
    }));
    if (!isPhmcStaff) {
        throw new functions.https.HttpsError('permission-denied', 'PHMC staff access required.');
    }

    if (!MORGUE_API_KEY) {
        console.error('[getAgencyCredentials] MORGUE_API_KEY environment variable is not set.');
        throw new functions.https.HttpsError('internal', 'Server configuration error.');
    }

    try {
        const response = await fetch(`${MORGUE_API_URL}/api/agency-credentials`, {
            headers: morgueRequesterHeaders(request),
        });

        if (!response.ok) {
            const text = await response.text();
            console.error(`[getAgencyCredentials] VPS API returned ${response.status}: ${text}`);
            throw new functions.https.HttpsError('internal', 'Failed to fetch agency credentials.');
        }

        return await response.json();
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[getAgencyCredentials] Error:', err.message);
        throw new functions.https.HttpsError('internal', `Failed to fetch agency credentials: ${err.message}`);
    }
});

// ── VPS saved-report proxies ──
// Normal saved reports live on morgue-api. Scheduled/deployment-tracked reports
// continue using RTDB so the Discord bot queue remains unchanged.
async function callSavedReportsApi(path, options = {}, identityRequest = null) {
    if (!MORGUE_API_KEY) throw new functions.https.HttpsError('internal', 'Server configuration error.');
    const method = String(options.method || 'GET').toUpperCase();
    // PUT/DELETE require a write key on the VPS; GET/POST work with the read key.
    const apiKey = (method === 'PUT' || method === 'DELETE') && MORGUE_WRITE_API_KEY
        ? MORGUE_WRITE_API_KEY
        : MORGUE_API_KEY;
    // Identity headers are server-derived (never client-supplied) so audited
    // reads cannot be spoofed. `morgueRequesterHeaders` also carries x-api-key,
    // which the explicit apiKey below overrides for write-key paths.
    const identityHeaders = identityRequest ? morgueRequesterHeaders(identityRequest) : {};
    const headers = {
        'x-api-key': apiKey,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...identityHeaders,
        ...(options.headers || {}),
    };
    headers['x-api-key'] = apiKey;
    const response = await fetch(`${MORGUE_API_URL}${path}`, {
        ...options,
        headers,
    });
    if (!response.ok) {
        const text = await response.text();
        if (response.status === 404) throw new functions.https.HttpsError('not-found', 'Saved report not found.');
        console.error(`[savedReportsApi] VPS returned ${response.status}: ${text.slice(0, 500)}`);
        throw new functions.https.HttpsError('internal', 'Saved report service failed.');
    }
    return response.json();
}

function requireSignedIn(request) {
    if (!request.auth) throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
}

// Display-only character hint from the signed-in client. The Auth custom claim
// only carries a PHMC faction character, so non-PHMC LEO users otherwise audit
// as "Unknown". UID/OAuth remain server-derived; this is never an auth gate.
function displayCharacterHint(request) {
    return String(request.data?.characterName || '')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim()
        .slice(0, 120);
}

// ── Saved-report author gate (Task 3b-8, design §3 auth tightening) ──
// Q6 resolution: the canonical caller identity is the set of custom claims put
// into request.auth.token by processGtaWorldAuth
// (functions/src/auth/index.js:387-397): gtawUsername + oauthName (both = the
// UCP account username) and characterName (highest-rank PHMC roster character
// name, null for non-members). refreshGtawUser used to mint gtawUsername ONLY
// (fixed 2026-09-26: it now mirrors the full claim set), so pre-fix refreshed
// sessions carry the thin identity — the gate still matches all three to
// cover them. The gate matches the requested author against ALL THREE sanitized
// claim values (same comprehensiveSanitize rule as the client,
// src/utils/textUtils.js:161-167) and never trusts the client string alone.
// Superadmin (isSuperAdmin claim or accessLevel 'superadmin', same convention
// as getSavedReportStats) bypasses.
// 2026-10-02: READS (listSavedReports/getSavedReport) are now open to any
// signed-in user — staff need to view each other's reports (e.g. coroner
// email attachments, duplicate checks, team review). ONLY signed-in is
// required; the per-author check below remains for writes/deletes
// (saveSavedReport/deleteSavedReport) so reports stay tamper-proof.
function savedReportSanitize(str) {
    if (!str || typeof str !== 'string') return '';
    let sanitized = str.trim().replace(/[.#$[/ \]]+/g, '_');
    sanitized = sanitized.replace(/_{2,}/g, '_');
    sanitized = sanitized.replace(/^_+|_+$/g, '');
    return sanitized;
}

function savedReportCaller(request) {
    const token = request.auth?.token || {};
    const allowed = new Set(
        [token.characterName, token.oauthName, token.gtawUsername]
            .map((v) => savedReportSanitize(v))
            .filter(Boolean)
    );
    const accessLevel = token.accessLevel;
    const isSuperAdmin = token.isSuperAdmin === true || accessLevel === 'superadmin';
    return { allowed, isSuperAdmin, uid: request.auth?.uid || null };
}

// Localhost dev escape hatch: useFormSaver saves under the FIXED author
// 'GTAW_Dev' on localhost while the token still carries the dev's real
// identity. Fixed string, not client identity — allowlisting it preserves
// localhost dev without weakening per-user isolation.
const SAVED_REPORT_DEV_AUTHOR = 'GTAW_Dev';

function requireSavedReportAuthor(request, fnName, author) {
    const requested = savedReportSanitize(author);
    const caller = savedReportCaller(request);
    if (caller.isSuperAdmin) return;
    if (requested === SAVED_REPORT_DEV_AUTHOR) return;
    if (requested && caller.allowed.has(requested)) return;
    // Warn-level, diagnosable, no raw tokens/keys: requested author vs the
    // caller's identity CLASS (booleans + uid only).
    console.warn(`[${fnName}] author gate denied: requested="${requested}" ` +
        `identityClass={hasIdentity:${caller.allowed.size > 0},` +
        `isSuperAdmin:${caller.isSuperAdmin},` +
        `uid:${caller.uid || 'none'}}`);
    throw new functions.https.HttpsError('permission-denied', 'You can only access your own saved reports.');
}

export const listSavedReports = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const author = String(request.data?.author || '').trim();
    if (!author) throw new functions.https.HttpsError('invalid-argument', 'author is required.');
    // Read: any signed-in user may list any author's reports (2026-10-02).
    // Paginated list: limit/offset optional, no limit = all (count/exists checks).
    const rawLimit = Number(request.data?.limit);
    const rawOffset = Number(request.data?.offset);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 0;
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    let path = `/api/reports?author=${encodeURIComponent(author)}`;
    if (limit > 0) path += `&limit=${limit}`;
    if (offset > 0) path += `&offset=${offset}`;
    return callSavedReportsApi(path, {}, request);
});

export const listRecentSavedReports = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    // Global feed for the migration UI: newest first across ALL authors.
    // Always paginated (default 25, max 100) — no unbounded reads.
    const rawLimit = Number(request.data?.limit);
    const rawOffset = Number(request.data?.offset);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 25;
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    const formId = String(request.data?.formId || '').trim();
    if (formId) params.set('formId', formId);
    const q = String(request.data?.q || '').trim();
    if (q) params.set('q', q);
    return callSavedReportsApi(`/api/reports/recent?${params.toString()}`, {}, request);
});

export const getSavedReport = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    if (!author || !key) throw new functions.https.HttpsError('invalid-argument', 'author and key are required.');
    // Read: any signed-in user may fetch any author's report (2026-10-02).
    return callSavedReportsApi(`/api/reports/${encodeURIComponent(author)}/${encodeURIComponent(key)}`, {}, request);
});

/**
 * ensureReportShareCode — mint (or return) the `#/r/<code>` link for a saved
 * report, whoever wrote it.
 *
 * Why this exists: the reverse index `shortLinksByReport/<author>/<key>` is
 * scoped to the report's author by the 2026-11-14 rules lockdown. Sharing
 * *someone else's* report — an LEO officer sharing a forwarded coroner report, a
 * colleague sharing a teammate's work — therefore failed client-side (and the
 * retry loop left orphan `shortLinks` entries behind). Reads were opened to any
 * signed-in user on 2026-10-02, so minting the link grants nothing new: the
 * share page still requires sign-in and its open is audited.
 *
 * Returns { success, code, created }. `created=false` means an existing code
 * was returned, so a report's link never changes once minted.
 */
export const ensureReportShareCode = onCall({
    region: 'europe-west2',
    memory: '256MiB',
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Sign in to create a share link.');
    }
    if (!checkShareCodeRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many share links — try again in a minute.');
    }

    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    const formId = String(request.data?.formId || '').trim().slice(0, 80);
    if (!isShareSegment(author) || !isShareSegment(key)) {
        throw new functions.https.HttpsError('invalid-argument', 'author and key must be plain report address segments.');
    }

    const reverseRef = adminDb.ref(`shortLinksByReport/${author}/${key}`);
    try {
        const existing = (await reverseRef.once('value')).val();
        if (typeof existing === 'string' && existing.trim()) {
            return { success: true, code: existing.trim(), created: false };
        }
    } catch (err) {
        console.warn('[ensureReportShareCode] reverse lookup failed:', err.message);
    }

    // Allocate a fresh forward entry (create-wins: never re-point an existing
    // code), then claim the reverse entry (also create-wins, so two callers
    // converge on one code — the loser's forward entry still resolves to the
    // same report, it just stays unused).
    const entry = { author, key, formId, createdAt: new Date().toISOString() };
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = newShareCode();
        try {
            const forward = await adminDb.ref(`shortLinks/${code}`).transaction((cur) => {
                if (cur && (cur.author !== author || cur.key !== key)) return; // code belongs to another report: abort
                return cur || entry;
            });
            if (!forward.committed) continue;

            let finalCode = code;
            try {
                const claim = await reverseRef.transaction((cur) => (
                    typeof cur === 'string' && cur.trim() ? cur : code
                ));
                const claimed = claim.snapshot.val();
                if (typeof claimed === 'string' && claimed.trim()) finalCode = claimed.trim();
            } catch (err) {
                // Reverse index unavailable: the link still resolves via shortLinks.
                console.warn('[ensureReportShareCode] reverse claim failed:', err.message);
            }
            return { success: true, code: finalCode, created: true };
        } catch (err) {
            console.warn(`[ensureReportShareCode] attempt ${attempt + 1} failed:`, err.message);
        }
    }

    throw new functions.https.HttpsError('internal', 'Could not allocate a share link right now — please retry.');
});

// ── LEO forwarded reports (list + audited opens) ──
// Visible to any OAuth/Firebase-signed-in user (same read policy as
// getSavedReport), but the feed only contains reports whose values carry
// ReportRequested === true. Opens are audited on the VPS with identity
// headers derived from verified Auth claims — never client-supplied strings.

export const listLeoReports = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    if (!checkLeoListRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'LEO report list rate limit exceeded. Try again in a minute.');
    }
    const params = new URLSearchParams();
    const rawLimit = Number(request.data?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 50;
    params.set('limit', String(limit));
    const rawOffset = Number(request.data?.offset);
    if (Number.isFinite(rawOffset) && rawOffset > 0) params.set('offset', String(Math.floor(rawOffset)));
    const agency = String(request.data?.agency || '').trim();
    if (agency) params.set('agency', agency);
    const q = String(request.data?.q || '').trim();
    if (q) params.set('q', q);
    return callSavedReportsApi(`/api/reports/leo?${params.toString()}`, {}, request);
});

export const getLeoReport = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    if (!checkLeoViewRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'LEO report view rate limit exceeded. Try again in a minute.');
    }
    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    if (!author || !key) throw new functions.https.HttpsError('invalid-argument', 'author and key are required.');
    // The VPS verifies the report is forwarded, appends the audit line, then
    // returns the payload — one round trip for read + attribution. The viewer
    // hint only affects the audit display name; UID/OAuth come from Auth.
    const params = new URLSearchParams();
    const hint = displayCharacterHint(request);
    if (hint) params.set('viewer', hint);
    const qs = params.toString();
    return callSavedReportsApi(
        `/api/reports/leo/${encodeURIComponent(author)}/${encodeURIComponent(key)}${qs ? `?${qs}` : ''}`,
        {},
        request,
    );
});

export const logLeoReportView = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    if (!checkLeoViewRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'LEO report view rate limit exceeded. Try again in a minute.');
    }
    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    if (!author || !key) throw new functions.https.HttpsError('invalid-argument', 'author and key are required.');
    const source = request.data?.source === 'cache' ? 'cache' : 'live';
    return callSavedReportsApi(
        `/api/reports/leo/${encodeURIComponent(author)}/${encodeURIComponent(key)}/view`,
        { method: 'POST', body: JSON.stringify({ source, characterName: displayCharacterHint(request) }) },
        request,
    );
});

export const logLeoPanelAccess = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    if (!checkLeoPanelRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'LEO panel access rate limit exceeded. Try again in a minute.');
    }
    const source = ['migration-ui', 'prototype', 'panel'].includes(request.data?.source)
        ? request.data.source
        : 'panel';
    // Display hint only: the client's active character (PHMC claim is null for
    // most LEO users). UID/OAuth stay authoritative via the identity headers.
    const characterName = displayCharacterHint(request);
    // Stale-bundle diagnosis: which client build sent the panel event.
    const appBuild = String(request.data?.appBuild || '')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim()
        .slice(0, 80);
    return callSavedReportsApi(
        '/api/reports/leo/access',
        { method: 'POST', body: JSON.stringify({ source, characterName, appBuild }) },
        request,
    );
});

export const logReportView = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    if (!checkReportViewRateLimit(request.auth.uid)) {
        throw new functions.https.HttpsError('resource-exhausted', 'Report view rate limit exceeded. Try again in a minute.');
    }
    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    if (!author || !key) throw new functions.https.HttpsError('invalid-argument', 'author and key are required.');
    // Context is a fixed internal tag, never user-facing text.
    const context = String(request.data?.context || 'migration-ui').replace(/[^\w-]/g, '').slice(0, 40) || 'migration-ui';
    return callSavedReportsApi(
        `/api/reports/${encodeURIComponent(author)}/${encodeURIComponent(key)}/view`,
        { method: 'POST', body: JSON.stringify({ context, characterName: displayCharacterHint(request) }) },
        request,
    );
});

export const saveSavedReport = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const { author, key, report, bbCode = '' } = request.data || {};
    if (!author || !key || !report || typeof report !== 'object' || Array.isArray(report)) {
        throw new functions.https.HttpsError('invalid-argument', 'author, key and report are required.');
    }
    requireSavedReportAuthor(request, 'saveSavedReport', author, false);
    return callSavedReportsApi('/api/reports', {
        method: 'POST',
        body: JSON.stringify({ author, key, report, bbCode }),
    });
});

export const deleteSavedReport = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const author = String(request.data?.author || '').trim();
    const key = String(request.data?.key || '').trim();
    if (!author || !key) throw new functions.https.HttpsError('invalid-argument', 'author and key are required.');
    requireSavedReportAuthor(request, 'deleteSavedReport', author, false);
    return callSavedReportsApi(`/api/reports/${encodeURIComponent(author)}/${encodeURIComponent(key)}`, { method: 'DELETE' });
});

export const getSavedReportStats = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const isSuperAdmin = request.auth.token.isSuperAdmin === true || request.auth.token.accessLevel === 'superadmin';
    const accessLevel = Number(request.auth.token.accessLevel) || 0;
    const isFactionMember = request.auth.token.isFactionMember === true;
    if (!isSuperAdmin && accessLevel < 1 && !isFactionMember) {
        throw new functions.https.HttpsError('permission-denied', 'Admin access required.');
    }
    return callSavedReportsApi('/api/reports/stats');
});

export const createSavedReportsBackup = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const isSuperAdmin = request.auth.token.isSuperAdmin === true || request.auth.token.accessLevel === 'superadmin';
    if (!isSuperAdmin) throw new functions.https.HttpsError('permission-denied', 'Super-admin access required.');
    return callSavedReportsApi('/api/reports/backup', { method: 'POST', body: '{}' });
});

export const restoreSavedReportsBackup = onCall({ region: 'europe-west2', memory: '256MiB' }, async (request) => {
    requireSignedIn(request);
    const isSuperAdmin = request.auth.token.isSuperAdmin === true || request.auth.token.accessLevel === 'superadmin';
    if (!isSuperAdmin) throw new functions.https.HttpsError('permission-denied', 'Super-admin access required.');
    const backupId = String(request.data?.backupId || '').trim();
    if (!backupId || request.data?.confirm !== true) throw new functions.https.HttpsError('invalid-argument', 'backupId and confirm=true are required.');
    return callSavedReportsApi('/api/reports/restore', {
        method: 'POST',
        body: JSON.stringify({ backupId, confirm: true }),
    });
});

/**
 * Tow Reports — list + save (create/update) via RTDB, access via UCP grants.
 *
 * Access model:
 *   - Viewers: PHMC faction members (token.isFactionMember) auto-pass;
 *     contractors pass via UCP-name grant in `tow-access` (grant list only,
 *     no membership needed).
 *   - Managers (grant/revoke): tow-supervisor-flagged grantees, or PHMC
 *     leadership (accessLevel admin/management) / superadmin.
 *   - Localhost PoC callers carry no Firebase Auth (repo-wide convention —
 *     the web API key is referrer-locked off localhost), so an explicit
 *     Origin-based dev bypass applies to http://localhost:* only. Browsers
 *     enforce Origin (curl can spoof it — accepted PoC risk, logged loudly).
 *     Everything else must authenticate.
 */
const TOW_NODE = 'tow-reports';
const TOW_ACCESS_NODE = 'tow-access';
const TOW_META_NODE = 'tow-meta';

/** Bump tow-meta.version so clients know the list changed. */
async function bumpTowVersion() {
    try {
        const snap = await adminDb.ref(`${TOW_META_NODE}/version`).transaction((v) => (v || 0) + 1);
        await adminDb.ref(TOW_META_NODE).update({ updatedAt: Date.now() });
        return snap.snapshot?.val() ?? null;
    } catch (err) {
        console.warn('[tow] version bump failed:', err.message);
        return null;
    }
}

async function readTowVersion() {
    try {
        return (await adminDb.ref(`${TOW_META_NODE}/version`).once('value')).val() || 0;
    } catch {
        return 0;
    }
}
const TOW_LOCAL_ORIGINS = new Set([
    'http://localhost:3000', 'http://127.0.0.1:3000',
    'http://localhost:5173', 'http://127.0.0.1:5173',
]);

function isLocalDevCaller(request) {
    const origin = String(request.rawRequest?.headers?.origin || '').toLowerCase();
    return TOW_LOCAL_ORIGINS.has(origin);
}

function towCallerNames(request) {
    const token = request.auth?.token || {};
    return [token.characterName, token.oauthName || token.gtawUsername]
        .map(v => String(v || '').trim().toLowerCase())
        .filter(Boolean);
}

async function readTowAccess() {
    const snap = await adminDb.ref(TOW_ACCESS_NODE).once('value');
    return snap.val() || {};
}

function towFindGrant(list, names) {
    return Object.entries(list || {}).find(([, e]) =>
        names.includes(String(e?.ucpName || '').trim().toLowerCase()));
}

/** Viewer gate: faction member auto-passes, else contractor UCP grant. */
async function requireTowViewer(request) {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }
    const token = request.auth.token || {};
    const names = towCallerNames(request);
    if (token.isFactionMember === true) return { via: 'phmc', names };
    const list = await readTowAccess();
    if (towFindGrant(list, names)) return { via: 'contractor', names };
    throw new functions.https.HttpsError('permission-denied', 'Tow Reports access required (PHMC staff or contractor grant).');
}

/** Manager gate: tow-supervisor flag, PHMC leadership, or superadmin. */
async function requireTowManager(request) {
    const base = await requireTowViewer(request);
    const token = request.auth?.token || {};
    const level = String(token.accessLevel || '').toLowerCase();
    if (token.isSuperAdmin === true || ['superadmin', 'admin', 'management'].includes(level)) {
        return { ...base, managerVia: 'leadership' };
    }
    const list = await readTowAccess();
    const me = towFindGrant(list, base.names);
    if (me && me[1]?.supervisor === true) return { ...base, managerVia: 'supervisor' };
    throw new functions.https.HttpsError('permission-denied', 'Tow Supervisor or PHMC leadership required.');
}

/** Shared entry: dev bypass (logged) or viewer/manager gate. */
async function towGate(request, opts = {}) {
    if (isLocalDevCaller(request) && !request.auth) {
        console.warn('[tow] dev bypass — localhost origin, no Firebase Auth (PoC)');
        return opts.manager
            ? { dev: true, names: [], managerVia: 'dev' }
            : { dev: true, names: [], via: 'dev' };
    }
    if (opts.manager) return { dev: false, ...(await requireTowManager(request)) };
    const base = await requireTowViewer(request);
    return { dev: false, ...base };
}
// eslint-disable-next-line no-control-regex -- strips control chars from untrusted tow-report strings (ban-evasion + log-injection defense)
const cleanTowStr = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
const cleanTowPhotos = (v) => {
    if (!Array.isArray(v)) return [];
    return v
        .filter(u => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
        .map(u => u.trim().slice(0, 500))
        .slice(0, 6);
};

export const getTowReports = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    await towGate(request);
    const snap = await adminDb.ref(TOW_NODE).once('value');
    const data = snap.val() || {};
    const list = Object.entries(data).map(([id, v]) => ({ id, ...(v || {}) }));
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { success: true, count: list.length, reports: list, version: await readTowVersion() };
});

export const saveTowReport = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const gate = await towGate(request);
    const d = request.data || {};
    const plate = cleanTowStr(d.plate, 12);
    if (!plate) throw new functions.https.HttpsError('invalid-argument', 'plate is required.');
    const id = cleanTowStr(d.id, 60);
    const now = Date.now();
    // Authed callers are identified by token (not client-claimed); dev
    // callers by their submitted officer name.
    const tokenNames = towCallerNames(request);
    const actor = gate.dev
        ? (cleanTowStr(d.officerName || d.createdBy, 80) || 'Localhost User')
        : (tokenNames[0] || cleanTowStr(d.officerName || d.createdBy, 80) || 'Unknown');
    const record = {
        plate: plate.toUpperCase(),
        make: cleanTowStr(d.make, 40),
        model: cleanTowStr(d.model, 40),
        authorizingEmployee: cleanTowStr(d.authorizingEmployee, 80),
        location: cleanTowStr(d.location, 120),
        reason: cleanTowStr(d.reason, 500),
        photos: cleanTowPhotos(d.photos),
        officerName: actor,
        updatedAt: now,
    };
    // Soft delete is a flag, never a removal (audit trail stays intact).
    if (d.deleted === true || d.deleted === false) {
        record.deleted = d.deleted === true;
        record.deletedBy = cleanTowStr(d.deletedBy || actor, 80);
        record.deletedAt = record.deleted ? now : null;
    }
    if (id) {
        const existing = (await adminDb.ref(`${TOW_NODE}/${id}`).once('value')).val();
        if (!existing) throw new functions.https.HttpsError('not-found', 'Tow report not found.');
        record.createdBy = existing.createdBy || actor;
        record.createdAt = existing.createdAt || now;
        // Preserve an existing soft-delete unless this write explicitly changes it.
        if (record.deleted === undefined && existing.deleted === true) {
            record.deleted = true;
            record.deletedBy = existing.deletedBy || null;
            record.deletedAt = existing.deletedAt || null;
        }
        await adminDb.ref(`${TOW_NODE}/${id}`).update(record);
        const action = record.deleted === true && !existing.deleted ? 'delete'
            : (!record.deleted && existing.deleted === true) ? 'restore' : 'update';
        await logTowAuditEntry({ action, reportId: id, plate: record.plate, actor, detail: action === 'delete' ? 'soft-deleted' : null });
        await bumpTowVersion();
        return { success: true, id, updated: true };
    }
    record.createdBy = actor;
    record.createdAt = now;
    const pushed = await adminDb.ref(TOW_NODE).push(record);
    await logTowAuditEntry({ action: 'create', reportId: pushed.key, plate: record.plate, actor });
    await bumpTowVersion();
    return { success: true, id: pushed.key, updated: false };
});

/**
 * logTowAudit — append one audit entry (RTDB `tow-audit` + Discord).
 * Used for access-list changes (grant/revoke); report mutations audit
 * themselves inside saveTowReport. Best-effort Discord: audit write wins.
 */
export const logTowAudit = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const gate = await towGate(request);
    const d = request.data || {};
    const action = cleanTowStr(d.action, 20);
    if (!action) throw new functions.https.HttpsError('invalid-argument', 'action is required.');
    const tokenNames = towCallerNames(request);
    const actor = gate.dev
        ? (cleanTowStr(d.actor, 80) || 'Localhost User')
        : (tokenNames[0] || cleanTowStr(d.actor, 80) || 'Unknown');
    await logTowAuditEntry({
        action,
        reportId: cleanTowStr(d.reportId, 60) || null,
        plate: cleanTowStr(d.plate, 12) || null,
        actor,
        detail: cleanTowStr(d.detail, 200) || null,
    });
    return { success: true };
});

/**
 * addTowAccess / removeTowAccess — manage the contractor/supervisor
 * allowlist. Manager gate: tow-supervisor flag, PHMC leadership, superadmin.
 */
export const addTowAccess = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const gate = await towGate(request, { manager: true });
    const d = request.data || {};
    const ucpName = cleanTowStr(d.ucpName, 80);
    if (!ucpName) throw new functions.https.HttpsError('invalid-argument', 'ucpName is required.');
    const list = await readTowAccess();
    const dup = towFindGrant(list, [ucpName.toLowerCase()]);
    if (dup) throw new functions.https.HttpsError('already-exists', 'That UCP name already has access.');
    const tokenNames = towCallerNames(request);
    const actor = gate.dev ? (cleanTowStr(d.actor, 80) || 'Localhost User') : (tokenNames[0] || 'Unknown');
    const pushed = await adminDb.ref(TOW_ACCESS_NODE).push({
        ucpName, supervisor: d.supervisor === true,
        addedBy: actor, addedAt: Date.now(),
    });
    await logTowAuditEntry({
        action: 'grant', reportId: null, plate: null, actor,
        detail: `${ucpName}${d.supervisor === true ? ' (supervisor)' : ''}`,
    });
    return { success: true, id: pushed.key };
});

export const removeTowAccess = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const gate = await towGate(request, { manager: true });
    const d = request.data || {};
    const id = cleanTowStr(d.id, 60);
    if (!id) throw new functions.https.HttpsError('invalid-argument', 'id is required.');
    const existing = (await adminDb.ref(`${TOW_ACCESS_NODE}/${id}`).once('value')).val();
    if (!existing) throw new functions.https.HttpsError('not-found', 'Grant not found.');
    await adminDb.ref(`${TOW_ACCESS_NODE}/${id}`).remove();
    const tokenNames = towCallerNames(request);
    const actor = gate.dev ? (cleanTowStr(d.actor, 80) || 'Localhost User') : (tokenNames[0] || 'Unknown');
    await logTowAuditEntry({
        action: 'revoke', reportId: null, plate: null, actor,
        detail: String(existing.ucpName || id),
    });
    return { success: true };
});

/** Shared tow-audit writer: RTDB append + bot-native Discord post. */
async function logTowAuditEntry({ action, reportId, plate, actor, detail }) {
    const entry = {
        action, reportId: reportId || null, plate: plate || null, actor,
        detail: detail || null, at: Date.now(),
    };
    try {
        await adminDb.ref('tow-audit').push(entry);
    } catch (err) {
        console.warn('[tow-audit] RTDB append failed:', err.message);
    }
    if (!MORGUE_API_KEY) return;
    const line = `**[Tow Reports] ${action}**${plate ? ` — \`${plate}\`` : ''} by \`${actor}\`${detail ? ` (${detail})` : ''}`;
    try {
        await fetch(`${MORGUE_API_URL}/api/notify`, {
            method: 'POST',
            headers: { 'x-api-key': MORGUE_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel: 'admin', content: line.slice(0, 1900) }),
            signal: AbortSignal.timeout(15000),
        });
    } catch (err) {
        console.warn('[tow-audit] Discord post failed:', err.message);
    }
}
