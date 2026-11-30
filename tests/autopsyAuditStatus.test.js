/**
 * Web audit-state mapping (AssignedAutopsiesModal chip / autopsy form header).
 *
 * `completedAt` stays the ME save, so the chip must not read it as "sent" once
 * an audit state exists. These cases lock that split.
 */
import { describe, it, expect } from 'vitest';
import {
    AUDIT_VISIBLE_STATES,
    auditDecisionReason,
    auditStatusLabel,
    caseAuditStatus,
    normalizeAuditState,
} from '../src/utils/autopsyAuditStatus.js';

describe('normalizeAuditState', () => {
    it('lowercases known states and rejects anything else', () => {
        expect(normalizeAuditState('PENDING')).toBe('pending');
        expect(normalizeAuditState(' changes_requested ')).toBe('changes_requested');
        expect(normalizeAuditState('nonsense')).toBe('');
        expect(normalizeAuditState(undefined)).toBe('');
    });
});

describe('caseAuditStatus', () => {
    it('shows audit-pending after the ME save (completedAt is not "sent")', () => {
        expect(caseAuditStatus({ completedAt: '2026-11-30T00:00:00Z', auditState: 'pending' }))
            .toBe('awaiting_audit');
        expect(caseAuditStatus({ completedAt: 'x', audit: { state: 'pending' } }))
            .toBe('awaiting_audit');
    });

    it('keeps changes requested distinct', () => {
        expect(caseAuditStatus({ completedAt: 'x', auditState: 'changes_requested' }))
            .toBe('changes_requested');
    });

    it('is "approved" while release runs and "sent" once it is recorded', () => {
        expect(caseAuditStatus({ completedAt: 'x', auditState: 'approved' })).toBe('approved');
        expect(caseAuditStatus({ auditState: 'approved', deployStatus: 'deployed' })).toBe('sent');
        expect(caseAuditStatus({ auditState: 'approved', audit: { releasedAt: 'x' } })).toBe('sent');
    });

    it('treats a legacy completed case (no audit state) as sent', () => {
        expect(caseAuditStatus({ completedAt: 'x' })).toBe('sent');
        expect(caseAuditStatus({ completedAt: 'x', auditState: 'not_required' })).toBe('sent');
    });

    it('renders nothing for an unsaved or unknown case', () => {
        expect(caseAuditStatus({})).toBe('');
        expect(caseAuditStatus({ completedAt: null, auditState: 'nonsense' })).toBe('');
        expect(caseAuditStatus(null)).toBe('');
    });

    it('keeps rejected and cancelled visible', () => {
        expect(caseAuditStatus({ auditState: 'rejected' })).toBe('rejected');
        expect(caseAuditStatus({ auditState: 'cancelled' })).toBe('cancelled');
    });
});

describe('status labels and reason', () => {
    it('labels every chip state', () => {
        expect(auditStatusLabel('awaiting_audit')).toBe('Awaiting supervisor audit');
        expect(auditStatusLabel('changes_requested')).toBe('Changes requested');
        expect(auditStatusLabel('approved')).toBe('Approved - sending');
        expect(auditStatusLabel('sent')).toBe('Sent');
    });

    it('reads the latest reason only from the existing audit blob', () => {
        const changes = { auditState: 'changes_requested', audit: { decisionNote: ' Missing toxicology ' } };
        expect(auditDecisionReason(changes)).toBe('Missing toxicology');
        expect(auditDecisionReason({ auditState: 'rejected', audit: { reason: 'Duplicate' } })).toBe('Duplicate');
        expect(auditDecisionReason({ auditState: 'pending', audit: { decisionNote: 'x' } })).toBe('');
        expect(auditDecisionReason({ auditState: 'changes_requested', audit: {} })).toBe('');
    });

    it('exposes the audit-visible states used by the modal merge query', () => {
        expect(AUDIT_VISIBLE_STATES).toEqual(['pending', 'changes_requested']);
    });
});
