/**
 * /edit-request (2026-12-15): Supervisor correction of a request's
 * decedent/OOC names with audit trail + panel re-resolve.
 * (#10560 "Ahkmed Dubaev" vs morgue "Akhmed Dubaev" class.)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../discord-bot/services/permissions.js', () => ({
    isAutopsyPanelRefresher: vi.fn(() => true),
}));
vi.mock('../discord-bot/services/logChannel.js', () => ({
    sendLogMessage: vi.fn(async () => ({})),
}));
vi.mock('../discord-bot/services/panelRefresh.js', () => ({
    refreshAutopsyPanel: vi.fn(async () => ({ refreshed: true, panel: 'single', reason: '', matches: [] })),
    formatRefreshResult: (result, requestId) => `Panel refreshed for #${requestId} (single).`,
}));

const { openEditRequestModal, handleEditRequestModal, buildOpenRequestOptions, listAndPick, handleEditRequestPick, openForCommand } = await import('../discord-bot/services/editRequest.js');
const permissions = await import('../discord-bot/services/permissions.js');

// Minimal in-memory RTDB double (slash-path update + push + ordered-query support).
function makeDb(seed = {}) {
    const store = JSON.parse(JSON.stringify(seed));
    const pushes = [];
    const getAt = (path) => path.split('/').filter(Boolean).reduce((n, k) => (n == null ? undefined : n[k]), store);
    const setAt = (path, value) => {
        const keys = path.split('/').filter(Boolean);
        let node = store;
        for (let i = 0; i < keys.length - 1; i++) node = (node[keys[i]] ??= {});
        node[keys[keys.length - 1]] = value;
    };
    const snapshot = (v) => ({
        exists: () => v !== undefined,
        val: () => v,
        forEach: (cb) => Object.entries(v || {}).forEach(([k, val]) => cb({ key: k, val: () => val })),
    });
    return {
        store,
        pushes,
        ref: (path) => ({
            once: async () => snapshot(getAt(path)),
            orderByChild: () => ({ equalTo: () => ({ once: async () => snapshot(getAt(path)) }) }),
            update: async (patch) => {
                for (const [k, v] of Object.entries(patch)) setAt(`${path}/${k}`, v);
            },
            push: async (v) => {
                pushes.push({ path, value: v });
                return { key: `push${pushes.length}` };
            },
        }),
    };
}

function modalInteraction({ customId, values = {}, user = { username: 'Sup', id: '9' } } = {}) {
    const sent = { replies: [], edits: [], modal: null };
    return {
        sent,
        isModalSubmit: () => true,
        customId,
        fields: { getTextInputValue: (id) => values[id] ?? '' },
        user,
        client: {},
        deferReply: async () => {},
        reply: async (m) => { sent.replies.push(m); },
        editReply: async (m) => { sent.edits.push(typeof m === 'string' ? m : m.content); },
        showModal: async (modal) => { sent.modal = modal; },
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    permissions.isAutopsyPanelRefresher.mockReturnValue(true);
});

describe('openEditRequestModal', () => {
    it('opens a prefilled modal for a single request', async () => {
        const db = makeDb({ 'autopsy-requested': { 10560: { name: 'John Doe', oocName: 'Ahkmed Dubaev' } } });
        const ix = modalInteraction({});
        const handled = await openEditRequestModal(ix, { topicId: '10560', ci: null, db });
        expect(handled).toBe(true);
        expect(ix.sent.modal?.data?.custom_id).toBe('editreq_modal_10560:single');
    });

    it('refuses completed bodies at open time', async () => {
        const db = makeDb({ 'autopsy-requested': { 10560: { name: 'John Doe', oocName: 'X', completedAt: '2026-12-15' } } });
        const ix = modalInteraction({});
        await openEditRequestModal(ix, { topicId: '10560', ci: null, db });
        expect(ix.sent.modal).toBeNull();
        expect(ix.sent.replies[0]?.content).toMatch(/completed autopsy/);
    });

    it('refuses non-staff', async () => {
        permissions.isAutopsyPanelRefresher.mockReturnValueOnce(false);
        const db = makeDb({});
        const ix = modalInteraction({});
        await openEditRequestModal(ix, { topicId: '10560', ci: null, db });
        expect(ix.sent.modal).toBeNull();
        expect(ix.sent.replies[0]?.content).toMatch(/Only Supervisors/);
    });
});

describe('handleEditRequestModal', () => {
    it('writes the correction, audit trail, and re-resolves (#10560 class)', async () => {
        const db = makeDb({
            'autopsy-requested': {
                10560: { name: 'John Doe', oocName: 'Ahkmed Dubaev', parsed: { name: 'John Doe', oocName: 'Ahkmed Dubaev' } },
            },
        });
        const ix = modalInteraction({
            customId: 'editreq_modal_10560:single',
            values: { name: 'John Doe', ooc: 'Akhmed Dubaev' },
        });
        const handled = await handleEditRequestModal(ix, { db });
        expect(handled).toBe(true);
        expect(db.store['autopsy-requested']['10560'].oocName).toBe('Akhmed Dubaev');
        expect(db.store['autopsy-requested']['10560'].parsed.oocName).toBe('Akhmed Dubaev');
        expect(db.pushes).toHaveLength(1);
        expect(db.pushes[0].value.after).toMatchObject({ name: 'John Doe', oocName: 'Akhmed Dubaev' });
        expect(ix.sent.edits.join('\n')).toMatch(/Names updated/);
        expect(ix.sent.edits.join('\n')).toMatch(/Panel refreshed for #10560/);
    });

    it('writes a mass body node by index', async () => {
        const db = makeDb({
            'autopsy-requested': {
                10560: { name: 'Mass', cases: { 2: { name: 'Jane Doe', oocName: 'Wrong Name' } } },
            },
        });
        const ix = modalInteraction({
            customId: 'editreq_modal_10560:2',
            values: { name: 'Jane Doe', ooc: 'Right Name' },
        });
        await handleEditRequestModal(ix, { db });
        expect(db.store['autopsy-requested']['10560'].cases['2'].oocName).toBe('Right Name');
    });

    it('reports no-change without writing', async () => {
        const db = makeDb({ 'autopsy-requested': { 10560: { name: 'John Doe', oocName: 'Akhmed Dubaev' } } });
        const ix = modalInteraction({
            customId: 'editreq_modal_10560:single',
            values: { name: 'John Doe', ooc: 'Akhmed Dubaev' },
        });
        await handleEditRequestModal(ix, { db });
        expect(db.pushes).toHaveLength(0);
        expect(ix.sent.edits.join('\n')).toMatch(/No changes/);
    });

    it('rejects placeholder OOC names', async () => {
        const db = makeDb({ 'autopsy-requested': { 10560: { name: 'John Doe', oocName: 'Somebody' } } });
        const ix = modalInteraction({
            customId: 'editreq_modal_10560:single',
            values: { name: 'John Doe', ooc: 'John Doe' },
        });
        await handleEditRequestModal(ix, { db });
        expect(db.store['autopsy-requested']['10560'].oocName).toBe('Somebody');
        expect(ix.sent.replies.map((r) => r.content).join(' ')).toMatch(/placeholder/);
    });

    it('ignores other modals', async () => {
        const ix = modalInteraction({ customId: 'singlev2_reasmodal_abc' });
        expect(await handleEditRequestModal(ix, { db: makeDb({}) })).toBe(false);
    });
});

describe('open-request picker', () => {
    const seed = {
        'autopsy-requested': {
            10550: { name: 'Old Case', oocName: 'Old Ooc', assignedTo: 'Eun Jae', detectedAt: '2026-12-10T10:00:00Z', completedAt: '2026-12-11T10:00:00Z' },
            10560: { name: 'John Doe', oocName: 'Ahkmed Dubaev', assignedTo: 'Eun Jae', detectedAt: '2026-12-14T00:13:00Z' },
            10561: {
                name: 'Mass', assignedTo: '', detectedAt: '2026-12-13T10:00:00Z',
                cases: {
                    0: { name: 'Jane Doe', oocName: 'Fixed One', assignedTo: 'Sadie Voss', completedAt: '2026-12-13T11:00:00Z' },
                    1: { name: 'John Doe', oocName: 'Open Body', assignedTo: '', detectedAt: '2026-12-13T10:00:00Z' },
                },
            },
            10342: { name: 'Alfonso Murphy', oocName: '', assignedTo: 'Sarah Bell', detectedAt: '2026-10-06T00:55:42Z', skipReason: 'duplicate', skippedAt: '2026-10-07T00:00:00Z', duplicateOf: '10350' },
            10385: { detectedAt: '2026-10-13T17:36:32Z', title: 'stub', topicId: '10385', wasMatch: false },
            10509: { name: 'Unknown', oocName: 'Jocelyn Moruga', detectedAt: '2026-11-25T18:48:03Z', dryRun: true, caseState: 'dry_run' },
        },
    };

    function selectInteraction({ customId, values, userId = '9' } = {}) {
        const sent = { replies: [], modal: null };
        return {
            sent,
            isStringSelectMenu: () => true,
            customId,
            values: values || [],
            user: { id: userId, username: 'Sup' },
            client: {},
            deferReply: async () => {},
            reply: async (m) => { sent.replies.push(m); },
            editReply: async (m) => { sent.edits = [typeof m === 'string' ? m : m.content]; },
            showModal: async (modal) => { sent.modal = modal; },
        };
    }

    it('buildOpenRequestOptions skips completed entries/bodies, newest first', () => {
        const rows = buildOpenRequestOptions(seed['autopsy-requested']);
        expect(rows.map((r) => `${r.topicId}:${r.ci === null ? 'single' : r.ci}`)).toEqual(['10560:single', '10561:1']);
        expect(rows[0]).toMatchObject({ me: 'Eun Jae' });
        expect(rows[1]).toMatchObject({ me: '' });
    });

    it('buildOpenRequestOptions excludes skipped duplicates, nameless stubs and dry runs', () => {
        const rows = buildOpenRequestOptions(seed['autopsy-requested'], 50);
        const keys = rows.map((r) => `${r.topicId}:${r.ci === null ? 'single' : r.ci}`);
        expect(keys).not.toContain('10342:single');
        expect(keys).not.toContain('10385:single');
        expect(keys).not.toContain('10509:single');
    });

    it('listAndPick replies with a select of open rows', async () => {
        const db = makeDb(seed);
        const ix = selectInteraction({});
        await listAndPick(ix, { db });
        const payload = ix.sent.replies[0];
        const menu = payload.components[0].toJSON().components[0];
        expect(menu.custom_id).toBe('editreq_pick:9');
        expect(menu.options).toHaveLength(2);
        expect(menu.options[0].value).toBe('10560:single');
        expect(menu.options[1].value).toBe('10561:1');
    });

    it('listAndPick reports when nothing is open', async () => {
        const db = makeDb({ 'autopsy-requested': {} });
        const ix = selectInteraction({});
        await listAndPick(ix, { db });
        expect(ix.sent.replies[0]?.content).toMatch(/No open requests/);
    });

    it('handleEditRequestPick opens the modal for the picked case', async () => {
        const db = makeDb(seed);
        const ix = selectInteraction({ customId: 'editreq_pick:9', values: ['10561:1'] });
        const handled = await handleEditRequestPick(ix, { db });
        expect(handled).toBe(true);
        expect(ix.sent.modal?.data?.custom_id).toBe('editreq_modal_10561:1');
    });

    it('handleEditRequestPick rejects other users\u2019 pickers', async () => {
        const db = makeDb(seed);
        const ix = selectInteraction({ customId: 'editreq_pick:someone-else', values: ['10560:single'] });
        await handleEditRequestPick(ix, { db });
        expect(ix.sent.modal).toBeNull();
        expect(ix.sent.replies[0]?.content).toMatch(/belongs to someone else/);
    });

    it('openForCommand routes mass-without-body to the body picker', async () => {
        const db = makeDb(seed);
        const ix = selectInteraction({});
        await openForCommand(ix, { topicId: '10561', ci: null, db });
        const menu = ix.sent.replies[0]?.components?.[0]?.toJSON().components[0];
        expect(menu.options).toHaveLength(1);
        expect(menu.options[0].value).toBe('10561:1');
    });

    it('openForCommand routes no-id to the open picker', async () => {
        const db = makeDb(seed);
        const ix = selectInteraction({});
        await openForCommand(ix, { topicId: null, ci: null, db });
        const menu = ix.sent.replies[0]?.components?.[0]?.toJSON().components[0];
        expect(menu.options).toHaveLength(2);
    });
});
