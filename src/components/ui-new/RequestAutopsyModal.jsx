import React, { useState, useEffect } from 'react';
import { ref, push } from 'firebase/database';
import { database } from '../../firebase';
import {
    parseTimeOfDeath,
    inferEthnicity,
    isLspdRequester,
    isLeAgency,
    PRIVATE_JUSTIFICATION_MIN,
    SYNOPSIS_MIN_CHARS,
    resolveOAuthCharacterId,
    buildPrivateAutopsyRequestPayload,
} from '../../utils/autopsyRequest';
import AutopsyGuidelinesModal from './AutopsyGuidelinesModal';
import HolidayAutopsyConfirmationModal from './HolidayAutopsyConfirmationModal';
import { isHolidayMode } from '../../utils/holidayMode';

const inputStyle = {
    width: '100%', background: 'var(--bg-surface)', border: '1px solid var(--border)',
    color: 'var(--text)', borderRadius: 6, padding: '8px 10px', fontSize: 12.5,
    boxSizing: 'border-box', marginTop: 4,
};
const labelStyle = { fontSize: 11, color: 'var(--text-faint)', fontWeight: 600, display: 'block' };

// Required-field markers: red asterisk (label text itself stays neutral so it
// doesn't read as a validation error) + hover bubble explaining WHY the ME
// team needs it. Optional fields get an explicit "(optional)" suffix instead.
const reqStar = <span style={{ color: '#ff6b6b' }} title="Required">*</span>;
const optionalTag = <span style={{ fontWeight: 400, color: 'var(--text-faint)' }}> (optional)</span>;
const infoBubble = (hint) => (
    <span title={hint} style={{ display: 'inline-block', marginLeft: 5, width: 14, height: 14, lineHeight: '13px', textAlign: 'center', borderRadius: '50%', border: '1px solid var(--text-faint)', color: 'var(--text-faint)', fontSize: 9, fontWeight: 700, cursor: 'help', verticalAlign: '1px' }}>i</span>
);
const requiredNote = (
    <span style={{ fontWeight: 400, color: 'var(--text-faint)', fontSize: 10.5 }}>
        ({reqStar} required — requests without requester details can&apos;t be processed)
    </span>
);

const RequestAutopsyModal = ({ show, onClose, record, showNotification, characterName, user }) => {
    const [requestKind, setRequestKind] = useState('standard');
    const [privateJustification, setPrivateJustification] = useState('');
    const [deathType, setDeathType] = useState('PK');
    const [requesterName, setRequesterName] = useState('');
    const [requesterRank, setRequesterRank] = useState('');
    const [requesterDept, setRequesterDept] = useState('');
    const [guidelinesRead, setGuidelinesRead] = useState(false);
    const [requesterCell, setRequesterCell] = useState('');
    const [requesterDiscord, setRequesterDiscord] = useState('');
    const [synopsis, setSynopsis] = useState('');
    const [causeDetail, setCauseDetail] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [showGuidelines, setShowGuidelines] = useState(false);
    const [showHolidayConfirm, setShowHolidayConfirm] = useState(false);
    const [showDecedent, setShowDecedent] = useState(false);
    const [agencyForum, setAgencyForum] = useState('');
    const [forumAccountUrl, setForumAccountUrl] = useState('');

    // Badge/Serial is LOCKED to the active OAuth character id (character[].id,
    // never memberid). Verified pre-launch; not user-editable.
    const oauthBadge = resolveOAuthCharacterId(user);

    const oocMatch = String(record?.name || '').match(/\(\(\s*([^)]*?)\s*\)\)/);
    const decedentName = String(record?.name || '').replace(/\(\([^)]*\)\)/g, '').trim() || 'Unknown';
    const oocName = oocMatch ? oocMatch[1].trim() : '';
    const { dateOfDeath, timeOfDeath } = parseTimeOfDeath(record?.timeOfDeath);
    const ethnicity = inferEthnicity(record);

    useEffect(() => {
        if (show) {
            setRequestKind('standard');
            setPrivateJustification('');
            setDeathType('PK');
            setRequesterName('');
            setRequesterRank('');
            setRequesterDept('');
            setGuidelinesRead(false);
            setRequesterCell('');
            setRequesterDiscord('');
            setSynopsis('');
            setCauseDetail('');
            setSubmitting(false);
            setShowDecedent(false);
            setAgencyForum('');
            setForumAccountUrl('');
            setShowHolidayConfirm(false);
        }
    }, [show]);

    if (!show) return null;

    // AGENCY tag for the topic title — prefer the explicit agency selection, then
    // derive from Department / Assignment (e.g. "LSPD - Homicide" → LSPD).
    const agencyTag = agencyForum || (requesterDept.match(/^([A-Z]{3,5})/) || [])[1] || 'PHMC';

    const topicTitle = `Autopsy Request - ${decedentName} ((${oocName || 'Unknown OOC'})) [${agencyTag}]`;

    const buildRequestBBCode = () => {
        // Blank optional fields render as D.N.A (Did Not Answer) — never raw
        // 'ANSWER' placeholders. Name/Rank/Department/Forum Account are gated
        // as required at submit (see handleSubmit); cell stays optional.
        const DNA = 'D.N.A (Did Not Answer)';
        const ans = (v) => String(v || '').trim() || DNA;
        return `[divbox=grey][center][img]https://i.imgur.com/s5acD6S.png[/img][/center][/divbox]
[divbox=white]
[br][/br]
[center][b][size=170]AUTOPSY REQUEST[/size][/b][/center]
[center][size=65]LOS SANTOS DEPARTMENT OF MEDICAL EXAMINER-CORONER[/size][/center]
[color=transparent]SPACER[/color]
[hr][/hr]
[center]Provide [b]full[/b] or [b]partial[/b] search input using the following fields:
[/center]
[hr][/hr]
[divbox=lightgrey][color=#800000][b]SECTION 1: REQUESTER'S INFORMATION[/b][/color][/divbox]
[divbox=white][b]1.) Name:[/b] ${ans(requesterName)}
[b]2.) Rank:[/b] ${ans(requesterRank)}
[b]3.) Department / Assignment:[/b] ${ans(requesterDept)}
[b]4.) Badge/Serial Number:[/b] ${ans(oauthBadge)}
[b] 5.) Read and understood [url=https://phmc.gta.world/viewtopic.php?t=9572]Autopsy Guidelines[/url][/b]: ${guidelinesRead ? 'YES' : 'NO'}
[b]6.) Contact Information:[/b]: 
[list][*]Cell Number: ${ans(requesterCell)}
[*]Forum Account: ${ans(forumAccountUrl)}
[*](( Discord Name: ${ans(requesterDiscord)} ))[/list]

[/divbox]
[br][/br][divbox=lightgrey][color=#800000][b]SECTION 2: DECEDENT'S INFORMATION[/b][/color][/divbox]
[divbox=white][size=85](If you are requesting for multiple bodies, you can number them instead of separate topics. EX: John Doe (1), John Doe (2)) - You must include the OOC names here in brackets next to the name, EX: John Doe ((Mark Smith)) [/size]
[b]1.) Decedent Name:[/b] ${decedentName} ((${oocName || 'Unknown OOC'}))
[b]2.) Gender:[/b] ${ans(record?.sex || '')}
[b]3.) Ethnicity:[/b] ${ans(ethnicity)}
[b]4.) Date of Death:[/b] ${ans(dateOfDeath)}
[b]5.) Time of Death:[/b] ${ans(timeOfDeath)}
[b]6.) Location:[/b] ${ans(record?.location || '')}
[/divbox]
[br][/br][divbox=lightgrey][color=#800000][b]SECTION 3: DETAILS[/b][/color][/divbox]
[divbox=white][size=85](Summarize what you observed at the crime scene, include everything related to death and victim; casings, weapons etc.)[/size]
[b]1.) Synopsis:[/b] ${ans(synopsis)}
[b]2.) Reason for Autopsy:[/b] ${ans(causeDetail)}
[/divbox]
[br][/br][divbox=lightgrey][color=#800000][b][ooc]SECTION 4: OOC INFORMATION[/ooc][/b][/color][/divbox]
[divbox=white]
[b]1.) PK/CK[/b]: ${deathType}
[/divbox][/divbox]`;
    };

    const requestBBCode = buildRequestBBCode();

    // Live validity: submit stays disabled until every mandatory field is
    // filled. LSPD runs its own portal and has no forum profiles, so the
    // Forum Account URL is neither required nor shown for LSPD requesters.
    // The missing list doubles as the inline prompt + submit guard.
    const isLspd = isLspdRequester({ agencyForum, requesterDept });
    const isPrivate = requestKind === 'private';

    // Private autopsies never reach the public forums, so they are restricted to
    // law-enforcement requesters. The OAuth faction name is a best-effort hint
    // only (it can legitimately be missing — see docs/coroner-credentials-blank-bug.md);
    // the bot re-validates the agency + department and fails closed.
    const factionName = String(user?.faction?.name || user?.faction?.factionName || '').toUpperCase();
    const factionLooksNonLe = !!factionName
        && !/LSPD|POLICE|LSSD|SHERIFF|SADCR|CORRECTION|DAO|DISTRICT ATTORNEY|MARSHAL/.test(factionName);
    const privateAllowed = !factionLooksNonLe;

    const missingRequired = [];
    if (!requesterName.trim()) missingRequired.push('Name');
    if (!requesterRank.trim()) missingRequired.push('Rank');
    if (!requesterDept.trim()) missingRequired.push('Department / Assignment');
    if (!oauthBadge) missingRequired.push('Badge (OAuth character ID unavailable — sign in again)');
    if (!isLspd && !forumAccountUrl.trim()) missingRequired.push('Forum Account URL');
    if (!requesterCell.trim()) missingRequired.push('Cell Number');
    if (!synopsis.trim()) missingRequired.push('Synopsis');
    else if (synopsis.trim().length < SYNOPSIS_MIN_CHARS) missingRequired.push(`Synopsis (min ${SYNOPSIS_MIN_CHARS} chars)`);
    if (!causeDetail.trim()) missingRequired.push('Reason for Autopsy');
    if (isPrivate) {
        if (!isLeAgency(agencyForum)) missingRequired.push('Agency forum (law enforcement only)');
        if (privateJustification.trim().length < PRIVATE_JUSTIFICATION_MIN) missingRequired.push('Private justification');
    }

    const submitRequest = async () => {
        // Backstop (button is disabled while invalid, but never trust UI alone).
        if (missingRequired.length) {
            showNotification(`Required fields missing: ${missingRequired.join(', ')}.`, 'warning');
            return;
        }
        if (isPrivate && !privateAllowed) {
            showNotification('Private autopsies are available to law enforcement requesters only.', 'error');
            return;
        }
        setSubmitting(true);
        try {
            if (isPrivate) {
                // Never written to the public queue: the bot watches
                // autopsy-requests/private-pending and opens the confidential
                // f=266 case directly (no f=265 topic, no public trace).
                const payload = buildPrivateAutopsyRequestPayload({
                    record,
                    requester: {
                        name: requesterName, rank: requesterRank, dept: requesterDept,
                        badge: oauthBadge, guidelinesRead,
                        cell: requesterCell,
                        discord: requesterDiscord,
                    },
                    details: { synopsis, causeDetail },
                    justification: privateJustification,
                    characterName,
                    agencyForum,
                    forumAccountUrl,
                    deathType,
                    decedentName,
                    oocName,
                    gender: record?.sex || '',
                    ethnicity,
                    dateOfDeath,
                    timeOfDeath,
                    placeOfDeath: record?.location || '',
                });
                await push(ref(database, 'autopsy-requests/private-pending'), payload);
                showNotification(`Private autopsy request submitted for ${decedentName} — the ME team will open a confidential case.`, 'check-circle');
                onClose();
                return;
            }
            const payload = {
                caseId: record?.caseId || '',
                decedentName,
                oocName,
                gender: record?.sex || '',
                ethnicity,
                dateOfDeath,
                timeOfDeath,
                placeOfDeath: record?.location || '',
                requesterName: requesterName.trim(),
                requesterRank: requesterRank.trim(),
                requesterDept: requesterDept.trim(),
                requesterBadge: oauthBadge,
                guidelinesRead,
                requesterCell: requesterCell.trim(),
                requesterDiscord: requesterDiscord.trim(),
                agencyForum,
                forumAccountUrl: forumAccountUrl.trim(),
                deathType,
                synopsis: synopsis.trim(),
                causeDetail: causeDetail.trim(),
                source: 'web-morgue',
                status: 'pending',
                createdAt: Date.now(),
                createdBy: characterName || null,
                // Ready-to-post forum payload (f=265), matching parseAutopsyRequestBbcode:
                topicTitle,
                requestBBCode,
            };
            await push(ref(database, 'autopsy-requests/pending'), payload);
            showNotification(`Autopsy request submitted for ${decedentName} — pending ME review.`, 'check-circle');
            onClose();
        } catch (err) {
            console.error('[RequestAutopsy] Submit error:', err);
            showNotification('Failed to submit autopsy request: ' + (err?.message || err), 'error');
        } finally {
            setSubmitting(false);
        }
    };

    const handleSubmit = async () => {
        if (missingRequired.length) {
            showNotification(`Required fields missing: ${missingRequired.join(', ')}.`, 'warning');
            return;
        }
        if (isPrivate && !privateAllowed) {
            showNotification('Private autopsies are available to law enforcement requesters only.', 'error');
            return;
        }
        if (isHolidayMode()) {
            setShowHolidayConfirm(true);
            return;
        }
        await submitRequest();
    };

    const section = (title, extra) => (
        <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--teal)', borderBottom: '1px solid var(--border)', paddingBottom: 4, marginBottom: 10, marginTop: 6 }}>
            {title} {extra || null}
        </div>
    );

    // Full-viewport sheet: the request form fills the screen with a sticky
    // header and sticky action footer; only the field area scrolls.
    return (
        <div style={{ position: 'fixed', inset: 0, zIndex: 10001, background: 'var(--bg-elevated)', display: 'flex', flexDirection: 'column' }} onClick={onClose}>
            <div className="autopsy-request-sheet" style={{ width: '100%', height: '100dvh', maxHeight: '100dvh', display: 'flex', flexDirection: 'column', background: 'var(--bg-elevated)' }} onClick={e => e.stopPropagation()}>
                <div style={{ padding: '14px 20px 10px', borderBottom: '1px solid var(--border)', background: 'var(--bg-elevated)', flexShrink: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 800, marginBottom: 4 }}>
                    <i className="fas fa-microscope" style={{ marginRight: 6, color: 'var(--teal)' }} />Request Autopsy
                </div>
                <p style={{ fontSize: 11.5, color: 'var(--text-faint)', margin: 0 }}>
                    Case #{record?.caseId || '—'} — {isPrivate
                        ? 'no public request topic. The ME team receives a confidential case file.'
                        : 'mirrors the f=265 Autopsy Request form. Submitted to the ME team for review.'}
                </p>
                </div>
                <div style={{ flex: 1, overflowY: 'auto', padding: '12px 20px' }}>

                {section('REQUEST TYPE')}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                    {[
                        { key: 'standard', label: 'Standard Autopsy', icon: 'fa-globe' },
                        { key: 'private', label: 'Private Autopsy', icon: 'fa-lock' },
                    ].map(opt => {
                        const selected = requestKind === opt.key;
                        const disabled = opt.key === 'private' && !privateAllowed;
                        return (
                            <button
                                key={opt.key}
                                type="button"
                                disabled={disabled}
                                onClick={() => setRequestKind(opt.key)}
                                title={disabled
                                    ? 'Private autopsies are available to law enforcement requesters only.'
                                    : opt.key === 'private'
                                        ? 'No public forum post — delivered to your department only.'
                                        : 'Posted to the PHMC public forums as a routine request.'}
                                style={{
                                    padding: '8px 14px', fontSize: 12.5, fontWeight: 700,
                                    borderRadius: 6, cursor: disabled ? 'not-allowed' : 'pointer',
                                    opacity: disabled ? 0.45 : 1,
                                    border: `1px solid ${selected ? 'var(--teal)' : 'var(--border)'}`,
                                    background: selected ? 'var(--teal-dim)' : 'var(--bg-surface)',
                                    color: selected ? 'var(--teal)' : 'var(--text-muted)',
                                }}
                            >
                                <i className={`fas ${opt.icon} me-1`} />{opt.label}
                            </button>
                        );
                    })}
                </div>
                <div style={{
                    fontSize: 11.5, lineHeight: 1.5,
                    background: isPrivate ? 'rgba(245,158,11,0.08)' : 'var(--bg-surface)',
                    border: `1px solid ${isPrivate ? 'var(--amber, #f59e0b)' : 'var(--border)'}`,
                    borderLeft: `3px solid ${isPrivate ? 'var(--amber, #f59e0b)' : 'var(--teal)'}`,
                    borderRadius: 6, padding: '8px 11px', marginBottom: 10,
                    color: isPrivate ? 'var(--amber, #f59e0b)' : 'var(--text-faint)',
                }}>
                    {isPrivate ? (
                        <>
                            <i className="fas fa-lock me-1" />
                            Nothing will be posted to the PHMC Public Forums. You&apos;ll receive the information in your department inbox. LSPD will get it delivered via DRDB. Information in these private autopsies is withheld from public disclosure.*
                            <div style={{ marginTop: 6, fontSize: 10.5, color: 'var(--text-faint)' }}>
                                * Withheld from public disclosure — the report is filed in the confidential Case Management section and delivered to the requesting department only.
                            </div>
                        </>
                    ) : (
                        <>
                            <i className="fas fa-globe me-1" />
                            Autopsies are posted to the PHMC Public Forums as a routine request.
                        </>
                    )}
                </div>

                {isPrivate && (
                    <div style={{ marginBottom: 10 }}>
                        <span style={labelStyle}>
                            PRIVATE REQUEST — JUSTIFICATION / AUTHORITY {reqStar}
                            {infoBubble('Why this autopsy is confidential and who authorised it (CF number, supervisor, case file). Recorded on the confidential case file.')}
                        </span>
                        <textarea
                            style={{ ...inputStyle, minHeight: 60, resize: 'vertical' }}
                            value={privateJustification}
                            onChange={e => setPrivateJustification(e.target.value)}
                            placeholder="e.g. CF-2026-114 active investigation — authorised by Lieutenant Reyes"
                        />
                        <div style={{ fontSize: 10.5, color: 'var(--text-faint)', marginTop: 4 }}>
                            Minimum {PRIVATE_JUSTIFICATION_MIN} characters. Visible to the ME team only.
                        </div>
                    </div>
                )}

                {isPrivate && !isLeAgency(agencyForum) && (
                    <div style={{ marginBottom: 10, padding: '7px 10px', borderRadius: 6, background: 'rgba(220,38,38,0.10)', border: '1px solid var(--danger)', color: 'var(--danger)', fontSize: 11.5 }}>
                        <i className="fas fa-triangle-exclamation me-1" />
                        Private autopsies require a law enforcement agency forum (LSPD, LSSD, SADCR or DAO) — select one in Section 1 below.
                    </div>
                )}

                <div onClick={() => setShowDecedent(o => !o)} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12, fontWeight: 800, color: 'var(--teal)', borderBottom: '1px solid var(--border)', paddingBottom: 4, marginBottom: 10, marginTop: 6, userSelect: 'none' }}>
                    <i className={`fas fa-chevron-${showDecedent ? 'down' : 'right'}`} style={{ fontSize: 9 }} />
                    DECEDENT <span style={{ fontWeight: 400, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>(prefilled from intake)</span>
                </div>
                {showDecedent ? (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 10 }}>
                        <div><span style={labelStyle}>Decedent Name ((OOC))</span><input style={inputStyle} value={`${decedentName} ((${oocName || 'Unknown OOC'}))`} disabled /></div>
                        <div><span style={labelStyle}>Case ID</span><input style={inputStyle} value={`#${record?.caseId || '—'}`} disabled /></div>
                        <div><span style={labelStyle}>Gender</span><input style={inputStyle} value={record?.sex || '—'} disabled /></div>
                        <div><span style={labelStyle}>Ethnicity</span><input style={inputStyle} value={ethnicity || '—'} disabled /></div>
                        <div><span style={labelStyle}>Date of Death</span><input style={inputStyle} value={dateOfDeath || '—'} disabled /></div>
                        <div><span style={labelStyle}>Time of Death</span><input style={inputStyle} value={timeOfDeath || '—'} disabled /></div>
                        <div style={{ gridColumn: 'span 2' }}><span style={labelStyle}>Location of Discovery</span><input style={inputStyle} value={record?.location || '—'} disabled /></div>
                    </div>
                ) : (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10, fontFamily: 'var(--mono)', cursor: 'pointer', userSelect: 'none' }} onClick={() => setShowDecedent(true)}>
                        <i className="fas fa-user me-1" style={{ color: 'var(--teal)' }} />#{record?.caseId || '—'} · {decedentName} (({oocName || 'Unknown OOC'})) — <span style={{ color: 'var(--text-faint)' }}>click to expand</span>
                    </div>
                )}
                {section('DEATH CLASSIFICATION')}
                <div style={{ display: 'flex', gap: 16, marginBottom: 10 }}>
                    {['PK', 'CK'].map(t => (
                        <label key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer', fontSize: 12.5, color: 'var(--text)', margin: 0 }}>
                            <input type="radio" name="deathType" checked={deathType === t} onChange={() => setDeathType(t)} style={{ width: 15, height: 15, margin: 0 }} />
                            <span style={{ fontWeight: 700, color: t === 'CK' ? 'var(--danger)' : 'var(--teal)' }}>{t}</span>
                        </label>
                    ))}
                    <span style={{ fontSize: 10.5, color: 'var(--text-faint)', alignSelf: 'center' }}>CKs require /cexamine + /cinjuries below.</span>
                </div>

                {section('SECTION 1 — REQUESTER', requiredNote)}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 10 }}>
                    <div><span style={labelStyle}>1.) Name {reqStar}{infoBubble('Your character\u2019s full name — used in the ME acknowledgement reply.')}</span><input style={inputStyle} value={requesterName} onChange={e => setRequesterName(e.target.value)} placeholder="John Doe" /></div>
                    <div><span style={labelStyle}>2.) Rank {reqStar}{infoBubble('Your rank at the time of the request.')}</span><input style={inputStyle} value={requesterRank} onChange={e => setRequesterRank(e.target.value)} placeholder="e.g. Officer I" /></div>
                    <div><span style={labelStyle}>3.) Department / Assignment {reqStar}{infoBubble('Routes the request and detects the agency forum (LSPD, LSSD, SADCR, DAO).')}</span><input style={inputStyle} value={requesterDept} onChange={e => setRequesterDept(e.target.value)} placeholder="e.g. LSPD - Homicide" /></div>
                    <div><span style={labelStyle}>4.) Badge/Serial Number {reqStar}{infoBubble('Locked to your OAuth character ID — verified automatically, not editable.')}</span>
                        {oauthBadge ? (
                            <input style={{ ...inputStyle, opacity: 0.75 }} value={oauthBadge} disabled title="Autofilled from your OAuth character ID" />
                        ) : (
                            <div style={{ fontSize: 11.5, color: 'var(--danger)', background: 'rgba(220,38,38,0.08)', border: '1px solid var(--danger)', borderRadius: 6, padding: '8px 10px', marginTop: 4 }}>
                                OAuth character ID unavailable — sign in again before requesting.
                            </div>
                        )}
                    </div>
                    <div><span style={labelStyle}>Agency Forum Account (deliver to)</span>
                        <select style={inputStyle} value={agencyForum} onChange={e => setAgencyForum(e.target.value)}>
                            <option value="">Select agency forum…</option>
                            {['LSPD', 'LSSD', 'SADCR', 'DAO', 'PHMC'].map(a => <option key={a} value={a}>{a} Forum</option>)}
                        </select>
                    </div>
                    <div><span style={labelStyle}>Forum Account URL {isLspd ? optionalTag : <>{reqStar}{infoBubble('Your forum member profile URL — the ME team delivers the completed report here.')}</>}</span>
                        {isLspd ? (
                            <div style={{ fontSize: 11.5, color: 'var(--text-faint)', background: 'var(--bg-surface)', border: '1px dashed var(--border)', borderRadius: 6, padding: '8px 10px', marginTop: 4 }}>
                                LSPD officers have no forum profiles — skipped. Completed reports route via the LSPD portal.
                            </div>
                        ) : (
                            <input style={inputStyle} value={forumAccountUrl} onChange={e => setForumAccountUrl(e.target.value)} placeholder="https://lssd.gta.world/… member profile" />
                        )}
                    </div>
                    <div style={{ gridColumn: 'span 2', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer', fontSize: 12, color: 'var(--text)', margin: 0 }}>
                            <input type="checkbox" checked={guidelinesRead} onChange={e => setGuidelinesRead(e.target.checked)} style={{ width: 15, height: 15, margin: 0 }} />
                            5.) I have read and understood the
                        </label>
                        <button type="button" onClick={() => setShowGuidelines(true)} style={{ background: 'transparent', border: 'none', color: 'var(--teal)', cursor: 'pointer', fontSize: 12, fontWeight: 700, padding: 0, textDecoration: 'underline' }}>
                            Autopsy Guidelines
                        </button>
                    </div>
                    <div><span style={labelStyle}>6a.) Cell Number {reqStar}{infoBubble('How the ME team reaches you about this request.')}</span><input style={inputStyle} value={requesterCell} onChange={e => setRequesterCell(e.target.value)} placeholder="555-0123" /></div>
                    <div><span style={labelStyle}>6b.) (( Discord Name ))</span><input style={inputStyle} value={requesterDiscord} onChange={e => setRequesterDiscord(e.target.value)} placeholder="(( Discord username ))" /></div>
                </div>

                {section('SECTION 3 — DETAILS')}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 10 }}>
                    <div><span style={labelStyle}>1.) Synopsis {reqStar}{infoBubble(`Describe the scene in full — minimum ${SYNOPSIS_MIN_CHARS} characters.`)}</span><textarea style={{ ...inputStyle, minHeight: 72, resize: 'vertical' }} value={synopsis} onChange={e => setSynopsis(e.target.value)} placeholder="Observed scene: casings, weapons, victim state…" />
                        <div style={{ fontSize: 10.5, color: synopsis.trim().length >= SYNOPSIS_MIN_CHARS ? 'var(--teal)' : '#ff6b6b', marginTop: 3, fontFamily: 'var(--mono)' }}>
                            {synopsis.trim().length}/{SYNOPSIS_MIN_CHARS} characters minimum
                        </div>
                    </div>
                    <div><span style={labelStyle}>2.) Reason for Autopsy {reqStar}{infoBubble('Why an autopsy is required — investigation, court case, suspicious death.')}</span><textarea style={{ ...inputStyle, minHeight: 72, resize: 'vertical' }} value={causeDetail} onChange={e => setCauseDetail(e.target.value)} placeholder="Why an autopsy is required (suspicious death, court case…)" /></div>
                </div>

                {/* Live preview — the public topic for standard, the confidential
                    case file for private (never posted to a public forum). */}
                <div style={{ marginTop: 6 }}>
                    <div style={{ fontSize: 11, color: 'var(--text-faint)', marginBottom: 4 }}>
                        {isPrivate ? 'Confidential Case Management preview (not public):' : 'Forum topic preview:'}
                    </div>
                    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px' }}>
                        <div style={{ fontSize: 11.5, color: 'var(--teal)', fontFamily: 'var(--mono)', wordBreak: 'break-all' }}>
                            {isPrivate ? `Confidential case — ${decedentName}${oocName ? ` ((${oocName}))` : ''} [${String(agencyForum || 'AGENCY').toUpperCase()}]` : topicTitle}
                        </div>
                    </div>
                </div>

                </div>
                <div style={{ display: 'flex', gap: 8, padding: '12px 20px', justifyContent: 'flex-end', alignItems: 'center', borderTop: '1px solid var(--border)', background: 'var(--bg-elevated)', flexShrink: 0 }}>
                    {missingRequired.length > 0 && (
                        <div style={{ fontSize: 11.5, color: '#ff6b6b', marginRight: 'auto' }}>
                            Complete required fields: <strong>{missingRequired.join(', ')}</strong>
                        </div>
                    )}
                    <button onClick={onClose} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', color: 'var(--text)', borderRadius: 6, padding: '8px 14px', fontSize: 12.5, cursor: 'pointer' }}>Cancel</button>
                    <button
                        onClick={handleSubmit}
                        disabled={submitting || missingRequired.length > 0}
                        title={missingRequired.length > 0 ? `Required: ${missingRequired.join(', ')}` : 'Submit request'}
                        style={{ background: 'var(--teal-dim)', border: '1px solid var(--teal)', color: 'var(--teal)', borderRadius: 6, padding: '8px 16px', fontSize: 12.5, cursor: (submitting || missingRequired.length > 0) ? 'not-allowed' : 'pointer', opacity: (submitting || missingRequired.length > 0) ? 0.45 : 1 }}
                    >
                        {submitting
                            ? <><i className="fas fa-spinner fa-spin me-1" />Submitting…</>
                            : isPrivate
                                ? <><i className="fas fa-lock me-1" />Submit Private Request</>
                                : <><i className="fas fa-paper-plane me-1" />Submit Request</>}
                    </button>
                </div>
            </div>

            {/* Nested — shared Autopsy Guidelines modal */}
            <AutopsyGuidelinesModal show={showGuidelines} onClose={() => setShowGuidelines(false)} />
            <HolidayAutopsyConfirmationModal
                show={showHolidayConfirm}
                onConfirm={() => { setShowHolidayConfirm(false); submitRequest(); }}
                onCancel={() => setShowHolidayConfirm(false)}
            />
        </div>
    );
};

export default RequestAutopsyModal;