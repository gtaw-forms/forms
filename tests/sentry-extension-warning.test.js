import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@sentry/react', () => ({
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    lastEventId: () => null,
}));

const { triggerWebhookProxyMock, triggerLogClientErrorMock } = vi.hoisted(() => ({
    triggerWebhookProxyMock: vi.fn(),
    triggerLogClientErrorMock: vi.fn(),
}));
vi.mock('../src/services/firebaseFunctions', () => ({
    triggerWebhookProxy: triggerWebhookProxyMock,
    triggerLogClientError: triggerLogClientErrorMock,
}));

const logging = await import('../src/utils/logging');
const { isSentryExtensionWarning, sendDiscordErrorWebhook, initConsoleInterceptor } = logging;

const WARNING = '[Sentry] You cannot use Sentry.init() in a browser extension, see: https://docs.sentry.io/platforms/javascript/best-practices/browser-extensions/';

describe('isSentryExtensionWarning', () => {
    it('matches the Sentry browser-extension self-warning, with or without the console prefix', () => {
        expect(isSentryExtensionWarning(WARNING)).toBe(true);
        expect(isSentryExtensionWarning(`[Console Error] ${WARNING}`)).toBe(true);
        expect(isSentryExtensionWarning(new Error(WARNING))).toBe(true);
    });

    it('does not match ordinary Sentry or application errors', () => {
        expect(isSentryExtensionWarning('[Sentry] Failed to load envelope')).toBe(false);
        expect(isSentryExtensionWarning('Unhandled Application Error')).toBe(false);
        expect(isSentryExtensionWarning('')).toBe(false);
    });
});

describe('Sentry extension warning suppression', () => {
    beforeEach(() => {
        triggerWebhookProxyMock.mockReset().mockResolvedValue({});
        triggerLogClientErrorMock.mockReset().mockResolvedValue({});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('sendDiscordErrorWebhook drops it without paging Discord or archiving', async () => {
        sendDiscordErrorWebhook({ message: WARNING, source: 'Console Interceptor' }, true);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(triggerWebhookProxyMock).not.toHaveBeenCalled();
        expect(triggerLogClientErrorMock).not.toHaveBeenCalled();
    });

    it('console interceptor keeps it in the console but does not forward it', async () => {
        initConsoleInterceptor(() => true);
        console.error(WARNING);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(triggerWebhookProxyMock).not.toHaveBeenCalled();
        expect(triggerLogClientErrorMock).not.toHaveBeenCalled();
    });
});
