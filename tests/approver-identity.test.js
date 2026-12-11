/**
 * Approver identity: "Rank FullName" resolution, emoji-stripped ranks, and
 * the generic fallback when nobody resolves.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
    stripEmojis,
    resolveApproverLabel,
    resolveFilingApprover,
    clearApproverCache,
    applyApproverToBbcode,
    APPROVER_FALLBACK_LABEL,
} from '../discord-bot/services/approverIdentity.js';

// Minimal Firebase Admin stub: ref(path).once('value') -> { exists, val }.
const DM = { 'jade stewart': 'discord-1', 'alyson frost': 'discord-2', 'robin vale': 'discord-9' };
const fakeDb = (nodes = {}) => ({
    ref: (path) => ({
        once: async () => {
            const v = path === 'autopsy-requests/discord-members' ? (nodes[path] ?? DM) : nodes[path];
            return { exists: () => v != null, val: () => v ?? null };
        },
    }),
});

const MEMBERS = {
    101: { characterName: 'Jade Stewart', rank: 'Hospital Vice President', discord: 'discord-1' },
    102: { characterName: 'Alyson Frost', rank: 'Supervising Medical Examiner', discord: 'discord-2' },
};

describe('stripEmojis', () => {
    it('removes emoji and variation selectors from ranks', () => {
        expect(stripEmojis('Chief ✨ Medical Examiner')).toBe('Chief Medical Examiner');
        expect(stripEmojis('Supervisor ❤️‍🔥')).toBe('Supervisor');
        expect(stripEmojis('Hospital Vice President')).toBe('Hospital Vice President');
        expect(stripEmojis(null)).toBe('');
    });
});

describe('resolveApproverLabel', () => {
    beforeEach(() => clearApproverCache());

    it('builds "Rank FullName" from the faction roster', async () => {
        const db = fakeDb({ 'factions/364/members': MEMBERS });
        await expect(resolveApproverLabel(db, { discordId: 'discord-1', discordName: 'jadey' }))
            .resolves.toBe('Hospital Vice President Jade Stewart');
    });

    it('strips emoji from the rank in the label', async () => {
        const db = fakeDb({
            'factions/364/members': {
                103: { characterName: 'Robin Vale', rank: 'Supervisor ✨', discord: 'discord-9' },
            },
        });
        await expect(resolveApproverLabel(db, { discordId: 'discord-9' }))
            .resolves.toBe('Supervisor Robin Vale');
    });

    it('falls back to the generic title when nothing matches', async () => {
        const db = fakeDb({ 'factions/364/members': MEMBERS });
        await expect(resolveApproverLabel(db, { discordId: 'nobody', discordName: 'ghost' }))
            .resolves.toBe(APPROVER_FALLBACK_LABEL);
        expect(APPROVER_FALLBACK_LABEL).toBe('Supervising Medical Examiner A.F');
    });

    it('resolves via server nickname when no Discord mapping exists', async () => {
        const db = fakeDb({
            'factions/364/members': MEMBERS,
            'autopsy-requests/discord-members': {},
        });
        await expect(resolveApproverLabel(db, { discordId: 'discord-9', discordName: 'somebody', nickname: 'Jade Stewart' }))
            .resolves.toBe('Hospital Vice President Jade Stewart');
    });

    it('ignores a nickname that matches nobody', async () => {
        const db = fakeDb({
            'factions/364/members': MEMBERS,
            'autopsy-requests/discord-members': {},
        });
        await expect(resolveApproverLabel(db, { discordId: 'discord-9', nickname: 'Not A Person' }))
            .resolves.toBe(APPROVER_FALLBACK_LABEL);
    });

    it('falls back when the mapping points at nobody on the roster', async () => {
        // discord-members can map names with no faction row (e.g. a retired
        // supervisor): rank must come from the roster, never invented.
        const db = fakeDb({
            'factions/364/members': MEMBERS,
            'autopsy-requests/discord-members': { 'retired sup': 'discord-7' },
        });
        await expect(resolveApproverLabel(db, { discordId: 'discord-7', discordName: 'retired' }))
            .resolves.toBe(APPROVER_FALLBACK_LABEL);
    });

    it('falls back without a db (offline paths)', async () => {
        await expect(resolveApproverLabel(null, { discordId: 'discord-1', discordName: 'jadey' }))
            .resolves.toBe(APPROVER_FALLBACK_LABEL);
    });
});

describe('applyApproverToBbcode', () => {
    const bb = '[bold]Opinion:[/bold]\nGSW[br][/br]\n[bold]Approved by:[/bold]\nSupervising Medical Examiner A.F[/justify][/divbox]';

    it('swaps the generic save-time line for the real approver', () => {
        const { bbCode, replaced } = applyApproverToBbcode(bb, 'Hospital Vice President Jade Stewart');
        expect(replaced).toBe(true);
        expect(bbCode).toContain('[bold]Approved by:[/bold]\nHospital Vice President Jade Stewart');
        expect(bbCode).not.toContain('Supervising Medical Examiner A.F');
    });

    it('leaves BBCode without the marker untouched', () => {
        const bare = '[bold]Opinion:[/bold]\nGSW';
        expect(applyApproverToBbcode(bare, 'Hospital Vice President Jade Stewart')).toEqual({ bbCode: bare, replaced: false });
    });

    it('never writes the fallback over itself (no fake approver)', () => {
        expect(applyApproverToBbcode(bb, APPROVER_FALLBACK_LABEL)).toEqual({ bbCode: bb, replaced: false });
        expect(applyApproverToBbcode(bb, '')).toEqual({ bbCode: bb, replaced: false });
    });
});

describe('resolveFilingApprover', () => {
    beforeEach(() => clearApproverCache());

    it('prefers the live actor over the stored audit', async () => {
        const db = fakeDb({ 'factions/364/members': MEMBERS });
        const entry = { audit: { decidedByDiscordId: 'discord-1', decidedBy: 'jadey' } };
        await expect(resolveFilingApprover({
            db, entry, actor: { discordId: 'discord-2', name: 'aly' },
        })).resolves.toBe('Supervising Medical Examiner Alyson Frost');
    });

    it('uses the stored audit decision when the approver is gone', async () => {
        const db = fakeDb({ 'factions/364/members': MEMBERS });
        const caseRec = { audit: { decidedByDiscordId: 'discord-1', decidedBy: 'jadey' } };
        await expect(resolveFilingApprover({ db, entry: {}, caseRec }))
            .resolves.toBe('Hospital Vice President Jade Stewart');
    });

    it('uses the stored server nickname when nothing else links', async () => {
        const db = fakeDb({
            'factions/364/members': MEMBERS,
            'autopsy-requests/discord-members': {},
        });
        const caseRec = { audit: { decidedByDiscordId: 'discord-9', decidedByNickname: 'Alyson Frost' } };
        await expect(resolveFilingApprover({ db, entry: {}, caseRec }))
            .resolves.toBe('Supervising Medical Examiner Alyson Frost');
    });

    it('falls back when there is no approver anywhere', async () => {
        const db = fakeDb({ 'factions/364/members': MEMBERS });
        await expect(resolveFilingApprover({ db, entry: { audit: {} } }))
            .resolves.toBe(APPROVER_FALLBACK_LABEL);
    });
});
