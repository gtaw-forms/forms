// src/firebase.js
import { initializeApp, _addOrOverwriteComponent } from "firebase/app";
import { getDatabase, ref, remove } from "firebase/database"; // Import ref and remove
import {
    getAuth,
    initializeAuth,
    browserLocalPersistence,
    browserSessionPersistence,
    inMemoryPersistence,
} from "firebase/auth";
import { getFunctions } from "firebase/functions";
import { resolveStagingPath } from "./utils/stagingPath";

// Your web app's Firebase configuration using environment variables
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  databaseURL: import.meta.env.VITE_FIREBASE_DATABASE_URL,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  // Only present when explicitly configured — analytics stays disabled otherwise.
  ...(import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
    ? { measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID }
    : {}),
};

const app = initializeApp(firebaseConfig);
// Disable Firebase's private "heartbeat" service (2026-12-18 Firefox boot stall).
// @firebase/app opens IndexedDB `firebase-heartbeat-database` when the service
// initializes (triggered by getDatabase/getFunctions/getAuth), and Firebase Auth
// awaits its first read inside `_getAdditionalHeaders()` BEFORE sending ANY auth
// request (/accounts:signInWithCustomToken). On this Firefox profile that read
// took ~14s — the refresh returned the custom token in 410ms but no auth request
// left the browser until 13.9s later, blocking onAuthStateChanged, RTDB listeners
// and the splash gate despite localStorage-only Auth persistence.
// Heartbeat is telemetry only (the X-Firebase-Client header); stub it to return
// '' so Auth never waits on IndexedDB. Private SDK hook, guarded: if a future
// Firebase version drops it, the default heartbeat runs with no functional loss.
try {
    if (typeof _addOrOverwriteComponent === 'function') {
        _addOrOverwriteComponent(app, {
            name: 'heartbeat',
            type: 'PRIVATE',
            instantiationMode: 'LAZY',
            multipleInstances: false,
            serviceProps: {},
            instanceFactory: () => ({
                triggerHeartbeat: () => {},
                getHeartbeatsHeader: async () => '',
            }),
        });
    }
} catch (error) {
    console.warn('[Firebase] Could not disable heartbeat IndexedDB service (continuing):', error?.message || error);
}
const database = getDatabase(app);
// Auth persistence is localStorage-first and NEVER IndexedDB
// (2026-12-12, docs/firefox-boot-stall-2026-12-01.md §14): the default
// getAuth() persistence (indexedDBLocalPersistence first) puts every
// sign-in AND every session restore behind Gecko's IndexedDB for this
// origin — opens at ~3.6s and reads at ~800ms/op in degraded Firefox
// profiles, measured as a 26s signInWithCustomToken while Chrome (LevelDB)
// was instant. The Auth user object is ~2KB; localStorage serves it in ms.
// Fallback chain stays fully in web storage so Auth can never touch IDB.
// Trade: pre-change IDB-persisted sessions are orphaned once —
// tryRestoreFirebaseAuth re-signs silently from the GTAW sliding session.
let auth;
try {
    auth = initializeAuth(app, {
        persistence: [browserLocalPersistence, browserSessionPersistence, inMemoryPersistence],
    });
} catch {
    // HMR re-evaluation (dev only): the instance already exists.
    auth = getAuth(app);
}
// Configure functions with the correct region (must match server-side)
const functions = getFunctions(app, 'europe-west2');

// Function to delete a form
const deleteForm = async (formId) => {
  try {
    const formsPath = resolveStagingPath('forms');
    await remove(ref(database, `${formsPath}/${formId}`));
    console.log(`Form with ID ${formId} deleted successfully from ${formsPath}.`);
  } catch (error) {
    console.error(`Error deleting form with ID ${formId}:`, error);
    throw error;
  }
};

export { database, auth, app, functions, deleteForm };

// Analytics is deliberately NOT initialized at boot (2026-12-12): the SDK's
// installations/heartbeat IndexedDB stores plus the gtag.js fetch compete
// with Auth for the origin's storage backend during the critical window —
// and no measurement ID is configured (see .sample.env), so it was pure
// cost. Call initAnalyticsDeferred() once from the entry point; it no-ops
// unless VITE_FIREBASE_MEASUREMENT_ID is set.
let analyticsInitStarted = false;
export const initAnalyticsDeferred = () => {
    if (analyticsInitStarted) return;
    analyticsInitStarted = true;
    const start = async () => {
        try {
            if (!import.meta.env.VITE_FIREBASE_MEASUREMENT_ID) return;
            const { getAnalytics } = await import("firebase/analytics");
            getAnalytics(app);
        } catch {
            // Analytics must never break boot.
        }
    };
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => start(), { timeout: 10000 });
    } else {
        setTimeout(start, 8000);
    }
};
