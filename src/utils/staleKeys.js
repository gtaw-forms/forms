/**
 * Boot-time localStorage purge allowlist (DataContext).
 *
 * The cleanup removes stale SDK keys that accumulate over time. It must
 * NEVER match `firebase:authUser:*` — that is the Firebase Auth session
 * itself (browserLocalPersistence). Deleting it logs the user out on every
 * boot, which is exactly the 2026-12-10 regression (reload dropped the
 * session even though login had just succeeded).
 */
const DELETABLE_PREFIXES = [
    'firebase:host:', // RTDB cached internal host — recreated on next connect
    'firebase:previous_websocket_failure', // RTDB reconnect hint — recreated as needed
    'cache_data_undefined', // orphaned cache fragment
];

export const shouldPurgeStaleLocalStorageKey = (key) =>
    typeof key === 'string' && DELETABLE_PREFIXES.some((p) => key.startsWith(p));
