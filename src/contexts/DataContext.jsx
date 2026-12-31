import React, { createContext, useState, useEffect, useContext, useCallback, useRef, useMemo } from 'react';
import { useAuth } from './AuthContext.jsx';
import { database, auth } from '../firebase';
import { ref, get, onValue } from 'firebase/database';
import { useNotification } from './NotificationContext.jsx';
import { useInactivityReload } from '../hooks/useInactivityReload';
import useGtaWorldAuth from '../hooks/useGtaWorldAuth';
import { triggerGetMorgueRecords, triggerGetFormsData } from '../services/firebaseFunctions';
import { isStagingMode, resolveStagingPath, resolveVersionKey } from '../utils/stagingPath';
import { idbGet, idbSet } from '../utils/idbCache';
import { MORGUE_WINDOW_DAYS, resolveMorgueFetch } from '../utils/morgue';
export { MORGUE_WINDOW_DAYS };
import { shouldPurgeStaleLocalStorageKey } from '../utils/staleKeys';
import { bootLog } from '../utils/loadTiming'; // TEMP-DEBUG (2026-12-10)
import { isDevAuthBypassEnabled } from '../utils/devMode.js';

// Cache versions below this threshold are considered dead/broken and force a fresh fetch.
// Bump this after fixing cache-corruption bugs to invalidate all stale client caches.
const MINIMUM_VALID_VERSION = 134;

// Define cache segments
const CACHE_SEGMENTS = {
    FACTIONS: 'factions',
    AGENCIES: 'agencies',
    SELECT_OPTIONS: 'selectOptions',
    FORMS: 'forms',
    LSCC: 'lscc',
    VERIFIED_ADMINS: 'verified_admins',
    MORGUE_RECORDS: 'morgue-records',
};

// Define segments that should not be cached in localStorage
// morgue-records uses IndexedDB (too large for 5MB localStorage quota)
const EXCLUDED_FROM_CACHE = ['savedReports', 'morgue-records'];

// NOTE: the trailing-window size lives in utils/morgue.js
// (MORGUE_WINDOW_DAYS, re-exported above) so all call sites agree.

// ── Staging Mode ──
// Resolves forms → forms_staging via the shared stagingPath utility.
// Localhost defaults to staging; see ../utils/stagingPath.js for rules.
const resolveFormsPath = (segment) => resolveStagingPath(segment);
const FORMS_VERSION_KEY = resolveVersionKey('formsDataVersion');

// ── Localhost dev override (REMOVED 2026-10-08) ──
// The dev EMS protocols dataset (getProtocolsDev → VPS data/protocols-dev.json)
// was retired with the CCTV removal: applyLsccDevOverride deleted, LSCC loads
// prod data everywhere now.

const DataContext = createContext();

export const useData = () => {
    return useContext(DataContext);
};

// Telemetry identity label re-export removed 2026-10-08 (hourly rollup
// retired). Import it directly from src/utils/identityUtils.js if needed.

// Rank-string keywords that classify a PHMC faction member as Coroner staff.
// Used only where the coroner distinction is still needed (legacy UI grouping,
// diagnostics) — the roster itself is a single list (factionListData).
export const CORONER_KEYWORDS = ['Coroner', 'Examiner', 'Attendant'];

export const isCoronerMember = (member) => CORONER_KEYWORDS.some((kw) => (member?.rank || '').includes(kw));

export const DataProvider = ({ children }) => {
    const { user, isAuthenticated } = useGtaWorldAuth();
        const { showNotification } = useNotification();
    useInactivityReload(); // singleton timers side effect; return value was telemetry-only
        const [factionsData, setFactionsData] = useState({});
    const [agencyDataStore, setAgencyDataStore] = useState({});
    const [selectOptions, setSelectOptions] = useState({});
    const [morgueRecords, setMorgueRecords] = useState([]);
    const [morgueScope, setMorgueScope] = useState(null); // null | { type: 'full'|'window'|'archive', total?, query? }
    const morgueScopeRef = useRef(null);
    const setMorgueScopeAndRef = (scope) => {
        morgueScopeRef.current = scope;
        setMorgueScope(scope);
    };
    const [isLoadingData, setIsLoadingData] = useState(true);
  const [morgueLoading, setMorgueLoading] = useState(false);
    const [pendingRefreshInfo, setPendingRefreshInfo] = useState(null);

    const debounceTimers = useRef({});

    const updateCacheSegment = useCallback(async (segment, data) => {
        // Update memory cache
        dataCache.current[segment] = data;

        // Skip localStorage for undefined/null segments
        if (!segment) return;

        // Don't cache excluded segments in localStorage
        if (!EXCLUDED_FROM_CACHE.includes(segment)) {
            try {
                const version = getSegmentVersion(segment);
                const cacheSegment = resolveFormsPath(segment); // staging-aware cache key
                localStorage.setItem(getCacheKey(cacheSegment), JSON.stringify(data));
                localStorage.setItem(getTimestampKey(cacheSegment), Date.now().toString());
                localStorage.setItem(getVersionKey(cacheSegment), version);

                const cachedDataSize = (JSON.stringify(data)?.length || 0) / 1024;
                let logMessage = `💾 Updated cache segment: ${segment} (v${version}) (${cachedDataSize.toFixed(2)} KB)`;

                // If updating the forms segment, append the Firebase Data version
                if (segment === CACHE_SEGMENTS.FORMS) {
                    const firebaseDataVersion = localStorage.getItem(FORMS_VERSION_KEY) || 'N/A';
                    logMessage = `💾 Updated cache segment: forms (${cachedDataSize.toFixed(2)} KB) | InternalDataContext v${version} | Firebase Data: v${firebaseDataVersion}`;
                }
                console.debug(logMessage);

            } catch (error) {
                console.warn(`Failed to update cache for ${segment}:`, error);
                // If we hit quota, clear all cache segments to make space
                console.log(`Clearing all cache segments due to storage error on segment: ${segment}`);
                Object.values(CACHE_SEGMENTS).forEach(s => {
                    if (s && !EXCLUDED_FROM_CACHE.includes(s)) {
                        try {
                            localStorage.removeItem(getCacheKey(s));
                            localStorage.removeItem(getTimestampKey(s));
                            localStorage.removeItem(getVersionKey(s));
                        } catch (clearError) {
                            console.error(`Failed to clear cache for segment ${s}:`, clearError);
                        }
                    }
                });
                // Retry the write after clearing space
                try {
                    const version = getSegmentVersion(segment);
                    localStorage.setItem(getCacheKey(segment), JSON.stringify(data));
                    localStorage.setItem(getTimestampKey(segment), Date.now().toString());
                    localStorage.setItem(getVersionKey(segment), version);
                } catch {
                    console.warn(`Retry failed for ${segment}: localStorage still full.`);
                }
            }
        }
        else {
            console.log(`⏩ Skipping localStorage cache for ${segment} (excluded segment)`);
        }

        // Update relevant state based on segment
        switch (segment) {
            case CACHE_SEGMENTS.FACTIONS:
                setFactionsData(data || {});
                break;
            case CACHE_SEGMENTS.AGENCIES:
                setAgencyDataStore(data || {});
                break;
            case CACHE_SEGMENTS.SELECT_OPTIONS:
                setSelectOptions(data);
                break;
            case CACHE_SEGMENTS.FORMS:
            case 'forms_staging': {
                // Ensure formsData is always an array
                const formsAsList = Array.isArray(data) ? data : (data ? Object.keys(data).map(key => ({ ...data[key], firebaseKey: key })) : []);
                setFormsData(formsAsList);
                break;
            }
            case CACHE_SEGMENTS.LSCC: {
                setLsccData(data || {});
                break;
            }
            case CACHE_SEGMENTS.VERIFIED_ADMINS:
                setVerifiedAdmins(data || {});
                break;
            case CACHE_SEGMENTS.MORGUE_RECORDS: {
                const morgueAsList = data ? Object.keys(data).map(key => ({ ...data[key], firebaseKey: key })) : [];
                setMorgueRecords(morgueAsList);
                break;
            }
            default:
                console.warn(`Unknown cache segment: ${segment}`);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getCacheKey/getSegmentVersion/getTimestampKey/getVersionKey intentionally omitted: pure per-render key builders; adding them cascades identity churn through refreshSegments/debouncedRefresh/listeners and causes refetch loops.
    }, []);

    const updateStateWithData = (data) => {
        Object.entries(CACHE_SEGMENTS).forEach(([_key, segment]) => {
            if (data[segment]) {
                updateCacheSegment(segment, data[segment]);
            }
        });
    };



    const [formsData, setFormsData] = useState([]);
    const [lsccData, setLsccData] = useState({}); // New state for LSCC data
    const [verifiedAdmins, setVerifiedAdmins] = useState({}); // New state for verified admins
    const [hasFirebaseError, setHasFirebaseError] = useState(false);
    const [morgueRecordsError, setMorgueRecordsError] = useState(null);

    // Segmented cache for fetched data
    const dataCache = useRef({});
    const didLoadFromCache = useRef(false); // Flag to track if cache was used
    const dataInitializedRef = useRef(false); // Flag to track if initial data load is complete
    const hasLoggedInitialLoad = useRef(false); // Flag to prevent duplicate logging in StrictMode
    const [dataLoaded, setDataLoaded] = useState(false);
    const firebaseListeners = useRef({});
    const morgueRecordsLoadedRef = useRef(false);
  const morgueFetchInFlightRef = useRef(null);
  // Set when a morgue fetch was skipped for want of a Firebase user —
  // the background settle watcher replays the last request on arrival.
  const morgueAuthRetryRef = useRef(false);
  // Latest requested shape, so the settle retry replays the caller's intent
  // (window vs full) instead of defaulting to a full history pull.
  const morgueLastRequestRef = useRef(null);
  // Latest values for the morgue loader's cache calls. Held in a ref
  // so `loadMorgueRecords` can stay referentially stable.
  const morgueLoaderDepsRef = useRef({});

    // Cache configuration
    const CACHE_PREFIX = 'firebaseCache';
    const CACHE_EXPIRY = 1000 * 60 * 60 * 24 * 90; // 90 days — was 30d, 20 MB/hr was driven by version churn, not expiry; 90d cuts cold fetches 3×
    const LOCAL_STORAGE_SAFETY_VERSION = '1.0'; // Manually bump this to clear all localStorage if needed

    // Version configuration for each segment, some versions are dynamic updated in Firebase but manually bump if required
    const SEGMENT_VERSIONS = {
        [CACHE_SEGMENTS.FACTIONS]: '1.2',
        [CACHE_SEGMENTS.AGENCIES]: '1.2', // bumped 2026-10-01 — SAAA added to /agencies, invalidate stale client caches
        [CACHE_SEGMENTS.FORMS]: '1.2.3', 
        [CACHE_SEGMENTS.LSCC]: '1.0',
        [CACHE_SEGMENTS.VERIFIED_ADMINS]: '1.0',
        [CACHE_SEGMENTS.MORGUE_RECORDS]: '1.1',  // bumped 2026-07-05 — switched from Firebase to VPS API
    };

    const getSegmentVersion = (segment) => {
        if (segment === CACHE_SEGMENTS.FORMS) return localStorage.getItem(FORMS_VERSION_KEY) || '0';
        if (segment === CACHE_SEGMENTS.FACTIONS) return localStorage.getItem('factionsDataVersion') || '0';
        if (segment === CACHE_SEGMENTS.SELECT_OPTIONS) return localStorage.getItem('selectOptionsDataVersion') || '0';
        if (segment === CACHE_SEGMENTS.LSCC) return localStorage.getItem('lsccDataVersion') || '0';
        if (segment === CACHE_SEGMENTS.MORGUE_RECORDS) return localStorage.getItem('morgueDataVersion') || '0';
        return SEGMENT_VERSIONS[segment] || '1.0';
    };

    const getCacheKey = (segment) => `${CACHE_PREFIX}_${segment}_v${getSegmentVersion(segment)}`;
    const getTimestampKey = (segment) => `${CACHE_PREFIX}_${segment}_v${getSegmentVersion(segment)}_timestamp`;
    const getVersionKey = (segment) => `${CACHE_PREFIX}_${segment}_v${getSegmentVersion(segment)}_version`;
    
    // Helper to check if a cache segment is valid
    const isCacheValid = (segment) => {
        const timestamp = localStorage.getItem(getTimestampKey(segment));
        const cachedVersion = localStorage.getItem(getVersionKey(segment));
        const currentVersion = getSegmentVersion(segment);

        // Only enforce the version graveyard for forms — other segments use different versioning (v1.0, v1.1, etc.)
        const isGraveyard = segment === CACHE_SEGMENTS.FORMS && (() => {
            const cachedNum = parseInt(cachedVersion, 10);
            return !isNaN(cachedNum) && cachedNum > 0 && cachedNum < MINIMUM_VALID_VERSION;
        })();

        const isVersionValid = !isGraveyard && cachedVersion === currentVersion;
        const isTimeValid = timestamp && (Date.now() - parseInt(timestamp)) < CACHE_EXPIRY;

        if (isGraveyard) {
            console.log(`💀 Cache for ${segment} (v${cachedVersion}) is below minimum version ${MINIMUM_VALID_VERSION}. Treating as dead.`);
        } else if (!isVersionValid && cachedVersion) {
            console.log(`🔄 Cache version mismatch for ${segment}: Stored ${cachedVersion} vs Required ${currentVersion}. Replacing.`);
        } else if (!isTimeValid && timestamp) {
            console.log(`⏰ Cache for ${segment} has expired. Replacing.`);
        }

        return isVersionValid && isTimeValid;
    };

    const refreshSegments = useCallback(async (segments = [], opts = {}) => {
        const { forceRtdb = false } = opts;
        const segmentsToRefresh = segments.length > 0 ? segments : Object.values(CACHE_SEGMENTS);
        console.log(`[refreshSegments] Refreshing: ${segmentsToRefresh.join(', ')}${forceRtdb ? ' (force RTDB)' : ''}`);
        
        for (const segment of segmentsToRefresh) {
            if (!Object.values(CACHE_SEGMENTS).includes(segment)) {
                console.warn(`Invalid segment: ${segment}`);
                continue;
            }

            const segmentRef = ref(database, resolveFormsPath(segment));
            try {
                // For forms, compare cached vs server data to detect staleness
                let cachedOptionsKey = null;
                if (segment === CACHE_SEGMENTS.FORMS) {
                    const cached = localStorage.getItem(getCacheKey(segment));
                    if (cached) {
                        try {
                            const parsed = JSON.parse(cached);
                            const coroner = parsed?.['coroner-report'];
                            const mannerField = coroner?.fields?.find(f => f.name === 'mannerOfDeath');
                            cachedOptionsKey = mannerField?.optionsKey;
                            console.log(`[refreshSegments] CACHED Coroner Report mannerOfDeath optionsKey: "${cachedOptionsKey}"`);
                        } catch { /* ignore parse errors */ }
                    } else {
                        console.log(`[refreshSegments] No cached FORMS data in localStorage`);
                    }
                }

                console.log(`[refreshSegments] Fetching ${segment} from Firebase...`);
                const t0 = performance.now();

                let data = null;
                if (segment === CACHE_SEGMENTS.FORMS) {
                    // Forms: fetch the VPS cache blob FIRST (via the getFormsData
                    // proxy) — mirrors the protocols-dev pipeline to cut RTDB egress.
                    // The VPS blob is the raw forms/forms_staging node value (same
                    // shape as snapshot.val()). Fall back to RTDB on failure or an
                    // empty blob so the forms never blank out.
                    // forceRtdb (version-mismatch path): the VPS blob lags a
                    // version bump by ~5s (bot formsCacheSync debounce), so a
                    // blob read here would serve stale flags. Read RTDB directly.
                    let servedFromVps = false;
                    if (!forceRtdb) {
                    try {
                        const vpsBlob = await triggerGetFormsData({ staging: isStagingMode() });
                        const elapsed = (performance.now() - t0).toFixed(1);
                        if (vpsBlob && typeof vpsBlob === 'object' && Object.keys(vpsBlob).length > 0) {
                            data = vpsBlob;
                            servedFromVps = true;
                            console.log(`[OK] [refreshSegments] forms served from VPS cache (${Object.keys(data).length} keys, ${elapsed}ms)`);
                        } else {
                            console.warn(`[WARN] [refreshSegments] forms VPS cache blob was empty (${elapsed}ms) — falling back to RTDB`);
                        }
                    } catch (err) {
                        console.warn(`[WARN] [refreshSegments] forms VPS cache fetch failed (${err?.message || err}) — falling back to RTDB`);
                    }
                    }
                    if (!servedFromVps) {
                        const snapshot = await get(segmentRef);
                        if (snapshot.exists()) {
                            data = snapshot.val();
                            console.log(`[WARN] [refreshSegments] forms fallback to RTDB (${Object.keys(data).length} keys)`);
                        }
                    }
                } else {
                    const snapshot = await get(segmentRef);
                    const elapsed = (performance.now() - t0).toFixed(1);
                    console.log(`[refreshSegments] ${segment} snapshot exists: ${snapshot.exists()}, key count: ${snapshot.exists() ? Object.keys(snapshot.val()).length : 0} (${elapsed}ms)`);
                    if (snapshot.exists()) {
                        data = snapshot.val();
                    }
                }

                if (data) {
                    if (segment === CACHE_SEGMENTS.FORMS) {
                        data = Object.keys(data).map(key => ({ ...data[key], firebaseKey: key }));
                        const coroner = data.find(f => f.firebaseKey === 'coroner-report');
                        if (coroner) {
                            const mannerField = coroner.fields?.find(f => f.name === 'mannerOfDeath');
                            const serverOptionsKey = mannerField?.optionsKey;
                            console.log(`[refreshSegments] SERVER Coroner Report mannerOfDeath optionsKey: "${serverOptionsKey}"`);
                            if (cachedOptionsKey !== null && cachedOptionsKey !== serverOptionsKey) {
                                console.log(`[refreshSegments] ✅ SERVER DATA IS DIFFERENT FROM CACHE — refresh will update.`);
                            } else if (cachedOptionsKey !== null && cachedOptionsKey === serverOptionsKey) {
                                console.log(`[refreshSegments] ⚠️ SERVER DATA MATCHES CACHE — get() may have returned cached data.`);
                            }
                        }
                    }
                    await updateCacheSegment(segment, data);
                }
            } catch (error) {
                console.error(`Failed to refresh segment ${segment}:`, error);
                showNotification(`Failed to refresh ${segment} data`, 'error');
            }
        }
        console.log(`[refreshSegments] Done`);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getCacheKey intentionally omitted: per-render key builder; adding it invalidates refreshSegments every render and loops the version-listener refresh chain.
    }, [updateCacheSegment, showNotification]);

    const DEBOUNCE_DELAY_MS = 15 * 60 * 1000; // was 5m — 20 MB/hr was 5 version bumps → herd; 15m coalesces

    const debouncedRefresh = useCallback(async (segments) => {
        const key = segments.sort().join(',');
        const expiresAt = Date.now() + DEBOUNCE_DELAY_MS;

        if (debounceTimers.current[key]) clearTimeout(debounceTimers.current[key]);

        debounceTimers.current[key] = setTimeout(async () => {
            delete debounceTimers.current[key];
            setPendingRefreshInfo((prev) => prev?.segment === key ? null : prev);
            await refreshSegments(segments);
        }, DEBOUNCE_DELAY_MS);

        setPendingRefreshInfo({ segment: key, expiresAt });
    }, [refreshSegments, DEBOUNCE_DELAY_MS]);

    const updateNow = useCallback(async () => {
        const info = pendingRefreshInfo;
        if (!info) return;
        const segments = info.segment.split(',');
        if (debounceTimers.current[info.segment]) {
            clearTimeout(debounceTimers.current[info.segment]);
            delete debounceTimers.current[info.segment];
        }
        setPendingRefreshInfo(null);
        await refreshSegments(segments);
    }, [pendingRefreshInfo, refreshSegments]);

    // Keep the loader's dynamic deps current without making the callback unstable.
    morgueLoaderDepsRef.current = { updateCacheSegment };

    // Lazy-load morgue records on demand (not fetched during initial app load)
    // `loadMorgueRecords({ force: true })` is the explicit "reload from the API"
    // path (the panel's refresh control): it drops the in-memory/IndexedDB
    // short-circuit so the user actually gets fresh rows instead of the cache.
    const loadMorgueRecords = useCallback(async (options = {}) => {
        // Request shapes (see utils/morgue.js resolveMorgueFetch):
        //   no q/limit/days → FULL fetch (matchers, admin, explicit refresh).
        //     IDB fast path applies; version stamped; scope = full.
        //   { limit } (no q) → trailing window (default browser view).
        //   { q } → archive search across full history (optionally capped).
        // Windowed/archive fetches never touch the versioned IDB cache.
        // See utils/morgue.js resolveMorgueFetch for the request-shape contract.
        const { force, q, limit, days, isFull, key: dedupKey } = resolveMorgueFetch(options);
        // Remember the caller's intent for the settle retry below.
        morgueLastRequestRef.current = options;
        // Read the latest deps at call time (see ref note above).
        const { updateCacheSegment } = morgueLoaderDepsRef.current;
        // In-flight dedup per identical request (auth init + sidebar + autopsy
        // modal share one fetch); different shapes fetch in parallel rather
        // than one caller inheriting another caller's window.
        const inFlight = morgueFetchInFlightRef.current;
        if (inFlight && inFlight.key === dedupKey) return inFlight.promise;
        setMorgueLoading(true);
        const runFetch = (async () => {
        setMorgueRecordsError(null); // Clear any previous error
        if (force) morgueRecordsLoadedRef.current = false;

        // Auth-gated callable with no Firebase user: the 401 is certain.
        // Skip the network call (warn, not error — a failed restore is
        // routine, not a crash, and must not page Discord) and flag a
        // replay when Firebase lands (see watchForFirebaseSettle).
        // Localhost keeps the dev-proxy path, which needs no Firebase user.
        if (!auth.currentUser && !import.meta.env.DEV) {
            console.warn('[DataContext] Morgue fetch deferred — no Firebase user yet; will retry on auth settle.');
            morgueAuthRetryRef.current = true;
            setMorgueRecordsError('auth_pending');
            return null;
        }

        // Already loaded — return cached data (full-scope only: a windowed
        // working set must not satisfy a later full request).
        if (isFull && !force && morgueScopeRef.current?.type === 'full' && morgueRecordsLoadedRef.current && dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS]) {
            return dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS];
        }

        const segment = CACHE_SEGMENTS.MORGUE_RECORDS;

        // Try loading from IndexedDB cache first (supports large data, unlike localStorage) — full fetches only.
        if (isFull && !morgueRecordsLoadedRef.current && !force) {
            try {
                const idbData = await idbGet('morgue-records');
                if (idbData && idbData.data && idbData.version) {
                    const localVersion = localStorage.getItem('morgueDataVersion');
                    if (String(idbData.version) === String(localVersion)) {
                        dataCache.current[segment] = idbData.data;
                        const morgueAsList = Object.keys(idbData.data).map(key => ({ ...idbData.data[key], firebaseKey: key }));
                        setMorgueRecords(morgueAsList);
                        setMorgueScopeAndRef({ type: 'full', total: morgueAsList.length });
                        morgueRecordsLoadedRef.current = true;
                        const cacheSizeKB = (JSON.stringify(idbData.data).length / 1024).toFixed(2);
                        console.debug(`[DataContext] Loaded morgue records from IndexedDB (${cacheSizeKB} KB) — cached at v${idbData.version}`);
                        return idbData.data;
                    }
                }
            } catch (err) {
                console.warn('[DataContext] IndexedDB cache read failed, fetching fresh:', err.message);
            }
        }

        // Fetch from VPS API via Firebase Function (replaces direct Firebase RTDB read)
        try {
            // Localhost dev without a signed-in Firebase user: the callable is
            // auth-gated (and CORS-listed to known origins), so this session
            // could never load morgue records. The dev server proxies
            // /dev-morgue to the VPS morgue-api with the read key injected
            // server-side (vite.config.js). `import.meta.env.DEV` is false in
            // every production build, so the branch and key cannot ship.
            const useDevMorgueProxy = import.meta.env.DEV && !auth.currentUser;
            let result;
            if (useDevMorgueProxy) {
                const res = await fetch('/dev-morgue');
                const contentType = res.headers.get('content-type') || '';
                if (!res.ok || !contentType.includes('application/json')) {
                    throw new Error(`dev morgue proxy unavailable (HTTP ${res.status}) — see vite.config.js`);
                }
                result = await res.json();
            } else {
                const params = {};
                if (q) params.q = q;
                if (limit) params.limit = limit;
                if (days) params.days = days;
                result = await triggerGetMorgueRecords(params);
            }

            // Convert the records array back to the Firebase-style object for the cache layer
            const data = {};
            if (result?.records && Array.isArray(result.records)) {
                result.records.forEach(r => {
                    data[r.caseId] = r;
                });
            }

            const total = (typeof result?.total === 'number' && result.total >= 0) ? result.total : Object.keys(data).length;

            if (Object.keys(data).length > 0) {
                // Full fetches own the versioned IDB cache; windowed/archive
                // fetches are transient views and must not stamp the version.
                if (isFull) {
                    const version = result.morgueDataVersion;
                    if (version) {
                        localStorage.setItem('morgueDataVersion', String(version));
                    }

                    // Save to IndexedDB for persistent cache (much larger quota than localStorage)
                    try {
                        await idbSet('morgue-records', { data, version, cachedAt: Date.now() });
                    } catch (idbErr) {
                        console.warn('[DataContext] Failed to save morgue cache to IndexedDB:', idbErr.message);
                    }
                    setMorgueScopeAndRef({ type: 'full', total });
                } else if (q) {
                    setMorgueScopeAndRef({ type: 'archive', q, total, limit: limit || null });
                } else {
                    setMorgueScopeAndRef({ type: 'window', days: days || null, limit: limit || null, total });
                }

                await updateCacheSegment(CACHE_SEGMENTS.MORGUE_RECORDS, data);
                morgueRecordsLoadedRef.current = true;
                const morgueAsList = Object.keys(data).map(key => ({ ...data[key], firebaseKey: key }));
                setMorgueRecords(morgueAsList);
                // NOTE: no JSON.stringify size probe here — stringifying the
                // whole multi-MB set just for a log line is a main-thread hit.
                console.debug(`[DataContext] Fetched morgue records via Cloud Function (${Object.keys(data).length} of ${total} records, scope=${morgueScopeRef.current?.type})`);

                return data;
            } else {
                console.warn('[DataContext] Morgue records API returned empty.');
                if (q) {
                    // Archive search with no matches: show the empty result,
                    // not the stale working set.
                    setMorgueScopeAndRef({ type: 'archive', q, total: 0, limit: limit || null });
                    dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS] = {};
                    setMorgueRecords([]);
                }
                morgueRecordsLoadedRef.current = true;
                return null;
            }
        } catch (error) {
            // Detect Firebase auth failures so the UI can show a meaningful error.
            // Warn, not error: an auth rejection is a session-lifecycle event
            // (restore in flight, expired token), not an app crash — and
            // console.error would page Discord via the interceptor (2026-12-15
            // GEH spam from routine load-before-settle 401s).
            const isAuthFailure = error.code === 'permission-denied' ||
                error.message?.includes('unauthenticated') ||
                error.message?.includes('UNAUTHENTICATED') ||
                error.message?.includes('auth/');
            if (isAuthFailure) {
                console.warn('[DataContext] Morgue fetch rejected (auth) — will retry on next sign-in:', error?.code || error?.message);
            } else {
                console.error('[DataContext] Failed to fetch morgue records via Cloud Function:', error);
            }
            if (isAuthFailure) {
                morgueAuthRetryRef.current = true;
                setMorgueRecordsError('auth_failed');
            } else {
                setMorgueRecordsError('fetch_failed');
            }

            return null;
        }
        })();
        morgueFetchInFlightRef.current = { key: dedupKey, promise: runFetch };
        const releaseInFlight = () => {
            if (morgueFetchInFlightRef.current?.promise === runFetch) morgueFetchInFlightRef.current = null;
            setMorgueLoading(false);
        };
        runFetch.then(releaseInFlight, releaseInFlight);
        return runFetch;
    }, []);

    /**
     * Ensure the working set is the FULL history (for Load-case matching,
     * which scores every record). No-op when the full set is already loaded.
     */
    const ensureFullMorgueRecords = useCallback(async () => {
        if (morgueScopeRef.current?.type === 'full' && dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS]) {
            return dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS];
        }
        return loadMorgueRecords();
    }, [loadMorgueRecords]);

    // Remove a single morgue record from in-memory cache + state (no re-fetch)
    const removeMorgueRecord = useCallback((caseId) => {
        const data = dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS];
        if (data && data[caseId]) {
            delete data[caseId];
            dataCache.current[CACHE_SEGMENTS.MORGUE_RECORDS] = data;
            const morgueAsList = Object.keys(data).map(key => ({ ...data[key], firebaseKey: key }));
            setMorgueRecords(morgueAsList);
        }
    }, []);

    // Setup Firebase listeners — SINGLE appMetadata onValue (was 5×). P2 drastic: 5 WebSockets → 1
    const setupFirebaseListeners = useCallback(() => {
        Object.values(firebaseListeners.current).forEach(unsubscribe => unsubscribe());
        firebaseListeners.current = {};

        (async () => {
            const metaRef = ref(database, 'appMetadata');
            const formsKey = FORMS_VERSION_KEY.split('/').pop(); // handles staging
            const keys = [formsKey, 'factionsDataVersion', 'selectOptionsDataVersion', 'lsccDataVersion', 'morgueDataVersion'];
            const oldLocals = {
                [formsKey]: localStorage.getItem(FORMS_VERSION_KEY),
                factionsDataVersion: localStorage.getItem('factionsDataVersion'),
                selectOptionsDataVersion: localStorage.getItem('selectOptionsDataVersion'),
                lsccDataVersion: localStorage.getItem('lsccDataVersion'),
                morgueDataVersion: localStorage.getItem('morgueDataVersion'),
            };
            let initialMeta = {};
            try {
                const snap = await get(metaRef);
                if (snap.exists()) {
                    initialMeta = snap.val() || {};
                    // Sync local version trackers from server (first get)
                    for (const k of keys) {
                        if (initialMeta[k] !== undefined) {
                            const storageKey = k === formsKey ? FORMS_VERSION_KEY : k;
                            localStorage.setItem(storageKey, String(initialMeta[k]));
                        } else if (k === formsKey) {
                            // no server key — clear
                            // keep old if missing
                        }
                    }
                    console.debug(`[DataContext] Initial appMetadata versions:`, initialMeta);
                }
            } catch (e) {
                console.error('[DataContext] Failed to get initial appMetadata:', e);
            }

            // Offline version changed — refresh those segments immediately (before onValue)
            const offlineToRefresh = [];
            for (const k of keys) {
                const oldV = oldLocals[k];
                const newV = initialMeta[k] !== undefined ? String(initialMeta[k]) : null;
                if (oldV !== null && newV !== null && oldV !== newV) {
                    console.log(`🔄 ${k} version changed offline (v${oldV} → v${newV}). Refreshing.`);
                    const segMap = { [formsKey]: CACHE_SEGMENTS.FORMS, factionsDataVersion: CACHE_SEGMENTS.FACTIONS, selectOptionsDataVersion: CACHE_SEGMENTS.SELECT_OPTIONS, lsccDataVersion: CACHE_SEGMENTS.LSCC };
                    const seg = segMap[k];
                    if (seg) {
                        localStorage.removeItem(getCacheKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getTimestampKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getVersionKey(resolveFormsPath(seg)));
                        offlineToRefresh.push(seg);
                    } else if (k === 'morgueDataVersion') {
                        morgueRecordsLoadedRef.current = false;
                    }
                }
            }
            if (offlineToRefresh.length) refreshSegments(offlineToRefresh);

            // Single onValue for all versions
            let firstFire = true;
            firebaseListeners.current.meta = onValue(metaRef, async (snapshot) => {
                if (!dataInitializedRef.current) return;
                const val = snapshot.val() || {};
                const toRefreshImmediate = [];
                const toRefreshDebounced = [];
                // Forms bypass the debounce: a toggle (e.g. /manage-forms disable)
                // must hide/show within seconds, not after DEBOUNCE_DELAY_MS.
                // forceRtdb skips the ~5s-lagging VPS blob (see refreshSegments).
                const toRefreshFormsNow = [];
                const handleVersion = (key, seg, versionKey) => {
                    const serverVersion = val[key] !== undefined ? String(val[key]) : null;
                    const localVersion = localStorage.getItem(versionKey);
                    if (serverVersion !== null && localVersion !== serverVersion) {
                        console.log(`🔄 ${key} mismatch (v${localVersion} → v${serverVersion}).${firstFire ? ' immediate' : ' debounced'}`);
                        localStorage.removeItem(getCacheKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getTimestampKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getVersionKey(resolveFormsPath(seg)));
                        localStorage.setItem(versionKey, serverVersion);
                        if (seg === CACHE_SEGMENTS.FORMS) toRefreshFormsNow.push(seg);
                        else (firstFire ? toRefreshImmediate : toRefreshDebounced).push(seg);
                    } else if (serverVersion === null && localVersion !== null) {
                        console.log(`🗑️ ${key} deleted`);
                        localStorage.removeItem(getCacheKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getTimestampKey(resolveFormsPath(seg)));
                        localStorage.removeItem(getVersionKey(resolveFormsPath(seg)));
                        localStorage.removeItem(versionKey);
                        toRefreshDebounced.push(seg);
                    }
                };
                handleVersion(formsKey, CACHE_SEGMENTS.FORMS, FORMS_VERSION_KEY);
                handleVersion('factionsDataVersion', CACHE_SEGMENTS.FACTIONS, 'factionsDataVersion');
                handleVersion('selectOptionsDataVersion', CACHE_SEGMENTS.SELECT_OPTIONS, 'selectOptionsDataVersion');
                handleVersion('lsccDataVersion', CACHE_SEGMENTS.LSCC, 'lsccDataVersion');
                // Morgue: just invalidate, no segment fetch
                const mServer = val['morgueDataVersion'] !== undefined ? String(val['morgueDataVersion']) : null;
                const mLocal = localStorage.getItem('morgueDataVersion');
                if (mServer && mLocal !== mServer) {
                    console.log(`[MORGUE] Version changed: ${mLocal} → ${mServer}. Cache invalidated.`);
                    localStorage.setItem('morgueDataVersion', mServer);
                    morgueRecordsLoadedRef.current = false;
                }

                if (toRefreshFormsNow.length) await refreshSegments(toRefreshFormsNow, { forceRtdb: true });
                if (toRefreshImmediate.length) await refreshSegments(toRefreshImmediate);
                else if (toRefreshDebounced.length) await debouncedRefresh(toRefreshDebounced);
                firstFire = false;
            });
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getCacheKey/getTimestampKey/getVersionKey intentionally omitted: per-render key builders over the same render's version trackers; adding them re-subscribes the appMetadata listener every render.
    }, [updateCacheSegment, showNotification, refreshSegments, debouncedRefresh, isAuthenticated, user]);



    const loadData = useCallback(async (forceRefresh = false) => {
        setHasFirebaseError(false);

        // Skip data loading for non-authenticated users in production — Firebase rules require auth
        // Localhost bypasses this so devs can test with cached Firebase auth state
        if (!isAuthenticated && window.location.hostname !== 'localhost') {
            console.log('[DataContext] User not authenticated. Skipping data load.');
            setDataLoaded(true);
            setIsLoadingData(false);
            return;
        }

        if (dataLoaded && !forceRefresh) {
            console.log('[DataContext] Data already loaded, skipping redundant load.');
            return;
        }
    
        const segmentsToFetch = [];
        const cachedSegments = {};
    
        if (forceRefresh) {
            segmentsToFetch.push(...Object.values(CACHE_SEGMENTS).filter(s => s !== CACHE_SEGMENTS.MORGUE_RECORDS));
            didLoadFromCache.current = false;
        } else {
            Object.values(CACHE_SEGMENTS).forEach(segment => {
                if (EXCLUDED_FROM_CACHE.includes(segment)) return;
                if (segment === CACHE_SEGMENTS.MORGUE_RECORDS) return; // Lazy-loaded on demand

                const cacheSegment = resolveFormsPath(segment); // staging-aware cache isolation
                const cacheKey = getCacheKey(cacheSegment);
                const cachedData = localStorage.getItem(cacheKey);

                if (cachedData && isCacheValid(cacheSegment)) {
                    try {
                        cachedSegments[segment] = JSON.parse(cachedData);
                    } catch (error) {
                        console.error(`Error parsing cached data for ${segment}, refetching.`, error);
                        segmentsToFetch.push(segment);
                    }
                } else {
                    segmentsToFetch.push(segment);
                }
            });
    
            if (Object.keys(cachedSegments).length > 0) {
                console.debug('📦 Using partially or fully cached data from localStorage for segments:', Object.keys(cachedSegments));
                updateStateWithData(cachedSegments);
                dataCache.current = { ...dataCache.current, ...cachedSegments };
                didLoadFromCache.current = true;
            } else {
                didLoadFromCache.current = false;
            }
        }
    
        if (segmentsToFetch.length === 0) {
            if (!hasLoggedInitialLoad.current) {
                const loadingMode = {};
                Object.values(CACHE_SEGMENTS).forEach(s => {
                    if (s === CACHE_SEGMENTS.MORGUE_RECORDS) {
                        loadingMode[s] = 'not_loaded'; // lazy-loaded on demand
                    } else if (cachedSegments[s]) {
                        loadingMode[s] = 'cache';
                    } else {
                        loadingMode[s] = 'not_loaded';
                    }
                });
                hasLoggedInitialLoad.current = true;
            }
            setDataLoaded(true);
            setIsLoadingData(false);
            setIsLoadingData(false);
            return;
        }
    
        if (isDevAuthBypassEnabled() && !auth.currentUser) {
            // Dev-only bypass: no Firebase user, so RTDB reads would be denied.
            // Pull the missing segments from the Vite dev middleware
            // (/dev-rtdb/<node>, localhost only, read-only whitelist) — this
            // also honours staging mode (resolveFormsPath → forms_staging).
            console.warn('[DataContext] Dev auth bypass — fetching missing segments via /dev-rtdb dev proxy');
            if (segmentsToFetch.length > 0) {
                try {
                    const results = await Promise.allSettled(segmentsToFetch.map(async (segment) => {
                        const res = await fetch(`/dev-rtdb/${resolveFormsPath(segment)}`);
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        return { segment, data: await res.json() };
                    }));
                    const fetchedData = {};
                    for (const result of results) {
                        if (result.status === 'fulfilled' && result.value.data != null) {
                            fetchedData[result.value.segment] = result.value.data;
                        } else if (result.status === 'rejected') {
                            console.warn('[DataContext] Dev bypass segment fetch failed:', result.reason?.message || result.reason);
                        }
                    }
                    if (Object.keys(fetchedData).length > 0) {
                        updateStateWithData(fetchedData);
                        dataCache.current = { ...dataCache.current, ...fetchedData };
                    }
                } catch (err) {
                    console.warn('[DataContext] Dev bypass fetch failed:', err?.message || err);
                }
            }
            setDataLoaded(true);
            setIsLoadingData(false);
            return;
        }

        // The app-wide boot loading toast (src/index.jsx Root, driven by
        // isLoadingData) covers this fetch — keep the detailed segment list in
        // the console only so the user sees one clear "Data Loading" alert.
        console.debug(`[DataContext] Fetching ${segmentsToFetch.join(', ')} from server...`);
        try {
            const promises = segmentsToFetch.map(segment => get(ref(database, resolveFormsPath(segment))).then(snapshot => ({ segment, snapshot })));
            const results = await Promise.allSettled(promises);
    
            const fetchedData = {};
    
            results.forEach((result, idx) => {
                const segment = segmentsToFetch[idx];
                if (result.status === 'rejected') {
                    console.warn(`Segment "${segment}" failed to fetch (likely permission):`, result.reason?.message || result.reason);
                    return;
                }
                const { snapshot } = result.value;
                if (snapshot.exists()) {
                    let data = snapshot.val();
                    if (segment === CACHE_SEGMENTS.FORMS) {
                        data = Object.keys(data).map(key => ({ ...data[key], firebaseKey: key }));
                    }
                    fetchedData[segment] = data;
                } else {
                    console.warn(`Segment "${segment}" does not exist in Firebase.`);
                }
            });
    
            if (Object.keys(fetchedData).length > 0) {
                hasLoggedInitialLoad.current = true;
    
                Object.entries(fetchedData).forEach(([segment, data]) => {
                    updateCacheSegment(segment, data);
                });
    
                updateStateWithData(fetchedData);
                showNotification("Data updated!", 'check-circle', 2000);
            }
    
            setDataLoaded(true);
    
        } catch (error) {
            showNotification("An error occurred while fetching data.", 'error');
            console.error("Error fetching data from Realtime Database:", error);
            if (!hasLoggedInitialLoad.current) {
                hasLoggedInitialLoad.current = true;
            }
            setHasFirebaseError(true);
        } finally {
            setIsLoadingData(false);
            setIsLoadingData(false);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dataLoaded/getCacheKey/isCacheValid/updateStateWithData intentionally omitted: per-render helpers plus load-guard state; adding them invalidates loadData every render so the mount-guarded init effect tears down live Firebase listeners without re-attaching.
    }, [
        showNotification, updateCacheSegment, // Added updateCacheSegment
        setFactionsData, setAgencyDataStore, setSelectOptions,
        setIsLoadingData, setFormsData,
        isAuthenticated, user
    ]);

    // One-shot background Firebase settle watcher (2026-12-12): the boot
    // load below is cache-first and never blocks on Firebase, so when the
    // Firebase session lands late (slow persistence/network) this does the
    // server refresh + listener attach the boot path skipped. Defined AFTER
    // loadData — its dep array reads loadData at render time, and anything
    // earlier throws TDZ (2026-12-12 localhost crash). Runs at most once per
    // mount; a 30s backstop unsubscribes (version listeners keep eventual
    // consistency after that).
    const firebaseBgRefreshRef = useRef(false);
    const watchForFirebaseSettle = useCallback(() => {
        if (firebaseBgRefreshRef.current) return;
        firebaseBgRefreshRef.current = true;
        bootLog('datacontext', 'background Firebase settle watch started');
        let done = false;
        let unsub = () => {};
        const finish = () => {
            if (done) return;
            done = true;
            try { unsub(); } catch { /* ignore */ }
        };
        const backstop = setTimeout(() => {
            finish();
            bootLog('datacontext', 'background Firebase settle watch timed out (30s)');
        }, 30000);
        try {
            unsub = auth.onAuthStateChanged((fbUser) => {
                if (!fbUser) return;
                clearTimeout(backstop);
                finish();
                bootLog('datacontext', 'Firebase arrived late — server refresh + listeners');
                dataInitializedRef.current = false;
                setDataLoaded(false);
                setIsLoadingData(true);
                loadData(true).then(() => {
                    setupFirebaseListeners();
                    // Replay a morgue fetch that was deferred for want of a
                    // Firebase user (2026-12-15: the load-before-settle race
                    // 401'd and left morgueRecordsError set with no retry).
                    if (morgueAuthRetryRef.current) {
                        morgueAuthRetryRef.current = false;
                        setMorgueRecordsError(null);
                        loadMorgueRecords(morgueLastRequestRef.current || { days: MORGUE_WINDOW_DAYS });
                    }
                });
            });
        } catch {
            clearTimeout(backstop);
            finish();
        }
    }, [loadData, setupFirebaseListeners, loadMorgueRecords]);


    const cleanupCache = useCallback(() => {
        // Remove old static versioned cache keys only (v1.x, v1.x, etc.)
        // Note: We do NOT remove the version trackers (formsDataVersion, etc.)
        // because they are needed by loadData to find the correct cache key.
        // Removing them causes the next page load to fall back to version "0",
        // which doesn't match any cache, causing a wasted full re-fetch.
        localStorage.removeItem('formVersions');

        // Explicitly remove old forms cache versions
        const oldFormsCacheKeys = [
            'firebaseCache_forms_v1.0',
            'firebaseCache_forms_v1.0_timestamp',
            'firebaseCache_forms_v1.0_version',
            'firebaseCache_forms_v1.1',
            'firebaseCache_forms_v1.1_timestamp',
            'firebaseCache_forms_v1.1_version',
            'firebaseCache_forms_v1.2',
            'firebaseCache_forms_v1.2_timestamp',
            'firebaseCache_forms_v1.2_version',
            'firebaseCache_forms_v1.2.1', // Assuming there might have been a minor version before 1.2.2
            'firebaseCache_forms_v1.2.1_timestamp',
            'firebaseCache_forms_v1.2.1_version',
            'firebaseCache_forms_v1.2.2',
            'firebaseCache_forms_v1.2.2_timestamp',
            'firebaseCache_forms_v1.2.2_version',
            
        ];
        oldFormsCacheKeys.forEach(key => {
            if (localStorage.getItem(key) !== null) {
                console.log(`🧹 Explicitly cleaning up old forms cache key: ${key}`);
                localStorage.removeItem(key);
            }
        });

        // Explicitly remove old factions cache versions
        const oldFactionsCacheKeys = [
            'firebaseCache_factions_v1.0',
            'firebaseCache_factions_v1.0_timestamp',
            'firebaseCache_factions_v1.0_version',
            'firebaseCache_factions_v1.1',
            'firebaseCache_factions_v1.1_timestamp',
            'firebaseCache_factions_v1.1_version',
        ];
        oldFactionsCacheKeys.forEach(key => {
            if (localStorage.getItem(key) !== null) {
                console.log(`🧹 Explicitly cleaning up old factions cache key: ${key}`);
                localStorage.removeItem(key);
            }
        });

        // Explicitly remove old selectOptions cache versions
        const oldSelectOptionsCacheKeys = [
            'firebaseCache_selectOptions_v1.2.3',
            'firebaseCache_selectOptions_v1.2.3_timestamp',
            'firebaseCache_selectOptions_v1.2.3_version',
        ];
        oldSelectOptionsCacheKeys.forEach(key => {
            if (localStorage.getItem(key) !== null) {
                console.log(`🧹 Explicitly cleaning up old selectOptions cache key: ${key}`);
                localStorage.removeItem(key);
            }
        });

        // Explicitly remove old morgue cache versions (legacy v1.0 — now uses dynamic version from morgueDataVersion)
        const oldMorgueCacheKeys = [
            'firebaseCache_morgue-records_v1.0',
            'firebaseCache_morgue-records_v1.0_timestamp',
            'firebaseCache_morgue-records_v1.0_version',
        ];
        oldMorgueCacheKeys.forEach(key => {
            if (localStorage.getItem(key) !== null) {
                console.log(`🧹 Explicitly cleaning up old morgue cache key: ${key}`);
                localStorage.removeItem(key);
            }
        });

        const prefix = CACHE_PREFIX + '_';
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(prefix)) {
                // Check if this key belongs to any current segment
                const isCurrentKey = Object.values(CACHE_SEGMENTS).some(segment => 
                    key === getCacheKey(segment) ||
                    key === getTimestampKey(segment) ||
                    key === getVersionKey(segment)
                );
                
                if (!isCurrentKey) {
                    console.log(`🧹 Cleaning up old cache key: ${key}`);
                    localStorage.removeItem(key);
                }
            }
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getCacheKey/getTimestampKey/getVersionKey intentionally omitted: per-render key builders; adding them re-keys the mount-guarded init effect and cycles Firebase listeners every render.
    }, []);

            useEffect(() => {
                let isMounted = true; // For handling async operations on unmounted components
        
                // Primary guard: ensure loadData is truly called only once by THIS useEffect instance
                if (dataInitializedRef.current) {
                    console.log('[DataContext] Data load already initiated by this useEffect instance. Skipping.');
                    return;
                }
        
                const fetchData = async () => {
                    // Safety check for localStorage corruption/breaking changes
                    const storedSafetyVersion = localStorage.getItem('ls_safety_version');
                    
                    if (!storedSafetyVersion) {
                        // First time seeing this versioning system - just mark it as current
                        localStorage.setItem('ls_safety_version', LOCAL_STORAGE_SAFETY_VERSION);
                    } else if (storedSafetyVersion !== LOCAL_STORAGE_SAFETY_VERSION) {
                        // Version mismatch detected - perform a safe wipe
                        console.warn(`🚨 LocalStorage Safety Version mismatch: ${storedSafetyVersion} vs ${LOCAL_STORAGE_SAFETY_VERSION}. Clearing localStorage.`);
                        localStorage.clear();
                        localStorage.setItem('ls_safety_version', LOCAL_STORAGE_SAFETY_VERSION);
                    }

                    // Set ref to true immediately to prevent re-entry from StrictMode's double invocation
                    dataInitializedRef.current = true;
                    console.log('[DataContext] Starting DataContext initialization (first useEffect invocation)...');

                    // Cache-first boot (2026-12-12): the localStorage cache needs no
                    // auth, so it loads immediately and the UI renders without
                    // waiting for Firebase. Server reads without a Firebase
                    // token fail closed per-segment (warn, not fatal); the
                    // background settle-refresh below re-pulls from the server
                    // and (re)attaches listeners once Firebase lands. The old
                    // 8s blocking wait here held first paint behind exactly
                    // the stall users reported (26s Firefox, 2026-12-12).
                    if (isAuthenticated && !auth.currentUser) {
                        bootLog('datacontext', `cache-first (isAuthenticated=${isAuthenticated}); Firebase refresh in background`);
                    }

                    try {
                        // Clear stale localStorage BEFORE loading data or attaching listeners
                        // This prevents quota errors from Firebase persistence filling up the cache
                        cleanupCache();
                        // Also clear stale Firebase persistence keys that accumulate over time.
                        // Allowlist only (see utils/staleKeys): never touch
                        // firebase:authUser:* — that IS the login session.
                        try {
                            const staleKeys = [];
                            for (let i = 0; i < localStorage.length; i++) {
                                const key = localStorage.key(i);
                                if (shouldPurgeStaleLocalStorageKey(key)) {
                                    staleKeys.push(key);
                                }
                            }
                            staleKeys.forEach(key => {
                                localStorage.removeItem(key);
                                console.log(`🧹 Removed stale key: ${key.substring(0, 60)}`);
                            });
                        } catch { /* best effort */ }

                        // loadData handles internal caching logic (memory/localStorage/Firebase fetch)
                        // TEMP-DEBUG: data-load leg of the splash window.
                        bootLog('datacontext', 'loadData start');
                        await loadData();
                        bootLog('datacontext', 'loadData done');
                        if (isMounted) {
                            // Listeners need a Firebase token (root.read = auth != null):
                            // attaching them with auth.currentUser null creates
                            // dead permission-denied listens. Localhost keeps
                            // the bypass so devs can test with cached auth.
                            // A background one-shot below (re)attaches + does
                            // a server refresh once Firebase lands late.
                            if (isDevAuthBypassEnabled() && !auth.currentUser) {
                                console.log('[DataContext] Dev auth bypass — Firebase listeners skipped.');
                                sessionStorage.setItem('dataContextInitialized', 'true');
                            } else if ((isAuthenticated && auth.currentUser) || window.location.hostname === 'localhost') {
                                console.log('[DataContext] Data load complete. Setting up Firebase listeners.');
                                sessionStorage.setItem('dataContextInitialized', 'true');
                                setupFirebaseListeners();
                            } else if (isAuthenticated && !auth.currentUser) {
                                console.log('[DataContext] Firebase not ready — listeners deferred to background settle-refresh.');
                                sessionStorage.setItem('dataContextInitialized', 'true');
                                watchForFirebaseSettle();
                            } else {
                                console.log('[DataContext] Data load skipped (not authenticated). Firebase listeners not attached.');
                                sessionStorage.setItem('dataContextInitialized', 'true');
                            }
                        }
                    } catch (error) {
                        console.error('[DataContext] Error during DataContext initialization:', error);
                        // IMPORTANT: Reset ref on error to allow retry on subsequent component mounts/retries
                        dataInitializedRef.current = false; 
                    }
                };
        
                fetchData();
        
                // Cleanup on unmount
                return () => {
                    isMounted = false;
                    // Clear Firebase listeners to prevent memory leaks
                    Object.values(firebaseListeners.current).forEach(unsubscribe => unsubscribe());
                    firebaseListeners.current = {};
                };
            // eslint-disable-next-line react-hooks/exhaustive-deps -- isAuthenticated intentionally omitted: mount-once init guarded by dataInitializedRef; auth transitions are handled by the retry effect below, adding it would unsubscribe live listeners then early-return without re-attaching.
            }, [loadData, setupFirebaseListeners, cleanupCache, watchForFirebaseSettle]); // Dependencies: ensure these useCallback functions are stable        // DEPRICATED - USE IN VERY LIMITED APPLICATIONS

        // Retry data loading when auth state changes (e.g. user logs in after initial load failed)
        const prevAuthRef = useRef(isAuthenticated);
        useEffect(() => {
            if (isAuthenticated && !prevAuthRef.current) {
                console.log('[DataContext] Auth state changed to authenticated. Retrying data load...');
                setHasFirebaseError(false);
                dataInitializedRef.current = false;
                setDataLoaded(false);
                setIsLoadingData(true);
                loadData().then(() => {
                    setupFirebaseListeners();
                });
            }
            prevAuthRef.current = isAuthenticated;
        }, [isAuthenticated, loadData, setupFirebaseListeners]);

        // Firebase-readiness retry (new-login full-page boot race): the GTA flag
        // is localStorage-backed (sync, true at mount) while Firebase Auth
        // restores from IndexedDB async — so the initial RTDB reads fail closed
        // with permission-denied and the forms list stays empty until a manual
        // reload. When Firebase is ready but we still have no forms, force
        // exactly one refresh. Never fires signed-out or while still loading.
        const { user: firebaseUser, isLoading: firebaseAuthLoading } = useAuth();
        const firebaseReadyRetriedRef = useRef(false);
        useEffect(() => {
            if (firebaseAuthLoading) return;
            if (!firebaseUser || !isAuthenticated) return;
            if (firebaseReadyRetriedRef.current) return;
            if (!dataLoaded || formsData.length > 0) return;
            firebaseReadyRetriedRef.current = true;
            console.log('[DataContext] Firebase ready but forms empty — refreshing once...');
            setHasFirebaseError(false);
            dataInitializedRef.current = false;
            setDataLoaded(false);
            setIsLoadingData(true);
            loadData(true).then(() => {
                setupFirebaseListeners();
            });
        }, [firebaseAuthLoading, firebaseUser, isAuthenticated, dataLoaded, formsData, loadData, setupFirebaseListeners]);

        const factionListData = useMemo(() => {
            // Single enriched roster for PHMC (faction 364). Roster records store
            // the character id as the record KEY — surface it as `characterId` so
            // id-based identity matching works (badge/SN lookups). The legacy
            // phmcListData/coronerListData split is removed; callers that need the
            // coroner distinction use isCoronerMember().
            if (!factionsData['364'] || typeof factionsData['364'].members !== 'object' || !factionsData['364'].members) {
                    console.debug('[DataContext] factionListData: Faction data empty or malformed');
                return [];
            }

            const allMembers = Object.entries(factionsData['364'].members).map(([charId, member]) => ({
                ...member,
                characterId: member.characterId || charId,
                _rosterKey: charId,
            }));

            // Add verified admins to the list
            const adminMembers = Object.values(verifiedAdmins).map(admin => ({
                characterName: admin.username,
                name: admin.username,
                rank: admin.role || 'Senior Management',
                isElevated: true,
                badge: `ADM-${admin.id}`,
                characterId: admin.id,
            }));

            const combinedMembers = [...allMembers, ...adminMembers];

            return combinedMembers.map(member => ({
                ...member,
                name: member.characterName || member.name || member.displayName || member.username || 'Unknown',
                rank: member.rank || '',
                category: member.rank || '',
            }));
        }, [factionsData, verifiedAdmins]);


    const value = {
        factionsData,
        formsData,
        factionListData: factionListData || [],
        agencyDataStore,
        selectOptions,
isLoadingData,
        morgueLoading,
        refreshSegments,
        updateNow,
        pendingRefreshInfo,
        lsccData,
        morgueRecords,
        morgueRecordsError,
        morgueScope,
        loadMorgueRecords,
        ensureFullMorgueRecords,
        removeMorgueRecord,
        hasFirebaseError,
    };
            
                return (
                    <DataContext.Provider value={value}>
                        {children}
                    </DataContext.Provider>    );
};