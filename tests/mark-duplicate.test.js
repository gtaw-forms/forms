/**
 * Shared duplicate-marking core (`performMarkDuplicate`,
 * discord-bot/services/markDuplicate.js).
 *
 * Contract the panels and /mark-duplicate rely on:
 *  - a DUPLICATE notice is posted to the case thread (f=266) unless dryRun;
 *  - the request (and every body on it) is marked skipped with a skipReason,
 *    and every assigned ME is freed via clearAssignment;
 *  - errors come back as {ok:false} instead of throwing (deferred
 *    interactions must always be able to answer);
 *  - dryRun validates and previews but writes nothing anywhere.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../discord-bot/services/autopsyRotation.js', () => ({
    clearAssignment: vi.fn(async () => {}),
}));
vi.mock('../discord-bot/services/forumClient.js', () => ({
    getForumClient: () => { throw new Error('shared forum client must not be used in tests'); },
}));

const { performMarkDuplicate } = await import('../discord-bot/services/markDuplicate.js');
const { clearAssignment } = await import('../discord-bot/services/autopsyRotation.js');

process.env.FORUM_BASE_URL = 'https://phmc.test';

function makeDb(entry) {
    const writes = [];
    const node = (path) => ({
        once: async () => ({ exists: () => true, val: () => (path === 'autopsy-requested/T1' ? entry : null) }),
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

beforeEach(() => {
    vi.clearAllMocks();
});

describe('performMarkDuplicate', () => {
    it('marks a single request: thread notice, skip, rotation freed', async () => {
        const entry = {
            assignedTo: 'Anne Carter',
            caseTopicId: 555,
            caseTitle: 'Case 12 - John Doe ((JD)) [LSPD] - Anne Carter',
            caseNum: '12',
            name: 'John Doe',
            oocName: 'JD',
        };
        const { db, writes } = makeDb(entry);
        const forum = makeForumClient();

        const res = await performMarkDuplicate({ db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #9', markedBy: 'Sup#1' });

        expect(res.ok).toBe(true);
        expect(res.bodies).toEqual([{ name: 'John Doe', ooc: 'JD' }]);
        expect(res.mes).toEqual(['Anne Carter']);
        expect(res.threadOk).toBe(true);
        expect(forum.calls.reply[0][0]).toBe('555');
        expect(forum.calls.reply[0][1]).toBe(266);
        expect(forum.calls.reply[0][2]).toContain('Case #9');
        const skip = writes.find((w) => w.path === 'autopsy-requested/T1');
        expect(skip.v).toMatchObject({ caseState: 'skipped' });
        expect(String(skip.v.skipReason)).toContain('Case #9');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Anne Carter', 'T1');
    });

    it('marks every body of a multi collection and skips the top level', async () => {
        const entry = {
            assignedTo: 'Anne Carter, Elena Hill',
            caseTopicId: 10508,
            caseNum: '564',
            caseTitle: 'Case 564 - A + B (2 bodies) [LSSD] - ASSIGNED',
            caseState: 'multi',
            cases: {
                0: { assignedTo: 'Anne Carter', name: 'Anthony Sorrentino' },
                1: { assignedTo: 'Elena Hill', name: 'Charles Gaeta' },
            },
        };
        const { db, writes } = makeDb(entry);
        const forum = makeForumClient();

        const res = await performMarkDuplicate({ db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #559 + #560' });

        expect(res.ok).toBe(true);
        expect(res.bodies).toHaveLength(2);
        expect(res.mes).toEqual(['Anne Carter', 'Elena Hill']);
        const paths = writes.map((w) => w.path);
        expect(paths).toContain('autopsy-requested/T1');
        expect(paths).toContain('autopsy-requested/T1/cases/0');
        expect(paths).toContain('autopsy-requested/T1/cases/1');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Anne Carter', 'T1');
        expect(clearAssignment).toHaveBeenCalledWith(db, 'Elena Hill', 'T1');
    });

    it('refuses without a duplicate target and writes nothing', async () => {
        const { db, writes } = makeDb({ assignedTo: 'Anne Carter', caseTopicId: 1 });
        const forum = makeForumClient();
        const res = await performMarkDuplicate({ db, forumClient: forum, topicId: 'T1', duplicateOf: '  ' });
        expect(res.ok).toBe(false);
        expect(writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
        expect(clearAssignment).not.toHaveBeenCalled();
    });

    it('refuses completed or already-skipped requests', async () => {
        const forum = makeForumClient();
        const done = makeDb({ completedAt: '2026-11-17T00:00:00.000Z', caseTopicId: 1 });
        expect((await performMarkDuplicate({ db: done.db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #1' })).ok).toBe(false);
        expect(done.writes).toHaveLength(0);
        const skipped = makeDb({ caseState: 'skipped', caseTopicId: 1 });
        expect((await performMarkDuplicate({ db: skipped.db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #1' })).ok).toBe(false);
        expect(skipped.writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
    });

    it('still skips when the thread reply fails', async () => {
        const { db, writes } = makeDb({ assignedTo: 'Anne Carter', caseTopicId: 555, name: 'X' });
        const forum = makeForumClient(false);
        const res = await performMarkDuplicate({ db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #9' });
        expect(res.ok).toBe(true);
        expect(res.threadOk).toBe(false);
        expect(writes.some((w) => w.path === 'autopsy-requested/T1' && w.v.caseState === 'skipped')).toBe(true);
    });

    it('dry run validates and previews but writes nothing anywhere', async () => {
        const { db, writes } = makeDb({ assignedTo: 'Anne Carter', caseTopicId: 555, name: 'X', caseNum: '7' });
        const forum = makeForumClient();
        const res = await performMarkDuplicate({ db, forumClient: forum, topicId: 'T1', duplicateOf: 'Case #9', dryRun: true });
        expect(res).toMatchObject({ ok: true, dryRun: true });
        expect(writes).toHaveLength(0);
        expect(forum.calls.reply).toHaveLength(0);
        expect(clearAssignment).not.toHaveBeenCalled();
    });
});
