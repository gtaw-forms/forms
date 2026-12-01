/**
 * autopsyAudit.js — audit state model for autopsy reports.
 *
 * Pure helpers (state, counts, custom-id round trip) plus the Discord payload
 * builders for the per-body audit embeds. No client, no Firebase: the caller
 * owns posting and persistence, which keeps the gate testable.
 *
 * Model: an audit belongs to a submitted version (round) of a case or of one
 * body inside a mass collection. Approval is per body; the collection releases
 * automatically when every body is approved. There is no release button.
 */

import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';

export const AUDIT_MODES = Object.freeze(['off', 'shadow', 'live']);

export const AUDIT_STATES = Object.freeze({
    PENDING: 'pending',
    APPROVED: 'approved',
    CHANGES_REQUESTED: 'changes_requested',
    REJECTED: 'rejected',
    CANCELLED: 'cancelled',
    NOT_REQUIRED: 'not_required',
});

export const AUDIT_ACTIONS = Object.freeze({
    APPROVE: 'approve',
    CHANGES: 'changes',
    REJECT: 'reject',
});

export const AUDIT_COLORS = Object.freeze({
    pending: 0xF0A030,
    approved: 0x2ECC71,
    changes_requested: 0xE67E22,
    rejected: 0xE74C3C,
    cancelled: 0x95A5A6,
});

const STATUS_LABELS = Object.freeze({
    pending: 'Pending audit',
    approved: 'Approved',
    changes_requested: 'Changes needed',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
    outstanding: 'Not submitted',
});

/** Current rollout mode. Unknown values fail closed to `off`. */
export function auditMode() {
    const mode = String(process.env.AUDIT_MODE || 'off').toLowerCase();
    return AUDIT_MODES.includes(mode) ? mode : 'off';
}

export function auditEnabled() {
    return auditMode() !== 'off';
}

const DEFAULT_LIVE_CHANNEL = '1367217501137797252';   // PHMC #fmp-autopsies
const DEFAULT_SHADOW_CHANNEL = '1538008459445010502'; // assignment-test-channel (dev)

/** Channel for the current mode (live channel also for `off`; callers gate). */
export function auditChannelId(mode = auditMode()) {
    const live = String(process.env.AUTOPSY_AUDIT_CHANNEL_ID || DEFAULT_LIVE_CHANNEL).trim();
    const shadow = String(process.env.AUTOPSY_AUDIT_SHADOW_CHANNEL_ID || DEFAULT_SHADOW_CHANNEL).trim();
    return mode === 'shadow' ? shadow : live;
}

/** Autopsy auditor role used for the per-body embed ping. */
export function auditRoleId() {
    return String(process.env.AUTOPSY_AUDIT_ROLE_ID || '1478871468141052077').trim();
}

/** Normalise a stored state; anything unrecognised becomes ''. */
export function normalizeAuditState(raw) {
    const state = String(raw || '').toLowerCase();
    return Object.values(AUDIT_STATES).includes(state) ? state : '';
}

/**
 * Effective audit status for one case record.
 * An explicit `auditState` always wins, so a re-save writing `pending` is not
 * masked by a stale `approvedAt`. Legacy records without a state fall back to
 * `approvedAt` / `completedAt`; `not_required` is releasable once submitted.
 */
export function bodyAuditStatus(c = {}) {
    const raw = normalizeAuditState(c.auditState ?? c.audit?.state);
    if (raw === AUDIT_STATES.APPROVED) return 'approved';
    if (raw === AUDIT_STATES.CHANGES_REQUESTED) return 'changes_requested';
    if (raw === AUDIT_STATES.REJECTED) return 'rejected';
    if (raw === AUDIT_STATES.CANCELLED) return 'cancelled';
    if (raw === AUDIT_STATES.NOT_REQUIRED) return c.completedAt ? 'approved' : 'outstanding';
    if (raw === AUDIT_STATES.PENDING) return 'pending';
    // Legacy records carry only the timestamps.
    if (c.approvedAt) return 'approved';
    if (c.completedAt) return 'pending';
    return 'outstanding';
}

/**
 * Roll up a collection's bodies.
 * @param {object|Array} cases - `cases/<idx>` map (numeric keys only)
 * @returns {{total:number,outstanding:number,pending:number,approved:number,
 *            changes_requested:number,rejected:number,cancelled:number,
 *            allSubmitted:boolean,allApproved:boolean,allResolved:boolean,
 *            blocked:number}}
 */
export function collectionAudit(cases = {}) {
    const list = Object.entries(cases || {})
        .filter(([key]) => /^\d+$/.test(key))
        .map(([, value]) => value || {});
    const counts = { outstanding: 0, pending: 0, approved: 0, changes_requested: 0, rejected: 0, cancelled: 0 };
    for (const c of list) counts[bodyAuditStatus(c)] += 1;
    const total = list.length;
    return {
        total,
        ...counts,
        allSubmitted: total > 0 && counts.outstanding === 0,
        allApproved: total > 0 && counts.approved === total,
        // A cancelled body is excluded from the batch, so the collection can
        // release with approved + cancelled = total (but never with zero
        // approved bodies).
        allResolved: total > 0 && counts.approved > 0 && (counts.approved + counts.cancelled) === total,
        blocked: counts.changes_requested + counts.rejected + counts.pending,
    };
}

/**
 * Request-level rollup written to `autopsy-requested/<topicId>/auditState` for a
 * mass collection. The web query only indexes the top-level field, so the
 * per-body states must be summarised here: changes wins (visibility), otherwise
 * any unsubmitted/pending body is pending, and a fully approved/cancelled
 * collection is approved.
 * @returns {''|'pending'|'changes_requested'|'approved'}
 */
export function collectionAuditState(cases = {}) {
    const r = collectionAudit(cases);
    if (r.total === 0) return '';
    if (r.changes_requested > 0) return 'changes_requested';
    if (r.rejected > 0) return 'pending'; // triage needed; keep it visible
    if (r.pending > 0 || r.outstanding > 0) return 'pending';
    if (r.allResolved) return 'approved';
    return 'pending';
}

/**
 * Why a release cannot run, or null when it can.
 * @param {object} record - the single case or the `cases/<idx>` body
 * @param {object|null} collection - the full cases map for scope 'collection'
 * @param {'body'|'collection'} scope
 * @returns {null|'cancelled'|'not_approved'|'stale_version'|'collection_not_resolved'}
 */
export function auditReleaseBlocker({ record = {}, collection = null, scope = 'collection' } = {}) {
    const status = bodyAuditStatus(record);
    if (status === 'cancelled') return 'cancelled';
    if (status !== 'approved') return 'not_approved';
    const decidedAt = record.audit?.decidedAt || record.approvedAt;
    const bbAt = record.audit?.bbCodeUpdatedAt;
    if (bbAt && decidedAt && new Date(decidedAt).getTime() < new Date(bbAt).getTime()) {
        return 'stale_version';
    }
    if (scope === 'collection' && collection) {
        const rollup = collectionAudit(collection);
        if (!rollup.allResolved) return 'collection_not_resolved';
    }
    return null;
}

export function nextAuditRound({ prevAudit = {}, prevState = '', bbHash = '' } = {}) {
    const prevRound = Number(prevAudit.round) || 1;
    const decidedBefore = !!prevState && prevState !== 'pending';
    // A prior audit without a stored hash (submitted before the hash shipped)
    // counts as changed once, so its old panel cannot approve new content.
    const hasPrev = !!prevState || Number(prevAudit.round) > 0;
    const contentChanged = hasPrev && prevAudit.bbHash !== bbHash;
    return (decidedBefore || contentChanged) ? prevRound + 1 : prevRound;
}

/** Stage a submit runs under: live stops after submit; off/shadow distribute. */
export function submitStageFor(mode = auditMode()) {
    return mode === 'live' ? 'submit' : 'both';
}

/** Should the pending audit embed be posted? Submit only, and never in off. */
export function auditEmbedAllowed({ mode = auditMode(), stage = 'both' } = {}) {
    return mode !== 'off' && stage !== 'release';
}

/** Should the distribution steps run in this stage? */
export function distributionAllowed({ mode = auditMode(), stage = 'both' } = {}) {
    if (stage === 'submit') return false;
    if (stage === 'release') return true;
    return mode !== 'live';
}

/**
 * Human label for an audit decision: "Case 567 - Body 2/3 - Jane Doe ((OOC))".
 * Falls back to whatever is present; never renders an empty segment.
 */
export function auditCaseLabel({ caseNum = '', name = '', ooc = '', bodyIndex = null, bodyCount = null } = {}) {
    const parts = [];
    if (caseNum) parts.push(`Case ${caseNum}`);
    if (bodyIndex != null) parts.push(`Body ${bodyIndex}/${bodyCount || '?'}`);
    if (name) parts.push(ooc ? `${name} ((${ooc}))` : name);
    return parts.join(' - ');
}

export function statusLabel(status) {
    return STATUS_LABELS[status] || STATUS_LABELS.pending;
}

/**
 * A decided panel is a notification, not the record: it retires itself. The
 * audit trail lives in `audit-requested/<topic>` and on the web.
 */
export const AUDIT_PANEL_TTL_MS = 3 * 60 * 60 * 1000;

/** Discord's relative timestamp keeps the countdown live without edits. */
export function auditPanelExpiryNote(expiresAt) {
    const unix = Math.floor(Number(expiresAt) / 1000);
    if (!unix) return '';
    return `This request has been processed; this supervisor request will be destroyed <t:${unix}:R>.`;
}

/** `audit_s_<topic>_<round>_<action>` or `audit_b_<topic>_<idx>_<round>_<action>`. */
export function buildAuditCustomId({ kind = 'single', topicId, caseIdx = null, round = 1, action }) {
    if (!topicId || !action) throw new TypeError('buildAuditCustomId: topicId and action are required');
    const base = kind === 'body'
        ? `audit_b_${topicId}_${caseIdx}_${round}`
        : `audit_s_${topicId}_${round}`;
    return `${base}_${action}`;
}

/** Modal id: `audit_m_s_...` or `audit_m_b_...`. */
export function buildAuditModalCustomId({ kind = 'single', topicId, caseIdx = null, round = 1, action }) {
    if (!topicId || !action) throw new TypeError('buildAuditModalCustomId: topicId and action are required');
    return kind === 'body'
        ? `audit_m_b_${topicId}_${caseIdx}_${round}_${action}`
        : `audit_m_s_${topicId}_${round}_${action}`;
}

/**
 * Parse any audit custom id.
 * @returns {null | {kind:'single'|'body'|'modal-single'|'modal-body',
 *   topicId:string, caseIdx:number|null, round:number, action:string}}
 */
export function parseAuditCustomId(id) {
    const value = String(id || '');
    let m = value.match(/^audit_m_b_(\d{1,12})_(\d{1,3})_(\d{1,3})_(changes|reject)$/);
    if (m) return { kind: 'modal-body', topicId: m[1], caseIdx: Number(m[2]), round: Number(m[3]), action: m[4] };
    m = value.match(/^audit_m_s_(\d{1,12})_(\d{1,3})_(changes|reject)$/);
    if (m) return { kind: 'modal-single', topicId: m[1], caseIdx: null, round: Number(m[2]), action: m[3] };
    m = value.match(/^audit_b_(\d{1,12})_(\d{1,3})_(\d{1,3})_(approve|changes|reject)$/);
    if (m) return { kind: 'body', topicId: m[1], caseIdx: Number(m[2]), round: Number(m[3]), action: m[4] };
    m = value.match(/^audit_s_(\d{1,12})_(\d{1,3})_(approve|changes|reject)$/);
    if (m) return { kind: 'single', topicId: m[1], caseIdx: null, round: Number(m[2]), action: m[3] };
    return null;
}

/**
 * Pending-review embed for one case or one mass body.
 * The caller edits it to the final status after a decision.
 */
export function buildBodyAuditEmbed({
    kind = 'single',
    status = 'pending',
    topicId = '',
    caseIdx = null,
    round = 1,
    caseNumber = '',
    caseTitle = '',
    decedent = '',
    ooc = '',
    me = '',
    deathType = '',
    bodyIndex = null,
    bodyCount = null,
    caseUrl = '',
    submittedAt = Date.now(),
    decidedBy = '',
    decisionNote = '',
    expiresAt = null,
} = {}) {
    const isMassBody = kind === 'body' && bodyIndex != null && bodyCount != null;
    const color = AUDIT_COLORS[status] ?? AUDIT_COLORS.pending;
    // The stored caseTitle already reads "Case 567 - <subject> [FACTION] - <ME>",
    // so prefixing it again produced "Case #567 - Case 567 - ...". Strip the
    // stored prefix and the trailing ME name before rebuilding the line.
    const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let subject = String(caseTitle || '').trim();
    if (caseNumber) {
        subject = subject
            .replace(new RegExp(`^Case\\s*#?\\s*${escapeRe(caseNumber)}\\s*[-:]\\s*`, 'i'), '')
            .trim();
    }
    if (me) subject = subject.replace(new RegExp(`\\s*-\\s*${escapeRe(me)}\\s*$`, 'i'), '').trim();
    const isMassTitle = /^Mass Autopsy\b/i.test(subject);
    const title = isMassBody
        ? `Mass Autopsy Report - Body ${bodyIndex}/${bodyCount}`
        : isMassTitle
            ? `Mass Autopsy Report${status === 'pending' ? ' Awaiting Audit' : ` - ${statusLabel(status)}`}`
            : `Autopsy Report${status === 'pending' ? ' Awaiting Audit' : ` - ${statusLabel(status)}`}`;
    const caseLine = [caseNumber ? `Case #${caseNumber}` : '', subject].filter(Boolean).join(' - ');
    const submittedUnix = Math.floor(Number(submittedAt) / 1000);

    const lines = [
        caseLine ? `**${caseLine}**` : '',
        decedent ? `**Decedent:** ${decedent}${ooc ? ` ((${ooc}))` : ''}` : '',
        me ? `**Medical Examiner:** ${me}` : '',
        deathType ? `**Type:** ${deathType}` : '',
        '',
        status === 'pending'
            ? (isMassBody
                ? 'This body has been submitted. Approve it to mark it complete; the collection releases automatically when every body is approved.'
                : 'The report is posted in the case thread. Approve to release distribution to the requesting agency.')
            : `**${statusLabel(status)}**${decidedBy ? ` by ${decidedBy}` : ''}${decisionNote ? `\n> ${decisionNote}` : ''}`,
        status === 'pending' || !expiresAt ? '' : `\n${auditPanelExpiryNote(expiresAt)}`,
    ].filter((line) => line !== '');

    const embed = new EmbedBuilder()
        .setColor(color)
        .setAuthor({ name: 'PHMC Medical Examiner Office' })
        .setTitle(title)
        .setDescription(lines.join('\n'));

    if (isMassBody) embed.addFields({ name: 'Body', value: `${bodyIndex}/${bodyCount}`, inline: true });
    embed.addFields(
        { name: 'Medical Examiner', value: me || 'Not recorded', inline: true },
        { name: 'Type', value: deathType || 'Not recorded', inline: true },
        { name: 'Submitted', value: `<t:${submittedUnix}:R>`, inline: true },
        { name: 'Case', value: caseUrl ? `[View case](<${caseUrl}>)` : 'Case link pending', inline: true },
    );

    embed.setFooter({ text: `PHMC - Autopsy Audit - Round ${round}` }).setTimestamp();
    return embed;
}

/** Action row for a pending audit embed. `rejectLabel` is `CANCEL BODY` for a
 * mass body (the action excludes that body from the batch) and `REJECT` for a
 * single case (terminal). */
export function buildBodyAuditRow({ kind = 'single', topicId, caseIdx = null, round = 1, caseUrl = '', rejectLabel = 'REJECT' } = {}) {
    const link = caseUrl || 'https://phmc.gta.world/';
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('VIEW CASE FILE').setStyle(ButtonStyle.Link).setURL(link),
        new ButtonBuilder()
            .setCustomId(buildAuditCustomId({ kind, topicId, caseIdx, round, action: AUDIT_ACTIONS.APPROVE }))
            .setLabel('APPROVE')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(buildAuditCustomId({ kind, topicId, caseIdx, round, action: AUDIT_ACTIONS.CHANGES }))
            .setLabel('CHANGES NEEDED')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(buildAuditCustomId({ kind, topicId, caseIdx, round, action: AUDIT_ACTIONS.REJECT }))
            .setLabel(rejectLabel)
            .setStyle(ButtonStyle.Danger),
    );
}

/** Link-only row for a decided embed: the case thread and the web form. */
export const AUDIT_FORMS_URL = 'https://gtaw-forms.github.io/forms/';

export function buildAuditLinkRow({ topicId, caseIdx = null, caseUrl = '' } = {}) {
    const loadUrl = `${AUDIT_FORMS_URL}#/load/${topicId}/${caseIdx == null ? 0 : Number(caseIdx)}`;
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('VIEW CASE FILE').setStyle(ButtonStyle.Link).setURL(caseUrl || 'https://phmc.gta.world/'),
        new ButtonBuilder().setLabel('OPEN IN PHMC FORMS').setStyle(ButtonStyle.Link).setURL(loadUrl),
    );
}

/** Reason modal for CHANGES NEEDED / REJECT. */
export function buildAuditReasonModal({ kind = 'single', topicId, caseIdx = null, round = 1, action } = {}) {
    const changing = action === AUDIT_ACTIONS.CHANGES;
    const modal = new ModalBuilder()
        .setCustomId(buildAuditModalCustomId({ kind, topicId, caseIdx, round, action }))
        .setTitle(changing ? 'Changes Needed' : 'Decline Autopsy');
    const reason = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel(changing ? 'What needs changing?' : 'Reason for declining')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(1000);
    modal.addComponents(new ActionRowBuilder().addComponents(reason));
    return modal;
}
