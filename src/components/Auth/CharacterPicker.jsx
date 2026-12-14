import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { signInWithCustomToken } from 'firebase/auth';
import { auth } from '../../firebase';
import useGtaWorldAuth from '../../hooks/useGtaWorldAuth';
import gtawLogo from '../../assets/gtaw-logo.png';
import {
    getCurrentUser,
    getAccessToken,
    storeUser,
    ensureGtawPersistence,
    touchSessionActivity,
    STORAGE_KEYS,
} from '../../services/gtaWorldAuth';
import {
    triggerCheckOwnCharacters,
    triggerFinalizeCharacterSelection,
} from '../../services/firebaseFunctions';

const LAST_CHARACTER_KEY = 'phmc_last_character';

const readLastCharacter = () => {
    try {
        const raw = localStorage.getItem(LAST_CHARACTER_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
};

const ucpDisplayName = (raw) => {
    if (!raw) return 'Unknown';
    if (raw.characterName) return raw.characterName;
    if (raw.name) return raw.name;
    const full = `${raw.firstname || ''} ${raw.lastname || ''}`.trim();
    return full || 'Unknown';
};

const initialsOf = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
};

const formatLastSeen = (at) => {
    if (!at) return '';
    try {
        const d = new Date(at);
        const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
        const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
        return `Last signed in ${date}, ${time} UTC`;
    } catch {
        return '';
    }
};

/**
 * CharacterPicker — login-revamp Step 2 (new screen, legacy flow untouched).
 * Route: #/pick-character (returnPath set by LoginV2). Lists the UCP
 * characters immediately after OAuth; membership badges fill in async via the
 * checkOwnCharacters callable (per-ID only — the roster never reaches us).
 * On pick, finalizeCharacterSelection mints the token FOR that character,
 * we sign in with it, persist, and reload into the app.
 */
const CharacterPicker = () => {
    const navigate = useNavigate();
    // Race fix: GtaCallback navigates here BEFORE the background OAuth
    // processing finishes (storeUser lands ~1-2s later). A one-time
    // localStorage read therefore sees "no session" and dead-ends on the
    // expired screen. Subscribe to the context instead: while the callback
    // is in flight isLoading is true (we show a spinner); the character list
    // derives the moment setUser lands.
    const { user: ctxUser, isLoading } = useGtaWorldAuth();
    const [session] = useState(() => getCurrentUser());
    const effectiveSession = ctxUser || session;
    const [badges, setBadges] = useState({});
    const [badgeError, setBadgeError] = useState(null);
    const [pickingId, setPickingId] = useState(null);
    const [fatal, setFatal] = useState(null);

    const characters = useMemo(() => {
        const list = effectiveSession?.character || effectiveSession?.characters || [];
        return list
            .map((entry) => entry?.character || entry)
            .filter((raw) => raw && raw.id != null)
            .map((raw) => ({ id: String(raw.id), name: ucpDisplayName(raw) }));
    }, [effectiveSession]);

    const last = useMemo(() => readLastCharacter(), []);

    const ordered = useMemo(() => {
        if (!last || characters.length === 0) return { previous: null, others: characters };
        const prev = characters.find((c) => c.id === String(last.id));
        if (!prev) return { previous: null, others: characters };
        return { previous: prev, others: characters.filter((c) => c.id !== prev.id) };
    }, [characters, last]);

    // Annotate rows in the background — never blocks the list itself.
    useEffect(() => {
        if (characters.length === 0) return;
        let cancelled = false;
        const annotate = async () => {
            try {
                const accessToken = getAccessToken();
                if (!accessToken) return;
                const res = await triggerCheckOwnCharacters({
                    accessToken,
                    characterIds: characters.map((c) => c.id),
                });
                if (!cancelled && res?.characters) setBadges(res.characters);
            } catch (err) {
                if (!cancelled) {
                    console.warn('[CharacterPicker] Badge lookup failed (non-fatal):', err?.message || err);
                    setBadgeError('Rank lookup is unavailable — you can still sign in.');
                }
            }
        };
        annotate();
        return () => { cancelled = true; };
    }, [characters]);

    if (!effectiveSession || characters.length === 0) {
        // Callback still processing (or Firebase Auth still settling):
        // wait for it instead of declaring the session dead.
        if (isLoading) {
            return (
                <div style={styles.page}>
                    <div style={styles.card}>
                        <h2 style={styles.title}>Select Your Character</h2>
                        <p style={styles.subtitle}>Completing sign-in — fetching your characters…</p>
                    </div>
                </div>
            );
        }
        return (
            <div style={styles.page}>
                <div style={styles.card}>
                    <h2 style={styles.title}>Select Your Character</h2>
                    <p style={styles.subtitle}>Your login session has expired.</p>
                    <button style={styles.primary} onClick={() => navigate('/login-v2')}>
                        Back to sign in
                    </button>
                </div>
            </div>
        );
    }

    const pick = async (charId) => {
        if (pickingId) return;
        setPickingId(charId);
        setFatal(null);
        try {
            const accessToken = getAccessToken();
            if (!accessToken) throw new Error('Session expired — please sign in again.');
            const res = await triggerFinalizeCharacterSelection({ accessToken, characterId: charId });
            if (!res?.firebaseCustomToken) throw new Error('Session could not be started — please try again.');
            await ensureGtawPersistence();
            await signInWithCustomToken(auth, res.firebaseCustomToken);

            const pickedName = res.character?.characterName
                || characters.find((c) => c.id === charId)?.name
                || 'Unknown';
            const updatedUser = {
                ...effectiveSession,
                loginRole: res.loginRole || (res.isFactionMember ? 'employee' : 'non-employee'),
                isFactionMember: res.isFactionMember,
                faction: res.character || null,
                // Other-department credentials are display-only (limited shell stays
                // limited — this never enters the token claims).
                affiliation: res.affiliation || null,
                permissions: res.permissions || [],
                accessLevel: res.accessLevel || 'none',
                allFactionCharacters: res.allFactionCharacters || [],
            };
            storeUser(updatedUser);
            // The token lives only in memory/session up to this point and
            // storeUser sweeps session copies — persist it for the sliding
            // window or every restore/refresh (and the 6h heartbeat) fails
            // for lack of a token and the session is dropped on reload.
            try { localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, accessToken); } catch { /* best effort */ }
            touchSessionActivity();
            try {
                localStorage.setItem(LAST_CHARACTER_KEY, JSON.stringify({
                    id: charId, name: pickedName, at: new Date().toISOString(),
                }));
            } catch { /* non-fatal */ }

            // Single-step navigation: the old hash-then-reload let the hashchange
            // task render '/' in the STALE tree (staged picker user) before
            // reload() tore the page down — anything throwing there flashed the
            // error boundary, then the reload "fixed itself". replace()
            // unloads straight into the app (or the stashed post-pick
            // destination for deep links) with no transient render, and keeps
            // the picker out of history.
            let dest = '#/';
            try {
                const raw = sessionStorage.getItem('phmc_post_pick_path') || '#/';
                if (typeof raw === 'string' && raw.startsWith('#/')) dest = raw;
                sessionStorage.removeItem('phmc_post_pick_path');
            } catch { /* default destination stands */ }
            window.location.replace(`${window.location.pathname}${window.location.search}${dest}`);
        } catch (err) {
            console.error('[CharacterPicker] Pick failed:', err);
            setFatal(err?.message || 'Sign in failed — please try again.');
            setPickingId(null);
        }
    };

    const renderRow = (c, showLastSeen) => {
        const badge = badges[c.id];
        const memberOf = badge?.memberOf || (badge?.isMember === true ? 'phmc' : null);
        const busy = pickingId === c.id;
        const sub = badge?.rank ? `${c.id} · ${badge.rank}` : `Character #${c.id}`;
        return (
            <button
                key={c.id}
                style={{ ...styles.row, ...(pickingId && !busy ? styles.rowDim : {}) }}
                onClick={() => pick(c.id)}
                disabled={!!pickingId}
            >
                <span style={styles.avatar}>{initialsOf(badge?.characterName || c.name)}</span>
                <span style={styles.rowText}>
                    <span style={styles.rowName}>
                        {badge?.characterName || c.name}
                    </span>
                    <span style={styles.rowSub}>{sub}</span>
                    {showLastSeen && last?.at && <span style={styles.rowSub}>{formatLastSeen(last.at)}</span>}
                </span>
                {busy
                    ? <span style={styles.rowArrow}>…</span>
                    : (memberOf === 'phmc'
                        ? <span style={styles.factionPill}>Faction</span>
                        : memberOf
                            ? <span style={styles.deptPill}>{memberOf.toUpperCase()}</span>
                            : <span style={styles.limitedPill}>Limited</span>)}
            </button>
        );
    };

    return (
        <div style={styles.page}>
            <div style={styles.card}>
                <div style={{ textAlign: 'center', marginBottom: 4 }}>
                    <img src={gtawLogo} alt="GTA World" style={{ height: 52 }} />
                </div>
                <h2 style={styles.title}>Select Your Character</h2>
                <p style={styles.subtitle}>Choose which character you&apos;d like to sign in as</p>
                {badgeError && <p style={styles.warn}>{badgeError}</p>}
                {fatal && <p style={styles.error}>{fatal}</p>}
                {ordered.previous && (
                    <>
                        <p style={styles.section}>PREVIOUSLY USED</p>
                        {renderRow(ordered.previous, true)}
                    </>
                )}
                {ordered.others.length > 0 && (
                    <>
                        <p style={styles.section}>OTHER CHARACTERS</p>
                        {ordered.others.map((c) => renderRow(c, false))}
                    </>
                )}
            </div>
        </div>
    );
};

const styles = {
    page: {
        minHeight: '100vh', background: '#0a0f1e', color: '#f1f5f9',
        display: 'flex', justifyContent: 'center', padding: '48px 16px',
        fontFamily: 'Inter, system-ui, sans-serif',
    },
    card: { width: '100%', maxWidth: 560 },
    title: { textAlign: 'center', margin: '0 0 4px', fontSize: 26, fontWeight: 800 },
    subtitle: { textAlign: 'center', color: '#94a3b8', margin: '0 0 24px', fontSize: 14 },
    section: {
        color: '#94a3b8', fontSize: 11, letterSpacing: '0.12em',
        fontWeight: 700, margin: '20px 4px 8px',
    },
    row: {
        display: 'flex', alignItems: 'center', gap: 12, width: '100%',
        background: '#141d33', border: '1px solid #263354', borderRadius: 12,
        padding: '12px 14px', marginBottom: 10, cursor: 'pointer',
        color: '#f1f5f9', textAlign: 'left',
    },
    rowDim: { opacity: 0.55 },
    avatar: {
        width: 42, height: 42, borderRadius: '50%', flex: 'none',
        background: '#2f6fed', display: 'flex', alignItems: 'center',
        justifyContent: 'center', fontWeight: 800, fontSize: 14,
    },
    rowText: { display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 },
    rowName: { fontWeight: 700, fontSize: 15 },
    rowSub: { color: '#94a3b8', fontSize: 12.5 },
    rowArrow: { color: '#64748b', fontSize: 18 },
    factionPill: {
        fontSize: 11, fontWeight: 700, color: '#7ee2ae',
        border: '1px solid #1f9d63', borderRadius: 999, padding: '3px 10px', flex: 'none',
    },
    deptPill: {
        fontSize: 11, fontWeight: 700, color: '#9ec5ff',
        border: '1px solid #2f81f7', borderRadius: 999, padding: '3px 10px', flex: 'none',
    },
    limitedPill: {
        fontSize: 11, fontWeight: 700, color: '#94a3b8',
        border: '1px solid #334155', borderRadius: 999, padding: '3px 10px', flex: 'none',
    },
    primary: {
        width: '100%', background: '#2f6fed', color: '#fff', border: 0,
        borderRadius: 10, padding: '12px', fontWeight: 700, cursor: 'pointer',
    },
    warn: { color: '#f2c94c', fontSize: 13, textAlign: 'center' },
    error: { color: '#f87171', fontSize: 13, textAlign: 'center' },
};

export default CharacterPicker;
