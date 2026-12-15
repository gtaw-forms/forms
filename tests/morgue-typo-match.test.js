/**
 * Typo-tolerant morgue OOC matching (2026-12-15 fix).
 *
 * Case #10560: request OOC "Ahkmed Dubaev" vs morgue record #88081
 * "Unknown (( Akhmed Dubaev ))" — a transposed-letter typo. The bot
 * matchers required exact substrings, so the refresh button reported
 * "not-a-definitive-match" on a body that exists. Full-string
 * one-swap/one-drop equality (mirroring the web haystack matcher) now
 * promotes these to definitive hits.
 */
import { describe, it, expect } from 'vitest';
import { oocNamesMatch, findMorgueRecord } from '../discord-bot/services/deathRecordDraftCache.js';
import { resolveMorgueStatus } from '../discord-bot/services/singlePanelV2.js';

describe('oocNamesMatch', () => {
    it('matches exact names (case/space-insensitive)', () => {
        expect(oocNamesMatch('Akhmed Dubaev', 'akhmed  dubaev')).toBe(true);
    });

    it('matches a transposed-letter typo (the #88081 class)', () => {
        expect(oocNamesMatch('Ahkmed Dubaev', 'Akhmed Dubaev')).toBe(true);
    });

    it('matches a single missing letter on either side', () => {
        expect(oocNamesMatch('Ahmed Dubaev', 'Akhmed Dubaev')).toBe(true);
        expect(oocNamesMatch('Akhmed Dubaev', 'Ahmed Dubaev')).toBe(true);
    });

    it('rejects different names', () => {
        expect(oocNamesMatch('Ahkmed Dubaev', 'John Doe')).toBe(false);
        expect(oocNamesMatch('Ahkmed Dubaev', 'Akhmed Smith')).toBe(false);
    });

    it('rejects short or empty inputs (no trivial false positives)', () => {
        expect(oocNamesMatch('', 'Akhmed Dubaev')).toBe(false);
        expect(oocNamesMatch('doe', 'deo')).toBe(false);
        expect(oocNamesMatch(null, 'Akhmed Dubaev')).toBe(false);
    });
});

describe('typo tolerance end to end (#10560 / #88081)', () => {
    const records = [
        { caseId: '88081', firebaseKey: '88081', name: 'Unknown (( Akhmed Dubaev ))', timeOfDeath: 'Monday, 14 December 2026 21:40:36' },
    ];
    const db = {
        ref: () => ({
            once: async () => ({
                exists: () => true,
                val: () => Object.fromEntries(records.map((r) => [r.caseId, r])),
                forEach: (cb) => records.forEach((r) => cb({ key: r.caseId, val: () => r })),
            }),
        }),
    };

    it('findMorgueRecord resolves the typo OOC to #88081', async () => {
        const hit = await findMorgueRecord(db, 'Ahkmed Dubaev', '14/12/2026', 'Ahkmed Dubaev');
        expect(hit?.caseId).toBe('88081');
    });

    it('resolveMorgueStatus returns FOUND for the typo OOC', async () => {
        const res = await resolveMorgueStatus(db, { ooc: 'Ahkmed Dubaev', decedent: 'John Doe' });
        expect(res?.status).toBe('FOUND');
        expect(res?.caseId).toBe('88081');
    });

    it('resolveMorgueStatus still rejects unrelated names', async () => {
        const res = await resolveMorgueStatus(db, { ooc: 'Somebody Else', decedent: 'John Doe' });
        expect(res?.status).toBe('NOT FOUND');
    });
});
