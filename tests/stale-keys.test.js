/**
 * Boot-cleanup allowlist (2026-12-10): DataContext purges stale SDK keys
 * from localStorage on boot. It must never match `firebase:authUser:*` —
 * that is the Firebase Auth session, and deleting it logged every user out
 * on every reload (the 6h sliding session never survived a refresh).
 */
import { describe, it, expect } from 'vitest';

import { shouldPurgeStaleLocalStorageKey } from '../src/utils/staleKeys.js';

describe('shouldPurgeStaleLocalStorageKey', () => {
    it('never matches the Firebase Auth session key', () => {
        expect(shouldPurgeStaleLocalStorageKey('firebase:authUser:AIzaSyD8HnchqbNsvcAs1PRvi6xCFXlMZUof9Ok:[DEFAULT]')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey('firebase:authUser:x')).toBe(false);
    });

    it('purges the known stale SDK keys', () => {
        expect(shouldPurgeStaleLocalStorageKey('firebase:host:gtaw-forms-default-rtdb.europe-west1.firebasedatabase.app')).toBe(true);
        expect(shouldPurgeStaleLocalStorageKey('firebase:previous_websocket_failure')).toBe(true);
        expect(shouldPurgeStaleLocalStorageKey('cache_data_undefined')).toBe(true);
    });

    it('leaves app and auth data alone', () => {
        expect(shouldPurgeStaleLocalStorageKey('gta-user-data')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey('gta-access-token')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey('gta-last-active')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey('ls_safety_version')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey('firebase:sentinel')).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey(null)).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey(undefined)).toBe(false);
        expect(shouldPurgeStaleLocalStorageKey(42)).toBe(false);
    });
});
