import { describe, it, expect } from 'vitest';
import { requestBodies, formatRefreshResult } from '../discord-bot/services/panelRefresh.js';
import { buildMassPanelV2Payload } from '../discord-bot/services/massPanelV2.js';
import { buildSinglePanelV2Payload } from '../discord-bot/services/singlePanelV2.js';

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

describe('refresh button on assignment panels', () => {
    it('is on the mass panel when the request id is known', () => {
        const groups = [{ me: 'Alyson Frost', bodies: [{ name: 'John Doe', ooc: 'Jacob Pruski', completed: false }] }];
        const payload = buildMassPanelV2Payload('p1', groups, new Map(), { requestTopicId: '10531' });
        const json = JSON.stringify(payload.components);
        expect(json).toContain('panelrefresh:10531');
        expect(json).toContain('Refresh morgue');
    });

    it('is on the single panel when the request id is known', () => {
        const payload = buildSinglePanelV2Payload('p1', { me: 'Alyson Frost', requestTopicId: '10531' }, {});
        const json = JSON.stringify(payload.components);
        expect(json).toContain('panelrefresh:10531');
        expect(json).toContain('Refresh morgue');
    });
});

describe('formatRefreshResult', () => {
    it('reports the refresh and each fresh match', () => {
        const text = formatRefreshResult({
            refreshed: true,
            panel: 'mass-v2',
            matches: [
                { ci: '0', name: 'John Doe', ooc: 'Jacob Pruski', caseId: '87567', morgueName: 'Unknown (( Jacob Pruski ))', level: 'possible' },
                { ci: '1', name: 'John Doe', ooc: 'Julian Vizcarra', caseId: null },
            ],
        }, '10531');
        expect(text).toContain('Panel refreshed for #10531 (mass-v2).');
        expect(text).toContain('Body 1/2');
        expect(text).toContain('#87567');
        expect(text).toContain('no record');
    });

    it('reports a refusal reason', () => {
        expect(formatRefreshResult({ refreshed: false, reason: 'terminal', matches: [] }, '10531'))
            .toContain('Panel not refreshed for #10531: terminal.');
    });
});
