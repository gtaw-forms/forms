/**
 * DEBUG Fix Broken Deploys (autopsy): target resolution + RTDB repair.
 */
import { describe, it, expect } from 'vitest';
import { resolveAutopsyDebugTarget, applyAutopsyDebugEdit } from '../discord-bot/services/reportEdits.js';

const KEY = 'Case_Unknown_((Dequan_Brown))_1797664547980';

function makeDb(records) {
    const writes = [];
    return {
        writes,
        ref(path) {
            return {
                async once() {
                    return { val: () => (path in records ? structuredClone(records[path]) : (records[path] === null ? null : null)) };
                },
                async set(v) { writes.push({ op: 'set', path, v }); },
                async update(v) { writes.push({ op: 'update', path, v }); },
            };
        },
    };
}

describe('resolveAutopsyDebugTarget', () => {
    it('finds the case-thread reply by reportKey + author', async () => {
        const db = makeDb({
            'autopsy-requested': {
                10571: {
                    caseNum: '581', assignedTo: 'Sarah Bell', reportAuthorId: 'Sarah_Bell',
                    reportKey: KEY, caseTopicId: '10572', replyPostId: '26103',
                    auditState: 'pending', audit: { state: 'pending', reportKey: KEY },
                },
            },
        });
        const target = await resolveAutopsyDebugTarget(db, 'Sarah_Bell', KEY, { deployPostId: '26103' });
        expect(target.ok).toBe(true);
        expect(target.topicId).toBe('10572');
        expect(target.postId).toBe('26103');
        expect(target.forumId).toBe(266);
        expect(target.path).toBe('autopsy-requested/10571');
        expect(target.state).toBe('pending');
    });

    it('fails when reportKey does not belong to any entry', async () => {
        const db = makeDb({ 'autopsy-requested': {} });
        const target = await resolveAutopsyDebugTarget(db, 'Sarah_Bell', 'other_key', {});
        expect(target.ok).toBe(false);
    });
});

describe('applyAutopsyDebugEdit', () => {
    it('updates completedBbCode and pending audit hash', async () => {
        const db = makeDb({});
        const bb = '[b]fixed report[/b]';
        const res = await applyAutopsyDebugEdit(db, { path: 'autopsy-requested/10571', state: 'pending' }, bb);
        expect(res.hash).toHaveLength(64);
        expect(db.writes).toContainEqual({ op: 'set', path: 'autopsy-requested/10571/completedBbCode', v: bb });
        const auditWrite = db.writes.find((w) => w.path === 'autopsy-requested/10571/audit');
        expect(auditWrite?.v?.bbHash).toBe(res.hash);
    });

    it('does not touch audit hash once approved', async () => {
        const db = makeDb({});
        await applyAutopsyDebugEdit(db, { path: 'autopsy-requested/10571', state: 'approved' }, '[b]bb[/b]');
        expect(db.writes.some((w) => w.path.endsWith('/audit'))).toBe(false);
    });
});
