/**
 * Morgue fetch request shapes (cold-boot perf): the browser defaults to a
 * trailing 30-day window; the archive search and Load-case matchers pull
 * wider sets. resolveMorgueFetch normalizes every caller shape.
 */
import { describe, it, expect } from 'vitest';
import { MORGUE_WINDOW_DAYS, resolveMorgueFetch } from '../src/utils/morgue.js';

describe('resolveMorgueFetch', () => {
    it('treats empty/legacy calls as full fetches', () => {
        expect(resolveMorgueFetch(undefined)).toMatchObject({ force: false, q: '', limit: 0, days: 0, isFull: true, key: 'full' });
        expect(resolveMorgueFetch({})).toMatchObject({ isFull: true });
        expect(resolveMorgueFetch(true)).toMatchObject({ force: true, isFull: true });
        expect(resolveMorgueFetch({ force: true })).toMatchObject({ force: true, isFull: true });
    });

    it('builds windowed requests from limit/days', () => {
        expect(resolveMorgueFetch({ days: 30 })).toMatchObject({ isFull: false, days: 30, limit: 0, key: 'window:30|0' });
        expect(resolveMorgueFetch({ limit: 500 })).toMatchObject({ isFull: false, limit: 500, key: 'window:0|500' });
    });

    it('builds archive requests from q and trims it', () => {
        const r = resolveMorgueFetch({ q: '  Weber  ', limit: 500 });
        expect(r).toMatchObject({ isFull: false, q: 'Weber', limit: 500 });
        expect(r.key).toBe('q:Weber|500');
    });

    it('sanitizes garbage into a full fetch', () => {
        expect(resolveMorgueFetch({ limit: -5, days: 'x', q: 42 })).toMatchObject({ isFull: true, q: '', limit: 0, days: 0 });
    });

    it('exposes a 30-day default window', () => {
        expect(MORGUE_WINDOW_DAYS).toBe(30);
    });
});
