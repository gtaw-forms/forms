/**
 * Denial core (`performMarkDenied`, `buildDenialBbcode`,
 * discord-bot/services/markDenied.js) + the locked-badge OAuth helper
 * (`resolveOAuthCharacterId`, src/utils/autopsyRequest.js).
 *
 * Contract the Reject buttons and /mark-denied rely on:
 *  - a DENIAL notice is posted to the case thread (f=266) unless dryRun;
 *  - the request (and every body on it) is marked denied with a denyReason,
 *    and every assigned ME is freed via clearAssignment (nothing deleted);
 *  - errors come back as {ok:false} instead of throwing;
 *  - dryRun validates and previews but writes nothing anywhere.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../discord-bot/services/autopsyRotation.js', () => ({
    clearAssignment: vi.fn(async () => {}),
}));
vi.mock('../discord-bot/services/forumClient.js', () => ({
    getForumClient: () => { throw new Error('shared forum client must not be used in tests'); },
}));

const { performMarkDenied, buildDenialBbcode } = await import('../discord-bot/services/markDenied.js');
const { clearAssignment } = await import('../discord-bot/services/autopsyRotation.js');
const { resolveOAuthCharacterId, SYNOPSIS_MIN_CHARS } = await import('../src/utils/autopsyRequest.js');

process.env.FORUM_BASE_URL = 'https://phmc.test';

function makeDb(entry, key = 'T1') {
    const writes = [];
    const node = (path) => ({
        once: async () => ({ exists: () => true, val: () => (path === `autopsy-requested/${key}` ? entry : null) }),
        set: async (v) => { writes.push({ path, v }); },
        update: async (v) => { writes.push({ path, v }); },
        child: (p) => node(`${path}/${p}`),
    });
    return { db: { ref: (p) => node(p) }, writes };
}

function makeForumClient(ok = true) {
    const calls = { reply: [] };
    return {
        calls,
        ensureBrowser: async () => {},
        login: async () => {},
        replyToTopic: async (...args) => { calls.reply.push(args); return ok ? { ok: true, url: 'https://phmc.test/viewtopic.php?p=1#p1' } : { ok: false }; },
    };
}

const ENTRY = () => ({
    assignedTo: 'Eun Jae',
    caseTopicId: 10539,
    caseTitle: 'Case 569 - Unknown ((Roscoe Agbayani)) [LSSD] - Eun Jae',
    caseNum: '569',
    name: 'Unknown',
    oocName: 'Roscoe Agbayani',
    parsed: { requesterName: 'Raul Figueroa' },
});

beforeEach(() => {
    vi.clearAllMocks();
});

describe('performMarkDenied', () => {
    it('denies a single request: denial notice, denied state, rotation freed', async () => {
        const { db, writes } = makeDb(ENTRY(), '10538');
        const forum = makeForumClient();
        const reasons = ['Failure to provide a Badge Number', 'Failure to provide a work cell number'];

        const res = await performMarkDenied({ db, forumClient: forum, topicId: '10538', reasons, markedBy: 'Sup#1', signers: ['Anne Carter - Chief Medical Examiner-Coroner'] });

        expect(res.ok).toBe(true);
        expect(res.bodies).toEqual([{ name: 'Unknown', ooc: 'Roscoe Agbayani' }]);
        expect(res.mes).toEqual(['Eun Jae']);
        expect(res.threadOk).toBe(true);
        // Denials speak to the requester: the REQUEST topic (f=265), never
        // the internal case thread (f=266).
        expect(forum.calls.reply[0][0]).toBe('10538');
        expect(forum.calls.reply[0][1]).toBe(265);
        expect(forum.calls.reply[0][2]).toContain('Autopsy Request - Denied');
        expect(forum.calls.reply[0][2]).toContain('Raul Figueroa');
        expect(forum.calls.reply[0][2]).toContain('Failure to provide a work cell number');
        const deny = writes.find((w) => w.path === 'autopsy-requested/10538');
        expect(deny.v).toMatchObject({ caseState: 'denied' });
        expect(String(deny.v.denyReason)).toContain('Failure to provide a Badge Number');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Eun Jae', '10538');
    });

    it('denies every body of a multi collection', async () => {
        const { db, writes } = makeDb({
            caseTopicId: 10508,
            caseNum: '564',
            caseState: 'multi',
            cases: {
                0: { assignedTo: 'Anne Carter', name: 'Anthony Sorrentino' },
                1: { assignedTo: 'Elena Hill', name: 'Charles Gaeta' },
            },
        }, '10507');
        const forum = makeForumClient();

        const res = await performMarkDenied({ db, forumClient: forum, topicId: '10507', reasons: ['No badge'] });

        expect(res.ok).toBe(true);
        expect(res.bodies).toHaveLength(2);
        expect(forum.calls.reply[0][0]).toBe('10507');
        expect(forum.calls.reply[0][1]).toBe(265);
        const paths = writes.map((w) => w.path);
        expect(paths).toContain('autopsy-requested/10507');
        expect(paths).toContain('autopsy-requested/10507/cases/0');
        expect(paths).toContain('autopsy-requested/10507/cases/1');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Anne Carter', '10507');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Elena Hill', '10507');
    });

    it('refuses without reasons and writes nothing', async () => {
        const { db, writes } = makeDb(ENTRY());
        const forum = makeForumClient();
        const res = await performMarkDenied({ db, forumClient: forum, topicId: 'T1', reasons: [] });
        expect(res.ok).toBe(false);
        expect(writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
        expect(clearAssignment).not.toHaveBeenCalled();
    });

    it('refuses completed or already-denied requests', async () => {
        const forum = makeForumClient();
        const done = makeDb({ completedAt: '2026-12-08T00:00:00.000Z', caseTopicId: 1 });
        expect((await performMarkDenied({ db: done.db, forumClient: forum, topicId: 'T1', reasons: ['x'] })).ok).toBe(false);
        expect(done.writes).toHaveLength(0);
        const denied = makeDb({ caseState: 'denied', caseTopicId: 1 });
        expect((await performMarkDenied({ db: denied.db, forumClient: forum, topicId: 'T1', reasons: ['x'] })).ok).toBe(false);
        expect(denied.writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
    });

    it('still denies when the thread reply fails', async () => {
        const { db, writes } = makeDb({ assignedTo: 'Eun Jae', caseTopicId: 10539, name: 'X' }, '10539');
        const forum = makeForumClient(false);
        const res = await performMarkDenied({ db, forumClient: forum, topicId: '10539', reasons: ['No badge'] });
        expect(res.ok).toBe(true);
        expect(res.threadOk).toBe(false);
        expect(writes.some((w) => w.path === 'autopsy-requested/10539' && w.v.caseState === 'denied')).toBe(true);
    });

    it('dry run validates and previews but writes nothing anywhere', async () => {
        const { db, writes } = makeDb({ assignedTo: 'Eun Jae', caseTopicId: 10539, name: 'X', caseNum: '569' }, '10540');
        const forum = makeForumClient();
        const res = await performMarkDenied({ db, forumClient: forum, topicId: '10540', reasons: ['No badge'], dryRun: true });
        expect(res).toMatchObject({ ok: true, dryRun: true });
        expect(writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
        expect(clearAssignment).not.toHaveBeenCalled();
    });
});

describe('buildDenialBbcode', () => {
    it('renders the leadership template with reasons and joint signers', () => {
        const bb = buildDenialBbcode({
            requesterName: 'Raul Figueroa',
            caseName: 'Case 569 - Unknown ((Roscoe Agbayani))',
            dateStr: '09/DEC/2026',
            reasons: ['Failure to provide a Badge Number', 'Failure to provide a work cell number'],
            signers: ['Anne Carter - Chief Medical Examiner-Coroner', 'Arthur Blackwood - Deputy Chief Medical Examiner-Coroner'],
        });
        expect(bb).toContain('Autopsy Request - Denied');
        expect(bb).toContain('Dear Raul Figueroa');
        expect(bb).toContain('09/DEC/2026');
        expect(bb).toContain('[*] Failure to provide a Badge Number');
        expect(bb).toContain('[*] Failure to provide a work cell number');
        expect(bb).toContain('[bold]Dr. Anne Carter[/bold]');
        expect(bb).toContain('Chief Medical Examiner-Coroner');
        expect(bb).toContain('[bold]Dr. Arthur Blackwood[/bold]');
        expect(bb).toContain('Deputy Chief Medical Examiner-Coroner');
        expect(bb).toContain('Pillbox Hill Medical Center');
    });
});

describe('resolveOAuthCharacterId', () => {
    it('uses the OAuth character id, never the member (account) id', () => {
        const user = { character: [{ id: 12154, memberid: 43132, firstname: 'Kelly', lastname: 'Rhodes' }] };
        expect(resolveOAuthCharacterId(user)).toBe('12154');
    });

    it('prefers the active character, then the faction character', () => {
        expect(resolveOAuthCharacterId({
            activeCharacter: { characterId: '156863' },
            faction: { characterId: '999' },
            character: [{ id: 12154, memberid: 43132 }],
        })).toBe('156863');
        expect(resolveOAuthCharacterId({ faction: { characterId: 777 } })).toBe('777');
    });

    it('returns empty when no numeric character id exists', () => {
        expect(resolveOAuthCharacterId(null)).toBe('');
        expect(resolveOAuthCharacterId({})).toBe('');
        expect(resolveOAuthCharacterId({ character: [{ memberid: 43132 }] })).toBe('');
    });

    it('enforces a 100-character synopsis minimum', () => {
        expect(SYNOPSIS_MIN_CHARS).toBe(100);
    });
});
