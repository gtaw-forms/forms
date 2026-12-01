/**
 * Autopsy audit state model.
 *
 * The gate is only as good as its state transitions, so these helpers are
 * locked: per-body status, the collection rollup that decides when release is
 * automatic, and the custom-id round trip that keeps a stale panel from
 * deciding a later round.
 */
import { describe, it, expect } from 'vitest';
import {
    bodyAuditStatus,
    collectionAudit,
    collectionAuditState,
    auditReleaseBlocker,
    nextAuditRound,
    auditCaseLabel,
    buildAuditLinkRow,
    buildBodyAuditEmbed,
    auditPanelExpiryNote,
    AUDIT_PANEL_TTL_MS,
    submitStageFor,
    auditEmbedAllowed,
    distributionAllowed,
    auditChannelId,
    normalizeAuditState,
    buildAuditCustomId,
    buildAuditModalCustomId,
    parseAuditCustomId,
} from '../discord-bot/services/autopsyAudit.js';

describe('bodyAuditStatus', () => {
    it('is outstanding before the ME saves', () => {
        expect(bodyAuditStatus({})).toBe('outstanding');
        expect(bodyAuditStatus({ completedAt: null })).toBe('outstanding');
    });

    it('is pending once saved with no decision', () => {
        expect(bodyAuditStatus({ completedAt: '2026-11-30T00:00:00Z' })).toBe('pending');
    });

    it('is approved from auditState or approvedAt', () => {
        expect(bodyAuditStatus({ completedAt: 'x', auditState: 'approved' })).toBe('approved');
        expect(bodyAuditStatus({ completedAt: 'x', approvedAt: 'x' })).toBe('approved');
        expect(bodyAuditStatus({ completedAt: 'x', audit: { state: 'approved' } })).toBe('approved');
    });

    it('keeps changes and rejection distinct', () => {
        expect(bodyAuditStatus({ completedAt: 'x', auditState: 'changes_requested' })).toBe('changes_requested');
        expect(bodyAuditStatus({ completedAt: 'x', auditState: 'rejected' })).toBe('rejected');
        expect(bodyAuditStatus({ completedAt: 'x', auditState: 'cancelled' })).toBe('cancelled');
    });

    it('does not trust an unknown state', () => {
        expect(normalizeAuditState('APPROVED')).toBe('approved');
        expect(normalizeAuditState('nonsense')).toBe('');
    });

    it('lets a re-save pending override a stale approvedAt', () => {
        expect(bodyAuditStatus({ completedAt: 'x', approvedAt: 'x', auditState: 'pending' })).toBe('pending');
        expect(bodyAuditStatus({ completedAt: 'x', approvedAt: 'x', auditState: 'approved' })).toBe('approved');
    });

    it('treats not_required as releasable once submitted', () => {
        expect(bodyAuditStatus({ completedAt: 'x', auditState: 'not_required' })).toBe('approved');
        expect(bodyAuditStatus({ auditState: 'not_required' })).toBe('outstanding');
    });
});

describe('collectionAudit', () => {
    const six = {
        0: { completedAt: 'x', auditState: 'approved' },
        1: { completedAt: 'x', approvedAt: 'x' },
        2: { completedAt: 'x' },
        3: { completedAt: 'x' },
        4: { completedAt: 'x', auditState: 'changes_requested' },
        5: {},
    };

    it('rolls up every body state', () => {
        const r = collectionAudit(six);
        expect(r.total).toBe(6);
        expect(r.approved).toBe(2);
        expect(r.pending).toBe(2);
        expect(r.changes_requested).toBe(1);
        expect(r.outstanding).toBe(1);
        expect(r.blocked).toBe(3);
        expect(r.allSubmitted).toBe(false);
        expect(r.allApproved).toBe(false);
        expect(r.allResolved).toBe(false);
    });

    it('lets a cancelled body be excluded from release', () => {
        const r = collectionAudit({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x', auditState: 'cancelled' },
        });
        expect(r.total).toBe(2);
        expect(r.approved).toBe(1);
        expect(r.cancelled).toBe(1);
        expect(r.allApproved).toBe(false);
        expect(r.allResolved).toBe(true);
        expect(r.blocked).toBe(0);
    });

    it('does not resolve with zero approved bodies', () => {
        const r = collectionAudit({ 0: { completedAt: 'x', auditState: 'cancelled' } });
        expect(r.allResolved).toBe(false);
    });

    it('is allApproved only when every body is approved', () => {
        const r = collectionAudit({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x', auditState: 'approved' },
            2: { completedAt: 'x', auditState: 'approved' },
        });
        expect(r.allSubmitted).toBe(true);
        expect(r.allApproved).toBe(true);
        expect(r.blocked).toBe(0);
    });

    it('is never allApproved for an empty collection', () => {
        const r = collectionAudit({});
        expect(r.total).toBe(0);
        expect(r.allSubmitted).toBe(false);
        expect(r.allApproved).toBe(false);
    });

    it('ignores non-numeric keys', () => {
        const r = collectionAudit({ _meta: { completedAt: 'x' }, 0: { completedAt: 'x' } });
        expect(r.total).toBe(1);
        expect(r.pending).toBe(1);
    });
});

describe('collectionAuditState (request-level rollup)', () => {
    it('reports changes above everything else', () => {
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x', auditState: 'changes_requested' },
        })).toBe('changes_requested');
    });

    it('is pending while any body is unsubmitted or pending', () => {
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x' },
        })).toBe('pending');
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'approved' },
            1: {},
        })).toBe('pending');
    });

    it('is approved when every body is approved', () => {
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x', approvedAt: 'x' },
        })).toBe('approved');
    });

    it('is approved with approved + cancelled bodies', () => {
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'approved' },
            1: { completedAt: 'x', auditState: 'cancelled' },
        })).toBe('approved');
    });

    it('keeps an all-cancelled collection pending (nothing to release)', () => {
        expect(collectionAuditState({
            0: { completedAt: 'x', auditState: 'cancelled' },
        })).toBe('pending');
    });

    it('is empty with no bodies', () => {
        expect(collectionAuditState({})).toBe('');
    });
});

describe('nextAuditRound', () => {
    it('starts at round 1', () => {
        expect(nextAuditRound({})).toBe(1);
    });

    it('keeps the round on a retry with identical content', () => {
        expect(nextAuditRound({ prevAudit: { round: 1, bbHash: 'abc' }, prevState: 'pending', bbHash: 'abc' })).toBe(1);
    });

    it('bumps on a pending re-save with changed content', () => {
        expect(nextAuditRound({ prevAudit: { round: 1, bbHash: 'abc' }, prevState: 'pending', bbHash: 'def' })).toBe(2);
    });

    it('bumps a legacy record with no stored hash', () => {
        expect(nextAuditRound({ prevAudit: { round: 1 }, prevState: 'pending', bbHash: 'abc' })).toBe(2);
    });

    it('bumps after any decision', () => {
        expect(nextAuditRound({ prevAudit: { round: 2 }, prevState: 'changes_requested', bbHash: 'x' })).toBe(3);
        expect(nextAuditRound({ prevAudit: { round: 2 }, prevState: 'approved', bbHash: 'x' })).toBe(3);
    });
});

describe('auditReleaseBlocker', () => {
    const approved = { completedAt: 'x', auditState: 'approved', audit: { decidedAt: '2026-11-30T01:00:00Z', bbCodeUpdatedAt: Date.parse('2026-11-30T00:00:00Z') } };

    it('allows an approved record', () => {
        expect(auditReleaseBlocker({ record: approved })).toBeNull();
    });

    it('refuses pending, changes, rejected and cancelled', () => {
        expect(auditReleaseBlocker({ record: { completedAt: 'x' } })).toBe('not_approved');
        expect(auditReleaseBlocker({ record: { completedAt: 'x', auditState: 'changes_requested' } })).toBe('not_approved');
        expect(auditReleaseBlocker({ record: { completedAt: 'x', auditState: 'rejected' } })).toBe('not_approved');
        expect(auditReleaseBlocker({ record: { completedAt: 'x', auditState: 'cancelled' } })).toBe('cancelled');
    });

    it('refuses a decision older than the audited BBCode', () => {
        const stale = {
            completedAt: 'x', auditState: 'approved',
            audit: { decidedAt: '2026-11-30T00:00:00Z', bbCodeUpdatedAt: Date.parse('2026-11-30T01:00:00Z') },
        };
        expect(auditReleaseBlocker({ record: stale })).toBe('stale_version');
    });

    it('requires the whole collection to be resolved', () => {
        const collection = {
            0: approved,
            1: { completedAt: 'x' },
        };
        expect(auditReleaseBlocker({ record: approved, collection, scope: 'collection' })).toBe('collection_not_resolved');
        expect(auditReleaseBlocker({ record: approved, collection, scope: 'body' })).toBeNull();
    });

    it('allows a resolved collection (approved + cancelled)', () => {
        const collection = {
            0: approved,
            1: { completedAt: 'x', auditState: 'cancelled' },
        };
        expect(auditReleaseBlocker({ record: approved, collection, scope: 'collection' })).toBeNull();
    });
});

describe('auditCaseLabel', () => {
    it('builds a single-case label', () => {
        expect(auditCaseLabel({ caseNum: '567', name: 'Unknown', ooc: 'Autopsy Test' })).toBe('Case 567 - Unknown ((Autopsy Test))');
    });

    it('includes the body index for a mass body', () => {
        expect(auditCaseLabel({ caseNum: '567', name: 'Jane Doe', ooc: 'OOC', bodyIndex: 2, bodyCount: 3 }))
            .toBe('Case 567 - Body 2/3 - Jane Doe ((OOC))');
    });

    it('omits the case number when absent and never renders empty separators', () => {
        expect(auditCaseLabel({ name: 'Jane Doe', ooc: 'OOC' })).toBe('Jane Doe ((OOC))');
        expect(auditCaseLabel({})).toBe('');
    });
});

describe('buildAuditLinkRow', () => {
    it('links the case thread and the web load route', () => {
        const row = buildAuditLinkRow({
            topicId: '10526',
            caseIdx: null,
            caseUrl: 'https://phmc.gta.world/viewtopic.php?t=10527',
        }).toJSON();
        expect(row.components[0].url).toBe('https://phmc.gta.world/viewtopic.php?t=10527');
        expect(row.components[1].url).toBe('https://gtaw-forms.github.io/forms/#/load/10526/0');
        expect(row.components[1].label).toBe('OPEN IN PHMC FORMS');
    });

    it('uses the body index for a mass case', () => {
        const row = buildAuditLinkRow({ topicId: '10501', caseIdx: 2 }).toJSON();
        expect(row.components[1].url).toBe('https://gtaw-forms.github.io/forms/#/load/10501/2');
    });
});

describe('buildBodyAuditEmbed', () => {
    const base = {
        topicId: '10526',
        caseNumber: '567',
        caseTitle: 'Case 567 - Unknown ((Autopsy Test)) [LSPD] - Alyson Frost',
        decedent: 'Unknown',
        ooc: 'Autopsy Test',
        me: 'Alyson Frost',
        deathType: 'Natural',
        caseUrl: 'https://phmc.gta.world/viewtopic.php?t=10527',
    };

    it('does not repeat the Case prefix the stored title already carries', () => {
        const embed = buildBodyAuditEmbed(base).toJSON();
        expect(embed.description).toContain('**Case #567 - Unknown ((Autopsy Test)) [LSPD]**');
        expect(embed.description).not.toContain('Case #567 - Case 567');
        expect(embed.description).not.toContain('Alyson Frost**');
    });

    it('names the decided state in the title instead of Awaiting Audit', () => {
        expect(buildBodyAuditEmbed({ ...base, status: 'pending' }).toJSON().title)
            .toBe('Autopsy Report Awaiting Audit');
        expect(buildBodyAuditEmbed({ ...base, status: 'changes_requested' }).toJSON().title)
            .toBe('Autopsy Report - Changes needed');
        expect(buildBodyAuditEmbed({ ...base, status: 'approved' }).toJSON().title)
            .toBe('Autopsy Report - Approved');
    });

    it('keeps the body position in the title for a mass body', () => {
        const embed = buildBodyAuditEmbed({ ...base, kind: 'body', bodyIndex: 2, bodyCount: 4 }).toJSON();
        expect(embed.title).toBe('Mass Autopsy Report - Body 2/4');
    });

    it('says Not recorded instead of a bare question mark', () => {
        const embed = buildBodyAuditEmbed({ ...base, deathType: '' }).toJSON();
        const type = embed.fields.find((f) => f.name === 'Type');
        expect(type.value).toBe('Not recorded');
    });
});

describe('auditPanelExpiryNote', () => {
    it('uses a Discord relative timestamp so the countdown stays live', () => {
        const expiresAt = Date.UTC(2026, 10, 30, 3, 0, 0);
        const note = auditPanelExpiryNote(expiresAt);
        expect(note).toBe(
            `This request has been processed; this supervisor request will be destroyed <t:${Math.floor(expiresAt / 1000)}:R>.`,
        );
    });

    it('is empty without an expiry', () => {
        expect(auditPanelExpiryNote(null)).toBe('');
    });

    it('is a three-hour TTL', () => {
        expect(AUDIT_PANEL_TTL_MS).toBe(3 * 60 * 60 * 1000);
    });

    it('only lands on a decided embed', () => {
        const base = { topicId: '10526', caseNumber: '567', decedent: 'Unknown' };
        const pending = buildBodyAuditEmbed({ ...base, status: 'pending', expiresAt: Date.now() + AUDIT_PANEL_TTL_MS }).toJSON();
        expect(pending.description).not.toContain('will be destroyed');
        const approved = buildBodyAuditEmbed({ ...base, status: 'approved', expiresAt: Date.now() + AUDIT_PANEL_TTL_MS }).toJSON();
        expect(approved.description).toContain('will be destroyed');
        expect(approved.description).toContain('<t:');
    });
});

describe('mode matrix', () => {
    it('stages a submit correctly', () => {
        expect(submitStageFor('off')).toBe('both');
        expect(submitStageFor('shadow')).toBe('both');
        expect(submitStageFor('live')).toBe('submit');
    });

    it('posts the audit embed only on submit, never in off or release', () => {
        expect(auditEmbedAllowed({ mode: 'off', stage: 'both' })).toBe(false);
        expect(auditEmbedAllowed({ mode: 'off', stage: 'submit' })).toBe(false);
        expect(auditEmbedAllowed({ mode: 'shadow', stage: 'both' })).toBe(true);
        expect(auditEmbedAllowed({ mode: 'live', stage: 'submit' })).toBe(true);
        expect(auditEmbedAllowed({ mode: 'live', stage: 'release' })).toBe(false);
    });

    it('distributes inline for off/shadow, never on a live submit, and on release', () => {
        expect(distributionAllowed({ mode: 'off', stage: 'both' })).toBe(true);
        expect(distributionAllowed({ mode: 'shadow', stage: 'both' })).toBe(true);
        expect(distributionAllowed({ mode: 'live', stage: 'submit' })).toBe(false);
        expect(distributionAllowed({ mode: 'live', stage: 'release' })).toBe(true);
        expect(distributionAllowed({ mode: 'off', stage: 'submit' })).toBe(false);
    });
});

describe('auditChannelId', () => {    it('selects the live and shadow channels', () => {
        const live = process.env.AUTOPSY_AUDIT_CHANNEL_ID;
        const shadow = process.env.AUTOPSY_AUDIT_SHADOW_CHANNEL_ID;
        delete process.env.AUTOPSY_AUDIT_CHANNEL_ID;
        delete process.env.AUTOPSY_AUDIT_SHADOW_CHANNEL_ID;
        try {
            expect(auditChannelId('live')).toBe('1367217501137797252');
            expect(auditChannelId('off')).toBe('1367217501137797252');
            expect(auditChannelId('shadow')).toBe('1538008459445010502');
        } finally {
            if (live !== undefined) process.env.AUTOPSY_AUDIT_CHANNEL_ID = live;
            if (shadow !== undefined) process.env.AUTOPSY_AUDIT_SHADOW_CHANNEL_ID = shadow;
        }
    });
});

describe('audit custom ids', () => {
    it('round-trips a single-case decision', () => {
        const id = buildAuditCustomId({ kind: 'single', topicId: '10519', round: 1, action: 'approve' });
        expect(id).toBe('audit_s_10519_1_approve');
        expect(parseAuditCustomId(id)).toEqual({
            kind: 'single', topicId: '10519', caseIdx: null, round: 1, action: 'approve',
        });
    });

    it('round-trips a mass body decision', () => {
        const id = buildAuditCustomId({ kind: 'body', topicId: '10501', caseIdx: 2, round: 3, action: 'changes' });
        expect(id).toBe('audit_b_10501_2_3_changes');
        expect(parseAuditCustomId(id)).toEqual({
            kind: 'body', topicId: '10501', caseIdx: 2, round: 3, action: 'changes',
        });
    });

    it('round-trips a modal submit', () => {
        const single = buildAuditModalCustomId({ kind: 'single', topicId: '10519', round: 2, action: 'reject' });
        const body = buildAuditModalCustomId({ kind: 'body', topicId: '10501', caseIdx: 1, round: 2, action: 'changes' });
        expect(parseAuditCustomId(single)).toMatchObject({ kind: 'modal-single', topicId: '10519', round: 2, action: 'reject' });
        expect(parseAuditCustomId(body)).toMatchObject({ kind: 'modal-body', topicId: '10501', caseIdx: 1, round: 2, action: 'changes' });
    });

    it('rejects unrelated and malformed ids', () => {
        expect(parseAuditCustomId('audit_poc_approve')).toBeNull();
        expect(parseAuditCustomId('audit_s_10519_1_approve_extra')).toBeNull();
        expect(parseAuditCustomId('')).toBeNull();
    });
});
