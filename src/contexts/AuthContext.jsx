import React, { createContext, useState, useContext, useEffect, useMemo } from 'react';
import { auth } from '../firebase';
import { getIdTokenResult } from 'firebase/auth';
import { enforceSessionMigration } from '../services/gtaWorldAuth';
import * as Sentry from '@sentry/react';
import { loadMark, bootLog } from '../utils/loadTiming';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
    const [user, setUser] = useState(null);
    const [claims, setClaims] = useState({});
    const [isLoading, setIsLoading] = useState(true);

    useEffect(() => {
        const unsubscribe = auth.onAuthStateChanged(async (firebaseUser) => {
            setIsLoading(true);
            // One-time migration to session-scoped logins: a restored
            // pre-change GTAW session signs out here (once per browser).
            // The signOut re-fires this handler with null — handled below.
            if (firebaseUser && await enforceSessionMigration(firebaseUser)) {
                setIsLoading(false);
                return;
            }
            if (firebaseUser) {
                try {
                    const tokenResult = await getIdTokenResult(firebaseUser);
                    console.log('[JWT Migration] Auth state change detected. User:', firebaseUser.uid);
                    console.debug('[JWT Migration] Claims received:', tokenResult.claims);
                    
                    Sentry.setUser({ id: firebaseUser.uid });
                    Sentry.setTag('accessLevel', tokenResult.claims.accessLevel || 'none');
                    setClaims(tokenResult.claims);
                    setUser(firebaseUser);
                } catch (err) {
                    console.error('[JWT Migration] Failed to fetch token claims:', err);
                    setClaims({});
                    setUser(firebaseUser);
                }
            } else {
                console.log('[JWT Migration] Auth state change: No user');
                Sentry.setUser(null);
                setUser(null);
                setClaims({});
            }
            setIsLoading(false);
            // Localhost-only harness mark: the end of Firebase Auth's
            // persisted-session restore (the read that gates the whole UI).
            // TEMP-DEBUG: bootLog states WHAT resolved it, so a slow restore
            // shows whether IndexedDB finally delivered or sign-in won the race.
            bootLog('firebase-auth', `onAuthStateChanged fired (user=${firebaseUser ? firebaseUser.uid : 'null'})`);
            loadMark('auth-resolved');
        });
        return unsubscribe;
    }, []);

    // Async like the GTAW logout: callers that reload right after logout
    // must not race Firebase's async IndexedDB write.
    const logout = async () => {
        try {
            await Promise.race([
                auth.signOut().catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 2500)),
            ]);
        } catch { /* local clear below still runs */ }
        setUser(null);
        setClaims({});
    };

    const value = useMemo(() => ({
        user,
        claims,
        isLoading,
        logout,
        isPhmcMember: !!claims.isFactionMember || !!user?.email?.endsWith('@gmail.com'), // Gmail users are treated as members
        accessLevel: claims.accessLevel || (user?.email?.endsWith('@gmail.com') ? 'superadmin' : 'none'),
        permissions: claims.permissions || [],
        displayName: user?.displayName || claims.gtawUsername || user?.email || 'Unknown User',
        email: user?.email || (claims.gtawUsername ? `${claims.gtawUsername}@gta.world` : null)
    }), [user, claims, isLoading]);

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => useContext(AuthContext);
