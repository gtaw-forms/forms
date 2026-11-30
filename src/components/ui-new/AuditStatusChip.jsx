import React from 'react';
import { auditDecisionReason, auditStatusLabel, caseAuditStatus } from '../../utils/autopsyAuditStatus';

/**
 * Audit state chip for the ME surfaces (assigned-autopsy row, autopsy form
 * header, Case Info). Renders nothing when the case has no audit state yet.
 * `showReason` appends the latest supervisor reason when the bot recorded one
 * on `audit` (changes requested / rejected only).
 */
const TONES = {
  awaiting_audit: { bg: 'var(--amber-dim)', color: 'var(--amber)', border: 'rgba(232,163,61,0.25)', icon: 'fas fa-hourglass-half' },
  changes_requested: { bg: 'var(--danger-dim)', color: 'var(--danger)', border: 'rgba(229,86,107,0.25)', icon: 'fas fa-pen' },
  approved: { bg: 'var(--teal-dim)', color: 'var(--teal)', border: 'var(--border-accent)', icon: 'fas fa-paper-plane' },
  sent: { bg: 'var(--teal-dim)', color: 'var(--teal)', border: 'var(--border-accent)', icon: 'fas fa-check' },
  rejected: { bg: 'var(--danger-dim)', color: 'var(--danger)', border: 'rgba(229,86,107,0.25)', icon: 'fas fa-ban' },
  cancelled: { bg: 'var(--bg-surface)', color: 'var(--text-muted)', border: 'var(--border)', icon: 'fas fa-times' },
};

const AuditStatusChip = ({ record, showReason = false, style }) => {
  const status = caseAuditStatus(record);
  if (!status) return null;
  const tone = TONES[status] || TONES.awaiting_audit;
  const reason = showReason ? auditDecisionReason(record) : '';

  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, ...style }}>
      <span style={{
        display: 'inline-flex', alignItems: 'center', gap: 4,
        fontSize: 9.5, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase',
        padding: '2px 7px', borderRadius: 4,
        background: tone.bg, color: tone.color, border: `1px solid ${tone.border}`,
        fontFamily: 'var(--mono)', whiteSpace: 'nowrap',
      }}>
        <i className={tone.icon} style={{ fontSize: 9 }} />
        {auditStatusLabel(status)}
      </span>
      {reason && (
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)', lineHeight: 1.45, wordBreak: 'break-word' }}>
          {reason}
        </span>
      )}
    </span>
  );
};

export default AuditStatusChip;
