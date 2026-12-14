import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import GtaWorldLoginButton from './GtaWorldLoginButton';
import gtawLogo from '../../assets/gtaw-logo.png';
import { prewarmLoginConfig } from '../../services/gtaWorldAuth';

/**
 * LoginV2 — the login entry screen (the legacy /login page was removed
 * 2026-12-06; /login redirects here). Single "Login with GTA World" button,
 * no role toggle: the role is derived from the picked character (member ->
 * employee, otherwise limited shell).
 * OAuth returnPath lands on #/pick-character.
 */
const LoginV2 = () => {
    const [error, setError] = useState('');
    const navigate = useNavigate();

    // Pre-warm the OAuth client ID while the user reads the screen, so the
    // login click does not pay a cold callable round-trip on wiped caches.
    useEffect(() => { prewarmLoginConfig(); }, []);

    return (
        <div style={styles.page}>
            <div style={styles.card}>
                <img src={gtawLogo} alt="GTA World" style={{ height: 84, marginBottom: 16 }} />
                <h2 style={styles.title}>PHMC Forms | Tool Utility</h2>
                <p style={styles.subtitle}>Sign in to access PHMC Forms, paperwork and morgue records</p>
                {error && <p style={styles.error}>{error}</p>}
                <GtaWorldLoginButton
                    returnPath="#/pick-character"
                    role="picker"
                    style={styles.button}
                    onInitiate={() => setError('')}
                    onError={(message) => setError(`GTA World Login Error: ${message}`)}
                    onSuccess={() => navigate('/pick-character')}
                >
                    Login with GTA World
                </GtaWorldLoginButton>
                <p style={styles.hint}>You will be redirected to the GTA World UCP to authenticate.</p>
                <p style={styles.disclaimer}>
                    This is a GTAW (EN) Pillbox Hill Medical Center Faction Utility,
                    hosted by Fr0styDev and not directly by GTA World Management.
                    Privacy Policy: We only log data that&rsquo;s necessary to operate
                    the forms and tools &mdash; such as your username and characters
                    when you sign in, the reports you file, and error/crash logs.
                    We do not share, sell or misuse your data.
                </p>
            </div>
        </div>
    );
};

const styles = {
    page: {
        minHeight: '100vh', background: '#0a0f1e', color: '#f1f5f9',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
        fontFamily: 'Inter, system-ui, sans-serif',
    },
    card: {
        width: '100%', maxWidth: 420, background: '#141d33',
        border: '1px solid #263354', borderRadius: 16, padding: '32px 28px',
        textAlign: 'center',
    },
    title: { margin: '0 0 4px', fontSize: 20, fontWeight: 800 },
    subtitle: { color: '#94a3b8', margin: '0 0 24px', fontSize: 14 },
    button: {
        width: '100%', padding: '12px', fontWeight: 700,
        background: '#eab308', border: 'none', borderRadius: 999, cursor: 'pointer',
    },
    hint: { color: '#64748b', fontSize: 12, margin: '16px 0 0' },
    disclaimer: { color: '#64748b', fontSize: 11, lineHeight: 1.5, margin: '12px 0 0', opacity: 0.85 },
    error: { color: '#f87171', fontSize: 13 },
};

export default LoginV2;
