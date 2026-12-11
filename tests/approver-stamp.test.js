/**
 * Approver footer stamping at release: per-body "Rank FullName" resolution,
 * persisted BBCode rewrites, and in-place edits of the posted f=266 replies.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clearApproverCache } from '../discord-bot/services/approverIdentity.js';
import {
    stampApproverFooters,
    editStampedCaseReplies,
} from '../discord-bot/services/deployAutopsyReply.js';

const FOOT = '[bold]Approved by:[/bold]\nSupervising Medical Examiner A.F';
const bbFor = (name) => `[bold]Opinion:[/bold]\nX[br][/br]\n[bold]Performed by:[/bold]\n${name} [br][/br]\n${FOOT}[/justify][/divbox]`;

const MEMBERS = {
    101: { characterName: 'Jade Stewart', rank: 'Hospital Vice President', discord: 'discord-1' },
    102: { characterName: 'Alyson Frost', rank: 'Supervising Medical Examiner', discord: 'discord-2' },
};

// Fake Admin RTDB: ref(path) serves fixture nodes; child(path).set records writes.
const DM = { 'jade stewart': 'discord-1', 'alyson frost': 'discord-2' };
const fakeDb = (nodes = {}, writes = []) => ({
    ref: (path) => ({
        once: async () => {
            const v = path === 'autopsy-requests/discord-members' ? (nodes[path] ?? DM) : nodes[path];
            return { exists: () => v != null, val: () => v ?? null };
        },
        child: (sub) => ({
            set: async (v) => { writes.push({ path: `${path}/${sub}`, value: v }); },
            update: async (v) => { writes.push({ path: `${path}/${sub}`, value: v, update: true }); },
        }),
    }),
});

beforeEach(() => clearApproverCache());

describe('stampApproverFooters', () => {
    const entry = {
        caseTopicId: '10531',
        cases: {
            0: {
                completedBbCode: bbFor('Alyson Frost'), replyPostId: '9001', caseTopicId: '10531',
                auditState: 'approved', audit: { state: 'approved', decidedByDiscordId: 'discord-1', decidedBy: 'jadey' },
            },
            1: {
                // Approved but no posted reply yet — nothing to stamp.
                completedBbCode: bbFor('Emilia Mendoza'), replyPostId: null,
                auditState: 'approved', audit: { state: 'approved', decidedByDiscordId: 'discord-2' },
            },
            2: {
                // Not decided — skipped even with a posted reply.
                completedBbCode: bbFor('Sarah Bell'), replyPostId: '9003',
                auditState: 'pending', audit: { state: 'pending' },
            },
        },
    };

    it('stamps each approved posted body with its own approver and persists first', async () => {
        const writes = [];
        const db = fakeDb({ 'factions/364/members': MEMBERS }, writes);
        const { releaseBbCode, edits } = await stampApproverFooters({
            db, rootRef: db.ref('autopsy-requested/10531'), entry, idx: 0,
            actor: { discordId: 'discord-1', name: 'jadey' },
        });
        expect(releaseBbCode).toContain('Hospital Vice President Jade Stewart');
        expect(releaseBbCode).not.toContain('Supervising Medical Examiner A.F');
        expect(writes).toHaveLength(1);
        expect(writes[0].path).toBe('autopsy-requested/10531/cases/0/completedBbCode');
        expect(writes[0].value).toBe(releaseBbCode);
        expect(edits).toHaveLength(1);
        expect(edits[0]).toMatchObject({ key: '0', topicId: '10531', postId: '9001' });
    });

    it('is a no-op when every footer is already stamped (idempotent)', async () => {
        const stamped = {
            ...entry,
            cases: {
                0: { ...entry.cases[0], completedBbCode: bbFor('Alyson Frost').replace(/Supervising Medical Examiner A\.F/, 'Hospital Vice President Jade Stewart') },
            },
        };
        const writes = [];
        const db = fakeDb({ 'factions/364/members': MEMBERS }, writes);
        const { edits } = await stampApproverFooters({
            db, rootRef: db.ref('autopsy-requested/10531'), entry: stamped, idx: 0,
            actor: { discordId: 'discord-1', name: 'jadey' },
        });
        expect(writes).toHaveLength(0);
        expect(edits).toHaveLength(0);
    });

    it('handles a single (non-mass) entry at the entry level', async () => {
        const single = {
            caseTopicId: '10540', replyPostId: '9100', auditState: 'approved',
            completedBbCode: bbFor('Alyson Frost'),
            audit: { state: 'approved', decidedByDiscordId: 'discord-2', decidedBy: 'aly' },
        };
        const writes = [];
        const db = fakeDb({ 'factions/364/members': MEMBERS }, writes);
        const { releaseBbCode, edits } = await stampApproverFooters({
            db, rootRef: db.ref('autopsy-requested/10540'), entry: single, idx: null,
            actor: { discordId: 'discord-2', name: 'aly' },
        });
        expect(releaseBbCode).toContain('Supervising Medical Examiner Alyson Frost');
        expect(writes[0].path).toBe('autopsy-requested/10540/completedBbCode');
        expect(edits).toHaveLength(1);
    });
});

describe('editStampedCaseReplies', () => {
    it('edits each stamped post in place and counts successes', async () => {
        const editedPosts = [];
        const client = {
            editPostContent: async (topicId, forumId, pid, bbCode) => {
                editedPosts.push({ topicId, forumId, pid, bbCode });
                return { ok: true, url: `https://phmc.gta.world/viewtopic.php?t=${topicId}&p=${pid}` };
            },
        };
        // Live-edit branch needs dry-run off (module const read at import).
        vi.stubEnv('AUTOPSY_DRY_RUN', 'false');
        vi.resetModules();
        const { editStampedCaseReplies: liveEdit } = await import('../discord-bot/services/deployAutopsyReply.js');
        try {
            const { edited } = await liveEdit({
                client,
                edits: [{ key: '0', topicId: '10531', postId: '9001', bbCode: bbFor('x').replace(/Supervising Medical Examiner A\.F/, 'Hospital Vice President Jade Stewart') }],
            });
            expect(edited).toBe(1);
            expect(editedPosts).toHaveLength(1);
            expect(editedPosts[0]).toMatchObject({ topicId: '10531', forumId: 266, pid: '9001' });
            expect(editedPosts[0].bbCode).toContain('Hospital Vice President Jade Stewart');
        } finally {
            vi.unstubAllEnvs();
            vi.resetModules();
        }
    });

    it('warns and continues when an edit fails', async () => {
        const client = { editPostContent: async () => ({ ok: false, reason: 'nope' }) };
        vi.stubEnv('AUTOPSY_DRY_RUN', 'false');
        vi.resetModules();
        const { editStampedCaseReplies: liveEdit } = await import('../discord-bot/services/deployAutopsyReply.js');
        try {
            const { edited } = await liveEdit({
                client,
                edits: [{ key: '0', topicId: '10531', postId: '9001', bbCode: 'x' }],
            });
            expect(edited).toBe(0);
        } finally {
            vi.unstubAllEnvs();
            vi.resetModules();
        }
    });
});
