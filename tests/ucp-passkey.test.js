import { describe, it, expect } from 'vitest';
import { computeNextPasskeySignCount } from '../discord-bot/services/ucpPasskey.js';

describe('computeNextPasskeySignCount', () => {
    it('always advances past the stored counter and current time', () => {
        const now = 1_790_000_000_000;
        const next = computeNextPasskeySignCount(1, now);
        expect(next).toBeGreaterThan(1);
        expect(next).toBe(Math.floor(now / 1000) + 1000);
    });

    it('stays above a large stored counter even when the clock is earlier', () => {
        expect(computeNextPasskeySignCount(1_800_000_000, 1_790_000_000_000)).toBe(1_800_001_000);
    });
});
