/**
 * GTAW UCP outage handling (2026-12-29 incident):
 *  - validateGtaWorldToken must fail OPEN on UCP timeouts/outage/HTML blocks
 *    (throw 'unavailable' so the client keeps the session), alert the dev
 *    Discord channel, and only return valid:false for a confirmed bad token.
 *  - reportUcpOutage throttles to one dev alert per 15 minutes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const transactionMock = vi.fn();
const notifyBotMock = vi.fn(async () => true);
const fetchUcpMock = vi.fn();
const alertState = { lastSentAt: 0 };

vi.mock('../functions/src/utils/firebase.js', () => ({
    db: {
        ref: () => ({
            transaction: (updater) => transactionMock(updater),
            once: vi.fn(async () => ({ val: () => null })),
        }),
    },
    auth: { createCustomToken: vi.fn(async () => 'token') },
    timestamp: 0,
    admin: {},
}));
vi.mock('../functions/src/utils/helpers.js', () => ({
    notifyBot: (...args) => notifyBotMock(...args),
    sendWebhook: vi.fn(async () => true),
}));
vi.mock('../functions/src/utils/config.js', () => ({
    getConfig: () => ({}),
    getConfigValue: () => null,
}));
vi.mock('../functions/src/auth/ucpClient.js', () => ({
    fetchUcpUserProfile: (...args) => fetchUcpMock(...args),
}));

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});

beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    alertState.lastSentAt = 0;
    transactionMock.mockImplementation(async (updater) => {
        const current = alertState.lastSentAt ? { lastSentAt: alertState.lastSentAt } : null;
        const next = updater(current);
        if (next === undefined) return { committed: false };
        alertState.lastSentAt = next.lastSentAt;
        return { committed: true };
    });
    notifyBotMock.mockResolvedValue(true);
});

const okResponse = () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ user: { id: 43132, username: 'ItsMitch' } }),
});

describe('reportUcpOutage', () => {
    it('sends one dev-Discord embed saying sessions are kept, then throttles', async () => {
        const { reportUcpOutage } = await import('../functions/src/auth/ucpOutageAlert.js');

        const first = await reportUcpOutage({ reason: 'UCP unreachable after retries', detail: 'timed out' });
        expect(first).toEqual({ sent: true, throttled: false });
        expect(notifyBotMock).toHaveBeenCalledTimes(1);
        expect(notifyBotMock.mock.calls[0][0]).toBe('dev');
        const embed = notifyBotMock.mock.calls[0][1].embeds[0];
        expect(embed.title).toMatch(/UCP API Outage/i);
        expect(embed.description).toContain('NOT logged out');
        expect(alertState.lastSentAt).toBeGreaterThan(0);

        const second = await reportUcpOutage({ reason: 'again' });
        expect(second).toEqual({ sent: false, throttled: true });
        expect(notifyBotMock).toHaveBeenCalledTimes(1);
    });

    it('respects an RTDB cooldown from another instance', async () => {
        alertState.lastSentAt = Date.now() - 60 * 1000; // 1 minute ago
        const { reportUcpOutage } = await import('../functions/src/auth/ucpOutageAlert.js');

        const res = await reportUcpOutage({ reason: 'duplicate' });
        expect(res).toEqual({ sent: false, throttled: true });
        expect(notifyBotMock).not.toHaveBeenCalled();
    });
});

describe('validateGtaWorldAccessToken fail-open behavior', () => {
    it('keeps the session (throws unavailable) and alerts dev when UCP times out', async () => {
        fetchUcpMock.mockRejectedValueOnce(Object.assign(
            new Error('GTA World login servers are not responding right now. Please try again in a minute.'),
            { code: 'unavailable' }
        ));
        const { validateGtaWorldAccessToken } = await import('../functions/src/auth/tokenValidation.js');

        await expect(validateGtaWorldAccessToken('tok'))
            .rejects.toMatchObject({ code: 'unavailable' });

        expect(notifyBotMock).toHaveBeenCalledTimes(1);
        expect(notifyBotMock.mock.calls[0][0]).toBe('dev');
        expect(notifyBotMock.mock.calls[0][1].embeds[0].description).toContain('NOT logged out');
    });

    it('keeps the session and alerts dev on a Cloudflare HTML block (HTTP 403)', async () => {
        fetchUcpMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            headers: { get: () => 'text/html; charset=UTF-8' },
            text: async () => '<html><head><title>Just a moment...</title></head><body>cloudflare</body></html>',
        });
        const { validateGtaWorldAccessToken } = await import('../functions/src/auth/tokenValidation.js');

        await expect(validateGtaWorldAccessToken('tok'))
            .rejects.toMatchObject({ code: 'unavailable' });
        expect(notifyBotMock).toHaveBeenCalledTimes(1);
        expect(notifyBotMock.mock.calls[0][1].embeds[0].description).toMatch(/HTML\/challenge/);
    });

    it('keeps the session and alerts dev when UCP returns invalid JSON', async () => {
        fetchUcpMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            text: async () => '<html>oops</html>',
        });
        const { validateGtaWorldAccessToken } = await import('../functions/src/auth/tokenValidation.js');

        await expect(validateGtaWorldAccessToken('tok'))
            .rejects.toMatchObject({ code: 'unavailable' });
        expect(notifyBotMock).toHaveBeenCalledTimes(1);
        expect(notifyBotMock.mock.calls[0][1].embeds[0].description).toMatch(/invalid JSON/i);
    });

    it('still returns valid:false (no dev alert) for a genuine 401 invalid token', async () => {
        fetchUcpMock.mockResolvedValueOnce({
            ok: false,
            status: 401,
            headers: { get: () => 'application/json' },
            text: async () => '{"message":"Unauthenticated."}',
        });
        const { validateGtaWorldAccessToken } = await import('../functions/src/auth/tokenValidation.js');

        const res = await validateGtaWorldAccessToken('bad');
        expect(res).toMatchObject({ success: false, valid: false, status: 401 });
        expect(notifyBotMock).not.toHaveBeenCalled();
    });

    it('returns valid:true (no alert) when UCP responds normally', async () => {
        fetchUcpMock.mockResolvedValueOnce(okResponse());
        const { validateGtaWorldAccessToken } = await import('../functions/src/auth/tokenValidation.js');

        const res = await validateGtaWorldAccessToken('good');
        expect(res).toMatchObject({ success: true, valid: true });
        expect(res.user).toMatchObject({ id: 43132, username: 'ItsMitch' });
        expect(notifyBotMock).not.toHaveBeenCalled();
    });
});
