import { describe, it, expect } from 'vitest';
import {
    buildCollapsePocPayload,
    buildEphemeralDetailPayload,
    buildType24Payload,
    POC_PREFIX,
} from '../discord-bot/services/collapsePoc.js';

const flatten = (components) => {
    const out = [];
    const walk = (list) => {
        for (const c of list || []) {
            out.push(c);
            if (c.components) walk(c.components);
        }
    };
    walk(components);
    return out;
};

describe('collapsePoc payload', () => {
    it('is a Components V2 container', () => {
        const payload = buildCollapsePocPayload();
        expect(payload.flags).toBe(32768);
        expect(payload.components).toHaveLength(1);
        expect(payload.components[0].type).toBe(17);
    });

    it('hides the detail block while closed', () => {
        const body = JSON.stringify(buildCollapsePocPayload({ open: false }));
        expect(body).not.toContain('Detail block');
        expect(body).toContain(`${POC_PREFIX}open`);
        expect(body).toContain('Show details');
    });

    it('shows the detail block and flips the button when open', () => {
        const payload = buildCollapsePocPayload({ open: true });
        const body = JSON.stringify(payload);
        expect(body).toContain('Detail block');
        expect(body).toContain(`${POC_PREFIX}close`);
        expect(body).toContain('Hide details');
        expect(flatten(payload.components).some((c) => c.type === 14)).toBe(true);
    });

    it('always offers the per-viewer detail button', () => {
        for (const open of [false, true]) {
            const body = JSON.stringify(buildCollapsePocPayload({ open }));
            expect(body).toContain(`${POC_PREFIX}detail`);
            expect(body).toContain('Details (only me)');
        }
    });

    it('ephemeral detail is Components V2 + ephemeral and marks itself private', () => {
        const payload = buildEphemeralDetailPayload();
        expect(payload.flags).toBe(32768 | 64);
        expect(JSON.stringify(payload)).toContain('Only you can see this');
    });

    it('type 24 payload matches the reported shape', () => {
        const payload = buildType24Payload({ expanded: true });
        expect(payload.components[0].type).toBe(24);
        expect(payload.components[0].items[0]).toMatchObject({
            label: expect.any(String),
            description: expect.any(String),
            expanded: true,
        });
        expect(payload.components[0].items[0].components[0].type).toBe(10);
    });
});
