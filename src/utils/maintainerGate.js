/**
 * maintainerGate.js — explicit website-developer/maintainer gate for
 * maintainer-only UI (currently the Casings Directory).
 *
 * There was no environment identity for the maintainer before this feature.
 * The allowlist is configured explicitly in the root `.env` (Vite, baked at
 * build time) as `VITE_MAINTAINER_IDS` — comma-separated identifiers accepted:
 *   - GTA World UCP username (`claims.gtawUsername` / OAuth `user.username`)
 *   - Firebase UID (`gtaw:<accountId>`)
 *   - Email address (Firebase/Google logins)
 *
 * Fails CLOSED when the env value is missing/empty.
 *
 * NOTE: this is a UI-visibility gate only, like the existing casing redaction:
 * the morgue records payload already includes `bullets[]` for signed-in users.
 * A data-level lock would need a server-side change (strip/withhold bullets in
 * the callable for non-maintainers).
 */

export const MAINTAINER_ENV_KEY = 'VITE_MAINTAINER_IDS';

/** Normalize a comma-separated allowlist string (or array) into lowercase ids. */
export function parseMaintainerIds(raw) {
    const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    return parts.map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean);
}

/**
 * Pure session check. Accepts the env string explicitly so it is testable.
 * @param {{
 *   envValue?: string,
 *   claims?: object,
 *   firebaseUser?: { uid?: string, email?: string } | null,
 *   oauthUser?: { username?: string } | null,
 * }} input
 */
export function isMaintainerSession({ envValue, claims, firebaseUser, oauthUser } = {}) {
    const allow = parseMaintainerIds(envValue);
    if (!allow.length) return false;
    const candidates = [
        claims?.gtawUsername,
        claims?.oauthName,
        oauthUser?.username,
        firebaseUser?.uid,
        firebaseUser?.email,
        claims?.email,
    ]
        .map((v) => String(v ?? '').trim().toLowerCase())
        .filter(Boolean);
    return candidates.some((id) => allow.includes(id));
}

/** Read the allowlist from Vite env (undefined when unset). */
export function getMaintainerEnvValue() {
    try {
        return import.meta.env?.[MAINTAINER_ENV_KEY];
    } catch {
        return undefined;
    }
}
