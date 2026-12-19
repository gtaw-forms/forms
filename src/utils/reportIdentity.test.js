import { describe, it, expect } from 'vitest';
import { reportIdentity, dedupeReports } from './reportIdentity';

describe('reportIdentity / dedupeReports', () => {
    it('collapses a VPS row and scheduled row for the same timestamp', () => {
        const rows = [
            {
                key: 'Case_Unknown_Dequan_Brown_1797664547980', _src: 'vps',
                originalKey: 'Case ##  Unknown ((Dequan Brown))', timestamp: 1797664547980,
                formId: 'autopsy', deployStatus: 'deployed',
            },
            {
                key: 'Case_Unknown_((Dequan_Brown))_1797664547980', _src: 'scheduled',
                originalKey: 'Case ##  Unknown ((Dequan Brown))', timestamp: 1797664547980,
                formId: 'autopsy', deployStatus: 'awaiting_audit',
            },
        ];
        const out = dedupeReports(rows);
        expect(out).toHaveLength(1);
        expect(out[0]._src).toBe('scheduled');
        expect(out[0].deployStatus).toBe('awaiting_audit');
    });

    it('keeps distinct timestamps and falls back to key identity', () => {
        expect(reportIdentity({ timestamp: 5 })).toBe('ts:5');
        expect(reportIdentity({ key: 'Case_A_B' })).toBe('key:Case_A_B');
        const out = dedupeReports([
            { key: 'a', timestamp: 1 }, { key: 'b', timestamp: 2 }, { key: 'c' },
        ]);
        expect(out).toHaveLength(3);
    });
});
