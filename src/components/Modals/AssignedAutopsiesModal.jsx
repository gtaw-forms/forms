import React, { useState, useEffect, useMemo } from 'react';
import { database } from '../../firebase';
import { ref, onValue, get, query, orderByChild, equalTo, push } from 'firebase/database';
import { getUserOAuthIdentity } from '../../utils/logging';
import { matchTerms, isUsableToken, oocFromParsedName } from '../../utils/doePlaceholders';
import { AUDIT_VISIBLE_STATES, normalizeAuditState } from '../../utils/autopsyAuditStatus';
import AuditStatusChip from '../ui-new/AuditStatusChip';

const MOCK_ROTATION_LIST = ['Dr. Alyson Frost', 'Dr. Marcus Reed', 'Dr. Emily Hart', 'Dr. Sarah Mitchell', 'Dr. James Walker'];

// Parse a case topic title into { name, oocName }.
// Format: "Case 485 - John Doe ((Marvion Futrell)) [LSPD] - Anne Carter"
const parseCaseTitle = (title) => {
    let rest = String(title || '');
    rest = rest.replace(/^Case\s+\d+\s*-\s*/i, '');
    rest = rest.replace(/\s*-\s*[^-]*$/, '');
    const oocMatch = rest.match(/\(\(\s*([^()]*)\s*\)\)/);
    const oocName = oocMatch ? oocMatch[1].trim() : '';
    const name = rest.replace(/\(\([^()]*\)\)/g, '').replace(/\[(?:LSPD|LSSD|SADCR|DAO)\]/i, '').trim();
    return { name, oocName };
};

// Recover the ((OOC)) from a parsed request body — defined once in
// utils/doePlaceholders (oocFromParsedName). A hand-written forum title can
// omit the ((OOC)) while Section 2 still carries it (t=10364 / Case 538:
// entry.oocName "" but parsed.decedentName "John Doe ((Ilya Baranov))").

// Collapse a manner-of-death value to a single PK/CK code. Mass collections
// store ONE shared Section-4 sentence ("CK FOR ISABELA SALAZAR, PK FOR THE
// OTHER TWO") on the request — rendering that as every row's badge painted all
// bodies CK. Per-body types live on cases/<i>/deathType; the shared value is
// only a fallback, and '' means "not a single code" (badge hidden).
const collapseDeathType = (raw) => {
    const t = String(raw || '').toLowerCase();
    const ck = /\bck\b/.test(t);
    const pk = /\bpk\b/.test(t);
    if (ck && !pk) return 'CK';
    if (pk && !ck) return 'PK';
    return '';
};

// A submitted report keeps `completedAt` (the ME save) while it awaits a
// supervisor decision, so it drops out of the completedAt==null query. These
// states are what the second/third auditState queries bring back.
const isAuditVisible = (rec) => AUDIT_VISIBLE_STATES.includes(
    normalizeAuditState(rec?.auditState ?? rec?.audit?.state)
);

// One row per assigned case/body. Used for every query snapshot so the merge
// stays keyed by entry id (`<requestKey>` or `<requestKey>/cases/<idx>`).
const buildAssignmentEntries = (data) => {
    const list = [];
    if (!data) return list;
    Object.entries(data).forEach(([k, v]) => {
        if (!v || !v.wasMatch) return;
        if (['skipped', 'cancelled', 'denied', 'dry_run'].includes(v.caseState)) return;

        // Multi-decedent request (split into one case per decedent): emit ONE
        // entry per case, each under its own assigned ME.
        if (v.caseState === 'multi' && v.cases) {
            Object.entries(v.cases).forEach(([ci, c]) => {
                if (!c || !c.assignedTo) return;
                // Completed bodies stay only when they are audit-visible.
                if (c.completedAt && !isAuditVisible(c) && !isAuditVisible(v)) return;
                const parsedTitle = parseCaseTitle(c.caseTitle || '');
                list.push({
                    id: `${k}/cases/${ci}`,
                    name: c.name || parsedTitle.name || v.name || '?',
                    oocName: c.oocName || parsedTitle.oocName || v.oocName || oocFromParsedName(v.parsed?.decedentName) || '',
                    faction: v.faction || '',
                    assignedTo: c.assignedTo,
                    topicUrl: v.topicUrl || '',
                    caseUrl: c.caseUrl || v.caseUrl || '',
                    detectedAt: v.detectedAt || '',
                    // Per-body PK/CK (mixed mass requests); the request-level
                    // sentence is only the fallback.
                    deathType: collapseDeathType(c.deathType) || collapseDeathType(v.parsed?.deathType) || '',
                    // Audit state may be per body; the request-level value is
                    // only a fallback for a SUBMITTED body (an unsubmitted body
                    // must not inherit the collection rollup and read "awaiting").
                    auditState: c.auditState || (c.completedAt ? v.auditState : '') || '',
                    audit: c.audit || (c.completedAt ? v.audit : null) || null,
                    approvedAt: c.approvedAt || (c.completedAt ? v.approvedAt : null) || null,
                    completedAt: c.completedAt || null,
                    deployStatus: c.deployStatus || v.deployStatus || null,
                    // Mass bodies carry their own DOD/TOD/location on cases/<i>
                    // — v.parsed is the shared Section 1/3/4 stub with decedent
                    // keys stripped, so scoring and the match log must read the
                    // per-body row here.
                    parsed: {
                        ...(v.parsed || {}),
                        decedentName: c.name && c.oocName ? `${c.name} ((${c.oocName}))` : (c.name || v.parsed?.decedentName || ''),
                        sex: c.sex || v.parsed?.sex || '',
                        ethnicity: c.ethnicity || v.parsed?.ethnicity || '',
                        dateOfDeath: c.dateOfDeath || v.parsed?.dateOfDeath || '',
                        timeOfDeath: c.timeOfDeath || v.parsed?.timeOfDeath || '',
                        placeOfDeath: c.placeOfDeath || v.parsed?.placeOfDeath || '',
                        deathType: c.deathType || v.parsed?.deathType || '',
                    },
                });
            });
            return;
        }

        if (!v.assignedTo) return;
        if (v.completedAt && !isAuditVisible(v)) return;
        list.push({
            id: k, name: v.name || '?', oocName: v.oocName || oocFromParsedName(v.parsed?.decedentName) || '',
            faction: v.faction || '', assignedTo: v.assignedTo,
            topicUrl: v.topicUrl || '', caseUrl: v.caseUrl || '',
            detectedAt: v.detectedAt || '',
            deathType: collapseDeathType(v.deathType) || collapseDeathType(v.parsed?.deathType) || '',
            auditState: v.auditState || '',
            audit: v.audit || null,
            approvedAt: v.approvedAt || null,
            completedAt: v.completedAt || null,
            deployStatus: v.deployStatus || null,
            parsed: v.parsed || null,
        });
    });
    return list;
};

const AssignedAutopsiesModal = ({ show, onClose, onLoadCase, factionsData, loadMorgueRecords, ensureFullMorgueRecords }) => {
    const [assignments, setAssignments] = useState([]);
    const [rotationList, setRotationList] = useState([]);
    const [rotationPosition, setRotationPosition] = useState(0);
    const [loadingCase, setLoadingCase] = useState(null);
    const [morgueErrors, setMorgueErrors] = useState(new Set());

    useEffect(() => {
        if (!show) return;

        const isLocalHost = window.location.hostname === 'localhost';

        // Localhost dev fallback — real data always wins; mocks only appear
        // when the live read fails or returns nothing (so end-to-end testing
        // on localhost sees real assignments, not fake rows).
        // Fetch the full ME rotation list + position
        Promise.all([
            get(ref(database, 'autopsy-requests/rotation/list')),
            get(ref(database, 'autopsy-requests/rotation/position')),
        ]).then(([listSnap, posSnap]) => {
            const list = listSnap.val();
            setRotationList(Array.isArray(list) ? list : []);
            setRotationPosition(typeof posSnap.val() === 'number' ? posSnap.val() : 0);
        }).catch(() => {
            if (isLocalHost) {
                setRotationList(MOCK_ROTATION_LIST);
                setRotationPosition(2); // Dr. Emily Hart is next in mock
            } else {
                setRotationList([]);
                setRotationPosition(0);
            }
        });

        // RTDB cost optimization: indexed queries instead of the full node.
        //   1) open assignments — completedAt still unset;
        //   2) submitted reports waiting on a supervisor decision. A submitted
        //      report keeps completedAt (the ME save), so it disappears from
        //      (1); the auditState queries bring it back.
        // Merge all snapshots by entry id (`<requestKey>` or
        // `<requestKey>/cases/<idx>`), de-duped with the audit snapshot winning
        // over the open one. No RTDB path or `completedAt` meaning changes.
        const streams = { open: new Map(), pending: new Map(), changes: new Map() };
        const publish = () => {
            const merged = new Map([...streams.open, ...streams.pending, ...streams.changes]);
            setAssignments([...merged.values()]
                .sort((a, b) => (b.detectedAt || '').localeCompare(a.detectedAt || '')));
        };
        const subscribe = (stream, q) => onValue(q, (snap) => {
            streams[stream] = new Map(buildAssignmentEntries(snap.val()).map(e => [e.id, e]));
            publish();
        });
        const unsubs = [
            subscribe('open', query(ref(database, 'autopsy-requested'), orderByChild('completedAt'), equalTo(null))),
            subscribe('pending', query(ref(database, 'autopsy-requested'), orderByChild('auditState'), equalTo('pending'))),
            subscribe('changes', query(ref(database, 'autopsy-requested'), orderByChild('auditState'), equalTo('changes_requested'))),
        ];
        return () => unsubs.forEach(unsub => unsub());
    }, [show]);

    // ── Group by assigned ME (includes MEs from rotation with 0 cases) ──
    const grouped = useMemo(() => {
        const map = {};
        const members = factionsData?.['364']?.members || {};

        // Helper to get rank for an ME name
        const getRank = (name) => {
            let rank = '';
            Object.values(members).forEach(m => {
                if ((m.characterName || m.name) === name) rank = m.rank || '';
            });
            return rank;
        };

        // First, seed the map with all MEs from the rotation list (even 0-case)
        rotationList.forEach(name => {
            map[name] = { rank: getRank(name), cases: [] };
        });

        // Then add assignments, creating sections for MEs not in the rotation
        assignments.forEach(a => {
            const me = a.assignedTo || 'Unassigned';
            if (!map[me]) {
                map[me] = { rank: getRank(me), cases: [] };
            }
            map[me].cases.push(a);
        });
        return map;
    }, [assignments, factionsData, rotationList]);

    // ── Helpers ──
    const isLocalHost = window.location.hostname === 'localhost';

    const parseTimeToMinutes = (t) => {
        if (!t) return null;
        const m = t.match(/^(\d{1,2}):(\d{2})/);
        return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
    };

    const mockMorgueRecords = [
        { caseId: 'MOCK-2026-001', name: 'Marcus Johnson', causeOfDeath: 'Gunshot wound to the chest', location: 'Davis Avenue', timeOfDeath: '10/JUL/2026 22:45' },
        { caseId: 'MOCK-2026-002', name: 'Sarah Chen', causeOfDeath: 'Blunt force trauma', location: 'Paleto Bay', timeOfDeath: '09/JUL/2026 03:15' },
        { caseId: 'MOCK-2026-003', name: 'James Smith', causeOfDeath: 'Asphyxiation', location: 'Bolingbroke Penitentiary', timeOfDeath: '08/JUL/2026 14:30' },
        { caseId: 'MOCK-2026-004', name: 'Elena Rodriguez', causeOfDeath: 'Stab wound', location: 'Rockford Hills', timeOfDeath: '07/JUL/2026 19:50' },
    ];

    /**
     * Typo-tolerant haystack check for morgue matching: whole term first,
     * then EVERY word must appear (or a one-swap/one-drop variant of it —
     * catches requester typos like "Autospy Test"). The existing score
     * bonuses (location/date/time) still guard against weak cross-matches.
     */
    const haystackMatchesTerm = (hay, term) => {
        if (!term) return false;
        if (hay.includes(term)) return true;
        // Placeholder iterations (john/jane/doe/unknown) never count, even as
        // substrings — "John Doe" must not match "Unknown (( John Weber ))".
        // (Empty after filtering matches nothing — [].every() is vacuously true.)
        const words = term.split(/\s+/).filter(isUsableToken);
        if (words.length === 0) return false;
        return words.every(w => {
            const variants = new Set([w]);
            for (let i = 0; i < w.length - 1; i++) {
                if (w[i] !== w[i + 1]) variants.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));
            }
            for (let i = 0; i < w.length; i++) {
                const v = w.slice(0, i) + w.slice(i + 1);
                if (v.length >= 4) variants.add(v);
            }
            return [...variants].some(v => hay.includes(v));
        });
    };

    // ── Morgue-match monitor ──
    // Pushes every Load attempt (hit, miss AND error) to `morgueMatchLogs/` —
    // the VPS bot watches that node (services/morgueMatchLogger.js, same
    // pattern as deployNotifier) and posts the embed to the bot-spam channel
    // with its own client. No webhook URLs anywhere. Fire-and-forget:
    // monitoring must never break or delay the Load itself. Skipped on
    // localhost (mock records). The catch path logs too (loaded:false +
    // error): a silent fetch failure otherwise leaves no trace at all —
    // exactly how Sadie Voss's 2026-12-12 Load went unlogged.
    const logMorgueMatchToSpam = ({ entry, ranked, bestMatch, bestScore, loaded, error }) => {
        try {
            if (typeof window !== 'undefined' && window.location.hostname === 'localhost') return;
            const clamp = (v, max = 200) => String(v ?? '').slice(0, max);
            const ident = getUserOAuthIdentity() || {};
            const p = entry?.parsed || {};
            const winnerKey = bestMatch ? String(bestMatch.caseId ?? bestMatch.firebaseKey ?? '') : '';
            push(ref(database, 'morgueMatchLogs'), {
                status: 'pending',
                source: 'assigned-autopsies-modal',
                createdAt: Date.now(),
                loaded,
                bestScore,
                error: error ? clamp(error, 200) : null,
                tie: (ranked || []).length > 1 && ranked[0].score === ranked[1].score,
                loadedBy: {
                    username: clamp(ident.username, 80),
                    characterName: clamp(ident.characterName, 80),
                    characterId: clamp(ident.characterId, 40),
                },
                entry: {
                    name: clamp(entry?.name, 80),
                    oocName: clamp(entry?.oocName, 80),
                    faction: clamp(entry?.faction, 20),
                    assignedTo: clamp(entry?.assignedTo, 80),
                    topicUrl: clamp(entry?.topicUrl, 200),
                    dateOfDeath: clamp(p.dateOfDeath, 30),
                    timeOfDeath: clamp(p.timeOfDeath, 30),
                    placeOfDeath: clamp(p.placeOfDeath, 120),
                },
                winner: bestMatch && loaded ? {
                    caseId: clamp(bestMatch.caseId ?? bestMatch.firebaseKey, 30),
                    name: clamp(bestMatch.name, 80),
                    score: bestScore,
                    narcotics: clamp(bestMatch.narcotics, 80),
                    bac: clamp(bestMatch.bac, 30),
                    location: clamp(bestMatch.location, 120),
                    timeOfDeath: clamp(bestMatch.timeOfDeath, 60),
                } : null,
                candidates: (ranked || []).slice(0, 5).map(r => {
                    const key = String(r.rec.caseId ?? r.rec.firebaseKey ?? '');
                    return {
                        caseId: clamp(r.rec.caseId ?? r.rec.firebaseKey, 30),
                        name: clamp(r.rec.name, 80),
                        score: r.score,
                        loaded: loaded && key !== '' && key === winnerKey,
                    };
                }),
            }).catch(() => {});
        } catch { /* monitoring must never break Load */ }
    };

    const handleLoad = async (entry) => {
        setLoadingCase(entry.id);
        setMorgueErrors(prev => { const n = new Set(prev); n.delete(entry.id); return n; });
        try {
            // Load-case matching scores every record, so it needs the full
            // history even when the browser only holds the trailing window.
            const loadFull = ensureFullMorgueRecords || loadMorgueRecords;
            const result = isLocalHost
                ? { records: mockMorgueRecords }
                : await loadFull();
            const records = result?.records || (Array.isArray(result) ? result : Object.values(result || {}));
            // The VPS API returns newest-first, but DataContext re-keys records into a
            // plain object by numeric caseId — and Object.values() iterates integer-like
            // keys in ASCENDING order (oldest-first). Same-name repeat decedents then tie
            // on score and the OLDEST wins via the strict `>` below (e.g. Lukas Adomaitis:
            // 74896 beat 82864 at 110-110). Restore newest-first so ties break toward the
            // latest death.
            const ordered = [...records].sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));
            // DOE-aware terms: placeholders ("J. DOE", "DOE and DOE", bare
            // "John Doe") are never identities and must not match — t=10328
            // filed "Trinity Dalton J. DOE ((DOE and DOE))" and its "doe"/"and"
            // tokens false-positived across unrelated records.
            const terms = matchTerms(entry.name, entry.oocName);
            let bestMatch = null;
            let bestScore = 0;
            const p = entry?.parsed || {};
            const parsedLoc = (p.placeOfDeath || '').toLowerCase();
            const parsedDate = (p.dateOfDeath || '').toLowerCase();

            const recScores = new Map(); // caseKey -> { rec, score } (max across terms)
            // Calendar-day mismatch penalty: a record stamped on a different
            // day than the request DOD sinks it, even if the name/location
            // match (e.g. same "Unknown" decedents a day apart). Both sides
            // must parse — missing/unparseable dates stay neutral.
            const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
            let reqDay = null;
            {
                const dm0 = parsedDate.match(/(\d{1,2})\/([a-z]+)\/(\d{4})/i);
                if (dm0 && MON[dm0[2].toLowerCase().substring(0, 3)] !== undefined) {
                    reqDay = `${dm0[3]}-${String(MON[dm0[2].toLowerCase().substring(0, 3)] + 1).padStart(2, '0')}-${dm0[1].padStart(2, '0')}`;
                }
            }
            const recDay = (rec) => {
                const t = Date.parse(rec.timeOfDeath || '');
                if (isNaN(t)) return null;
                const d = new Date(t);
                return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            };
            for (const rec of ordered) {
                const recKey = String(rec.caseId ?? rec.firebaseKey ?? rec.name ?? '');
                const rn = (rec.name || '').toLowerCase();
                const rDay = recDay(rec);
                const dateClash = !!(reqDay && rDay && reqDay !== rDay);
                for (const t of terms) {
                    if (!t) continue;
                    let s = 0;
                    if (rn === t) { s = 999; }
                    // Substring hits scale with the matched term's length so a
                    // full OOC-name match ("joseph ruggiero") always outscores
                    // the generic IC fallback ("unknown") on the same record.
                    else if (rn.includes(t)) { s = Math.max(rn.length, 60) + t.length * 10; }
                    else if (t.includes(rn)) { s = Math.max(t.length, 60) + rn.length * 10; }
                    else if (haystackMatchesTerm(rn, t)) { s = Math.max(rn.length, 55) + t.length * 5; }
                    else continue;

                    const cause = (rec.causeOfDeath || '').toLowerCase();
                    const loc = (rec.location || '').toLowerCase();
                    if (cause.includes('death reason missing') || (cause.includes('missing') && cause.includes('ck'))) s -= 200;
                    if (loc.includes('location unknown') || loc === 'unknown') s -= 100;
                    if (parsedLoc) {
                        if (loc.includes(parsedLoc.slice(0, 10)) || (parsedLoc.split(',')[0].trim() && loc.includes(parsedLoc.split(',')[0].trim().toLowerCase()))) s += 50;
                        else {
                            const parsedTerms = parsedLoc.split(/[,;\s]+/).filter(Boolean);
                            const locTerms = loc.split(/[,;\s-]+/).filter(t => t.length > 3);
                            const overlap = locTerms.some(lt => parsedTerms.includes(lt));
                            if (overlap) s += 50;
                        }
                    }
                    if (parsedDate) {
                        const dm = parsedDate.match(/(\d{1,2})\/([a-z]+)\/(\d{4})/i);
                        if (dm) {
                            const day = dm[1].padStart(2, '0');
                            const year = dm[3];
                            const mAbbr = dm[2].toLowerCase().substring(0, 3);
                            const rt = (rec.timeOfDeath || '').toLowerCase();
                            if (rt.includes(day) && rt.includes(year) && rt.includes(mAbbr)) {
                                s += 300;
                                const parsedTime = (p.timeOfDeath || '').trim();
                                if (parsedTime && rt.includes(' ')) {
                                    // Morgue rows are "Sunday, 22 November 2026 22:19:53"
                                    // (time is the LAST token), not "22/NOV/2026 22:19"
                                    // (time is index 1) — pull the first HH:MM in the row.
                                    const tm = rt.match(/(\d{1,2}):(\d{2})/);
                                    const recTimePart = tm ? tm[0] : '';
                                    const parsedMins = parseTimeToMinutes(parsedTime);
                                    const recMins = parseTimeToMinutes(recTimePart);
                                    if (parsedMins !== null && recMins !== null) {
                                        const diff = Math.abs(parsedMins - recMins);
                                        if (diff <= 15) s += 200;
                                        else if (diff <= 60) s += 100;
                                        else if (diff <= 180) s += 50;
                                    }
                                }
                            }
                        }
                    }
                    const prev = recScores.get(recKey);
                    if (dateClash) s -= 100;
                    if (!prev || s > prev.score) recScores.set(recKey, { rec, score: s });
                    if (s > bestScore) { bestScore = s; bestMatch = rec; }
                }
            }
            const ranked = [...recScores.values()].sort((a, b) => b.score - a.score);
            if (bestMatch && bestScore >= 50) {
                logMorgueMatchToSpam({ entry, ranked, bestMatch, bestScore, loaded: true });
                setMorgueErrors(prev => { const n = new Set(prev); n.delete(entry.id); return n; });
                onLoadCase(bestMatch, entry);
                onClose();
            } else {
                logMorgueMatchToSpam({ entry, ranked, bestMatch, bestScore, loaded: false });
                setMorgueErrors(prev => new Set(prev).add(entry.id));
            }
        } catch (err) {
            console.error('[AssignedModal] Error loading morgue records:', err);
            // Log the failure too — a fetch throw otherwise leaves no
            // morgueMatchLogs node and no embed at all.
            logMorgueMatchToSpam({ entry, ranked: [], bestMatch: null, bestScore: 0, loaded: false, error: err?.message || String(err) });
            setMorgueErrors(prev => new Set(prev).add(entry.id));
        } finally { setLoadingCase(null); }
    };

    const timeAgo = (detectedAt) => {
        if (!detectedAt) return '';
        const h = (Date.now() - new Date(detectedAt).getTime()) / 3600000;
        if (h < 1) return `${Math.round(h * 60)}m`;
        return `${h.toFixed(1)}h`;
    };

    const meNames = Object.keys(grouped);

    if (!show) return null;

    return (
        <div className="modal-overlay open" onClick={onClose} style={{ display: 'flex' }}>
            <div className="modal-box" onClick={e => e.stopPropagation()} style={{ maxWidth: 600 }}>
                <div className="modal-head">
                    <h3><i className="fas fa-microscope" style={{ color: 'var(--teal)' }} /> Assigned Autopsies</h3>
                    <button className="modal-close" onClick={onClose} aria-label="Close">✕</button>
                </div>
                <div className="modal-body" style={{ maxHeight: '65vh', overflow: 'auto' }}>
                    {meNames.length === 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '32px', gap: 10 }}>
                            <i className="fas fa-check-circle" style={{ fontSize: 28, color: 'var(--teal)', opacity: 0.6 }} />
                            <p style={{ color: 'var(--text-faint)', fontSize: 13, margin: 0 }}>No pending assigned autopsies</p>
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                            {meNames.map(me => (
                                <div key={me}>
                                    {/* ME Section Header */}
                                    <div style={{
                                        display: 'flex', alignItems: 'center', gap: 10,
                                        padding: '10px 14px', marginBottom: 8,
                                        background: 'var(--bg-surface)', borderRadius: 8,
                                        borderLeft: `3px solid ${rotationList[rotationPosition] === me ? 'var(--amber)' : 'var(--teal)'}`,
                                    }}>
                                        <div style={{
                                            width: 28, height: 28, borderRadius: 6,
                                            background: rotationList[rotationPosition] === me ? 'var(--amber-dim)' : 'var(--teal-dim)',
                                            color: rotationList[rotationPosition] === me ? 'var(--amber)' : 'var(--teal)',
                                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                                            fontSize: 13, flexShrink: 0,
                                        }}>
                                            <i className="fas fa-user-md" />
                                        </div>
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>{me}</span>
                                                {rotationList[rotationPosition] === me && (
                                                    <span style={{
                                                        fontSize: 9.5, fontWeight: 700, letterSpacing: 0.8,
                                                        padding: '2px 7px', borderRadius: 4,
                                                        background: 'var(--amber-dim)', color: 'var(--amber)',
                                                        fontFamily: 'var(--mono)', textTransform: 'uppercase',
                                                    }}>
                                                        <i className="fas fa-arrow-right me-1" style={{ fontSize: 8 }} />NEXT
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)', marginTop: 1 }}>
                                                {(grouped[me].rank || 'Medical Examiner').replace(/^\s*[-–—]\s*|\s*[-–—]\s*$/g, '').trim()} &middot; {grouped[me].cases.length} case{grouped[me].cases.length !== 1 ? 's' : ''}
                                            </div>
                                        </div>
                                    </div>

                                    {/* Cases for this ME */}
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 8 }}>
                                        {grouped[me].cases.length === 0 ? (
                                            <div style={{
                                                padding: '10px 14px', borderRadius: 8,
                                                background: 'var(--bg-surface)', border: '1px dashed var(--border)',
                                                fontSize: 12, color: 'var(--text-faint)', textAlign: 'center',
                                                fontFamily: 'var(--mono)',
                                            }}>
                                                <i className="fas fa-check-circle me-1" style={{ color: 'var(--teal)', fontSize: 11 }} />
                                                No assigned autopsies
                                            </div>
                                        ) : grouped[me].cases.map(a => (
                                            <div key={a.id} style={{
                                                background: 'var(--bg-surface)',
                                                border: '1px solid var(--border)',
                                                borderRadius: 8, padding: '12px 14px',
                                            }}>
                                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                                    <div style={{ flex: 1, minWidth: 0 }}>
                                                        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                                                            {a.name}
                                                            {a.oocName && <span style={{ color: 'var(--text-muted)', fontWeight: 400, fontSize: 12 }}> (({a.oocName}))</span>}
                                                        </div>
                                                        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 5 }}>
                                                            {a.faction && (
                                                                <span style={{ fontSize: 10.5, fontFamily: 'var(--mono)', color: 'var(--text-faint)' }}>
                                                                    <i className="fas fa-shield-alt" style={{ marginRight: 3, fontSize: 10 }} />{a.faction}
                                                                </span>
                                                            )}
                                                            <span style={{ fontSize: 10.5, fontFamily: 'var(--mono)', color: 'var(--text-faint)' }}>
                                                                <i className="fas fa-clock" style={{ marginRight: 3, fontSize: 10 }} />{timeAgo(a.detectedAt)}
                                                            </span>
                                                            {a.deathType && (
                                                                <span style={{
                                                                    fontSize: 9.5, fontWeight: 700, padding: '1px 6px', borderRadius: 4,
                                                                    background: a.deathType === 'CK' ? 'var(--danger-dim)' : 'var(--teal-dim)',
                                                                    color: a.deathType === 'CK' ? 'var(--danger)' : 'var(--teal)',
                                                                    fontFamily: 'var(--mono)', letterSpacing: 0.5,
                                                                }}>{a.deathType}</span>
                                                            )}
                                                            <AuditStatusChip record={a} showReason style={{ flexBasis: '100%', marginTop: 2 }} />
                                                        </div>
                                                    </div>
                                                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0, marginLeft: 12 }}>
                                                        {a.topicUrl && (
                                                            <a href={a.topicUrl} target="_blank" rel="noopener noreferrer"
                                                               className="btn btn-ghost" style={{ fontSize: 10.5, padding: '5px 10px', textDecoration: 'none' }}>
                                                                <i className="fas fa-file-alt me-1" />Request
                                                            </a>
                                                        )}
                                                        {a.caseUrl && (
                                                            <a href={a.caseUrl} target="_blank" rel="noopener noreferrer"
                                                               className="btn btn-ghost" style={{ fontSize: 10.5, padding: '5px 10px', textDecoration: 'none' }}>
                                                                <i className="fas fa-folder me-1" />Case
                                                            </a>
                                                        )}
                                                        {morgueErrors.has(a.id) ? (
                                                            <div style={{ color: 'var(--danger)', fontSize: 10, textAlign: 'right', maxWidth: 180, lineHeight: 1.4 }}>
                                                                <i className="fas fa-exclamation-triangle me-1" />No morgue match — intake may not exist yet.
                                                            </div>
                                                        ) : (
                                                            <button onClick={() => handleLoad(a)} disabled={loadingCase === a.id}
                                                                className="btn btn-primary" style={{ fontSize: 11, padding: '6px 14px', whiteSpace: 'nowrap' }}>
                                                                {loadingCase === a.id ? 'Loading...' : <><i className="fas fa-file-import me-1" />Load</>}
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
                <div className="modal-foot">
                    <button className="btn btn-ghost" onClick={onClose}>Close</button>
                </div>
            </div>
        </div>
    );
};

export default AssignedAutopsiesModal;
