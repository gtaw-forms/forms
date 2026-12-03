import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@sentry/react', () => ({
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    lastEventId: () => null,
}));

const { triggerWebhookProxyMock } = vi.hoisted(() => ({
    triggerWebhookProxyMock: vi.fn(),
}));
vi.mock('../src/services/firebaseFunctions', () => ({
    triggerWebhookProxy: triggerWebhookProxyMock,
}));

const logging = await import('../src/utils/logging');
const { isSystemError, reportHandledError, initConsoleInterceptor } = logging;

describe('isSystemError', () => {
    it.each([
        ['NetworkError when attempting to fetch resource. (api.frosty-dev.uk)'],
        ['Failed to fetch'],
        ['Load failed'],
        ['Image upload failed: the image host returned HTTP 502'],
        ['Image upload failed: the image host returned HTTP 500'],
        ['ImgLink upload failed: quota exceeded'],
        ['storage limit reached on the host'],
    ])('treats %j as a system error', (message) => {
        expect(isSystemError(new Error(message))).toBe(true);
        expect(isSystemError(message)).toBe(true);
    });

    it.each([
        ['Image is too large (6.2 MB). Please use an image under ~5 MB.'],
        ['Image upload failed: the image exceeds the server upload limit — use an image under ~5 MB'],
        ['Image data is not a valid data URL.'],
        ['You must be signed in to upload images.'],
        ['Image upload failed: the image host returned HTTP 413'],
        ['Image upload failed: the image host returned HTTP 401'],
        ['Authentication required (Bearer Firebase ID token or x-api-key).'],
        ['ImgLink upload failed: Unsupported image format. Use PNG, JPG, GIF.'],
    ])('treats %j as a user error', (message) => {
        expect(isSystemError(new Error(message))).toBe(false);
        expect(isSystemError(message)).toBe(false);
    });

    it('fails visible on unknown handled failures', () => {
        expect(isSystemError(new Error('Something completely unexpected'))).toBe(true);
    });
});

describe('reportHandledError', () => {
    beforeEach(() => {
        triggerWebhookProxyMock.mockReset().mockResolvedValue({});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('forwards system errors to Discord (and Sentry)', async () => {
        const err = new TypeError('NetworkError when attempting to fetch resource.');
        reportHandledError(err, { context: 'handled-errors-test-system' });

        const Sentry = await import('@sentry/react');
        expect(Sentry.captureException).toHaveBeenCalledWith(
            err,
            expect.objectContaining({ extra: expect.objectContaining({ handled: true }) })
        );
        await vi.waitFor(() => {
            expect(triggerWebhookProxyMock).toHaveBeenCalledWith(
                'error',
                expect.objectContaining({ embeds: expect.any(Array) })
            );
        });
    });

    it('keeps user errors Sentry-only', async () => {
        const err = new Error('Image is too large (6.2 MB). Please use an image under ~5 MB.');
        reportHandledError(err, { context: 'handled-errors-test-user' });

        const Sentry = await import('@sentry/react');
        expect(Sentry.captureException).toHaveBeenCalledWith(err, expect.anything());
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(triggerWebhookProxyMock).not.toHaveBeenCalled();
    });
});

describe('console interceptor with system-error detection', () => {
    beforeEach(() => {
        triggerWebhookProxyMock.mockReset().mockResolvedValue({});
    });

    it('forwards system console.errors and skips user-error ones', async () => {
        initConsoleInterceptor(() => false);
        const originalError = console.error;

        console.error('[Upload] ImgLink upload failed system-probe-1:', new TypeError('NetworkError test'));
        // The error queue spaces posts 2s apart, so allow for the cooldown
        // from the earlier reportHandledError post in this file.
        await vi.waitFor(() => {
            expect(triggerWebhookProxyMock).toHaveBeenCalled();
        }, { timeout: 8000 });

        triggerWebhookProxyMock.mockClear();
        console.error('Image is too large user-probe-1 (6.2 MB). Please use an image under ~5 MB.');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(triggerWebhookProxyMock).not.toHaveBeenCalled();

        expect(console.error).toBe(originalError); // still intercepted, no crash
    });
});
