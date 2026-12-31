/**
 * Casings Directory — grouping/filtering regression tests.
 * Source of truth: morgue record `bullets[] = { type, id }` (type = calibre,
 * id = striation id).
 */
import { describe, it, expect } from 'vitest';
import {
    buildCasingsIndex,
    getCalibreFacets,
    filterCasings,
    casingsRecordKey,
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

const records = [
    rec({ caseId: 100, name: 'Alice Reed', timeOfDeathISO: '2026-12-01T10:00:00', lastUpdated: 10, bullets: [{ type: '9mm', id: '292721148' }] }),
    // Same casing twice on the same body + shared with case 100.
    rec({ caseId: 101, name: 'Bob Hale', timeOfDeathISO: '2026-12-05T10:00:00', lastUpdated: 20, bullets: [{ type: '9mm', id: '292721148' }, { type: '9mm', id: '292721148' }] }),
    rec({ caseId: 102, name: 'Cara Voss', timeOfDeathISO: '2026-12-03T10:00:00', lastUpdated: 30, bullets: [{ type: '12 Gauge', id: '555' }] }),
    rec({ caseId: 103, name: 'No Bullets' }),
    // Blank calibre → Unknown, single death.
    rec({ caseId: 104, name: 'Blank Cal', timeOfDeathISO: '2026-12-02T08:00:00', lastUpdated: 40, bullets: [{ type: '', id: '777' }] }),
    // No striation id → excluded from rows, counted separately.
    rec({ caseId: 105, name: 'No Id', lastUpdated: 50, bullets: [{ type: '9mm', id: '' }] }),
    // Same calibre spelled differently across bodies → one normalised facet.
    rec({ caseId: 106, name: 'Spell One', lastUpdated: 60, bullets: [{ type: '.45 ACP', id: '999' }] }),
    rec({ caseId: 107, name: 'Spell Two', lastUpdated: 70, bullets: [{ type: '.45 ACP ', id: '999' }, { type: '.45 acp', id: '999' }] }),
    // Genuine calibre mismatch for one striation id.
    rec({ caseId: 108, name: 'Conflict A', timeOfDeathISO: '2026-12-04T10:00:00', lastUpdated: 80, bullets: [{ type: '9mm', id: '888' }] }),
    rec({ caseId: 109, name: 'Conflict B', timeOfDeathISO: '2026-12-06T10:00:00', lastUpdated: 90, bullets: [{ type: '.45 ACP', id: '888' }] }),
];

describe('buildCasingsIndex', () => {
    const index = buildCasingsIndex(records);

    it('groups by striation id with distinct-death counting', () => {
        const shared = index.rows.find((r) => r.id === '292721148');
        expect(shared.deaths.map((d) => d.caseId)).toEqual(['101', '100']); // newest death first
        expect(shared.deathCount).toBe(2);
        expect(shared.recoveredCount).toBe(3); // two on 101 + one on 100
        expect(shared.multiple).toBe(true);
        expect(shared.deaths.find((d) => d.caseId === '101').count).toBe(2);
    });

    it('counts totals and ignores ids-less bullets in rows', () => {
        expect(index.totalCasings).toBe(11);
        expect(index.noIdCount).toBe(1);
        expect(index.casingsWithId).toBe(10);
        expect(index.bodiesWithCasings).toBe(9);
        expect(index.rows.some((r) => r.id === '')).toBe(false);
        expect(index.rows.find((r) => r.id === '555')).toMatchObject({ deathCount: 1, multiple: false, calibre: '12 Gauge' });
        expect(index.rows.find((r) => r.id === '777')).toMatchObject({ calibre: 'Unknown' });
    });

    it('normalises calibre keys and flags mismatches', () => {
        const spelled = index.rows.find((r) => r.id === '999');
        expect(spelled.calibreEntries).toHaveLength(1);
        expect(spelled.calibreConflict).toBe(false);
        expect(spelled.calibre).toBe('.45 ACP');

        const conflict = index.rows.find((r) => r.id === '888');
        expect(conflict.calibreConflict).toBe(true);
        expect(conflict.calibreEntries.map((c) => c.key).sort()).toEqual(['.45 acp', '9mm']);
    });

    it('counts casings linked to multiple deaths', () => {
        expect(index.multiDeathCount).toBe(3); // 292721148, 999, 888
        expect(index.rows.filter((r) => r.multiple).every((r) => r.deathCount >= 2)).toBe(true);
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
        expect(map['9mm'].count).toBe(2); // 292721148 + conflict row 888
        expect(map['9mm'].label).toBe('9mm');
        expect(map['.45 acp'].count).toBe(2); // 999 + 888 conflict row
        expect(map['12 gauge'].count).toBe(1);
        expect(map['unknown'].count).toBe(1);
        expect(facets[0].count).toBeGreaterThanOrEqual(facets[facets.length - 1].count);
    });
});

describe('filterCasings', () => {
    const { rows } = buildCasingsIndex(records);

    it('multiple-death filter keeps only linked casings', () => {
        const out = filterCasings(rows, { multipleOnly: true });
        expect(out.map((r) => r.id).sort()).toEqual(['292721148', '888', '999']);
    });

    it('calibre filter matches normalised keys, including conflict rows', () => {
        expect(filterCasings(rows, { calibreKey: '12 gauge' }).map((r) => r.id)).toEqual(['555']);
        expect(filterCasings(rows, { calibreKey: '9mm' }).map((r) => r.id).sort()).toEqual(['292721148', '888']);
        expect(filterCasings(rows, { calibreKey: 'all' })).toHaveLength(rows.length);
    });

    it('search matches striation id, case id and decedent name', () => {
        expect(filterCasings(rows, { query: '292721' }).map((r) => r.id)).toEqual(['292721148']);
        expect(filterCasings(rows, { query: '#109' }).map((r) => r.id)).toEqual(['888']);
        expect(filterCasings(rows, { query: 'cara voss' }).map((r) => r.id)).toEqual(['555']);
        expect(filterCasings(rows, { query: 'nobody-here' })).toEqual([]);
    });

    it('default sort puts multiple deaths first, then death count, then newest', () => {
        const out = filterCasings(rows, { sort: 'linked' });
        expect(out.slice(0, 3).every((r) => r.multiple)).toBe(true);
        expect(out[0].deathCount).toBe(2);
        const firstSingle = out.findIndex((r) => !r.multiple);
        expect(firstSingle).toBe(3);
        // single-death rows ordered by newest death ISO desc
        expect(out[firstSingle].id).toBe('555'); // 2026-12-03
        expect(out[firstSingle + 1].id).toBe('777'); // 2026-12-02
    });

    it('newest sort ignores link count', () => {
        const out = filterCasings(rows, { sort: 'newest' });
        expect(out[0].id).toBe('888'); // latest 2026-12-06
    });
});
