/**
 * Server-side faction sync single-flight (2026-12-16 duplicate-embed
 * incident): concurrent syncFactionMembers calls (even 'manual') must join
 * one run so UCP is scraped and the Discord success embed posted once.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const once = vi.fn();
const set = vi.fn(async () => {});
const update = vi.fn(async () => {});
const notifyBot = vi.fn(async () => {});

vi.mock('../functions/src/utils/firebase.js', () => ({
    db: {
        ref: () => ({ once, set, update }),
    },
}));
vi.mock('../functions/src/utils/helpers.js', () => ({
    notifyBot: (...args) => notifyBot(...args),
}));

const { syncFactionMembers } = await import('../functions/src/maintenance/factionSync.js');

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});

const ROSTER_PAYLOAD = {
    roster: [{
        characterId: 5573,
        characterName: 'Alyson Frost',
        rankName: 'Supervisor Medical Examiner -',
        rank: 3,
        lastDutyAt: null,
        lastLoginAt: null,
        abas: 10,
    }],
    memberCount: 117,
    fetchedAt: '2026-12-16T13:21:05.910Z',
};

const makeResponse = (payload = ROSTER_PAYLOAD) => ({
    ok: true,
    json: async () => payload,
    text: async () => '',
});

beforeEach(() => {
    vi.clearAllMocks();
    process.env.MORGUE_API_KEY = 'test-key';
    // Existing roster matches the transformed payload → no RTDB writes.
    once.mockResolvedValue({
        val: () => ({
            5573: {
                characterName: 'Alyson Frost',
                rank: 'Supervisor Medical Examiner',
                scriptRank: 3,
                lastDuty: null,
                lastOnline: null,
                activity: '10',
                discordName: null,
                discord: null,
            },
        }),
    });
    global.fetch = vi.fn(async () => makeResponse());
});

describe('syncFactionMembers single-flight', () => {
    it('joins concurrent manual calls into one run and one success embed', async () => {
        let releaseFetch;
        const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
        global.fetch = vi.fn(async () => {
            await fetchGate;
            return makeResponse();
        });

        const a = syncFactionMembers('manual');
        const b = syncFactionMembers('manual');

        expect(global.fetch).toHaveBeenCalledTimes(1);
        releaseFetch();
        const [resA, resB] = await Promise.all([a, b]);

        expect(resA).toEqual({ success: true, count: 1 });
        expect(resB).toBe(resA);
        expect(notifyBot).toHaveBeenCalledTimes(1);
        expect(notifyBot.mock.calls[0][1].embeds[0].title).toBe('Faction Member Sync Successful');
    });

    it('clears the in-flight slot after completion so a later explicit sync runs again', async () => {
        await syncFactionMembers('manual');
        await syncFactionMembers('manual');
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(notifyBot).toHaveBeenCalledTimes(2);
    });

    it('clears the in-flight slot after a failed run so retries work', async () => {
        global.fetch = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'upstream down' })
            .mockResolvedValueOnce(makeResponse());

        const failed = await syncFactionMembers('manual');
        expect(failed).toMatchObject({ success: false });
        const retried = await syncFactionMembers('manual');
        expect(retried).toEqual({ success: true, count: 1 });
    });
});
