import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockGetIdToken, authState } = vi.hoisted(() => ({
    mockGetIdToken: vi.fn(),
    authState: { signedIn: true },
}));

vi.mock('../src/firebase', () => ({
    auth: {
        get currentUser() {
            return authState.signedIn ? { getIdToken: mockGetIdToken } : null;
        },
    },
}));
vi.mock('@sentry/react', () => ({ captureException: vi.fn() }));
// logging.js pulls the firebaseFunctions chain (callables); the upload utils
// only need reportHandledError, which the handled-errors suite covers live.
vi.mock('../src/utils/logging', () => ({ reportHandledError: vi.fn() }));

const { uploadImageToImgLink, uploadDataUrlToImgLink } = await import('../src/utils/imageUploadUtils');

const API_URL = 'https://api.frosty-dev.uk/api/image/upload';

const makeFile = (size = 16, name = 'xray.png') =>
    new File([new Uint8Array(size)], name, { type: 'image/png' });

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errJson = (status, body) => ({ ok: false, status, json: async () => body });

const lastFetchCall = () => {
    const mockFetch = globalThis.fetch;
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(API_URL);
    const init = mockFetch.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer test-id-token');
    return JSON.parse(init.body);
};

describe('imageUploadUtils (morgue-api)', () => {
    beforeEach(() => {
        authState.signedIn = true;
        mockGetIdToken.mockReset().mockResolvedValue('test-id-token');
        vi.stubGlobal('fetch', vi.fn());
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('returns the ImgLink url/thumb/viewer from the API', async () => {
        globalThis.fetch.mockResolvedValue(okJson({
            success: true,
            url: 'https://imglink.cc/cdn/abc123.png',
            thumb: 'https://imglink.cc/cdn/medium/abc123.webp',
            viewer: 'https://imglink.cc/i/abc123',
        }));

        const result = await uploadImageToImgLink(makeFile());

        expect(result).toEqual({
            url: 'https://imglink.cc/cdn/abc123.png',
            thumb: 'https://imglink.cc/cdn/medium/abc123.webp',
            viewer: 'https://imglink.cc/i/abc123',
        });
        const body = lastFetchCall();
        expect(typeof body.image).toBe('string');
        expect(body.image.length).toBeGreaterThan(0);
    });

    it('falls back to the full url when no thumbnail is returned', async () => {
        globalThis.fetch.mockResolvedValue(okJson({ success: true, url: 'https://imglink.cc/cdn/abc123.png' }));
        await expect(uploadImageToImgLink(makeFile())).resolves.toEqual({
            url: 'https://imglink.cc/cdn/abc123.png',
            thumb: 'https://imglink.cc/cdn/abc123.png',
            viewer: null,
        });
    });

    it('rejects oversized files before calling the API', async () => {
        await expect(uploadImageToImgLink(makeFile(5 * 1024 * 1024 + 1)))
            .rejects.toThrow(/too large/i);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('surfaces API errors (e.g. the hourly limit) to the caller', async () => {
        globalThis.fetch.mockResolvedValue(
            errJson(429, { success: false, error: "The image host's hourly upload limit has been reached." })
        );
        await expect(uploadImageToImgLink(makeFile()))
            .rejects.toThrow(/hourly upload limit/i);
    });

    it('treats a success response without a url as a failure', async () => {
        globalThis.fetch.mockResolvedValue(okJson({ success: false, error: 'storage limit reached' }));
        await expect(uploadImageToImgLink(makeFile())).rejects.toThrow(/storage limit reached/i);
    });

    it('requires a signed-in user', async () => {
        authState.signedIn = false;
        await expect(uploadImageToImgLink(makeFile())).rejects.toThrow(/signed in/i);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('uploads a data URL and strips the prefix', async () => {
        globalThis.fetch.mockResolvedValue(okJson({ success: true, url: 'https://imglink.cc/cdn/card.png' }));
        const dataUrl = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;

        const result = await uploadDataUrlToImgLink(dataUrl);

        expect(result.url).toBe('https://imglink.cc/cdn/card.png');
        expect(lastFetchCall().image).toBe(Buffer.from('fake-png-bytes').toString('base64'));
    });

    it('rejects a non-data-URL string', async () => {
        await expect(uploadDataUrlToImgLink('not-a-data-url')).rejects.toThrow(/valid data URL/i);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('translates an opaque NetworkError into an actionable message', async () => {
        globalThis.fetch.mockRejectedValue(
            new TypeError('NetworkError when attempting to fetch resource.')
        );
        await expect(uploadImageToImgLink(makeFile()))
            .rejects.toThrow(/smaller image|under ~5 MB/i);
    });

    it('translates Failed to fetch into an actionable message', async () => {
        globalThis.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
        await expect(uploadDataUrlToImgLink(`data:image/png;base64,${Buffer.from('x').toString('base64')}`))
            .rejects.toThrow(/check your connection/i);
    });

    it('names the size limit on an HTTP 413 without a JSON body', async () => {
        globalThis.fetch.mockResolvedValue({
            ok: false,
            status: 413,
            json: async () => { throw new Error('no json'); },
        });
        await expect(uploadImageToImgLink(makeFile())).rejects.toThrow(/under ~5 MB/i);
    });

    it('maps a 504 upstream timeout to a retryable slow-host message', async () => {
        globalThis.fetch.mockResolvedValue(
            errJson(504, { success: false, error: 'ImgLink upload timed out after 45s — the image host is slow right now.' })
        );
        await expect(uploadImageToImgLink(makeFile()))
            .rejects.toThrow(/image host is slow right now/i);
    });

    it('never surfaces the raw abort text on a 502 upstream abort', async () => {
        globalThis.fetch.mockResolvedValue(
            errJson(502, { success: false, error: 'This operation was aborted' })
        );
        await expect(uploadDataUrlToImgLink(`data:image/png;base64,${Buffer.from('x').toString('base64')}`))
            .rejects.toThrow(/image host is slow right now/i);
        await expect(uploadDataUrlToImgLink(`data:image/png;base64,${Buffer.from('x').toString('base64')}`))
            .rejects.not.toThrow(/aborted/i);
    });

    it('maps a client-side fetch abort to a timeout message', async () => {
        const abortErr = new DOMException('This operation was aborted', 'AbortError');
        globalThis.fetch.mockRejectedValue(abortErr);
        await expect(uploadImageToImgLink(makeFile()))
            .rejects.toThrow(/image host is slow right now/i);
    });
});
