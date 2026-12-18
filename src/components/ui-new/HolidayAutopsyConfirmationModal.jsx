import React, { useEffect, useState } from 'react';
import {
    HOLIDAY_WARNING_BUTTON,
    HOLIDAY_WARNING_PARAGRAPHS,
    HOLIDAY_WARNING_SECONDS,
    HOLIDAY_WARNING_TITLE,
} from '../../utils/holidayMode';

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
                maxWidth: 640, width: '100%', maxHeight: '90vh', overflowY: 'auto',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--amber)',
                borderRadius: 12,
                boxShadow: '0 24px 80px rgba(0,0,0,0.65)',
            }}>
                <div style={{
                    padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 12,
                    borderBottom: '1px solid var(--border)',
                    background: 'var(--amber-dim)',
                }}>
                    <i className="fas fa-triangle-exclamation" style={{ fontSize: 22, color: 'var(--amber)', flexShrink: 0 }} />
                    <div id="holiday-autopsy-warning-title" style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--text)', lineHeight: 1.35 }}>
                        {HOLIDAY_WARNING_TITLE}
                    </div>
                </div>

                <div id="holiday-autopsy-warning-body" style={{ padding: '16px 18px 6px', color: 'var(--text)', fontSize: 13.5, lineHeight: 1.65 }}>
                    {HOLIDAY_WARNING_PARAGRAPHS.map((paragraph, idx) => (
                        <p
                            key={idx}
                            style={idx === 2
                                ? {
                                    margin: '10px 0', padding: '9px 12px', borderRadius: 8,
                                    background: 'var(--amber-dim)', border: '1px solid var(--amber)',
                                    color: 'var(--text)', fontWeight: 600, fontSize: 13,
                                }
                                : { margin: '0 0 10px' }}
                        >
                            {paragraph}
                        </p>
                    ))}
                </div>

                <div style={{ padding: '4px 18px 16px' }}>
                    <div style={{
                        fontSize: 12, color: ready ? 'var(--teal)' : 'var(--amber)',
                        fontWeight: 700, textAlign: 'center', marginBottom: 10,
                    }}>
                        {ready
                            ? 'You may now confirm below.'
                            : `Please read the notice above — confirmation unlocks in ${secondsLeft}s.`}
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                        <button
                            type="button"
                            onClick={onCancel}
                            style={{
                                background: 'var(--bg-surface)', border: '1px solid var(--border)',
                                color: 'var(--text)', borderRadius: 6, padding: '9px 16px',
                                fontSize: 12.5, cursor: 'pointer',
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
                                background: ready ? 'var(--amber-dim)' : 'var(--bg-surface)',
                                border: `1px solid ${ready ? 'var(--amber)' : 'var(--border)'}`,
                                color: ready ? 'var(--amber)' : 'var(--text-faint)',
                                borderRadius: 6, padding: '9px 18px', fontSize: 12.5,
                                fontWeight: 800, letterSpacing: 0.3,
                                cursor: ready ? 'pointer' : 'not-allowed',
                                opacity: ready ? 1 : 0.55,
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
