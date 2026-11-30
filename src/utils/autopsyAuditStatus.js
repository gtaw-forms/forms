/**
 * autopsyAuditStatus — the ME-facing audit state of one autopsy case/body.
 *
 * Pure (no Firebase, no React) so the mapping can be unit-tested. The state
 * lives on `autopsy-requested/<topicId>` (`auditState`) or, for one body of a
 * mass collection, on `cases/<idx>`; the decision detail is in `audit`.
 *
 * `completedAt` keeps its meaning (the ME save) — it is NOT an audit or
 * distribution marker once the gate is on.
 */

export const AUDIT_VISIBLE_STATES = Object.freeze(['pending', 'changes_requested']);

const KNOWN_STATES = Object.freeze([
    'pending',
    'approved',
    'changes_requested',
    'rejected',
    'cancelled',
    'not_required',
]);

export const AUDIT_STATUS_LABELS = Object.freeze({
    awaiting_audit: 'Awaiting supervisor audit',
    changes_requested: 'Changes requested',
    approved: 'Approved - sending',
    sent: 'Sent',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
});

/** Lowercase a stored state; anything unrecognised becomes ''. */
export function normalizeAuditState(raw) {
    const state = String(raw || '').trim().toLowerCase();
    return KNOWN_STATES.includes(state) ? state : '';
}

/**
 * Status for the chip.
 *
 * - `pending` after the ME save            -> awaiting_audit
 * - `changes_requested`                    -> changes_requested
 * - `approved` while release runs          -> approved
 * - `approved` once release recorded a sent marker -> sent
 * - no `auditState` (legacy / AUDIT_MODE=off) with `completedAt` -> sent
 *   (today's save path distributes immediately, so a completed case was sent)
 * - no audit state and no save             -> '' (no chip)
 *
 * @returns {'awaiting_audit'|'changes_requested'|'approved'|'sent'|'rejected'|'cancelled'|''}
 */
export function caseAuditStatus(record = {}) {
    const rec = record || {};
    const raw = normalizeAuditState(rec.auditState ?? rec.audit?.state);

    if (raw === 'rejected') return 'rejected';
    if (raw === 'cancelled') return 'cancelled';
    if (raw === 'changes_requested') return 'changes_requested';
    if (raw === 'approved') {
        // Optional release markers; absent until the release step stamps one,
        // in which case "Approved - sending" is the truthful label.
        return isSent(rec) ? 'sent' : 'approved';
    }
    if (raw === 'pending') return 'awaiting_audit';
    if (raw === 'not_required') return rec.completedAt ? 'sent' : '';

    // No gate: completedAt is still the end of the save -> distribute path.
    return rec.completedAt ? 'sent' : '';
}

function isSent(rec) {
    return !!(
        rec.sentAt
        || rec.audit?.sentAt
        || rec.audit?.releasedAt
        || rec.deployStatus === 'deployed'
    );
}

export function auditStatusLabel(status) {
    return AUDIT_STATUS_LABELS[status] || '';
}

/**
 * Latest supervisor reason, only from the `audit` blob the bot already writes.
 * Never synthesised — no reason means no text.
 */
export function auditDecisionReason(record = {}) {
    const rec = record || {};
    const status = caseAuditStatus(rec);
    if (status !== 'changes_requested' && status !== 'rejected') return '';
    const audit = rec.audit || {};
    const note = audit.decisionNote ?? audit.reason ?? '';
    return typeof note === 'string' ? note.trim() : '';
}
