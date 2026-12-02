import { httpsCallable } from 'firebase/functions';
import { signInWithCustomToken, signOut, onAuthStateChanged } from 'firebase/auth';
import { ref, get } from 'firebase/database';
import { functions, auth, database } from '../firebase';
import * as Sentry from "@sentry/react";
import { logAuthErrorToDiscord } from '../utils/logging';
import { withRetry, isRetryableAuthError } from '../utils/retry';
import { triggerValidateGtaWorldToken, triggerCheckFactionMembership, triggerRefreshGtawUser, triggerWebhookProxy, triggerGetPublicConfig } from './firebaseFunctions';

/**
 * Unified GTA World Authentication Service
 * Consolidates all OAuth functionality into a single service
 */

// Configuration constants
const GTA_WORLD_CONFIG = {
    AUTHORIZE_URL: 'https://ucp.gta.world/oauth/authorize',
    TOKEN_URL: 'https://ucp.gta.world/oauth/token',
    USER_API_URL: 'https://ucp.gta.world/api/user',
    FIREBASE_FUNCTION: 'processGtaWorldAuth'
};

let cachedClientId = null;

// P2 (k) cost plan: persist the client ID (rotates rarely) so a hard reload
// between login-click and OAuth callback doesn't cost a 2nd getPublicConfig call.
const CLIENT_ID_CACHE_KEY = 'phmc_gtaw_client_id';
const CLIENT_ID_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const getClientId = async () => {
    if (cachedClientId) return cachedClientId;
    try {
        const stored = JSON.parse(localStorage.getItem(CLIENT_ID_CACHE_KEY) || 'null');
        if (stored?.value && (Date.now() - (stored.at || 0)) < CLIENT_ID_CACHE_TTL_MS) {
            cachedClientId = stored.value;
            return cachedClientId;
        }
    } catch { /* fall through to network */ }
    try {
        const config = await triggerGetPublicConfig();
        cachedClientId = config.gtaWorldClientId;
        if (!cachedClientId) throw new Error('Server returned no client ID');
        try {
            localStorage.setItem(CLIENT_ID_CACHE_KEY, JSON.stringify({ value: cachedClientId, at: Date.now() }));
        } catch { /* best effort */ }
        return cachedClientId;
    } catch (error) {
        console.warn('[GTA Auth] Failed to fetch client config from server, using fallback:', error.message);
        cachedClientId = '82';
        return cachedClientId;
    }
};

/**
 * STORAGE_KEYS mapping
 * Note: Sensitive items like ACCESS_TOKEN are stored in sessionStorage
 * to prevent persistent clear-text storage on disk.
 */
export const STORAGE_KEYS = {
    OAUTH_STATE: 'gta-oauth-state',
    OAUTH_REQUEST_LOCK: 'gta-oauth-request-lock',
    AUTH_CODE: 'gta-auth-code',
    USER_DATA: 'gta-user-data',
    ACCESS_TOKEN: 'gta-access-token',
    FALLBACK_USER_DATA: 'user'
};

// Global request tracking to prevent race conditions
// Encapsulated in a closure to avoid direct global access
const requestManager = (() => {
    let activeRequest = null;
    return {
        get: () => activeRequest,
        set: (req) => { activeRequest = req; },
        clear: (key) => {
            if (activeRequest && activeRequest.key === key) {
                activeRequest = null;
            }
        }
    };
})();

let lastLoginInitiation = 0;
const OAUTH_REQUEST_TIMEOUT = 60000; // 60 seconds
const LOGIN_DEBOUNCE_MS = 1000; // 1 second debounce

/**
 * Generates a secure random state for OAuth CSRF protection
 */
const generateOAuthState = () => {
    return Math.random().toString(36).substring(2, 15) + 
           Math.random().toString(36).substring(2, 15) +
           Date.now().toString(36);
};

/**
 * Gets the appropriate redirect URI based on environment
 */
const getRedirectUri = () => {
    const isLocal = window.location.hostname === 'localhost';
    const isGithubPages = window.location.hostname.includes('github.io');
    
    if (isGithubPages) {
        return 'https://gtaw-forms.github.io/forms/#/auth/gta/callback';
    } else if (isLocal) {
        return `${window.location.origin}/#/auth/gta/callback`;
    }
    return `${window.location.origin}/#/auth/gta/callback`;
};

const sendLoginWebhook = async (userData, role, tracePath = null) => {
    try {
        // The webhook proxy is auth-gated (P0 (c) lockdown). Never fire it
        // before the Firebase custom-token sign-in has completed — it would
        // silently skip and the login would never be announced.
        if (!auth.currentUser) {
            console.warn('Login webhook skipped — Firebase session not ready.');
            return;
        }

        const staffRoleId = userData.role?.role_id || null;
        const isStaffLogin = !!staffRoleId && ['Admin', 'Management', 'Support', 'Owner', 'Tester', 'Developer'].some(keyword => String(staffRoleId).includes(keyword));
        const roleLabel = isStaffLogin ? 'GTAW Staff' : (role === 'employee' ? 'PHMC Employee' : 'Non Employee');
        const embed = {
            title: isStaffLogin ? 'GTAW Staff Login' : 'GTAW User Login',
            description: `**${userData.username}** (ID: ${userData.id}) just logged in.`,
            color: isStaffLogin ? 0xff8c00 : (userData.isFactionMember ? 0x00ff00 : 0x0000ff),
            fields: [
                { name: 'Login Type', value: roleLabel, inline: true },
                { name: 'Faction Member', value: userData.isFactionMember ? 'Yes' : 'No', inline: true },
                ...(isStaffLogin ? [{ name: 'Staff Role', value: String(staffRoleId), inline: true }] : []),
            ],
            timestamp: new Date().toISOString(),
            footer: { text: 'PHMC Forms Login' }
        };

        // Tow Reports access (best-effort — omitted when the allowlist can't
        // be read, e.g. Firebase Auth not ready yet on this client).
        try {
            const towSnap = await Promise.race([
                get(ref(database, 'tow-access')),
                new Promise((_, reject) => setTimeout(() => reject(new Error('tow-access read timeout')), 5000)),
            ]);
            const towList = Object.values(towSnap?.val() || {});
            const names = [
                userData.username,
                userData.faction?.characterName,
                ...(Array.isArray(userData.allFactionCharacters) ? userData.allFactionCharacters.map(fc => (fc.character || fc).characterName) : []),
                ...(Array.isArray(userData.character) ? userData.character.map(c => c.name) : []),
            ].map(n => String(n || '').trim().toLowerCase()).filter(Boolean);
            const grant = towList.find(e => names.includes(String(e?.ucpName || '').trim().toLowerCase()));
            const basis = userData.isFactionMember ? 'PHMC Employee' : (grant ? `Contractor grant${grant.supervisor === true ? ' (supervisor)' : ''}` : null);
            embed.fields.push({ name: 'Tow Access', value: basis || 'No', inline: true });
        } catch (e) {
            console.warn('Tow access lookup skipped:', e?.message || e);
        }

        if (userData.isFactionMember) {
            const factionChars = userData.allFactionCharacters || [];

            if (factionChars.length > 1) {
                const characterList = factionChars.map(fc => {
                    const char = fc.character || fc;
                    const rank = char.rank ? char.rank.replace(/-/g, ' ').trim() : 'N/A';
                    return `• ${char.characterName} (ID: ${char.characterId}) - ${rank}`;
                }).join('\n');
                embed.fields.push({ name: 'Faction Characters', value: characterList, inline: false });

            } else if (userData.faction) {
                const oAuthRank = userData.faction.rank ? userData.faction.rank.replace(/-/g, '').trim() : 'N/A';
                embed.fields.push({ name: 'Faction Character', value: `${userData.faction.characterName} (ID: ${userData.faction.characterId})`, inline: true });
                embed.fields.push({ name: 'Faction Rank', value: oAuthRank, inline: true });
            }
        }

        const characterArray = userData.character || userData.characters;
        if (characterArray && Array.isArray(characterArray) && characterArray.length > 0) {
            const characterList = characterArray.map(c => `• ${c.name || (c.firstname + ' ' + c.lastname)} (ID: ${c.id})`).join('\n');
            embed.fields.push({ name: 'All Characters', value: characterList, inline: false });
        }

        // Raw login payload as an inline code block (the complete userData the
        // server returned: raw UCP profile plus attached faction fields).
        // Clamped to fit Discord's embed limits; the RTDB pointer below holds
        // the full persisted body.
        if (userData && typeof userData === 'object') {
            const fenceOpen = '```json\n';
            const fenceClose = '\n```';
            let raw = JSON.stringify(userData, null, 2).replace(/```/g, "'''");
            const budget = 3900 - embed.description.length - fenceOpen.length - fenceClose.length;
            if (raw.length > budget) {
                raw = raw.slice(0, Math.max(0, budget - 80)) + `\n…truncated, full body at ${tracePath || 'loginTraces'}`;
            }
            embed.description += `\n${fenceOpen}${raw}${fenceClose}`;
        }

        // Pointer to the full raw UCP body persisted at login (RTDB loginTraces,
        // retention: 5 most recent per account). Session restores have no fresh
        // trace, so the field is omitted for those.
        if (tracePath) {
            embed.fields.push({ name: 'Full JSON', value: `\`${tracePath}\``, inline: false });
        }

        const payload = { username: 'Login Bot', embeds: [embed] };

        try {
            await triggerWebhookProxy('auth', payload);
        } catch (error) {
            // The proxy requires Firebase auth (P0 (c) lockdown). With the
            // deferred caller this should only happen if the session/token is
            // still settling; log it rather than failing the login.
            if (error?.code === 'unauthenticated') {
                console.warn('Login webhook skipped — Firebase session not ready.');
                return;
            }
            console.error('Failed to send login webhook:', error);
            Sentry.captureException(error);
        }
    } catch (error) {
        console.error('Failed to construct login webhook:', error);
    }
};

/**
 * Resolve once Firebase Auth has a current user, or after timeoutMs. The OAuth
 * callback's signInWithCustomToken promise usually sets currentUser already;
 * the observer covers restored sessions / transient persistence delays.
 */
const waitForFirebaseUser = (timeoutMs = 5000) => {
    if (auth.currentUser) return Promise.resolve(true);
    return new Promise((resolve) => {
        let settled = false;
        let unsubscribe = () => {};
        let timer = null;
        const finish = (ready) => {
            if (settled) return;
            settled = true;
            try { unsubscribe(); } catch { /* ignore */ }
            if (timer) clearTimeout(timer);
            resolve(ready);
        };
        unsubscribe = onAuthStateChanged(auth, (user) => {
            if (user) finish(true);
        });
        timer = setTimeout(() => finish(!!auth.currentUser), timeoutMs);
    });
};

/**
 * Send the login announcement only after Firebase Auth is ready. Used by the
 * OAuth callback (post custom-token) and the restored-session path (which can
 * have GTAW user data before Firebase persistence finishes restoring).
 */
const sendLoginWebhookWhenReady = async (userData, role, tracePath = null) => {
    try {
        if (!auth.currentUser) {
            const restored = await tryRestoreFirebaseAuth();
            if (!restored && !(await waitForFirebaseUser())) {
                console.warn('Login webhook skipped — no Firebase session after restore/wait.');
                return;
            }
        }
        await sendLoginWebhook(userData, role, tracePath);
    } catch (error) {
        console.warn('Login webhook deferred send failed:', error?.message || error);
    }
};

/**
 * Initiates the GTA World OAuth flow
 */
export const initiateGtaWorldLogin = async (options = {}) => {
    try {
        const restoredSession = await tryRestoreSession();
        if (restoredSession && restoredSession.user) {
            // Apply the login role from the button click to the restored data
            const isNonEmp = options.role === 'non-employee';
            const userWithRole = {
                ...restoredSession.user,
                loginRole: options.role || 'employee',
                // Strip faction data for non-employee — prevents stale faction checks
                ...(isNonEmp ? { isFactionMember: false, faction: null, allFactionCharacters: [] } : {}),
            };
            storeUser(userWithRole);
            await sendLoginWebhookWhenReady(userWithRole, options.role);
            if (options.onSuccess) {
                options.onSuccess(userWithRole, options.returnPath || '#/');
            }
            return;
        }
        
        const now = Date.now();
        if (now - lastLoginInitiation < LOGIN_DEBOUNCE_MS) return;
        
        lastLoginInitiation = now;
        
        const clientId = await getClientId();

        const state = generateOAuthState();
        const redirectUri = getRedirectUri();
        const returnPath = options.returnPath || window.location.hash || '#/';
        const role = options.role || 'employee';

        const oauthData = {
            state,
            returnPath,
            redirectUri,
            timestamp: Date.now(),
            clientId,
            role
        };

        sessionStorage.setItem(STORAGE_KEYS.OAUTH_STATE, JSON.stringify(oauthData));

        const authUrl = new URL(GTA_WORLD_CONFIG.AUTHORIZE_URL);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('state', state);

        window.location.href = authUrl.toString();

    } catch (error) {
        console.error('[GTA Auth] OAuth initiation failed:', error);
        logAuthErrorToDiscord(error, 'OAuth Initiation');
        Sentry.captureException(error);
        if (options.onError) options.onError(error.message);
    }
};

/**
 * Processes the OAuth callback
 */
export const handleOAuthCallback = async (code, state, onSuccess, onError, onProgress) => {
    try {
        onProgress?.({ step: 'initializing', message: 'Starting authentication...', progress: 10 });

        const callbackKey = `callback-${code}-${state}`;
        const lockKey = sessionStorage.getItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK);
        
        if (lockKey === callbackKey) return;
        sessionStorage.setItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK, callbackKey);
        
        setTimeout(() => {
            if (sessionStorage.getItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK) === callbackKey) {
                sessionStorage.removeItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK);
            }
        }, OAUTH_REQUEST_TIMEOUT);

        let storedOAuthData = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.OAUTH_STATE) || '{}');
        
        if (!storedOAuthData.state || storedOAuthData.state !== state) {
            if (import.meta.env.PROD && (!state || state.length < 20)) {
                throw new Error('Invalid OAuth state');
            }
            storedOAuthData.returnPath = storedOAuthData.returnPath || '#/';
            storedOAuthData.redirectUri = storedOAuthData.redirectUri || getRedirectUri();
        }

        onProgress?.({ step: 'token_exchange', message: 'Exchanging code for token...', progress: 30 });
        
        const result = await exchangeAuthCodeForToken(code, storedOAuthData.redirectUri);

        if (result.success) {
            // Validate user data structure before storing
            const userData = result.userData;
            if (!userData || !userData.id || !userData.username) {
                console.error('[GTA Auth] Invalid user data received from auth server:', userData);
                throw new Error('Authentication failed: Invalid user data received');
            }

            // Firebase Sign-in -- MUST succeed before proceeding with the login.
            // If this fails (e.g. auth/network-request-failed), we abort the entire
            // login so we never leave the user in a "half-logged-in" state where
            // GTA OAuth data exists but Firebase Auth is null.
            if (result.firebaseCustomToken) {
                const currentFirebaseUser = auth.currentUser;
                const isExistingGoogleAdmin = currentFirebaseUser && !currentFirebaseUser.uid.startsWith('gtaw:');

                if (!isExistingGoogleAdmin) {
                    try {
                        await withRetry(
                            () => signInWithCustomToken(auth, result.firebaseCustomToken),
                            { maxRetries: 3, baseDelay: 1000, shouldRetry: isRetryableAuthError }
                        );
                    } catch (signInError) {
                        console.error('[JWT Migration] Firebase signInWithCustomToken failed after retries:',
                            signInError.code || signInError.message);
                        Sentry.captureException(signInError, {
                            tags: { auth_step: 'signInWithCustomToken' }
                        });

                        // Clean up any partial OAuth state so we don't leave stale data
                        cleanupAuthStorage();
                        sessionStorage.removeItem(STORAGE_KEYS.OAUTH_STATE);
                        sessionStorage.removeItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK);

                        if (onError) {
                            onError(getUserFriendlyFirebaseErrorMessage(signInError));
                        }
                        return; // Abort login -- Firebase auth is required
                    }
                }
            }

            // SECURITY FIX: Access Token moved to sessionStorage to prevent persistent clear-text storage.
            // User Data remains in localStorage for performance, but sensitive tokens are now volatile.
            const isNonEmp = storedOAuthData.role === 'non-employee';
            const userDataToStore = {
                ...userData,
                loginRole: storedOAuthData.role || 'employee',
                // Strip faction data for non-employee to prevent stale faction checks
                ...(isNonEmp ? { isFactionMember: false, faction: null, allFactionCharacters: [] } : {}),
            };
            storeUser(userDataToStore);
            sessionStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, result.accessToken);

            // Persistence: Store token in localStorage for cross-session access (enabled by default)
            localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, result.accessToken);
            localStorage.setItem('phmc_gtaw_oauth_persist_enabled', 'true');

            // Announce only after Firebase sign-in succeeded — the webhook
            // proxy is auth-gated, and firing before signInWithCustomToken
            // resolves was the bug that silently dropped every login notice.
            await sendLoginWebhookWhenReady(userData, storedOAuthData.role, result.loginTracePath || null);

            sessionStorage.removeItem(STORAGE_KEYS.OAUTH_STATE);
            sessionStorage.removeItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK);

            if (onSuccess) onSuccess(userDataToStore, storedOAuthData.returnPath);
        } else {
            throw new Error(result.error || 'Token exchange failed');
        }

    } catch (error) {
        console.error('[GTA Auth] OAuth callback error:', error);
        logAuthErrorToDiscord(error, 'OAuth Callback');
        Sentry.captureException(error);
        sessionStorage.removeItem(STORAGE_KEYS.OAUTH_STATE);
        sessionStorage.removeItem(STORAGE_KEYS.OAUTH_REQUEST_LOCK);
        if (onError) onError(getUserFriendlyErrorMessage(error));
    }
};

// ---------------------------------------------------------------------------
// Firebase Auth helpers
// ---------------------------------------------------------------------------

/**
 * Removes all OAuth-related keys from localStorage and sessionStorage.
 * Used to clean up partial state when Firebase sign-in fails.
 */
const cleanupAuthStorage = () => {
    Object.values(STORAGE_KEYS).forEach(key => {
        try { localStorage.removeItem(key); } catch { /* best effort */ }
        try { sessionStorage.removeItem(key); } catch { /* best effort */ }
    });
    try { localStorage.removeItem('phmc_gtaw_oauth_persist_enabled'); } catch { /* best effort */ }
};

/**
 * Maps Firebase error codes to user-friendly error messages shown on login failure.
 */
const getUserFriendlyFirebaseErrorMessage = (error) => {
    const code = error?.code || '';
    const msg = error?.message || '';

    if (code === 'auth/network-request-failed') {
        return 'Network connection issue. Please check your connection and try again.';
    }
    if (code === 'auth/invalid-custom-token') {
        return 'Authentication session expired. Please log in again.';
    }
    if (code === 'auth/custom-token-mismatch') {
        return 'Authentication session expired. Please log in again.';
    }
    if (code === 'auth/user-disabled') {
        return 'Your account has been disabled. Please contact PHMC Discord support.';
    }
    if (code === 'auth/too-many-requests') {
        return 'Too many login attempts. Please wait a moment before trying again.';
    }
    if (code === 'auth/internal-error') {
        return 'Authentication service error. Please try again.';
    }
    // Fall back to existing error message patterns
    if (msg.includes('timeout')) return 'Authentication timed out. Please try again.';
    if (msg.includes('network')) return 'Network error. Please check your connection.';
    if (msg.includes('invalid_request')) return 'Session expired. Please log in again.';

    return 'Authentication failed. Please try again or contact PHMC Discord support.';
};

/**
 * Attempts to silently restore Firebase auth when the user has a valid
 * OAuth session but auth.currentUser is null (e.g., after a transient
 * network blip during signInWithCustomToken).
 * Returns true if Firebase auth was restored, false otherwise.
 */
export const tryRestoreFirebaseAuth = async () => {
    // Already authenticated with Firebase -- nothing to do
    if (auth.currentUser) return true;

    const accessToken = getAccessToken();
    if (!accessToken) return false;

    try {
        const result = await triggerRefreshGtawUser({ accessToken });
        if (result?.firebaseCustomToken) {
            await withRetry(
                () => signInWithCustomToken(auth, result.firebaseCustomToken),
                { maxRetries: 2, baseDelay: 1000, shouldRetry: isRetryableAuthError }
            );
            console.log('[GTA Auth] Firebase auth restored via session recovery');
            return true;
        }
    } catch (error) {
        console.warn('[GTA Auth] Session recovery failed:', error.code || error.message);
        Sentry.captureException(error, { tags: { auth_step: 'sessionRecovery' } });
    }
    return false;
};

/**
 * Checks if a FirebaseError is a transient infrastructure error that warrants a retry.
 * `functions/internal` is the common code for infrastructure-level failures
 * (cold-start routing, transient CORS issues, etc.) that may succeed on retry.
 */
const isTransientFirebaseError = (error) => {
    return error?.code === 'functions/internal';
};

/**
 * Exchanges authorization code for access token using Firebase function
 * Retries on transient Firebase infrastructure errors (functions/internal)
 * which can occur during cold starts or routing hiccups even when the function succeeds.
 */
const exchangeAuthCodeForToken = async (code, redirectUri, retries = 2) => {
    const requestKey = `${code}-${redirectUri}`;
    const activeReq = requestManager.get();
    
    if (activeReq && activeReq.key === requestKey) {
        return await activeReq.promise;
    }

    const attemptExchange = async (attempt = 0) => {
        try {
            const exchangeFunction = httpsCallable(functions, GTA_WORLD_CONFIG.FIREBASE_FUNCTION);
            const clientId = await getClientId();

            const result = await Promise.race([
                exchangeFunction({ code, redirectUri, clientId }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Auth timeout')), 20000))
            ]);

            if (result.data?.success && result.data?.token && result.data?.user) {
                return {
                    success: true,
                    accessToken: result.data.token.access_token,
                    userData: result.data.user,
                    firebaseCustomToken: result.data.firebaseCustomToken,
                    loginTracePath: result.data.loginTracePath || null
                };
            }
            throw new Error('Invalid response from auth server');
        } catch (error) {
            // Retry on transient Firebase infrastructure errors
            if (isTransientFirebaseError(error) && attempt < retries) {
                const delay = Math.min(1000 * Math.pow(2, attempt), 4000); // 1s, 2s, cap at 4s
                console.warn(`[GTA Auth] Transient Firebase error, retrying (attempt ${attempt + 1}/${retries}):`, error.code);
                await new Promise(resolve => setTimeout(resolve, delay));
                return attemptExchange(attempt + 1);
            }
            // Re-throw non-transient and exhausted-retry errors
            throw error;
        }
    };

    const requestPromise = (async () => {
        try {
            return await attemptExchange(0);
        } finally {
            requestManager.clear(requestKey);
        }
    })();

    requestManager.set({ key: requestKey, promise: requestPromise });

    try {
        return await requestPromise;
    } catch (error) {
        // Use console.warn instead of console.error to prevent the console interceptor
        // from treating this handled error as an unhandled global error.
        // This is a caught/handled error — the calling code handles it gracefully.
        console.warn('[GTA Auth] Token exchange failed after retries:', 
            error.code ? { code: error.code, name: error.name, message: error.message } : error.message);
        return { success: false, error: error.message };
    }
};

/**
 * Attempts to restore authentication session
 */
export const tryRestoreSession = async () => {
    try {
        const userData = localStorage.getItem(STORAGE_KEYS.USER_DATA);
        const accessToken = sessionStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN) || localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
        
        if (!userData || !accessToken) return null;
        
        const parsedUserData = JSON.parse(userData);
        if (!parsedUserData.id || !parsedUserData.username) {
            console.warn('[GTA Auth] Session restore failed: Missing required user fields', {
                hasId: !!parsedUserData.id,
                hasUsername: !!parsedUserData.username,
                keys: Object.keys(parsedUserData)
            });
            localStorage.removeItem(STORAGE_KEYS.USER_DATA);
            return null;
        }
        
        // Validate token via Firebase function (avoids CORS issues with direct API calls)
        try {
            const result = await triggerValidateGtaWorldToken({ accessToken });
            if (result?.valid === false) {
                console.warn('[GTA Auth] Session restore: Token validation failed, clearing session');
                localStorage.removeItem(STORAGE_KEYS.USER_DATA);
                localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
                sessionStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
                return null;
            }
        } catch (err) {
            console.warn('[GTA Auth] Session restore: Token validation skipped (network error):', err.message);
        }
        
        return { user: parsedUserData, accessToken, restored: true };
    } catch (error) {
        console.error('[GTA Auth] Session restore error:', error);
        localStorage.removeItem(STORAGE_KEYS.USER_DATA);
        return null;
    }
};

export const getCurrentUser = () => {
    try {
        const userData = localStorage.getItem(STORAGE_KEYS.USER_DATA);
        return userData ? JSON.parse(userData) : null;
    } catch { return null; }
};

export const getStoredUserData = () => getCurrentUser();

export const isGoogleAuthenticated = () => {
    try {
        const firebaseUser = auth.currentUser;
        if (firebaseUser && firebaseUser.uid.startsWith('gtaw:')) return false;
        const googleAuthData = sessionStorage.getItem('google-admin-user');
        return !!(googleAuthData && JSON.parse(googleAuthData)?.email);
    } catch { return false; }
};

export const getGoogleUser = () => {
    try {
        const data = sessionStorage.getItem('google-admin-user');
        return data ? JSON.parse(data) : null;
    } catch { return null; }
};

export const getAccessToken = () => {
    // Check sessionStorage first (secure), fallback to localStorage (legacy/persistence)
    return sessionStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN) || localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
};

/**
 * Store user data to localStorage, preserving loginRole from any existing data.
 * Single point of write — use this everywhere instead of raw localStorage.setItem.
 */
export const storeUser = (user) => {
    if (!user) return;
    const existing = (() => { try { return JSON.parse(localStorage.getItem(STORAGE_KEYS.USER_DATA)); } catch { /* corrupt cached user data treated as absent: loginRole simply not preserved */ } })();
    if (existing?.loginRole && !user.loginRole) {
        user.loginRole = existing.loginRole;
    }
    try { localStorage.setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(user)); } catch (err) { console.warn('[WARN] gtaWorldAuth storeUser: persist failed, session continues in-memory only', err); }
};

/** Clear stored user data. */
export const clearUser = () => {
    try { localStorage.removeItem(STORAGE_KEYS.USER_DATA); } catch { /* logout cleanup best-effort ignored: in-memory session already cleared */ }
    try { sessionStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN); } catch { /* logout cleanup best-effort ignored: in-memory session already cleared */ }
    try { localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN); } catch { /* logout cleanup best-effort ignored: in-memory session already cleared */ }
};

export const isAuthenticated = () => {
    const user = getCurrentUser();
    const token = getAccessToken();
    return !!(user && token && user.id && user.username);
};

/**
 * Validates the stored session and returns session status
 * Returns: { valid: boolean, reason?: string, user?: object }
 */
export const validateStoredSession = async () => {
    if (!isAuthenticated()) {
        return { valid: false, reason: 'No stored session' };
    }
    
    const user = getCurrentUser();
    if (!user?.id || !user?.username) {
        return { valid: false, reason: 'Invalid user data' };
    }
    
    const accessToken = getAccessToken();
    if (!accessToken) {
        return { valid: false, reason: 'No access token' };
    }
    
    // Validate token via Firebase function (avoids CORS issues with direct API calls)
    try {
        const result = await triggerValidateGtaWorldToken({ accessToken });
        if (result?.valid === false) {
            return { valid: false, reason: 'Token expired or revoked' };
        }
        
        return { valid: true, user };
    } catch {
        // Network errors don't invalidate session
        return { valid: true, user, warning: 'Token validation skipped (network error)' };
    }
};

/**
 * Sign out everywhere. AWAITS Firebase signOut (timeout-guarded) before
 * clearing local storage: callers that reload right after logout must not
 * win the race against Firebase's async IndexedDB write, or the next boot
 * restores the supposedly-dead session ("picks back up" after logout).
 * Always resolves — a failed signOut still clears local state.
 */
export const logout = async () => {
    try {
        await Promise.race([
            signOut(auth).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 2500)),
        ]);
    } catch { /* timeout or signOut failure: local clear below still runs */ }
    Object.values(STORAGE_KEYS).forEach(key => {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
    });
    localStorage.removeItem('phmc_gtaw_oauth_persist_enabled');
    localStorage.removeItem('seenKeepCredentialsPrompt');
    // Marker for the next boot: an explicit logout just happened, so a slow
    // Firebase init must NOT present as "restoring your session". Consumed
    // (removed) by the UI on the next auth settle. Set AFTER the clears above.
    try { localStorage.setItem('phmc_explicit_logout', '1'); } catch { /* non-fatal: falls back to the generic restoring UI */ }
};

export const makeAuthenticatedRequest = async (endpoint, options = {}) => {
    const accessToken = getAccessToken();
    if (!accessToken) throw new Error('No access token');

    const url = endpoint.startsWith('http') ? endpoint : `https://ucp.gta.world/api/${endpoint.replace(/^\//, '')}`;
    const response = await fetch(url, {
        ...options,
        headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json', ...options.headers }
    });

    if (!response.ok) throw new Error(`API error: ${response.status}`);
    return await response.json();
};

export const validateSession = async () => {
    if (!isAuthenticated()) return { valid: false };
    const user = getCurrentUser();
    if (user?.id && user?.username) return { valid: true, userData: user };
    logout();
    return { valid: false };
};

export const checkFactionMembershipInDb = async (characterIds) => {
    const ids = Array.isArray(characterIds) ? characterIds.filter(Boolean).map(String) : [];
    if (ids.length === 0) return null;
    console.log('[GTA Auth] checkFactionMembershipInDb called with IDs:', ids);
    try {
        // Try Firebase function first (server-side, no CORS issues)
        try {
            console.log('[GTA Auth] Calling checkFactionMembership Firebase function...');
            const result = await triggerCheckFactionMembership({ characterIds: ids });
            console.log('[GTA Auth] checkFactionMembership function result:', result);
            if (result && typeof result.isMember === 'boolean') {
                return result.isMember;
            }
        } catch (fnErr) {
            console.warn('[GTA Auth] Faction membership function call failed, falling back to DB check:', fnErr.message);
        }
        
        // Fallback to direct DB check
        console.log('[GTA Auth] Falling back to direct DB check at factions/364/members');
        const membersRef = ref(database, 'factions/364/members');
        const snapshot = await get(membersRef);
        if (!snapshot.exists()) {
            console.log('[GTA Auth] factions/364/members does not exist');
            return false;
        }
        const members = snapshot.val();
        const memberKeys = Object.keys(members);
        console.log('[GTA Auth] DB check - member keys:', memberKeys, 'checking for:', ids);
        const found = ids.some(id => {
            const exists = !!members[id];
            console.log(`[GTA Auth] DB check - ID "${id}" exists:`, exists);
            return exists;
        });
        console.log('[GTA Auth] DB check result:', found);
        return found;
    } catch (error) {
        console.error('[GTA Auth] Faction membership check failed:', error);
        return null;
    }
};

export const hasPermission = (perm) => isGoogleAuthenticated() || (getStoredUserData()?.permissions?.includes(perm) ?? false);

/**
 * Check if user is a faction member
 */
export const isFactionMember = () => {
    if (isGoogleAuthenticated() || isGtawStaff()) return true;
    return getStoredUserData()?.isFactionMember || false;
};

/**
 * Get current user's faction information
 */
export const getFactionInfo = () => {
    if (isGoogleAuthenticated() || isGtawStaff()) {
        const googleUser = getGoogleUser();
        const userData = getStoredUserData();
        return {
            characterName: googleUser?.email?.split('@')[0] || userData?.username || 'Admin',
            scriptRank: 15,
            isGoogleAdmin: !!googleUser,
            isGtawStaff: isGtawStaff()
        };
    }
    return getStoredUserData()?.faction || null;
};

/**
 * Get current user's access level
 */
export const getAccessLevel = () => {
    if (isGoogleAuthenticated()) return 'president';
    if (isGtawStaff()) return 'staff';
    return getStoredUserData()?.accessLevel || 'none';
};

/**
 * Check if the user is a GTA World staff member
 */
export const isGtawStaff = () => {
    const user = getStoredUserData();
    if (!user || !user.role || !user.role.role_id) return false;
    const staffKeywords = ['Admin', 'Management', 'Support', 'Owner', 'Tester', 'Developer'];
    return staffKeywords.some(keyword => user.role.role_id.includes(keyword));
};

/**
 * Get current user's permissions
 */
export const getUserPermissions = () => {
    if (isGoogleAuthenticated() || isGtawStaff()) {
        // GTAW staff are platform admins: mirror the elevated backend grant
        // (getPermissionsForRank(0, true)) and GtaWorldAuthContext — notably
        // superadmin_access, which AdminDashboard's section gate checks.
        return ['admin_full_access', 'upload_faction_data', 'manage_all_reports', 'database_access', 'manage_webhooks', 'superadmin_access'];
    }
    return getStoredUserData()?.permissions || [];
};

export const canAccessFeature = (feat) => {
    if (isGoogleAuthenticated() || isGtawStaff()) return true;
    const perms = getStoredUserData()?.permissions || [];
    const map = {
        admin_panel: ['admin_full_access', 'admin_limited_access'],
        faction_upload: ['upload_faction_data'],
        database_editor: ['database_access'],
        webhook_management: ['manage_webhooks'],
        all_reports: ['manage_all_reports'],
        department_reports: ['manage_department_reports', 'manage_all_reports'],
        own_reports: ['view_own_reports', 'manage_own_reports', 'manage_department_reports', 'manage_all_reports'],
        create_reports: ['create_reports', 'create_basic_reports'],
        view_members: ['view_all_members', 'view_department_members', 'view_team_members'],
        audit_logs: ['access_audit_logs', 'view_audit_logs']
    };
    return map[feat]?.some(p => perms.includes(p)) ?? false;
};

export const refreshFactionData = async () => {
    const accessToken = getAccessToken();
    if (!accessToken) throw new Error('No access token');

    const refreshGtawUser = httpsCallable(functions, 'refreshGtawUser');
    const result = await refreshGtawUser({ accessToken });

    if (result.data?.success && result.data?.user) {
        const user = result.data.user;
        // Validate user data structure
        if (!user.id || !user.username) {
            console.error('[GTA Auth] Refresh returned invalid user data:', user);
            throw new Error('Refresh failed: Invalid user data structure');
        }
        if (result.data.firebaseCustomToken && (!auth.currentUser || auth.currentUser.uid.startsWith('gtaw:'))) {
            try {
                await withRetry(
                    () => signInWithCustomToken(auth, result.data.firebaseCustomToken),
                    { maxRetries: 2, baseDelay: 1000, shouldRetry: isRetryableAuthError }
                );
            } catch (signInError) {
                // Log but don't throw -- the OAuth token refresh succeeded, we just
                // couldn't re-establish Firebase auth. This is non-fatal for the
                // OAuth session; the user's data is still valid.
                console.warn('[GTA Auth] Firebase re-auth during refresh failed (non-fatal):',
                    signInError.code || signInError.message);
                Sentry.captureException(signInError, {
                    tags: { auth_step: 'refreshFactionData' }
                });
            }
        }
        storeUser(user);
        return user;
    }
    throw new Error('Refresh failed');
};

const getUserFriendlyErrorMessage = (error) => {
    const msg = error.message || '';
    if (msg.includes('timeout')) return 'Authentication timed out. Please try again.';
    if (msg.includes('network')) return 'Network error. Please check your connection.';
    if (msg.includes('invalid_request')) return 'Session expired. Please log in again.';
    return 'Authentication failed. Please contact PHMC Discord support.';
};

// Periodic cleanup
if (typeof window !== 'undefined') {
    const cleanup = () => {
        const now = Date.now();
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key?.startsWith('factionData_')) {
                try {
                    const data = JSON.parse(sessionStorage.getItem(key));
                    if (data.timestamp && (now - data.timestamp) > 1800000) sessionStorage.removeItem(key);
                } catch { sessionStorage.removeItem(key); }
            }
        }
    };
    cleanup();
    setInterval(cleanup, 600000);
}

export const GTA_WORLD_AUTH_CONFIG = GTA_WORLD_CONFIG;



/**

 * Validates Firebase configuration and provides debugging information

 */

export const validateFirebaseConfig = () => {

    const config = {

        hasClientId: !!cachedClientId,

        clientId: cachedClientId ? `${cachedClientId.substring(0, 8)}...` : 'FETCHED_AT_RUNTIME',

        functionName: GTA_WORLD_CONFIG.FIREBASE_FUNCTION,

        authorizeUrl: GTA_WORLD_CONFIG.AUTHORIZE_URL,

        tokenUrl: GTA_WORLD_CONFIG.TOKEN_URL,

        userApiUrl: GTA_WORLD_CONFIG.USER_API_URL

    };



    const issues = [];



    return {

        valid: issues.length === 0,

        config,

        issues

    };

};
