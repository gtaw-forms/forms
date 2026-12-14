import { onCall } from "firebase-functions/v2/https";
import * as functions from "firebase-functions";
import { db, auth } from '../utils/firebase.js';
import { getConfigValue, getConfig } from '../utils/config.js';
import { notifyBot } from '../utils/helpers.js';
import { fetchUcpUserProfile } from './ucpClient.js'; // P1 (a): 15s x3 + backoff UCP helper

/**
 * Helper to fetch Super Admin config from RTDB
 */
async function getSuperAdminConfig() {
    try {
        const snapshot = await db.ref('admin_config/super_admins').once('value');
        const config = snapshot.val() || {};
        return {
            emails: config.emails || {},
            uids: config.uids || {},
            ucp_names: config.ucp_names || {}
        };
    } catch (error) {
        console.error('[Auth] Failed to fetch super admin config:', error);
        return { emails: {}, uids: {}, ucp_names: {} };
    }
}

// A list of exact role names that are considered staff.
const STAFF_ROLES = [
    'Developer',
    'Admin',
    'Administrator',
    'Head Admin',
    'Senior Admin',
    'Trial Admin',
    'Moderator',
    'Head Moderator',
    'Senior Moderator',
    'Trial Moderator',
    'Game Tester',
    'Support Staff',
    'Community Manager',
    'Project Manager',
    'Owner'
];

/**
 * Helper function to check if a GTA World role is considered staff
 */
function isStaffRole(roleId) {
    if (!roleId) return false;
    
    // Check for an exact match in the predefined list
    if (STAFF_ROLES.includes(roleId)) {
        return true;
    }

    // Also, check for the "Admin Level X" pattern
    if (roleId.startsWith('Admin Level ')) {
        return true;
    }

    return false;
}

/**
 * Resolve the display character name for audit/telemetry. The PHMC `characterName`
 * claim is null for non-PHMC users (most LEO users), so the custom token also
 * carries this broader display name: active character, then PHMC faction
 * character, then the first OAuth character. Names only — no ids.
 */
function resolveDisplayCharacterName(finalUser, factionCharacter = null) {
    const nameOf = (entry) => {
        if (!entry) return '';
        const raw = entry.character || entry;
        return String(
            raw.characterName
            || raw.name
            || `${raw.firstname || ''} ${raw.lastname || ''}`.trim()
            || ''
        ).trim();
    };
    const activeName = nameOf(finalUser?.activeCharacter || finalUser?.active_character);
    if (activeName) return activeName;
    const factionName = nameOf(factionCharacter);
    if (factionName) return factionName;
    const chars = Array.isArray(finalUser?.character) ? finalUser.character
        : Array.isArray(finalUser?.characters) ? finalUser.characters
            : [];
    const marked = chars.find((entry) => {
        const raw = entry?.character || entry;
        return raw?.active === true || raw?.isActive === true || raw?.is_active === true || raw?.selected === true;
    });
    return nameOf(marked || chars[0]) || null;
}

/**
 * Resolve a roster record for an OAuth character. The OAuth `character[].id` is
 * normally the real character id (which equals the roster record KEY), but for
 * some accounts it is the UCP account id / a stale id (e.g. Alyson Frost: OAuth
 * id 43132 vs roster key 5573). When the key lookup misses, fall back to an
 * exact (case-insensitive, whitespace-normalized) match by character name.
 *
 * @param {object} character - an entry from finalUser.character[]
 * @param {object} allMembers - factions/364/members snapshot value
 * @returns {{key: string, memberData: object}|null}
 */
function resolveRosterCharacter(character, allMembers) {
    if (!character || !allMembers) return null;

    const charId = character.id != null ? String(character.id) : null;
    if (charId && allMembers[charId]) {
        return { key: charId, memberData: allMembers[charId] };
    }

    const oauthName = `${character.firstname || ''} ${character.lastname || ''}`.replace(/\s+/g, ' ').trim();
    if (!oauthName) return null;
    const lower = oauthName.toLowerCase();
    const entry = Object.entries(allMembers).find(([, member]) =>
        String(member.characterName || '').replace(/\s+/g, ' ').trim().toLowerCase() === lower
    );
    return entry ? { key: entry[0], memberData: entry[1] } : null;
}

export { resolveRosterCharacter };

/**
 * VPS roster files for picker badge resolution — shared by
 * checkOwnCharacters + finalizeCharacterSelection. Covers every department
 * the roster API serves (lspd UCP-sourced, lssd/sadcr/dao forum-sourced).
 *
 * Server-to-server only: the functions runtime fetches each file and matches
 * ONLY the caller's own ids against it. Nothing beyond the already-returned
 * per-id entries reaches the client.
 */
const VPS_ROSTER_FACTIONS = ['lspd', 'lssd', 'sadcr', 'dao'];
const vpsRosterCaches = new Map();
const VPS_ROSTER_CACHE_MS = 10 * 60 * 1000;

async function fetchVpsRosterMembers(faction) {
    const cached = vpsRosterCaches.get(faction);
    if (cached?.data && Date.now() - cached.at < VPS_ROSTER_CACHE_MS) {
        return cached.data;
    }
    const apiBase = (process.env.MORGUE_API_URL || 'https://api.frosty-dev.uk').replace(/\/$/, '');
    const apiKey = process.env.MORGUE_API_KEY;
    if (!apiKey) {
        console.warn(`[VPS-ROSTER:${faction}] MORGUE_API_KEY not configured — skipping ${faction} match.`);
        return cached?.data || null;
    }
    try {
        const res = await fetch(`${apiBase}/api/roster/${faction}`, {
            headers: { 'x-api-key': apiKey },
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
            console.warn(`[VPS-ROSTER:${faction}] VPS roster fetch HTTP ${res.status} — keeping previous.`);
            return cached?.data || null;
        }
        const body = await res.json();
        const members = Array.isArray(body?.members) ? body.members : [];
        vpsRosterCaches.set(faction, { at: Date.now(), data: members });
        return members;
    } catch (err) {
        console.warn(`[VPS-ROSTER:${faction}] VPS roster fetch failed (non-fatal):`, err?.message || err);
        return cached?.data || null;
    }
}

/**
 * Match an OWN UCP character against a VPS roster file: characterId first,
 * then exact name (covers the account-id-as-characterId mismatch). Files
 * without characterIds (phpBB scrapes) match by name only.
 */
function resolveVpsRosterCharacter(raw, members) {
    if (!raw || !Array.isArray(members) || members.length === 0) return null;
    const id = raw.id != null ? String(raw.id) : null;
    if (id) {
        const hit = members.find((m) => m.characterId != null && String(m.characterId) === id);
        if (hit) return hit;
    }
    const names = [
        raw.characterName,
        raw.name,
        `${raw.firstname || ''} ${raw.lastname || ''}`.replace(/\s+/g, ' ').trim() || null,
    ].filter(Boolean).map((n) => String(n).replace(/\s+/g, ' ').trim().toLowerCase());
    if (names.length === 0) return null;
    return members.find((m) => {
        const memberName = String(m.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return memberName && names.includes(memberName);
    }) || null;
}

/**
 * Helper function to get permissions based on script rank or superadmin status
 */
function getPermissionsForRank(scriptRank, isElevated = false) {
    if (isElevated) {
        return [
            'admin_full_access', 
            'upload_faction_data', 
            'manage_all_reports', 
            'view_all_members', 
            'configure_permissions', 
            'access_audit_logs', 
            'manage_webhooks', 
            'database_access',
            'superadmin_access'
        ];
    }

    const permissionMap = {
        15: ['admin_full_access', 'upload_faction_data', 'manage_all_reports', 'view_all_members', 'configure_permissions', 'access_audit_logs', 'manage_webhooks', 'database_access'],
        14: ['admin_full_access', 'upload_faction_data', 'manage_department_reports', 'view_all_members', 'access_audit_logs', 'manage_webhooks'],
        13: ['upload_faction_data', 'manage_department_reports', 'view_all_members'],
        12: ['manage_own_reports', 'view_department_members'],
        11: ['manage_own_reports', 'view_department_members'],
        10: ['manage_own_reports', 'view_department_members'],
        9: ['manage_own_reports', 'view_department_members'],
        8: ['manage_own_reports', 'view_department_members'],
        7: ['manage_own_reports', 'view_department_members'],
        6: ['manage_own_reports', 'view_department_members'],
        5: ['manage_own_reports', 'view_department_members'],
        4: ['manage_own_reports', 'view_department_members'],
        3: ['manage_own_reports', 'view_department_members'],
        2: ['manage_own_reports', 'view_department_members'],
        1: ['view_own_reports'],
        0: ['view_own_reports']
    };
    
    return permissionMap[scriptRank] || [];
}

/**
 * Helper function to get a simplified access level string
 */
function getAccessLevel(scriptRank, _username = '', isSuperAdmin = false) {
    if (isSuperAdmin) return 'superadmin';
    if (scriptRank >= 14) return 'admin';
    if (scriptRank >= 12) return 'management';
    if (scriptRank >= 1) return 'member';
    return 'none';
}

export const processGtaWorldAuth = onCall({
    region: "europe-west2",
    secrets: ["PHMC_CONFIG"],
    cors: [
        'https://ancad-studios.github.io',
        'http://localhost:3000',
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'https://global.gta.world'
    ]
}, async (request) => {
    const { code, redirectUri } = request.data || {};
    const startTime = Date.now();
    const perf = { start: startTime, last: startTime };

    const logPerf = (name) => {
        const now = Date.now();
        const duration = now - perf.last;
        perf[name] = duration;
        perf.last = now;
        console.log(`[AuthPerf] ${name}: ${duration}ms`);
    };

    console.log(`[UnifiedAuth] Received auth request. Session ID: ${startTime}`);
    logPerf('init');

    // 1. --- Input Validation ---
    if (!code || !redirectUri) {
        throw new functions.https.HttpsError('invalid-argument', 'Authorization code and redirect URI are required.');
    }
    const clientId = getConfigValue("GTAWORLD_CLIENT_ID");
    const clientSecret = getConfigValue("GTAWORLD_CLIENT_SECRET");
    if (!clientId || !clientSecret) {
        console.error('[UnifiedAuth] Missing OAuth client credentials in configuration', {
            hasClientId: !!clientId,
            hasClientSecret: !!clientSecret,
            configKeys: Object.keys(getConfig())
        });
        throw new functions.https.HttpsError('internal', `Server OAuth misconfiguration: ${!clientId ? 'GTAWORLD_CLIENT_ID' : 'GTAWORLD_CLIENT_SECRET'} is missing from PHMC_CONFIG.`);
    }
    logPerf('validation');

    try {
        // 2. --- Token Exchange ---
        console.log('[UnifiedAuth] Starting token exchange with GTA World.');
        const tokenRequestBody = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            code: code,
        });

        // P1 (a) cost plan: 20s cap (was an unretried 45s hold billing full instance time).
        const tokenResponse = await fetch('https://ucp.gta.world/oauth/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'PHMC-Tools/1.0 (Firebase Functions)' },
            body: tokenRequestBody,
            signal: AbortSignal.timeout(20000)
        }).catch(err => {
            if (err.name === 'AbortError' || err.name === 'TimeoutError') {
                throw new functions.https.HttpsError('deadline-exceeded', 'The request to GTA World timed out. Please try again later.');
            }
            throw err;
        });
        logPerf('token_exchange_api');

        const tokenResponseText = await tokenResponse.text();
        const tokenData = JSON.parse(tokenResponseText);

        if (!tokenResponse.ok) {
            console.error('[UnifiedAuth] Token exchange failed:', {
                status: tokenResponse.status,
                statusText: tokenResponse.statusText,
                body: tokenData
            });
            const hint = tokenData.hint || '';
            const userMessage = hint.includes('expired')
                ? 'Your login attempt has expired. Please try logging in again.'
                : `GTA World OAuth token exchange failed (HTTP ${tokenResponse.status}). ${hint || tokenData.error_description || ''}`.trim();
            throw new functions.https.HttpsError('invalid-argument', userMessage, tokenData);
        }
        if (!tokenData.access_token) {
            const knownKeys = Object.keys(tokenData);
            console.error('[UnifiedAuth] Token response missing access_token. Keys received:', knownKeys);
            throw new functions.https.HttpsError('internal', `GTA World OAuth returned no access_token. Available fields: ${knownKeys.join(', ')}`);
        }
        logPerf('token_parse');

        // 3. --- User Profile Fetch ---
        console.log('[UnifiedAuth] Token exchange successful, fetching user profile.');
        // P1 (a) cost plan: shared helper (15s x3 + backoff) replaces the
        // unretried 60s hold. 4xx returns as-is for the handling below; 5xx/429
        // exhaustion throws HttpsError('unavailable') with an actionable message.
        const userResponse = await fetchUcpUserProfile(tokenData.access_token, { tag: 'UnifiedAuth' });
        logPerf('user_profile_api');

        const userResponseText = await userResponse.text();
        let userData;
        try {
            userData = JSON.parse(userResponseText);
        } catch {
            console.error('[UnifiedAuth] Failed to parse user profile JSON (first 500 chars):', userResponseText.substring(0, 500));
            throw new functions.https.HttpsError('internal', 'Failed to parse user profile from GTA World API: invalid JSON response.');
        }

        // --- Send Raw Data Trace Webhook (Embedded) ---
        try {
            const rawDataString = JSON.stringify(userData, null, 2);
            // Discord description limit is 4096. We truncate to 3900 to be safe.
            const truncatedData = rawDataString.length > 3900 
                ? rawDataString.substring(0, 3900) + "\n... (truncated for length)" 
                : rawDataString;

            const webhookPayload = {
                embeds: [{
                    title: "GTAW OAuth Raw Data Trace",
                    description: `User: **${userData.user?.username || userData.username || 'Unknown'}** (ID: ${userData.user?.id || userData.id || 'N/A'})\n\n\`\`\`json\n${truncatedData}\n\`\`\``,
                    color: 0x5865F2,
                    timestamp: new Date().toISOString(),
                    footer: { text: "PHMC Tools - OAuth Diagnostic" }
                }]
            };
            await notifyBot('dev', webhookPayload);
        } catch (webhookError) {
            console.error('[UnifiedAuth] Failed to send raw data webhook:', webhookError);
        }


        if (!userResponse.ok) {
            console.error('[UnifiedAuth] Failed to fetch user profile:', {
                status: userResponse.status,
                statusText: userResponse.statusText,
                body: userData
            });
            // 403 'Invalid scope' means UCP issued a token without user-read
            // scope (seen live 2026-11-30 during a UCP degradation window:
            // fresh tokens rejected while the token endpoint itself took
            // 17-18s vs the normal ~600ms). This is NOT transient-retryable
            // with the same code — the frontend retries functions/internal
            // with the identical authorization code, which UCP has already
            // consumed, turning every retry into a guaranteed 'code revoked'
            // failure. Surface it as invalid-argument (no retry) with a
            // re-approval action so the user can self-heal once UCP recovers.
            if (userResponse.status === 403) {
                throw new functions.https.HttpsError('invalid-argument', 'GTA World rejected the login token (Invalid scope). Please revoke PHMC Tools in the UCP developer settings and log in again to re-approve access.', userData);
            }
            throw new functions.https.HttpsError('internal', `GTA World API user profile request failed (HTTP ${userResponse.status}): ${userResponse.statusText}`, userData);
        }
        
        // --- Stage 1 Fix: Extract User Data ---
        const finalUser = userData.user || userData;
        if (!finalUser.id) {
             throw new functions.https.HttpsError('internal', 'Invalid user data received from GTA World API.');
        }

        const characterArray = finalUser.character || finalUser.characters || [];

        const firebaseUid = `gtaw:${finalUser.id}`;
        
        // Dynamic SuperAdmin Check
        const adminConfig = await getSuperAdminConfig();
        const isSuperAdmin = 
            (adminConfig.ucp_names && adminConfig.ucp_names[finalUser.username]) ||
            (adminConfig.uids && adminConfig.uids[firebaseUid]);

        const isGtawStaff = isStaffRole(finalUser.role?.role_id);
        const isElevated = isSuperAdmin || isGtawStaff;

        // Persist admin status in a special database node for the frontend to recognize
        if (isElevated) {
            try {
                const adminRef = db.ref(`verified_admins/${finalUser.id}`);
                await adminRef.set({
                    id: finalUser.id,
                    username: finalUser.username,
                    role: finalUser.role?.role_id || 'Admin',
                    lastLogin: new Date().toISOString(),
                    isElevated: true
                });
                console.log(`[UnifiedAuth] Persisted elevated status for ${finalUser.username} (${finalUser.id})`);
            } catch (dbError) {
                console.error(`[UnifiedAuth] Failed to persist elevated status:`, dbError);
            }
        }

        let factionResult = {
            isMember: isElevated, // Super admins and staff are members by definition
            character: null,
            permissions: getPermissionsForRank(0, isElevated),
            accessLevel: getAccessLevel(0, finalUser.username, isElevated),
            allFactionCharacters: []
        };

        if (characterArray.length > 0) {
            const factionId = 364; // PHMC Faction ID
            const matchRosterCharacters = async () => {
                const membersSnapshot = await db.ref(`factions/${factionId}/members`).once('value');
                const allMembers = membersSnapshot.val() || {};
                logPerf('faction_db_read');
                const matched = [];
                for (const character of characterArray) {
                    const resolved = resolveRosterCharacter(character, allMembers);
                    if (!resolved) continue;
                    const memberData = resolved.memberData;
                    matched.push({
                        character: { // Nest the character data
                            characterId: resolved.key,
                            characterName: memberData.characterName,
                            rank: memberData.rank,
                            scriptRank: memberData.scriptRank
                        },
                        permissions: getPermissionsForRank(memberData.scriptRank, isElevated),
                        accessLevel: getAccessLevel(memberData.scriptRank, finalUser.username, isElevated)
                    });
                }
                return matched;
            };

            let factionMembers = await matchRosterCharacters();

            // Onboarding self-heal: a NEW employee exists in UCP but the roster
            // snapshot predates them, so the first read misses. Run one throttled
            // sync (1h throttle inside syncFactionMembers — at most one UCP
            // scrape per hour no matter how many new members log in) and re-match
            // before concluding non-membership. Without this, new members could
            // never onboard: manual sync requires the membership it grants.
            if (factionMembers.length === 0 && !isElevated) {
                try {
                    const { syncFactionMembers } = await import('../maintenance/factionSync.js');
                    const syncResult = await syncFactionMembers('login_miss');
                    console.log(`[UnifiedAuth] Login-miss sync for ${finalUser.username}:`, syncResult.throttled ? 'throttled' : `synced ${syncResult.count} members`);
                    if (!syncResult.throttled) {
                        factionMembers = await matchRosterCharacters();
                    }
                } catch (syncErr) {
                    console.warn('[UnifiedAuth] Login-miss sync failed (non-fatal):', syncErr.message);
                }
            }

            if (factionMembers.length > 0) {
                // Find highest ranking member
                const highestRankMember = factionMembers.reduce((max, current) =>
                    (current.character.scriptRank > max.character.scriptRank) ? current : max, factionMembers[0]
                );

                factionResult = {
                    isMember: true,
                    character: highestRankMember.character, // The full character object for the highest rank
                    // If user is elevated, ensure they get full permissions regardless of character's rank
                    permissions: isElevated ? getPermissionsForRank(0, true) : highestRankMember.permissions,
                    accessLevel: isElevated ? getAccessLevel(0, finalUser.username, isSuperAdmin) : highestRankMember.accessLevel,
                    allFactionCharacters: factionMembers // Array of all characters found in the faction
                };
            }
             logPerf('faction_processing');
        } else {
            console.log('[UnifiedAuth] No characters on user account to check for faction membership.');
             logPerf('faction_processing_skipped');
        }


        // 5. --- Firebase Custom Token Generation (Stage 1 Shadow) ---
        let firebaseCustomToken = null;
        let tokenGenerationError = null;
        try {
            const firebaseUid = `gtaw:${finalUser.id}`;
            const additionalClaims = {
                gtawUsername: finalUser.username,
                oauthName: finalUser.username,
                characterName: factionResult.character?.characterName || null,
                displayCharacterName: resolveDisplayCharacterName(finalUser, factionResult.character),
                isFactionMember: factionResult.isMember,
                accessLevel: factionResult.accessLevel,
                isSuperAdmin: isElevated,
                // We keep permissions as an array, but note Firebase has a 1000 byte limit for claims
                // If it grows too large, we might need to compress or store in DB instead
                permissions: factionResult.permissions
            };
            firebaseCustomToken = await auth.createCustomToken(firebaseUid, additionalClaims);
            console.log(`[UnifiedAuth] Firebase Custom Token generated for ${firebaseUid}`);
        } catch (tokenError) {
            console.error('[UnifiedAuth] Failed to generate Firebase Custom Token:', tokenError);
            tokenGenerationError = tokenError.message;
            // Non-breaking: continue without token in Stage 1
        }

        // 6. --- Final Response ---
        const processingTime = Date.now() - startTime;
        console.log(`[UnifiedAuth] Auth successful for ${finalUser.username}. Total time: ${processingTime}ms`);

        // 6b. --- Login trace: persist the raw UCP body for later inspection ---
        // (Discord truncates the raw-data embed at 3900 chars, and nothing was
        // persisted before — see setup/AUTHENTICATION.md §6.) Non-fatal: a
        // trace failure must never break the login itself.
        let loginTracePath = null;
        try {
            const traceListRef = db.ref(`loginTraces/${finalUser.id}`);
            const traceRef = await traceListRef.push({
                at: new Date().toISOString(),
                username: finalUser.username,
                userData,
            });
            loginTracePath = traceRef.path.toString();
            // Retention: keep the 5 most recent traces per account.
            const allTraces = (await traceListRef.once('value')).val() || {};
            const traceKeys = Object.keys(allTraces).sort();
            if (traceKeys.length > 5) {
                await Promise.all(traceKeys.slice(0, traceKeys.length - 5).map((k) => traceListRef.child(k).remove()));
            }
        } catch (traceErr) {
            console.warn('[UnifiedAuth] Login trace write failed (non-fatal):', traceErr.message);
        }

        return {
            success: true,
            token: {
                access_token: tokenData.access_token,
                token_type: tokenData.token_type || 'Bearer',
                expires_in: tokenData.expires_in,
                refresh_token: tokenData.refresh_token,
                scope: tokenData.scope
            },
            firebaseCustomToken, // Shadow Token
            tokenError: tokenGenerationError, // Debug info
            loginTracePath, // RTDB path of the persisted raw UCP body (null when the trace write failed)
            user: {
                ...finalUser,
                // Enhance user object with faction data directly
                isFactionMember: factionResult.isMember,
                faction: factionResult.character,
                permissions: factionResult.permissions,
                accessLevel: factionResult.accessLevel,
                allFactionCharacters: factionResult.allFactionCharacters,
            },
            timestamp: new Date().toISOString(),
            processingTime,
            perf
        };

    } catch (error) {
        const processingTime = Date.now() - startTime;
        console.error(`[UnifiedAuth] Error after ${processingTime}ms:`, {
            name: error.name,
            message: error.message,
            stack: error.stack?.split('\n').slice(0, 3).join('\n'),
            code: error.code,
            status: error.status
        });
        if (error instanceof functions.https.HttpsError) {
            throw error;
        } else if (error.name === 'AbortError') {
            throw new functions.https.HttpsError('deadline-exceeded', 'Request to GTA World timed out. Please try again.');
        } else {
            throw new functions.https.HttpsError('internal', `Unexpected auth error: ${error.message}`, { originalError: error.message });
        }
    }
});




/**
 * Validate an existing access token and return user data if valid
 */
export const validateGtaWorldToken = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    console.log('[Token Validation] Starting token validation');
    
    const { accessToken } = request.data;
    
    if (!accessToken) {
        throw new functions.https.HttpsError('invalid-argument', 'Access token is required');
    }
    
    try {
        console.log('[Token Validation] Validating token with GTA World API');

        // P1 (a) cost plan: shared helper (15s x3 + backoff) replaces the
        // timeout-less fetch. 'unavailable' (UCP outage) maps to valid:false so
        // callers keep their existing expired-token handling, not a new throw.
        let userResponse;
        try {
            userResponse = await fetchUcpUserProfile(accessToken, { tag: 'TokenValidation' });
        } catch (helperErr) {
            if (helperErr.code === 'unavailable') {
                console.warn('[Token Validation] UCP unreachable, treating as invalid:', helperErr.message);
                return { success: false, valid: false, error: 'GTA World login servers are not responding; try again in a minute.' };
            }
            throw helperErr;
        }
        
        if (!userResponse.ok) {
            console.log('[Token Validation] Token validation failed:', userResponse.status);
            return {
                success: false,
                valid: false,
                error: 'Token is invalid or expired',
                status: userResponse.status
            };
        }
        
        const responseText = await userResponse.text();
        let userData;
        
        try {
            userData = JSON.parse(responseText);
        } catch (parseError) {
            console.error('[Token Validation] Failed to parse response:', parseError.message);
            throw new functions.https.HttpsError('internal', 'Invalid response from GTA World API');
        }
        
        console.log('[Token Validation] Token is valid for user:', userData.user?.username || userData.username);
        
        return {
            success: true,
            valid: true,
            user: userData.user || userData,
            timestamp: new Date().toISOString()
        };
        
    } catch (error) {
        console.error('[Token Validation] Error validating token:', error);
        
        if (error.code) {
            throw error; // Re-throw Firebase errors
        }
        
        return {
            success: false,
            valid: false,
            error: 'Failed to validate token',
            originalError: error.message
        };
    }
});

/**
 * Refreshes a user's GTAW data, including faction membership and permissions,
 * using their existing access token.
 */
export const refreshGtawUser = onCall({
    region: "europe-west2",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const { accessToken } = request.data;

    if (!accessToken) {
        throw new functions.https.HttpsError('invalid-argument', 'Access token is required.');
    }

    try {
        // TEMP-DEBUG (2026-12-10): stage timings for the ~10 s Firefox
        // session-restore stall — WHAT the server waits for per invocation.
        const rStart = Date.now();
        const rPerf = { last: rStart };
        const rMark = (name) => {
            const now = Date.now();
            console.log(`[RefreshPerf] ${name}: ${now - rPerf.last}ms`);
            rPerf.last = now;
        };
        console.log(`[refreshGtawUser] Received refresh request at=${new Date().toISOString()}`);
        // P1 (a) cost plan: shared helper (15s x3 + backoff) replaces the
        // timeout-less fetch. Exhaustion surfaces as HttpsError('unavailable')
        // (actionable) instead of a 60s+ hold ending in 'internal'.
        const userResponse = await fetchUcpUserProfile(accessToken, { tag: 'refreshGtawUser' });
        rMark('user_profile_api');

        if (!userResponse.ok) {
            const respText = await userResponse.text().catch(() => 'N/A');
            console.error('[refreshGtawUser] User profile fetch failed:', { status: userResponse.status, body: respText.substring(0, 500) });
            throw new functions.https.HttpsError('internal', `GTA World API user profile fetch failed (HTTP ${userResponse.status})`);
        }
        
        const responseText = await userResponse.text();
        let userData;
        try {
            userData = JSON.parse(responseText);
        } catch {
            console.error('[refreshGtawUser] Failed to parse user profile JSON (first 500 bytes):', responseText.substring(0, 500));
            throw new functions.https.HttpsError('internal', 'GTA World API returned invalid JSON for user profile.');
        }

        const finalUser = userData.user || userData;
        if (!finalUser.id) {
            console.error('[refreshGtawUser] User profile missing ID. Keys:', Object.keys(finalUser));
            throw new functions.https.HttpsError('internal', `GTA World API returned user data without an ID. Keys: ${Object.keys(finalUser).join(', ')}`);
        }

        const characterArray = finalUser.character || finalUser.characters || [];

        const firebaseUid = `gtaw:${finalUser.id}`;
        
        // Dynamic SuperAdmin Check
        const adminConfig = await getSuperAdminConfig();
        const isSuperAdmin = 
            (adminConfig.ucp_names && adminConfig.ucp_names[finalUser.username]) ||
            (adminConfig.uids && adminConfig.uids[firebaseUid]);

        const isGtawStaff = isStaffRole(finalUser.role?.role_id);
        const isElevated = isSuperAdmin || isGtawStaff;

        let factionResult = {
            isMember: isElevated,
            character: null,
            permissions: getPermissionsForRank(0, isElevated),
            accessLevel: getAccessLevel(0, finalUser.username, isElevated),
            allFactionCharacters: []
        };

        if (characterArray.length > 0) {
            const factionId = 364;
            const membersRef = db.ref(`factions/${factionId}/members`);
            const membersSnapshot = await membersRef.once('value');
            const allMembers = membersSnapshot.val() || {};
            rMark('faction_db_read');

            const factionMembers = [];
            for (const character of characterArray) {
                // Resolve by roster KEY (character id) first, then fall back to an
                // exact name match — the OAuth id is sometimes the UCP account id
                // (e.g. Alyson Frost: 43132 vs roster key 5573).
                const resolved = resolveRosterCharacter(character, allMembers);
                if (!resolved) continue;
                const memberData = resolved.memberData;
                factionMembers.push({
                    character: {
                        // Use the roster record KEY as the character ID. The member
                        // records in factions/364/members do not store characterId as a
                        // field — it IS the key (written by factionSync as acc[charId]).
                        // Reading memberData.characterId produced `undefined` here,
                        // which made the client fall back to the UCP account id for
                        // gtawCharacterId and wiped the badge on every refresh.
                        characterId: resolved.key,
                        characterName: memberData.characterName,
                        rank: memberData.rank,
                        scriptRank: memberData.scriptRank
                    },
                    permissions: getPermissionsForRank(memberData.scriptRank, isElevated),
                    accessLevel: getAccessLevel(memberData.scriptRank, finalUser.username, isElevated)
                });
            }

            if (factionMembers.length > 0) {
                const highestRankMember = factionMembers.reduce((max, current) =>
                    (current.character.scriptRank > max.character.scriptRank) ? current : max, factionMembers[0]
                );

                // Preserve the elevated grant for staff/superadmins who also
                // hold a PHMC character — mirrors processGtaWorldAuth. Without
                // this, a refresh silently downgrades them to rank-only
                // permissions and the admin panel starts denying sections.
                factionResult = {
                    isMember: true,
                    character: highestRankMember.character,
                    permissions: isElevated ? getPermissionsForRank(0, true) : highestRankMember.permissions,
                    accessLevel: isElevated ? getAccessLevel(0, finalUser.username, isSuperAdmin) : highestRankMember.accessLevel,
                    allFactionCharacters: factionMembers
                };
            }
        }

        // --- Firebase Custom Token Generation (Stage 1 Shadow Refresh) ---
        let firebaseCustomToken = null;
        let tokenGenerationError = null;
        try {
            const firebaseUid = `gtaw:${finalUser.id}`;
            // Mirror processGtaWorldAuth's claim set (characterName/oauthName
            // included): refresh previously minted gtawUsername ONLY, so any
            // session refresh silently dropped the character identity and the
            // saved-report author gate started denying with "You can only
            // access your own saved reports" whenever the UCP username differs
            // from the character name. Names only here — never IDs (the
            // account-id-as-characterId regression stays fixed).
            const additionalClaims = {
                gtawUsername: finalUser.username,
                oauthName: finalUser.username,
                characterName: factionResult.character?.characterName || null,
                displayCharacterName: resolveDisplayCharacterName(finalUser, factionResult.character),
                isFactionMember: factionResult.isMember,
                accessLevel: factionResult.accessLevel,
                isSuperAdmin: isElevated,
                permissions: factionResult.permissions
            };
            firebaseCustomToken = await auth.createCustomToken(firebaseUid, additionalClaims);
            rMark('custom_token_mint');
            console.log(`[refreshGtawUser] Firebase Custom Token generated for ${firebaseUid} (total ${Date.now() - rStart}ms)`);
        } catch (tokenError) {
            console.error('[refreshGtawUser] Failed to generate Firebase Custom Token:', tokenError);
            tokenGenerationError = tokenError.message;
        }

        const refreshedUser = {
            ...finalUser,
            isFactionMember: factionResult.isMember,
            faction: factionResult.character,
            permissions: factionResult.permissions,
            accessLevel: factionResult.accessLevel,
            allFactionCharacters: factionResult.allFactionCharacters,
        };

        return {
            success: true,
            user: refreshedUser,
            firebaseCustomToken, // Shadow Token
            tokenError: tokenGenerationError,
            timestamp: new Date().toISOString()
        };

    } catch (error) {
        console.error('[refreshGtawUser] Error refreshing user:', error);
        if (error instanceof functions.https.HttpsError) {
            throw error;
        } else {
            throw new functions.https.HttpsError('internal', 'An unexpected error occurred during user refresh.', { originalError: error.message });
        }
    }
});

/**
 * Check if any of the given character IDs are members of the PHMC faction
 * Used by frontend to validate faction membership on session restore
 */
export const checkFactionMembership = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000'
    ]
}, async (request) => {
    const { characterIds } = request.data;
    
    if (!characterIds || !Array.isArray(characterIds) || characterIds.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'characterIds array is required');
    }
    
    try {
        const factionId = 364; // PHMC Faction ID
        const membersRef = db.ref(`factions/${factionId}/members`);
        const membersSnapshot = await membersRef.once('value');
        
        if (!membersSnapshot.exists()) {
            console.log('[checkFactionMembership] No members found in faction DB');
            return { isMember: false, checkedIds: characterIds };
        }
        
        const allMembers = membersSnapshot.val() || {};
        
        // Check if any of the provided character IDs exist in the faction
        const normalizedIds = characterIds.map(id => String(id));
        const memberIds = Object.keys(allMembers).map(id => String(id));
        
        const matchedIds = normalizedIds.filter(id => memberIds.includes(id));
        const isMember = matchedIds.length > 0;
        
        console.log(`[checkFactionMembership] Checked ${characterIds.length} IDs, found ${matchedIds.length} matches`);
        
        return {
            isMember,
            checkedIds: characterIds,
            matchedIds,
            timestamp: new Date().toISOString()
        };
        
    } catch (error) {
        console.error('[checkFactionMembership] Error:', error);
        throw new functions.https.HttpsError('internal', 'Failed to check faction membership', {
            originalError: error.message
        });
    }
});

/**
 * checkOwnCharacters — per-character PHMC membership for the caller's OWN UCP
 * characters (login-revamp Step 1, additive only — existing callables untouched).
 *
 * Why this exists: the new character picker must badge each row
 * (employee rank vs Limited) WITHOUT downloading `factions/364/members`.
 * Ownership is verified server-side: the UCP profile is fetched with the
 * supplied access token and any requested id not on that account is ignored.
 *
 * Auth: intentionally does NOT require Firebase Auth — it runs in the picker,
 * which paints before/parellel to the minimal Firebase sign-in. The valid UCP
 * access token IS the credential here.
 *
 * Request data: { accessToken: string, characterIds: string[] } (max 20 ids).
 * Returns: { characters: { [id]: { isMember, characterName, rank, scriptRank } },
 *   checkedIds, ignoredIds, isElevated, timestamp } — roster records for other
 *   accounts are never returned.
 */
export const checkOwnCharacters = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173',
        'http://127.0.0.1:5173'
    ]
}, async (request) => {
    const { accessToken, characterIds } = request.data || {};

    if (!accessToken || typeof accessToken !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'accessToken is required.');
    }
    if (!characterIds || !Array.isArray(characterIds) || characterIds.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'characterIds array is required.');
    }

    const requested = [...new Set(characterIds.map((id) => String(id).trim()).filter(Boolean))].slice(0, 20);
    if (requested.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'characterIds array is required.');
    }

    // Verify ownership server-side: fetch the UCP profile with the token.
    let finalUser;
    try {
        const userResponse = await fetchUcpUserProfile(accessToken, { tag: 'checkOwnCharacters' });
        if (!userResponse.ok) {
            if (userResponse.status === 401 || userResponse.status === 403) {
                throw new functions.https.HttpsError('unauthenticated', 'GTA World session expired — please log in again.');
            }
            throw new functions.https.HttpsError('internal', `GTA World profile request failed (HTTP ${userResponse.status}).`);
        }
        const body = await userResponse.json();
        finalUser = body?.user || body;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[checkOwnCharacters] UCP profile fetch failed:', err?.message || err);
        throw new functions.https.HttpsError('unavailable', 'GTA World login servers are not responding right now. Please try again in a minute.');
    }

    if (!finalUser || finalUser.id == null) {
        throw new functions.https.HttpsError('internal', 'Invalid user data received from GTA World API.');
    }

    const characterArray = finalUser.character || finalUser.characters || [];
    const ownById = new Map();
    for (const entry of characterArray) {
        const raw = entry?.character || entry;
        if (!raw || raw.id == null) continue;
        ownById.set(String(raw.id), raw);
    }

    const ownedIds = requested.filter((id) => ownById.has(id));
    const ignoredIds = requested.filter((id) => !ownById.has(id));
    if (ignoredIds.length > 0) {
        console.warn(`[checkOwnCharacters] Ignored ${ignoredIds.length} id(s) not on UCP account ${finalUser.id}.`);
    }

    const characters = {};
    if (ownedIds.length > 0) {
        const membersSnapshot = await db.ref('factions/364/members').once('value');
        const allMembers = membersSnapshot.val() || {};
        for (const id of ownedIds) {
            const raw = ownById.get(id);
            const resolved = resolveRosterCharacter(raw, allMembers);
            if (resolved) {
                characters[id] = {
                    isMember: true,
                    memberOf: 'phmc',
                    characterName: resolved.memberData.characterName || null,
                    rank: resolved.memberData.rank || null,
                    scriptRank: resolved.memberData.scriptRank ?? 0,
                };
                continue;
            }
            // Other departments (LSPD UCP-sourced, LSSD/SADCR/DAO forum-sourced):
            // same per-id shape, factual membership only — never a grant.
            let affiliation = null;
            for (const dept of VPS_ROSTER_FACTIONS) {
                const members = await fetchVpsRosterMembers(dept);
                const hit = resolveVpsRosterCharacter(raw, members);
                if (hit) {
                    affiliation = {
                        dept,
                        characterName: hit.name || null,
                        rank: hit.rank || null,
                        scriptRank: hit.scriptRank ?? 0,
                        characterId: hit.characterId != null ? String(hit.characterId) : id,
                        badgeNumber: hit.badgeNumber || null,
                    };
                    break;
                }
            }
            if (affiliation) {
                characters[id] = {
                    isMember: false,
                    memberOf: affiliation.dept,
                    characterName: affiliation.characterName,
                    rank: affiliation.rank,
                    scriptRank: affiliation.scriptRank,
                    badgeNumber: affiliation.badgeNumber,
                };
                continue;
            }
            const fallbackName = raw.characterName || raw.name
                || `${raw.firstname || ''} ${raw.lastname || ''}`.trim() || null;
            characters[id] = {
                isMember: false,
                memberOf: null,
                characterName: fallbackName,
                rank: null,
                scriptRank: 0,
            };
        }
    }

    let isElevated = isStaffRole(finalUser?.role?.role_id);
    if (!isElevated) {
        try {
            const adminConfig = await getSuperAdminConfig();
            isElevated = !!adminConfig.ucp_names?.[finalUser.username];
        } catch (err) {
            console.warn('[checkOwnCharacters] Superadmin check skipped:', err?.message || err);
        }
    }

    return {
        characters,
        checkedIds: requested,
        ignoredIds,
        isElevated,
        timestamp: new Date().toISOString()
    };
});

/**
 * finalizeCharacterSelection — mint the Firebase custom token for the PICKED
 * character (login-revamp Step 3, additive only — existing callables untouched).
 *
 * Why this exists: author-scoped RTDB rules match `$uid` against
 * `auth.token.characterName`, so the final token must carry the picked
 * character's name — not the highest-rank member, not null. Ownership is
 * verified server-side via the UCP access token, same as checkOwnCharacters.
 *
 * Auth: intentionally does NOT require Firebase Auth — it runs in the picker
 * before the final sign-in. The valid UCP access token IS the credential.
 *
 * Request data: { accessToken: string, characterId: string } (single pick).
 * Returns: { firebaseCustomToken, character, isFactionMember, permissions,
 *   accessLevel, allFactionCharacters, loginRole, isElevated, timestamp }.
 * Non-members get character=null + factual membership; the client then signs
 * in with the token and enters the limited shell.
 */
export const finalizeCharacterSelection = onCall({
    region: "europe-west2",
    memory: "256MiB",
    cors: [
        'https://gtaw-forms.github.io',
        'https://phmc-tools.gta.world',
        'http://localhost:3000',
        'http://localhost:5173',
        'http://127.0.0.1:5173'
    ]
}, async (request) => {
    const { accessToken, characterId } = request.data || {};

    if (!accessToken || typeof accessToken !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'accessToken is required.');
    }
    const pickedId = String(characterId || '').trim();
    if (!pickedId) {
        throw new functions.https.HttpsError('invalid-argument', 'characterId is required.');
    }

    // Verify ownership server-side: fetch the UCP profile with the token.
    let finalUser;
    try {
        const userResponse = await fetchUcpUserProfile(accessToken, { tag: 'finalizeCharacter' });
        if (!userResponse.ok) {
            if (userResponse.status === 401 || userResponse.status === 403) {
                throw new functions.https.HttpsError('unauthenticated', 'GTA World session expired — please log in again.');
            }
            throw new functions.https.HttpsError('internal', `GTA World profile request failed (HTTP ${userResponse.status}).`);
        }
        const body = await userResponse.json();
        finalUser = body?.user || body;
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('[finalizeCharacterSelection] UCP profile fetch failed:', err?.message || err);
        throw new functions.https.HttpsError('unavailable', 'GTA World login servers are not responding right now. Please try again in a minute.');
    }

    if (!finalUser || finalUser.id == null) {
        throw new functions.https.HttpsError('internal', 'Invalid user data received from GTA World API.');
    }

    const characterArray = finalUser.character || finalUser.characters || [];
    const pickedRaw = characterArray
        .map((entry) => entry?.character || entry)
        .find((raw) => raw && String(raw.id) === pickedId);
    if (!pickedRaw) {
        console.warn(`[finalizeCharacterSelection] Character ${pickedId} is not on UCP account ${finalUser.id} — refusing.`);
        throw new functions.https.HttpsError('permission-denied', 'That character is not on your GTA World account.');
    }

    // Resolve the pick against the roster (server-side; roster never leaves).
    const membersSnapshot = await db.ref('factions/364/members').once('value');
    const allMembers = membersSnapshot.val() || {};
    const resolved = resolveRosterCharacter(pickedRaw, allMembers);

    const isGtawStaff = isStaffRole(finalUser?.role?.role_id);
    let isSuperAdmin = isGtawStaff;
    if (!isSuperAdmin) {
        try {
            const adminConfig = await getSuperAdminConfig();
            isSuperAdmin = !!adminConfig.ucp_names?.[finalUser.username];
        } catch (err) {
            console.warn('[finalizeCharacterSelection] Superadmin check skipped:', err?.message || err);
        }
    }
    const isElevated = isSuperAdmin || isGtawStaff;

    const memberData = resolved ? {
        characterId: resolved.key,
        characterName: resolved.memberData.characterName,
        rank: resolved.memberData.rank,
        scriptRank: resolved.memberData.scriptRank
    } : null;

    // Other-department pick: display-only credentials for the picker + session.
    // Never enters the token claims — author-scoped RTDB rules must keep
    // seeing a non-member (characterName stays null above).
    let affiliation = null;
    if (!memberData) {
        for (const dept of VPS_ROSTER_FACTIONS) {
            const members = await fetchVpsRosterMembers(dept);
            const hit = resolveVpsRosterCharacter(pickedRaw, members);
            if (hit) {
                affiliation = {
                    dept,
                    characterId: hit.characterId != null ? String(hit.characterId) : pickedId,
                    characterName: hit.name || null,
                    rank: hit.rank || null,
                    scriptRank: hit.scriptRank ?? 0,
                    badgeNumber: hit.badgeNumber || null,
                };
                break;
            }
        }
    }

    // All of the account's PHMC characters (for the in-app character switcher).
    const factionMembers = [];
    for (const entry of characterArray) {
        const raw = entry?.character || entry;
        if (!raw || raw.id == null) continue;
        const match = resolveRosterCharacter(raw, allMembers);
        if (!match) continue;
        factionMembers.push({
            character: {
                characterId: match.key,
                characterName: match.memberData.characterName,
                rank: match.memberData.rank,
                scriptRank: match.memberData.scriptRank
            },
            permissions: getPermissionsForRank(match.memberData.scriptRank, isElevated),
            accessLevel: getAccessLevel(match.memberData.scriptRank, finalUser.username, isElevated)
        });
    }

    // Claims mirror processGtaWorldAuth — except characterName is the PICK,
    // not the highest-rank member. Elevated keeps the full grant.
    const pickedRank = memberData?.scriptRank ?? 0;
    const isMember = !!memberData;
    const additionalClaims = {
        gtawUsername: finalUser.username,
        oauthName: finalUser.username,
        characterName: memberData?.characterName || null,
        displayCharacterName: resolveDisplayCharacterName(finalUser, memberData),
        isFactionMember: isMember,
        accessLevel: isElevated ? getAccessLevel(0, finalUser.username, isSuperAdmin) : getAccessLevel(pickedRank, finalUser.username, false),
        isSuperAdmin: isElevated,
        permissions: isElevated ? getPermissionsForRank(0, true) : getPermissionsForRank(pickedRank, false)
    };

    let firebaseCustomToken = null;
    try {
        firebaseCustomToken = await auth.createCustomToken(`gtaw:${finalUser.id}`, additionalClaims);
    } catch (tokenError) {
        console.error('[finalizeCharacterSelection] Custom token mint failed:', tokenError?.message || tokenError);
        throw new functions.https.HttpsError('internal', 'Could not start your session — please try again.');
    }

    console.log(`[finalizeCharacterSelection] ${finalUser.username} picked ${pickedId} (member=${isMember}, affiliation=${affiliation?.dept || 'none'}, elevated=${isElevated})`);

    return {
        success: true,
        firebaseCustomToken,
        character: memberData,
        affiliation,
        isFactionMember: isMember,
        permissions: additionalClaims.permissions,
        accessLevel: additionalClaims.accessLevel,
        allFactionCharacters: factionMembers,
        loginRole: (isMember || isElevated) ? 'employee' : 'non-employee',
        isElevated,
        timestamp: new Date().toISOString()
    };
});
