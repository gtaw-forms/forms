/**
 * Self-healing must respect terminal states (skipped / cancelled / denied).
 *
 * Live incident: #10507 was marked DUPLICATE (Case #564, Sorrentino/Gaeta —
 * already completed as #559/#560) and skipped, but the monitor's assignment
 * reply retry re-announced it on the case thread at 00:17 and the mass V2
 * watcher rebuilt the collapsed panel. Skipped requests are never active
 * work: no thread replies, no panel rebuilds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../discord-bot/services/forumClient.js', () => {
    const calls = { reply: [] };
    const client = {
        calls,
        ensureBrowser: async () => {},
        login: async () => {},
        replyToTopic: async (...args) => { calls.reply.push(args); return { ok: true }; },
        getGroupMembers: async () => [],
    };
    return { getForumClient: () => client, __client: client };
});

const { retryFailedAssignmentReplies } = await import('../discord-bot/services/autopsyRequestMonitor.js');
const { refreshMassPanelV2 } = await import('../discord-bot/services/massPanelV2.js');
const { refreshMassPanel } = await import('../discord-bot/services/massAssignmentPanel.js');
const sharedForum = (await import('../discord-bot/services/forumClient.js')).__client;

function makeDb(entry) {
    const writes = [];
    const node = (path) => ({
        once: async () => ({ exists: () => true, val: () => entry }),
        set: async (v) => { writes.push({ path, v }); },
        update: async (v) => { writes.push({ path, v }); },
        child: (p) => node(`${path}/${p}`),
    });
    return { db: { ref: (p) => node(p) }, writes };
}

beforeEach(() => {
    vi.clearAllMocks();
    sharedForum.calls.reply.length = 0;
});

describe('terminal-state self-heal guards (#10507)', () => {
    it('retryFailedAssignmentReplies skips a skipped request missing its reply status', async () => {
        const entry = {
            assignedTo: 'Anne Carter, Elena Hill',
            caseTopicId: 10508,
            caseTitle: 'Case 564 - A + B (2 bodies) [LSSD] - ASSIGNED',
            caseState: 'skipped',
        };
        const { db, writes } = makeDb(null);
        await retryFailedAssignmentReplies(db, { entries: { 10507: entry }, memberList: [] });
        expect(sharedForum.calls.reply).toHaveLength(0);
        expect(writes).toHaveLength(0);
    });

    it('retryFailedAssignmentReplies still retries a live request missing its reply status', async () => {
        const entry = {
            assignedTo: 'Anne Carter',
            caseTopicId: 10508,
            caseTitle: 'Case 564 - X - Anne Carter',
        };
        const { db } = makeDb(null);
        await retryFailedAssignmentReplies(db, { entries: { 10507: entry }, memberList: [] });
        expect(sharedForum.calls.reply).toHaveLength(1);
        expect(sharedForum.calls.reply[0][0]).toBe(10508);
    });

    it('refreshMassPanelV2 refuses a skipped collection without touching the message', async () => {
        const entry = {
            caseState: 'skipped',
            massPanelV2: { panelId: 'vxxx', channelId: 'c1', messageId: 'm1' },
            cases: { 0: { assignedTo: 'Anne Carter' } },
        };
        const { db } = makeDb(entry);
        const res = await refreshMassPanelV2(db, null, '10507');
        expect(res).toMatchObject({ refreshed: false, reason: 'terminal' });
    });

    it('refreshMassPanel refuses a skipped collection without touching the message', async () => {
        const entry = {
            caseState: 'skipped',
            massPanel: { panelId: 'mxxx', channelId: 'c1', messageId: 'm1' },
            cases: { 0: { assignedTo: 'Anne Carter' } },
        };
        const { db } = makeDb(entry);
        const res = await refreshMassPanel(db, null, '10507');
        expect(res).toMatchObject({ refreshed: false, reason: 'terminal' });
    });
});
