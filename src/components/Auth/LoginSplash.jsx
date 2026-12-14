import React from 'react';
import useGtaWorldAuth from '../../hooks/useGtaWorldAuth';
import phmcLogo from '../../assets/phmc.png';

/**
 * LoginSplash — gate screen for deep links that need auth (admin panel,
 * autopsy case links). Single button into the picker flow: the post-pick
 * destination (this page's returnPath, or the current hash) is stashed in
 * sessionStorage so the OAuth round-trip can't lose it. Role derives from
 * the picked character — no toggle.
 */
const LoginSplash = ({ title, message, returnPath }) => {
    const { isLoading } = useGtaWorldAuth();

    // Re-evaluates on each render so it catches session data stored by OAuth callback.
    // Sliding sessions live in localStorage (sessionStorage read once as a
    // migration fallback for tabs open across the upgrade).
    const hasStoredSession = !!(
        localStorage.getItem('gta-user-data') ||
        sessionStorage.getItem('gta-user-data')
    );

    if (isLoading && hasStoredSession) {
        return (
            <div style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: '100vh',
                backgroundColor: '#0d1117',
                color: '#c9d1d9',
                gap: '1.5rem'
            }}>
                <img src={phmcLogo} alt="PHMC Logo" style={{ height: '100px', opacity: 0.6 }} />
                <div className="spinner-border text-primary" role="status">
                    <span className="visually-hidden">Loading...</span>
                </div>
                <p style={{ fontSize: '0.9rem', opacity: 0.6 }}>Restoring session.....</p>
            </div>
        );
    }

    const goToLogin = () => {
        try {
            sessionStorage.setItem('phmc_post_pick_path', returnPath || window.location.hash || '#/');
        } catch { /* non-fatal: picker defaults to '#/' */ }
        window.location.hash = '#/login-v2';
    };

    return (
        <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '100vh',
            backgroundColor: '#0d1117',
            color: '#c9d1d9',
            padding: '2rem',
            textAlign: 'center'
        }}>
            <img src={phmcLogo} alt="PHMC Logo" style={{ height: '120px', marginBottom: '1.5rem', opacity: 0.8 }} />
            <h3 style={{ color: '#880a03ff', fontWeight: 'bold', marginBottom: '1rem' }}>
                {title || 'Authentication Required'}
            </h3>
            <p style={{ fontSize: '1.1rem', marginBottom: '2rem', maxWidth: '500px' }}>
                {message || 'Users must login to access this app.'}
            </p>

            <button type="button" onClick={goToLogin} style={{
                padding: '12px 32px',
                border: 'none',
                borderRadius: 999,
                cursor: 'pointer',
                backgroundColor: '#eab308',
                color: '#000',
                fontWeight: 700,
                fontSize: '1rem',
            }}>
                Login with GTA World
            </button>
            <p style={{ fontSize: '0.8rem', color: '#64748b', marginTop: '12px' }}>
                PHMC staff, LEO and non-staff all sign in here — access follows your character.
            </p>
        </div>
    );
};

export default LoginSplash;
