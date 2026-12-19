/**
 * Morgue matching regression (Case #581 / t=10571, 2026-12-19).
 *
 * The web loader scored "Unknown" as a match term and ignored AM/PM when
 * comparing death times. Jack Sanchez (#88273, died 08:51:28) tied Dequan
 * Brown (#88281, died 20:27:17) at 530 and won the tie on a 1ms lastUpdated
 * skew, pre-filling Jack's body into Dequan's autopsy report.
 */
import { describe, it, expect } from 'vitest';
import { pickMorgueMatch, parseTimeToMinutes, extractMorgueOoc } from '../src/utils/morgueMatch.js';
import { resolveMorgueStatus } from '../discord-bot/services/singlePanelV2.js';
import { findMorgueRecord } from '../discord-bot/services/deathRecordDraftCache.js';

const records = [
    {
        caseId: '87706', firebaseKey: '87706', name: 'Unknown (( Dequan Brown ))',
        timeOfDeath: 'Sunday, 06 December 2026 19:56:24', timeOfDeathISO: '2026-12-06T19:56:24',
        location: 'Innenstadt - San Andreas Ave', lastUpdated: 1797627428415,
        bullets: [{ id: '292721148', type: '9mm' }],
    },
    {
        caseId: '88273', firebaseKey: '88273', name: 'Unknown (( Jack Sanchez ))',
        timeOfDeath: 'Friday, 18 December 2026 08:51:28', timeOfDeathISO: '2026-12-18T08:51:28',
        location: "Pillbox Hill - Adam's Apple Blvd", lastUpdated: 1797627428417,
        bullets: [{ id: '56813098', type: '9mm' }],
    },
    {
        caseId: '88281', firebaseKey: '88281', name: 'Unknown (( Dequan Brown ))',
        timeOfDeath: 'Friday, 18 December 2026 20:27:17', timeOfDeathISO: '2026-12-18T20:27:17',
        location: 'Little Seoul - Lindsay Circus', lastUpdated: 1797627428416,
        bullets: [{ id: '286636227', type: '.45 ACP' }],
    },
];

const entry = {
    name: 'Unknown',
    oocName: 'Dequan Brown',
    parsed: {
        dateOfDeath: '18/DEC/2026',
        timeOfDeath: '08:27 PM',
        placeOfDeath: 'Little Seoul - Lindsay Circus',
    },
};

const mockDb = (recs) => ({
    ref: () => ({
        once: async () => ({
            exists: () => true,
            val: () => Object.fromEntries(recs.map((r) => [r.caseId, r])),
            forEach: (cb) => recs.forEach((r) => cb({ key: r.caseId, val: () => r })),
        }),
    }),
});

describe('parseTimeToMinutes', () => {
    it('honours AM/PM for 12-hour request times', () => {
        expect(parseTimeToMinutes('08:27 PM')).toBe(20 * 60 + 27);
        expect(parseTimeToMinutes('08:51 AM')).toBe(8 * 60 + 51);
        expect(parseTimeToMinutes('12:00 AM')).toBe(0);
        expect(parseTimeToMinutes('12:15 PM')).toBe(12 * 60 + 15);
    });
    it('reads 24-hour morgue timestamps', () => {
        expect(parseTimeToMinutes('Friday, 18 December 2026 20:27:17')).toBe(20 * 60 + 27);
        expect(parseTimeToMinutes('Friday, 18 December 2026 08:51:28')).toBe(8 * 60 + 51);
    });
});

describe('web pickMorgueMatch (#10571 regression)', () => {
    it('matches the real OOC name and ignores Unknown-only candidates', () => {
        expect(extractMorgueOoc(records[2])).toBe('Dequan Brown');
        const { bestMatch, ranked } = pickMorgueMatch(entry, records);
        expect(bestMatch?.caseId).toBe('88281');
        expect(ranked.some((r) => r.rec.caseId === '88273')).toBe(false);
    });

    it('does not match when the request has only placeholder names', () => {
        const { bestMatch, ranked } = pickMorgueMatch({ name: 'Unknown', oocName: '', parsed: {} }, records);
        expect(bestMatch).toBeNull();
        expect(ranked).toEqual([]);
    });

    it('breaks equal scores by newest numeric case id, not batch lastUpdated', () => {
        const same = (id, updated) => ({
            caseId: id, firebaseKey: id, name: 'Unknown (( Test Person ))',
            timeOfDeath: 'Friday, 18 December 2026 20:27:17', timeOfDeathISO: '2026-12-18T20:27:17',
            location: 'Little Seoul - Lindsay Circus', lastUpdated: updated,
        });
        // Lower id has the slightly newer sync timestamp (same-batch skew).
        const { bestMatch } = pickMorgueMatch({
            name: 'Unknown', oocName: 'Test Person',
            parsed: { dateOfDeath: '18/DEC/2026', timeOfDeath: '08:27 PM', placeOfDeath: 'Little Seoul - Lindsay Circus' },
        }, [same('88273', 2000), same('88281', 1999)]);
        expect(bestMatch?.caseId).toBe('88281');
    });
});

describe('bot matchers (#10571 regression)', () => {
    const db = mockDb(records);

    it('resolveMorgueStatus prefers the real OOC and closest death time', async () => {
        const res = await resolveMorgueStatus(db, {
            ooc: 'Dequan Brown', decedent: 'Unknown',
            dateOfDeath: '18/DEC/2026', timeOfDeath: '08:27 PM',
        });
        expect(res?.status).toBe('FOUND');
        expect(res?.caseId).toBe('88281');
    });

    it('resolveMorgueStatus picks the newest same-name record without a date', async () => {
        const res = await resolveMorgueStatus(db, { ooc: 'Dequan Brown', decedent: 'Unknown' });
        expect(res?.caseId).toBe('88281');
    });

    it('findMorgueRecord uses reportOOC when the decedent name is Unknown', async () => {
        const hit = await findMorgueRecord(db, 'Unknown', '18/DEC/2026', 'Dequan Brown');
        expect(hit?.caseId).toBe('88281');
    });

    it('findMorgueRecord refuses to match on Unknown alone', async () => {
        const hit = await findMorgueRecord(db, 'Unknown', '18/DEC/2026', '');
        expect(hit).toBeNull();
    });
});
