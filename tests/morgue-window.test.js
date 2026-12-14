/**
 * Morgue window helpers (discord-bot/services/morgueWindow.js).
 * The browser's default view is a trailing 30-day window (~750 of 7000+
 * records); undated rows (test accounts, time-only entries) are excluded
 * from the window but stay reachable via archive search + full fetch.
 */
import { describe, it, expect } from 'vitest';
import { resolveRecordTimeMs, filterByDays } from '../discord-bot/services/morgueWindow.js';

const DAY = 86400 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

const rec = (over = {}) => ({ caseId: '1', name: 'Jane Doe', ...over });

describe('resolveRecordTimeMs', () => {
    it('prefers ISO, then human timeOfDeath, then lastUpdated', () => {
        expect(resolveRecordTimeMs(rec({ timeOfDeathISO: '2026-12-01T10:00:00', timeOfDeath: 'Sunday, 22 November 2026 22:19:53', lastUpdated: Date.UTC(2026, 5, 1) })))
            .toBe(Date.parse('2026-12-01T10:00:00'));
        expect(resolveRecordTimeMs(rec({ timeOfDeath: 'Sunday, 22 November 2026 22:19:53', lastUpdated: Date.UTC(2026, 5, 1) })))
            .toBe(Date.UTC(2026, 10, 22, 22, 19, 53));
        expect(resolveRecordTimeMs(rec({ lastUpdated: 1234567890123 }))).toBe(1234567890123);
    });

    it('returns null when nothing usable exists', () => {
        expect(resolveRecordTimeMs(rec({}))).toBeNull();
        expect(resolveRecordTimeMs(rec({ timeOfDeath: '23:55' }))).toBeNull();
        expect(resolveRecordTimeMs(rec({ timeOfDeath: '01/JAN/1970 00:01' }))).toBeNull();
        expect(resolveRecordTimeMs(null)).toBeNull();
    });
});

describe('filterByDays', () => {
    const recent = rec({ caseId: 'a', timeOfDeathISO: new Date(NOW - 2 * DAY).toISOString() });
    const old = rec({ caseId: 'b', timeOfDeathISO: new Date(NOW - 200 * DAY).toISOString() });
    const undated = rec({ caseId: 'c', name: 'Test Account' });

    it('keeps the trailing window and drops older + undated rows', () => {
        const out = filterByDays([recent, old, undated], 30, NOW);
        expect(out.map((r) => r.caseId)).toEqual(['a']);
    });

    it('passes everything through for a non-positive window', () => {
        expect(filterByDays([recent, old], 0, NOW)).toHaveLength(2);
        expect(filterByDays([recent, old], -5, NOW)).toHaveLength(2);
    });
});
