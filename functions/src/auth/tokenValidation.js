import { fetchUcpUserProfile } from './ucpClient.js';
import { reportUcpOutage } from './ucpOutageAlert.js';

// Thrown whenever the GTA World UCP could not give us a trustworthy answer
// (timeout, network error, 5xx/429, Cloudflare HTML block, invalid JSON or an
// unexpected internal error). Callers must treat this as "keep the session",
// never as an invalid token.
export class TokenValidationUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = 'TokenValidationUnavailableError';
        this.code = 'unavailable';
        this.type = 'unavailable';
    }
}

const UNAVAILABLE_MESSAGE = 'GTA World login servers are not responding right now. Your session has been kept; please try again in a minute.';
const PROBLEM_MESSAGE = 'GTA World login servers are having problems right now. Your session has been kept; please try again in a minute.';

/**
 * Validate a GTAW access token against the UCP.
 *
 * Returns { success:true, valid:true, user, timestamp } for a good token and
 * { success:false, valid:false, status } ONLY for a confirmed 4xx invalid
 * token. Any UCP outage/issue alerts the dev Discord and throws
 * TokenValidationUnavailableError so the client fails open and does not log
 * the user out.
 */
export async function validateGtaWorldAccessToken(accessToken) {
    console.log('[Token Validation] Starting token validation');

    try {
        console.log('[Token Validation] Validating token with GTA World API');

        // Shared helper (15s x3 + backoff). A UCP outage is NOT an invalid
        // token: report it to the dev Discord and fail open.
        let userResponse;
        try {
            userResponse = await fetchUcpUserProfile(accessToken, { tag: 'TokenValidation' });
        } catch (helperErr) {
            const isUnavailable = helperErr?.code === 'unavailable' || helperErr?.type === 'unavailable';
            console.warn('[Token Validation] UCP unavailable, keeping session:', helperErr?.message || helperErr);
            await reportUcpOutage({
                reason: isUnavailable ? 'UCP unreachable after retries' : 'UCP network error',
                detail: helperErr?.message || String(helperErr),
            });
            throw new TokenValidationUnavailableError(UNAVAILABLE_MESSAGE);
        }

        if (!userResponse.ok) {
            const status = userResponse.status;
            const contentType = userResponse.headers?.get?.('content-type') || '';
            let bodyText = '';
            try { bodyText = await userResponse.text(); } catch { /* best effort */ }
            // Cloudflare challenge/block pages and 429/5xx are UCP-side
            // problems, not proof the user's token is invalid. Fail open.
            const looksLikeHtmlBlock = /text\/html/i.test(contentType) || /<html|cloudflare|cf-chl/i.test(bodyText.slice(0, 500));
            if (status === 429 || status >= 500 || looksLikeHtmlBlock) {
                console.warn(`[Token Validation] UCP HTTP ${status}${looksLikeHtmlBlock ? ' (HTML/challenge)' : ''}, keeping session`);
                await reportUcpOutage({
                    reason: `UCP HTTP ${status}${looksLikeHtmlBlock ? ' (HTML/challenge response)' : ''}`,
                    detail: `content-type: ${contentType || 'unknown'}`,
                });
                throw new TokenValidationUnavailableError(PROBLEM_MESSAGE);
            }
            console.log('[Token Validation] Token validation failed:', status);
            return {
                success: false,
                valid: false,
                error: 'Token is invalid or expired',
                status
            };
        }

        const responseText = await userResponse.text();
        let userData;

        try {
            userData = JSON.parse(responseText);
        } catch (parseError) {
            console.error('[Token Validation] Failed to parse response:', parseError.message);
            await reportUcpOutage({
                reason: 'UCP returned invalid JSON',
                detail: `${parseError.message} (${responseText.length} bytes)`,
            });
            throw new TokenValidationUnavailableError(
                'GTA World returned an invalid response. Your session has been kept; please try again in a minute.'
            );
        }

        console.log('[Token Validation] Token is valid for user:', userData.user?.username || userData.username);

        return {
            success: true,
            valid: true,
            user: userData.user || userData,
            timestamp: new Date().toISOString()
        };
    } catch (error) {
        console.error('[Token Validation] Error validating token:', error);

        if (error instanceof TokenValidationUnavailableError) {
            throw error;
        }

        // Unexpected validation failure: never log the user out on an unknown
        // error. Alert dev and keep the session.
        await reportUcpOutage({
            reason: 'Unexpected validation error',
            detail: error?.message || String(error),
        });
        throw new TokenValidationUnavailableError(
            'GTA World validation is temporarily unavailable. Your session has been kept; please try again in a minute.'
        );
    }
}
