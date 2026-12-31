/**
 * Casings Directory — grouping/filtering regression tests.
 * Source of truth: morgue record `bullets[] = { type, id }` (type = calibre,
 * id = striation id; short numeric IDs <= 6 digits are LEO character IDs).
 */
import { describe, it, expect } from 'vitest';
import {
    buildCasingsIndex,
    getCalibreFacets,
    filterCasings,
    casingsRecordKey,
    isOfficerCharacterId,
} from '../src/utils/casingsDirectory.js';

const rec = (over = {}) => ({
    firebaseKey: String(over.caseId ?? ''),
    caseId: String(over.caseId ?? ''),
    name: over.name || 'Unknown',
    timeOfDeath: '',
    timeOfDeathISO: over.timeOfDeathISO || '',
    location: '',
    causeOfDeath: '',
    lastUpdated: 0,
    bullets: [],
    ...over,
});

// Real striation IDs are 8-9 digits; short numeric IDs (<= 6) are officer IDs.
const ID_A = '292721148';
const ID_B = '55501234';
const ID_C = '77701234';
const ID_D = '99901234';
const ID_E = '88801234';

const records = [
    rec({ caseId: 100, name: 'Alice Reed', timeOfDeathISO: '2026-12-01T10:00:00', lastUpdated: 10, bullets: [{ type: '9mm', id: ID_A }] }),
    // Same casing twice on the same body + shared with case 100.
    rec({ caseId: 101, name: 'Bob Hale', timeOfDeathISO: '2026-12-05T10:00:00', lastUpdated: 20, bullets: [{ type: '9mm', id: ID_A }, { type: '9mm', id: ID_A }] }),
    rec({ caseId: 102, name: 'Cara Voss', timeOfDeathISO: '2026-12-03T10:00:00', lastUpdated: 30, bullets: [{ type: '12 Gauge', id: ID_B }] }),
    rec({ caseId: 103, name: 'No Bullets' }),
    // Blank calibre → Unknown, single death.
    rec({ caseId: 104, name: 'Blank Cal', timeOfDeathISO: '2026-12-02T08:00:00', lastUpdated: 40, bullets: [{ type: '', id: ID_C }] }),
    // No striation id → excluded from rows, counted separately.
    rec({ caseId: 105, name: 'No Id', lastUpdated: 50, bullets: [{ type: '9mm', id: '' }] }),
    // Same calibre spelled differently across bodies → one normalised facet.
    rec({ caseId: 106, name: 'Spell One', lastUpdated: 60, bullets: [{ type: '.45 ACP', id: ID_D }] }),
    rec({ caseId: 107, name: 'Spell Two', lastUpdated: 70, bullets: [{ type: '.45 ACP ', id: ID_D }, { type: '.45 acp', id: ID_D }] }),
    // Genuine calibre mismatch for one striation id.
    rec({ caseId: 108, name: 'Conflict A', timeOfDeathISO: '2026-12-04T10:00:00', lastUpdated: 80, bullets: [{ type: '9mm', id: ID_E }] }),
    rec({ caseId: 109, name: 'Conflict B', timeOfDeathISO: '2026-12-06T10:00:00', lastUpdated: 90, bullets: [{ type: '.45 ACP', id: ID_E }] }),
    // Officer character ID (6 digits): recurs across unrelated deaths/calibres,
    // must NOT be treated as a cross-death casing link.
    rec({ caseId: 110, name: 'Officer Body One', timeOfDeathISO: '2026-12-07T10:00:00', lastUpdated: 100, bullets: [{ type: '9mm', id: '212684' }] }),
    rec({ caseId: 111, name: 'Officer Body Two', timeOfDeathISO: '2026-12-08T10:00:00', lastUpdated: 110, bullets: [{ type: '.45 ACP', id: '212684' }] }),
];

describe('isOfficerCharacterId', () => {
    it('treats numeric IDs up to 6 digits as officer character IDs', () => {
        expect(isOfficerCharacterId('41')).toBe(true);
        expect(isOfficerCharacterId('5573')).toBe(true);
        expect(isOfficerCharacterId('212684')).toBe(true);
        expect(isOfficerCharacterId(' 212684 ')).toBe(true);
    });
    it('treats 7+ digit IDs and non-numeric IDs as striation IDs', () => {
        expect(isOfficerCharacterId('5327870')).toBe(false);
        expect(isOfficerCharacterId('68024423')).toBe(false);
        expect(isOfficerCharacterId('292818775')).toBe(false);
        expect(isOfficerCharacterId('AB123')).toBe(false);
        expect(isOfficerCharacterId('')).toBe(false);
    });
});

describe('buildCasingsIndex', () => {
    const index = buildCasingsIndex(records);

    it('groups by striation id with distinct-death counting', () => {
        const shared = index.rows.find((r) => r.id === ID_A);
        expect(shared.deaths.map((d) => d.caseId)).toEqual(['101', '100']); // newest death first
        expect(shared.deathCount).toBe(2);
        expect(shared.recoveredCount).toBe(3); // two on 101 + one on 100
        expect(shared.multiple).toBe(true);
        expect(shared.officerId).toBe(false);
        expect(shared.deaths.find((d) => d.caseId === '101').count).toBe(2);
    });

    it('counts totals and ignores ids-less bullets in rows', () => {
        expect(index.totalCasings).toBe(13);
        expect(index.noIdCount).toBe(1);
        expect(index.casingsWithId).toBe(12);
        expect(index.bodiesWithCasings).toBe(11);
        expect(index.rows.some((r) => r.id === '')).toBe(false);
        expect(index.rows.find((r) => r.id === ID_B)).toMatchObject({ deathCount: 1, multiple: false, calibre: '12 Gauge' });
        expect(index.rows.find((r) => r.id === ID_C)).toMatchObject({ calibre: 'Unknown' });
    });

    it('normalises calibre keys and flags mismatches', () => {
        const spelled = index.rows.find((r) => r.id === ID_D);
        expect(spelled.calibreEntries).toHaveLength(1);
        expect(spelled.calibreConflict).toBe(false);
        expect(spelled.calibre).toBe('.45 ACP');

        const conflict = index.rows.find((r) => r.id === ID_E);
        expect(conflict.calibreConflict).toBe(true);
        expect(conflict.calibreEntries.map((c) => c.key).sort()).toEqual(['.45 acp', '9mm']);
    });

    it('counts casings linked to multiple deaths (officer IDs excluded)', () => {
        expect(index.multiDeathCount).toBe(3); // ID_A, ID_D, ID_E
        expect(index.rows.filter((r) => r.multiple).every((r) => r.deathCount >= 2 && !r.officerId)).toBe(true);
    });

    it('flags short numeric IDs as officer IDs and never links them across deaths', () => {
        const officer = index.rows.find((r) => r.id === '212684');
        expect(officer.officerId).toBe(true);
        expect(officer.deathCount).toBe(2);
        expect(officer.multiple).toBe(false);
        expect(officer.calibreConflict).toBe(false); // differing calibres expected, not a mismatch
        expect(index.officerIdCount).toBe(1);
        expect(index.officerIdCasings).toBe(2);
        expect(index.striationCount).toBe(5);
    });

    it('handles empty/invalid input', () => {
        expect(buildCasingsIndex(null)).toMatchObject({ rows: [], totalCasings: 0, noIdCount: 0, multiDeathCount: 0 });
        expect(buildCasingsIndex([rec({ caseId: 1, bullets: { type: '9mm', id: '42' } })])).toMatchObject({ totalCasings: 1, noIdCount: 0 });
    });

    it('record key prefers firebaseKey then caseId', () => {
        expect(casingsRecordKey({ firebaseKey: 'fk', caseId: '1' })).toBe('fk');
        expect(casingsRecordKey({ caseId: '1' })).toBe('1');
    });
});

describe('getCalibreFacets', () => {
    it('lists calibres by row count with canonical labels', () => {
        const { rows } = buildCasingsIndex(records);
        const facets = getCalibreFacets(rows);
        const map = Object.fromEntries(facets.map((f) => [f.key, f]));
        expect(map['9mm'].count).toBe(3); // ID_A + conflict row ID_E + officer row
        expect(map['9mm'].label).toBe('9mm');
        expect(map['.45 acp'].count).toBe(3); // ID_D + conflict row ID_E + officer row
        expect(map['12 gauge'].count).toBe(1);
        expect(map['unknown'].count).toBe(1);
        expect(facets[0].count).toBeGreaterThanOrEqual(facets[facets.length - 1].count);
    });
});

describe('filterCasings', () => {
    const { rows } = buildCasingsIndex(records);

    it('multiple-death filter keeps only linked striation casings (not officer IDs)', () => {
        const out = filterCasings(rows, { multipleOnly: true });
        expect(out.map((r) => r.id).sort()).toEqual([ID_A, ID_D, ID_E].sort());
        expect(out.some((r) => r.officerId)).toBe(false);
    });

    it('calibre filter matches normalised keys, including conflict rows', () => {
        expect(filterCasings(rows, { calibreKey: '12 gauge' }).map((r) => r.id)).toEqual([ID_B]);
        expect(filterCasings(rows, { calibreKey: '9mm' }).map((r) => r.id).sort()).toEqual([ID_A, ID_E, '212684'].sort());
        expect(filterCasings(rows, { calibreKey: 'all' })).toHaveLength(rows.length);
    });

    it('search matches striation id, case id and decedent name', () => {
        expect(filterCasings(rows, { query: '292721' }).map((r) => r.id)).toEqual([ID_A]);
        expect(filterCasings(rows, { query: '#109' }).map((r) => r.id)).toEqual([ID_E]);
        expect(filterCasings(rows, { query: 'cara voss' }).map((r) => r.id)).toEqual([ID_B]);
        expect(filterCasings(rows, { query: '212684' }).map((r) => r.id)).toEqual(['212684']);
        expect(filterCasings(rows, { query: 'nobody-here' })).toEqual([]);
    });

    it('default sort puts linked casings first, then single deaths, officer IDs last', () => {
        const out = filterCasings(rows, { sort: 'linked' });
        expect(out.slice(0, 3).every((r) => r.multiple)).toBe(true);
        expect(out[0].deathCount).toBe(2);
        const firstSingle = out.findIndex((r) => !r.multiple && !r.officerId);
        expect(firstSingle).toBe(3);
        expect(out[firstSingle].id).toBe(ID_B); // 2026-12-03
        expect(out[firstSingle + 1].id).toBe(ID_C); // 2026-12-02
        expect(out[out.length - 1].officerId).toBe(true);
    });

    it('newest sort ignores link count', () => {
        const out = filterCasings(rows, { sort: 'newest' });
        expect(out[0].id).toBe(ID_E); // latest 2026-12-06
    });

    it('defaults to newest-first and searches resolved LSPD officer names', () => {
        const withOfficer = rows.map((r) => (r.id === '212684'
            ? { ...r, lspdOfficer: { name: 'Brian Garcia', rank: 'Police Officer III' } }
            : r));
        expect(filterCasings(withOfficer)[0].id).toBe(ID_E);
        expect(filterCasings(withOfficer, { query: 'brian garcia' }).map((r) => r.id)).toEqual(['212684']);
        expect(filterCasings(withOfficer, { query: 'police officer iii' }).map((r) => r.id)).toEqual(['212684']);
    });
});
