import { describe, it, expect } from 'vitest';
import { normalizeLspdOfficerLookup, resolveLspdOfficer } from '../src/utils/lspdOfficerLookup.js';

describe('LSPD officer lookup (developer-only casings support)', () => {
    it('normalizes the VPS roster member array', () => {
        const lookup = normalizeLspdOfficerLookup([
            { characterId: 208393, name: 'Brian  Garcia', rank: 'Police Officer III+1 (CNT)' },
            { characterId: '137824', name: 'Tyrese Moore', rank: '' },
            { characterId: 'bad', name: 'Ignore Me' },
            { characterId: '999', name: '' },
        ]);
        expect(lookup['208393']).toEqual({ name: 'Brian Garcia', rank: 'Police Officer III+1 (CNT)' });
        expect(lookup['137824']).toEqual({ name: 'Tyrese Moore' });
        expect(lookup.bad).toBeUndefined();
        expect(lookup['999']).toBeUndefined();
    });

    it('normalizes the callable lspdCharacterIds map', () => {
        const lookup = normalizeLspdOfficerLookup({
            15725: { name: 'Jada Griffin', rank: 'Police Officer II' },
            38545: { name: 'Wayne Stryker' },
        });
        expect(lookup['15725']).toEqual({ name: 'Jada Griffin', rank: 'Police Officer II' });
        expect(lookup['38545']).toEqual({ name: 'Wayne Stryker' });
    });

    it('resolves by id and tolerates unknown/invalid input', () => {
        const lookup = normalizeLspdOfficerLookup([{ characterId: '208393', name: 'Brian Garcia', rank: 'PO III' }]);
        expect(resolveLspdOfficer(lookup, '208393')).toEqual({ name: 'Brian Garcia', rank: 'PO III' });
        expect(resolveLspdOfficer(lookup, 208393)).toEqual({ name: 'Brian Garcia', rank: 'PO III' });
        expect(resolveLspdOfficer(lookup, '292818775')).toBeNull();
        expect(resolveLspdOfficer(null, '208393')).toBeNull();
        expect(normalizeLspdOfficerLookup(null)).toEqual({});
    });
});
