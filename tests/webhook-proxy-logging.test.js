/**
 * Webhook proxy observability (2026-12-09): a failing sendWebhookProxy call
 * must identify itself. The client attaches a traceId (joined to the
 * function's `[sendWebhookProxy:<traceId>]` server lines) and logs unpacked
 * code/message/details — Sentry breadcrumbs truncate raw Error objects
 * (the "internal [0]" that hid the 2026-12-09 login notice failure).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase/functions', () => ({
    httpsCallable: vi.fn(),
}));
vi.mock('../src/firebase.js', () => ({
    auth: {},
    database: {},
    functions: {},
    app: {},
}));

const { httpsCallable } = await import('firebase/functions');
const { triggerWebhookProxy } = await import('../src/services/firebaseFunctions.js');

const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'log').mockImplementation(() => {});

beforeEach(() => {
    vi.clearAllMocks();
});

describe('triggerWebhookProxy observability', () => {
    it('attaches a traceId to the proxy payload', async () => {
        const inner = vi.fn(async () => ({ data: { success: true } }));
        httpsCallable.mockReturnValue(inner);

        await triggerWebhookProxy('auth', { embeds: [] });

        expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), 'sendWebhookProxy');
        const [data] = inner.mock.calls[0];
        expect(typeof data.traceId).toBe('string');
        expect(data.traceId.length).toBeGreaterThan(0);
        expect(data.webhookType).toBe('auth');
    });

    it('logs unpacked code/message/details/traceId on failure and rethrows', async () => {
        const failure = {
            code: 'functions/deadline-exceeded',
            message: 'Bot notify transport timed out after 5s.',
            details: { traceId: 'abc123', stage: 'notify', timeoutMs: 5000 },
        };
        httpsCallable.mockReturnValue(vi.fn(async () => { throw failure; }));

        await expect(triggerWebhookProxy('auth', { embeds: [] })).rejects.toBe(failure);

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const [prefix, fields] = warnSpy.mock.calls[0];
        expect(prefix).toContain('sendWebhookProxy');
        expect(fields).toMatchObject({
            code: 'functions/deadline-exceeded',
            message: 'Bot notify transport timed out after 5s.',
            details: { traceId: 'abc123', stage: 'notify', timeoutMs: 5000 },
        });
        expect(typeof fields.traceId).toBe('string');
        expect(fields.traceId.length).toBeGreaterThan(0);
    });

    it('survives error shapes without details', async () => {
        httpsCallable.mockReturnValue(vi.fn(async () => { throw new Error('boom'); }));

        await expect(triggerWebhookProxy('error', {})).rejects.toThrow('boom');
        const [, fields] = warnSpy.mock.calls[0];
        expect(fields.code).toBeNull();
        expect(fields.message).toBe('boom');
        expect(fields.details).toBeNull();
    });
});
