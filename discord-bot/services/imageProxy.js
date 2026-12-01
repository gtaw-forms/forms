/**
 * imageProxy.js — route bot image uploads to the VPS image endpoint
 * (/api/image/upload on morgue-api), which files them in the ImgLink "Coroners"
 * album. The ImgLink key lives in the VPS .env, so no Cloud Function runs for a
 * bot upload and the key never touches Firebase.
 *
 * Auth: mint a Firebase custom token with the admin SDK, exchange it for an ID
 * token, then send it as a Bearer token — the VPS verifies it with its admin SDK.
 * Fail-open: every step degrades to null — callers must still deliver their
 * primary payload (e.g. /card's native attachment).
 */

import firebase from './firebase.js';
import { getAuth } from 'firebase-admin/auth';

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'gtaw-forms';
// Public Firebase web client key (NOT a secret — same value the web app ships).
const WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyD8HnchqbNsvcAs1PRvi6xCFXlMZUof9Ok';
// Local VPS endpoint (morgue-api). Loopback: no TLS needed, no function.
const UPLOAD_URL = process.env.PHMC_IMAGE_API_URL || 'http://127.0.0.1:3001/api/image/upload';

/** Mint a Firebase ID token for the bot via custom-token exchange. */
async function mintIdToken() {
    firebase.init();
    const custom = await getAuth().createCustomToken('phmc-bot');
    const res = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${WEB_API_KEY}`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: custom, returnSecureToken: true }),
            signal: AbortSignal.timeout(15000),
        }
    );
    if (!res.ok) throw new Error(`token exchange HTTP ${res.status}`);
    const data = await res.json().catch(() => null);
    if (!data?.idToken) throw new Error('token exchange returned no idToken');
    return data.idToken;
}

/**
 * Upload image bytes via the Cloud Function proxy (ImgLink.cc).
 *
 * @param {Buffer} buffer — image bytes
 * @param {string} [service] — retained for call-site compatibility; the proxy
 *   ignores it and always uploads to ImgLink.
 * @returns {Promise<string|null>} public URL or null
 */
export async function uploadViaProxy(buffer, service = 'imglink') {
    try {
        const idToken = await mintIdToken();
        const res = await fetch(UPLOAD_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ image: buffer.toString('base64'), service }),
            signal: AbortSignal.timeout(45000),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            console.warn(`[IMG-PROXY] VPS HTTP ${res.status} ${detail.slice(0, 120)} — continuing without URL`);
            return null;
        }
        const data = await res.json().catch(() => null);
        const url = data?.url || null;
        if (!url) {
            console.warn(`[IMG-PROXY] No URL (err: ${data?.error || 'unknown'}) — continuing without URL`);
        }
        return url;
    } catch (err) {
        console.warn(`[IMG-PROXY] Upload failed (${err.message}) — continuing without URL`);
        return null;
    }
}
