import { describe, it, expect } from 'vitest';
import { requestBodies } from '../discord-bot/services/panelRefresh.js';

describe('requestBodies', () => {
    it('lists a mass collection per body in index order', () => {
        const entry = { cases: { 2: { name: 'C' }, 0: { name: 'A' }, 1: { name: 'B' } } };
        expect(requestBodies(entry).map((b) => b.ci)).toEqual(['0', '1', '2']);
        expect(requestBodies(entry)[1].body.name).toBe('B');
    });

    it('falls back to the entry for a single case', () => {
        const entry = { name: 'Solo', oocName: 'OOC' };
        expect(requestBodies(entry)).toEqual([{ ci: null, body: entry }]);
    });
});
