import React, { useEffect, useState } from 'react';
import {
    HOLIDAY_DISCORD_URL,
    HOLIDAY_WARNING_BUTTON,
    HOLIDAY_WARNING_SECONDS,
    HOLIDAY_WARNING_TITLE,
} from '../../utils/holidayMode';

const emphasis = { fontWeight: 800, color: 'var(--text)' };
const emphasisAmber = { fontWeight: 800, color: 'var(--amber)' };

/**
 * Holiday mode confirmation box shown before submitting an autopsy request
 * during the holiday period. The requester must wait out the full read timer
 * and then explicitly click I UNDERSTAND — nothing is written to Firebase
 * until that click.
 */
const HolidayAutopsyConfirmationModal = ({ show, onConfirm, onCancel }) => {
    const totalMs = HOLIDAY_WARNING_SECONDS * 1000;
    const [remainingMs, setRemainingMs] = useState(totalMs);

    useEffect(() => {
        if (!show) return undefined;
        setRemainingMs(totalMs);
        const startedAt = Date.now();
        const timer = setInterval(() => {
            const left = Math.max(0, totalMs - (Date.now() - startedAt));
            setRemainingMs(left);
            if (left <= 0) clearInterval(timer);
        }, 200);
        return () => clearInterval(timer);
    }, [show, totalMs]);

    if (!show) return null;

    const ready = remainingMs <= 0;
    const secondsLeft = Math.ceil(remainingMs / 1000);

    return (
        <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="holiday-autopsy-warning-title"
            aria-describedby="holiday-autopsy-warning-body"
            onClick={(e) => e.stopPropagation()}
            style={{
                position: 'fixed', inset: 0, zIndex: 30000,
                background: 'rgba(6,10,18,0.82)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                padding: 20,
            }}
        >
            <div style={{
                maxWidth: 620, width: '100%', maxHeight: '90vh', overflowY: 'auto',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--amber)',
                borderRadius: 14,
                boxShadow: '0 24px 80px rgba(0,0,0,0.65)',
            }}>
                {/* Header */}
                <div style={{
                    padding: '18px 24px', display: 'flex', alignItems: 'center', gap: 14,
                    borderBottom: '1px solid var(--border)',
                    background: 'linear-gradient(90deg, rgba(232,163,61,0.16), rgba(232,163,61,0.04))',
                }}>
                    <div style={{
                        width: 38, height: 38, borderRadius: '50%', flexShrink: 0,
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        background: 'var(--amber-dim)', border: '1px solid var(--amber)',
                        color: 'var(--amber)', fontSize: 18,
                    }}>
                        <i className="fas fa-triangle-exclamation" />
                    </div>
                    <div style={{ minWidth: 0 }}>
                        <div id="holiday-autopsy-warning-title" style={{ fontSize: 16.5, fontWeight: 800, color: 'var(--text)', lineHeight: 1.3 }}>
                            {HOLIDAY_WARNING_TITLE}
                        </div>
                        <div style={{ marginTop: 4, fontSize: 10.5, fontWeight: 800, letterSpacing: 0.9, textTransform: 'uppercase', color: 'var(--amber)' }}>
                            Autopsy Request · Holiday Period
                        </div>
                    </div>
                </div>

                {/* Body */}
                <div id="holiday-autopsy-warning-body" style={{ padding: '22px 24px 8px', color: 'var(--text)', fontSize: 14, lineHeight: 1.75 }}>
                    <p style={{ margin: '0 0 14px' }}>
                        Please note that PHMC Coroners are under <strong style={emphasisAmber}>HOLIDAY MODE</strong>.
                        Your autopsy will be <strong style={emphasis}>ACKNOWLEDGED</strong>, but it will be handled in the <strong style={emphasis}>NEW YEAR</strong>.
                    </p>

                    <p style={{ margin: '0 0 6px' }}>
                        Rare exemptions may be given for cases of critical urgency; these will be handled on a case-by-case basis, subject to <strong style={emphasis}>PHMC Coroner Command</strong> review.
                    </p>

                    <div style={{
                        margin: '16px 0', padding: '14px 16px', borderRadius: 10,
                        background: 'rgba(232,163,61,0.08)',
                        border: '1px solid rgba(232,163,61,0.45)',
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                            <i className="fas fa-calendar-days" style={{ color: 'var(--amber)', fontSize: 13 }} />
                            <span style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--amber)' }}>
                                Holiday Period
                            </span>
                        </div>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)', lineHeight: 1.55 }}>
                            20th of December 2026 (00:01 UTC) — 1st of January 2027 (5:00 PM UTC)
                        </div>
                        <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.7, color: 'var(--text-muted)' }}>
                            Autopsies submitted during this time will be <strong style={emphasis}>ACKNOWLEDGED</strong>, but <strong style={emphasis}>PROCESSED AFTER</strong> the 1st of January.
                        </div>
                    </div>

                    <p style={{ margin: '0 0 4px' }}>
                        Requests for exemptions shall be forwarded to either <strong style={emphasis}>Jade Stewart</strong> or <strong style={emphasis}>Alyson Frost</strong>.
                    </p>
                    <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                        For holiday updates and exemption questions, join the PHMC Discord:{' '}
                        <a
                            href={HOLIDAY_DISCORD_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'var(--teal)', fontWeight: 600, textDecoration: 'underline', wordBreak: 'break-all' }}
                        >
                            discord.gg/x3hQJ3NTn
                        </a>
                    </div>
                </div>

                {/* Footer / confirmation */}
                <div style={{
                    marginTop: 8, padding: '14px 24px 18px',
                    borderTop: '1px solid var(--border)',
                    display: 'flex', flexDirection: 'column', gap: 12,
                }}>
                    <div style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                        fontSize: 12.5, fontWeight: 700,
                        color: ready ? 'var(--teal)' : 'var(--amber)',
                    }}>
                        <i className={`fas ${ready ? 'fa-check-circle' : 'fa-hourglass-half'}`} />
                        <span>
                            {ready
                                ? 'You may now confirm below.'
                                : `Please read the notice above — confirmation unlocks in ${secondsLeft}s.`}
                        </span>
                    </div>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                        <button
                            type="button"
                            onClick={onCancel}
                            style={{
                                background: 'var(--bg-surface)', border: '1px solid var(--border)',
                                color: 'var(--text)', borderRadius: 7, padding: '10px 18px',
                                fontSize: 13, fontWeight: 600, cursor: 'pointer',
                            }}
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            disabled={!ready}
                            onClick={onConfirm}
                            title={ready ? 'Confirm and submit the autopsy request' : `Please wait ${secondsLeft}s before confirming`}
                            style={{
                                background: ready ? 'var(--amber)' : 'var(--bg-surface)',
                                border: `1px solid ${ready ? 'var(--amber)' : 'var(--border)'}`,
                                color: ready ? '#17130b' : 'var(--text-faint)',
                                borderRadius: 7, padding: '10px 22px', fontSize: 13,
                                fontWeight: 800, letterSpacing: 0.4,
                                cursor: ready ? 'pointer' : 'not-allowed',
                                opacity: ready ? 1 : 0.55,
                                transition: 'background 0.15s ease, color 0.15s ease, opacity 0.15s ease',
                            }}
                        >
                            {ready ? HOLIDAY_WARNING_BUTTON : `${HOLIDAY_WARNING_BUTTON} (${secondsLeft}s)`}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default HolidayAutopsyConfirmationModal;
