/**
 * VPS-local image fallback (`uploadImageToImgLink`,
 * discord-bot/services/imageUpload.js).
 *
 * Contract the map modal (and every other uploader) relies on:
 *  - healthy ImgLink (fast 200) → ImgLink URL, nothing written locally;
 *  - hung ImgLink (aborted at the 5s race budget), unreachable host, or
 *    upstream 5xx/429 → filed locally, public frosty-dev URL + fallback flag;
 *  - upstream 4xx (bad key, rejected content) → throws, nothing local
 *    (a local copy would mask a config problem).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01]);

let localDir;
const OLD_ENV = { ...process.env };

const { uploadImageToImgLink } = await import('../discord-bot/services/imageUpload.js');

const localFiles = () => readdirSync(localDir);

beforeEach(() => {
    localDir = mkdtempSync(join(tmpdir(), 'phmc-img-'));
    process.env.PHMC_LOCAL_IMAGE_DIR = localDir;
    process.env.PHMC_PUBLIC_IMAGE_BASE = 'https://img.test/api/image';
    process.env.IMGLINK_API_KEY = 'test-key';
    vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
    process.env = { ...OLD_ENV };
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(localDir, { recursive: true, force: true });
});

describe('uploadImageToImgLink VPS fallback', () => {
    it('returns the ImgLink URL and writes nothing locally when healthy', async () => {
        globalThis.fetch.mockResolvedValue({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ success: true, url: 'https://imglink.cc/cdn/abc.png', id: '1' }),
        });
        const result = await uploadImageToImgLink(PNG);
        expect(result.url).toBe('https://imglink.cc/cdn/abc.png');
        expect(result.fallback).toBeUndefined();
        expect(localFiles()).toEqual([]);
    });

    it('files locally when ImgLink hangs past the race budget', async () => {
        vi.useFakeTimers();
        // Realistic hung upstream: only settles when WE abort it.
        globalThis.fetch.mockImplementation((_url, { signal } = {}) => new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () =>
                reject(new DOMException('This operation was aborted', 'AbortError')));
        }));
        const pending = uploadImageToImgLink(PNG);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await pending;
        expect(result.fallback).toBe(true);
        expect(result.url).toMatch(/^https:\/\/img\.test\/api\/image\/[0-9a-f]{32}\.png$/);
        const [name] = localFiles();
        expect(name).toMatch(/^[0-9a-f]{32}\.png$/);
        expect(await readFile(join(localDir, name))).toEqual(PNG);
    });

    it('files locally when ImgLink is unreachable', async () => {
        globalThis.fetch.mockRejectedValue(new TypeError('fetch failed'));
        const result = await uploadImageToImgLink(PNG);
        expect(result.fallback).toBe(true);
        expect(result.url).toContain('https://img.test/api/image/');
        expect(localFiles()).toHaveLength(1);
    });

    it.each([500, 502, 429])('files locally on upstream HTTP %s', async (status) => {
        globalThis.fetch.mockResolvedValue({
            ok: false, status, text: async () => JSON.stringify({ error: 'upstream broke' }),
        });
        const result = await uploadImageToImgLink(PNG);
        expect(result.fallback).toBe(true);
        expect(localFiles()).toHaveLength(1);
    });

    it('throws without writing locally on upstream 4xx', async () => {
        globalThis.fetch.mockResolvedValue({
            ok: false, status: 400, text: async () => JSON.stringify({ error: 'bad request' }),
        });
        await expect(uploadImageToImgLink(PNG)).rejects.toThrow(/ImgLink upload failed/);
        expect(localFiles()).toEqual([]);
    });
});
