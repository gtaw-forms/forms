import * as Sentry from "@sentry/react";
import { triggerWebhookProxy, triggerLogClientError } from '../services/firebaseFunctions';

// ---------------------------------------------------------------------------
// IndexedDB Cascade Error Filtering
// ---------------------------------------------------------------------------
// When a user's browser/disk can't open IndexedDB (quota/disk full), Firebase
// internals keep firing idb-get/idb-set against the dead connection and every
// aborted transaction surfaces as an unhandled AbortError. These are all the
// SAME root cause — filter them so only the one tagged event survives.
const IDB_CASCADE_PATTERNS = [
    /The transaction was aborted,?/i,
    /database connection is closing/i,
    /Encountered full disk while opening backing store/i,
    /Failed to execute 'transaction' on 'IDBDatabase'/i,
    /app\/idb-(get|set)/i,
];

export const isIndexedDBCascadeError = (error) => {
    const message = String(error?.message ?? error ?? '');
    return IDB_CASCADE_PATTERNS.some(re => re.test(message));
};

// Sentry prints this through console.error when it decides it is running in a
// browser-extension context (an installed extension exposes chrome.runtime.id
// to the page) and disables itself. The app is unaffected — Sentry is already
// off for that user — so the only effect of forwarding it is Discord/archive
// noise (one Opera user paged 16 times in 5.5h on 2026-12-17). Keep it in the
// devtools console, never in the error pipeline.
export const isSentryExtensionWarning = (error) => {
    const message = String(error?.message ?? error ?? '');
    return /\[Sentry\] You cannot use Sentry\.init\(\) in a browser extension/i.test(message);
};

// ---------------------------------------------------------------------------
// User Context Helpers
// ---------------------------------------------------------------------------

export const getUserContext = () => {
    const userAgent = navigator.userAgent || "N/A";
    let timeZone = "N/A";
    try {
        timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch (e) {
        console.warn("Could not determine user timezone:", e);
    }
    return { userAgent, timeZone };
};

export const getUserOAuthIdentity = () => {
    try {
        // Sliding sessions live in localStorage; sessionStorage is a
        // one-time migration fallback, then localStorage is canonical.
        const userData = localStorage.getItem('gta-user-data') || sessionStorage.getItem('gta-user-data');
        if (!userData) return null;

        const user = JSON.parse(userData);
        if (!user) return null;

        const username = user.username || null;
        const faction = user.faction;
        const characterName = faction?.characterName || user.activeCharacter?.characterName || user.allFactionCharacters?.[0]?.character?.characterName || user.allFactionCharacters?.[0]?.characterName || null;
        const characterId = faction?.characterId || user.activeCharacter?.characterId || user.allFactionCharacters?.[0]?.character?.characterId || user.allFactionCharacters?.[0]?.id || null;

        return {
            username,
            characterName,
            characterId,
            // The server `faction` object only carries characterName/characterId/
            // rank/scriptRank (no factionName/name), so deriving the label from
            // factionName/name always rendered "Unknown". Fall back to the
            // membership flag so the report is truthful when faction exists.
            faction: faction?.factionName || faction?.name || (user.isFactionMember ? 'PHMC' : null)
        };
    } catch (error) {
        console.warn('Failed to get user OAuth identity:', error);
        return null;
    }
};

export const getCurrentFormType = () => {
    try {
        const lastSelectedFormName = localStorage.getItem('lastSelectedFormName');
        if (lastSelectedFormName) {
            return lastSelectedFormName;
        }
        return 'Unknown';
    } catch (error) {
        console.warn('Error determining form type:', error);
        return 'Unknown';
    }
};

// ---------------------------------------------------------------------------
// Admin Action Logger
// ---------------------------------------------------------------------------

export const logAdminAction = async (adminEmail, action, details, context = null, _userAgent = null, timeZone = null, gtaAuthUsername = null, characterData = null) => {
    const userIdentifier = gtaAuthUsername ? `${gtaAuthUsername} (${adminEmail})` : (adminEmail || "Unknown");

    let description = context
        ? `**Action:** ${action || "Unknown Action"}\n**Admin:** ${userIdentifier}\n**Category:** ${context}`
        : `**Action:** ${action || "Unknown Action"}\n**Admin:** ${userIdentifier}`;

    if (characterData && characterData.debugInfo) {
        const { debugInfo } = characterData;
        if (debugInfo.foundMember && debugInfo.charactersChecked?.length > 0) {
            const primaryCharacter = characterData.faction;
            description += `\n**Primary Character:** ${primaryCharacter?.characterName || 'Unknown'} (ID: ${primaryCharacter?.characterId || 'N/A'}) - Rank ${primaryCharacter?.scriptRank || 'N/A'}`;

            if (debugInfo.charactersChecked.length > 1) {
                description += `\n**All Characters:** ${debugInfo.charactersChecked.length} total`;
            }
        }
    }

    const fields = [
        { name: "Details", value: `\`\`\`${details ? String(details).substring(0, 1000) : 'N/A'}\`\`\``, inline: false }
    ];

    if (characterData && characterData.debugInfo?.charactersChecked?.length > 0) {
        const characterDetails = characterData.debugInfo.charactersChecked.map((char, index) => {
            return `${index + 1}. ${char.name || 'Unknown'} (ID: ${char.id || 'N/A'})`;
        }).join('\n');

        let characterField = `**All Characters (${characterData.debugInfo.charactersChecked.length}):**\n${characterDetails}`;

        if (characterData.debugInfo.foundMember) {
            characterField += `\n\n**PHMC Member:** ${characterData.faction?.characterName || 'Unknown'} (Rank ${characterData.faction?.scriptRank || 'N/A'})`;
            characterField += `\n**Access Level:** ${characterData.accessLevel || 'none'}`;
        } else {
            characterField += `\n\n**PHMC Status:** Not a faction member`;
        }

        fields.push({
            name: "Character Information",
            value: characterField.substring(0, 1024),
            inline: false
        });
    }

    const embed = {
        title: "Admin Action Logged",
        color: 0xFFA500,
        description: description,
        fields: fields,
        timestamp: new Date().toISOString(),
        footer: { text: `PHMC Tools | ${timeZone}` }
    };

    try {
        await triggerWebhookProxy('admin', { embeds: [embed] });
        console.log(`Admin action logged to Discord: ${action}`);
    } catch (error) {
        // console.warn (not .error): keeps console visibility without feeding
        // the interceptor, which forwards every console.error when Sentry is
        // blocked — a failing admin webhook would otherwise cascade into the
        // error channel it reports to.
        console.warn('Error sending admin action webhook:', error);
        Sentry.captureException(error, {
            extra: {
                context: 'Admin Action Webhook via Proxy',
            }
        });
    }
};

// ---------------------------------------------------------------------------
// Auth Logger
// ---------------------------------------------------------------------------

export const logAuthErrorToDiscord = async (error, context) => {
  try {
    const embed = {
      title: 'Authentication Error',
      description: `An error occurred during: **${context}**`,
      color: 15158332,
      fields: [
        {
          name: 'Error Message',
          value: clampField(`\n\n${error.message || 'No message'}\n\n`),
        },
        {
          name: 'Stack Trace',
          value: clampField(`\n\n${error.stack || 'No stack trace'}\n\n`),
        },
      ],
      timestamp: new Date().toISOString(),
      footer: {
        text: 'PHMC Forms - Auth Error Logger',
      },
    };

    const payload = {
      username: 'Auth Error Bot',
      embeds: [embed],
    };

    await triggerWebhookProxy('auth', payload);
  } catch (loggingError) {
    console.warn('Failed to log auth error to Discord:', loggingError);
  }
};

// ---------------------------------------------------------------------------
// Identity Refresh Logger
// ---------------------------------------------------------------------------

/**
 * Identity-refresh trace hook (telemetry retired 2026-10-08 — now a no-op kept
 * for its 3 callers in GtaWorldAuthContext; the hourly rollup is gone).
 */
export const logIdentityRefresh = async () => {
    return;
};

// ---------------------------------------------------------------------------
// Global Error Handling — Input Interaction Tracking
// ---------------------------------------------------------------------------

let lastInputInteraction = null;

export const recordInputInteraction = (inputType, fieldName) => {
    const timestamp = Date.now();
    lastInputInteraction = {
        type: inputType,
        fieldName: fieldName,
        timestamp: timestamp
    };
    setTimeout(() => {
        if (lastInputInteraction && lastInputInteraction.timestamp === timestamp) {
            lastInputInteraction = null;
        }
    }, 30000);
};

export const getLastInputInteraction = () => lastInputInteraction;

// ---------------------------------------------------------------------------
// Handled Error Reporting — system errors vs user errors
// ---------------------------------------------------------------------------
// window 'error'/'unhandledrejection' only fire for UNCAUGHT failures. A
// handled failure (try/catch + user toast) is invisible to Discord unless
// the catch block reports it — that is how the 2026-12-03 nginx-413 upload
// outage produced Sentry events but no Discord log. reportHandledError is
// the choke point for handled failures: Sentry always, Discord only when
// the failure is a SYSTEM error (network, 5xx, upstream). USER errors
// (validation, size, format, 4xx, auth) stay Sentry-only so user mistakes
// can't spam the channel. Uncaught errors keep forwarding unconditionally —
// an error that escapes every catch is a code bug by definition.

const USER_ERROR_PATTERNS = [
    /http\s*4\d\d\b/i, // 400/401/403/404/413/429 — request/auth problems
    /too large|too big|under ~5 ?mb|exceeds .*limit/i,
    /valid data url/i,
    /must be signed in|not signed in|authentication required/i,
    /unsupported/i,
];

const SYSTEM_ERROR_PATTERNS = [
    // \bload failed\b — bare "load failed" without \b also matches "upLOAD
    // FAILED", which every handled upload error contains (2026-12-03).
    /networkerror|failed to fetch|\bload failed\b|network request failed/i,
    /http\s*5\d\d\b/i,
    /imglink|upstream|hourly .*limit|storage limit/i,
    // Hung-upload aborts/timeouts (map-modal 2026-12-10): the friendly
    // client/server wording, plus the raw browser/VPS abort text in case an
    // unmapped variant still leaks through somewhere.
    /timed out|timeout|aborted|aborterror|image host is slow/i,
];

export const isSystemError = (error) => {
    const msg = String(error?.message ?? error ?? '');
    if (SYSTEM_ERROR_PATTERNS.some((re) => re.test(msg))) {
        // A specific user-error detail wins over a broad system marker, e.g.
        // "ImgLink upload failed: Unsupported image format...".
        if (/unsupported/i.test(msg)) return false;
        return true;
    }
    if (USER_ERROR_PATTERNS.some((re) => re.test(msg))) return false;
    // Unknown handled failure: fail visible (rate-limit + dedup backstop it).
    return true;
};

export const reportHandledError = (error, { context = 'Handled Error' } = {}) => {
    Sentry.captureException(error, { extra: { context, handled: true } });
    if (!isSystemError(error)) return;
    sendDiscordErrorWebhook({
        message: error?.message || String(error),
        context,
        currentFormType: getCurrentFormType(),
        url: typeof window !== 'undefined' ? window.location.href : '',
        navigationHistory: (typeof window !== 'undefined' && window.navigationHistory) || [],
    }, false);
};

// ---------------------------------------------------------------------------
// Global Error Handling — Console Interceptor
// ---------------------------------------------------------------------------

let isConsoleIntercepted = false;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

// JSON.stringify(new Error('x')) === '{}' — serializing the raw args would
// deliver a useless "{}" to Discord whenever an Error object is logged.
// Errors keep name + message (+ stack for .error); everything else keeps
// the old JSON.stringify behavior.
const serializeConsoleArg = (arg) => {
    if (arg instanceof Error) {
        const stack = typeof arg.stack === 'string' ? `\n${arg.stack}` : '';
        return `${arg.name}: ${arg.message}${stack}`;
    }
    if (typeof arg === 'object') {
        try {
            return JSON.stringify(arg, null, 2);
        } catch {
            return String(arg);
        }
    }
    return String(arg);
};

export const initConsoleInterceptor = (isSentryBlockedProvider) => {
    if (isConsoleIntercepted) return;
    isConsoleIntercepted = true;

    console.critical = (...args) => {
        console.error('[CRITICAL]', ...args);
    };

    console.error = (...args) => {
        originalConsoleError.apply(console, args);

        const isSentryBlocked = typeof isSentryBlockedProvider === 'function'
            ? isSentryBlockedProvider()
            : isSentryBlockedProvider;

        const message = args.map(serializeConsoleArg).join(' ');

        if (isSentryExtensionWarning(message)) return;

        if (isSentryBlocked || message.includes('PHMC') || message.includes('CRITICAL') || isSystemError(message)) {
            if (message.includes('[Discord Error Webhook]')) return;

            const errorDetails = {
                message: `[Console Error] ${message}`,
                source: 'Console Interceptor',
                lineno: 0,
                colno: 0,
                stack: new Error().stack,
                currentFormType: getCurrentFormType(),
                lastInputInteraction: getLastInputInteraction(),
                url: window.location.href,
                navigationHistory: window.navigationHistory || [],
                isConsoleError: true
            };
            sendDiscordErrorWebhook(errorDetails, isSentryBlocked);
        }
    };

    console.warn = (...args) => {
        originalConsoleWarn.apply(console, args);

        const isSentryBlocked = typeof isSentryBlockedProvider === 'function'
            ? isSentryBlockedProvider()
            : isSentryBlockedProvider;

        const message = args.map(serializeConsoleArg).join(' ');

        if (isSentryExtensionWarning(message)) return;

        if (isSentryBlocked && (message.includes('PHMC') || message.includes('CRITICAL') || message.includes('Security') || isSystemError(message))) {
            if (message.includes('[Discord Error Webhook]')) return;

            const errorDetails = {
                message: `[Console Warn] ${message}`,
                source: 'Console Interceptor',
                lineno: 0,
                colno: 0,
                currentFormType: getCurrentFormType(),
                lastInputInteraction: getLastInputInteraction(),
                url: window.location.href,
                navigationHistory: window.navigationHistory || [],
                isConsoleError: true
            };
            sendDiscordErrorWebhook(errorDetails, isSentryBlocked);
        }
    };
};

// ---------------------------------------------------------------------------
// Global Error Handling — Discord Webhook Queue
// ---------------------------------------------------------------------------

let lastDiscordErrorMessage = '';
let lastDiscordErrorTimestamp = 0;
const recentDiscordErrors = new Map(); // message -> last-sent timestamp (dedupes alternating/repeated errors)
let isProcessingDiscordQueue = false;
let discordErrorWebhookQueue = [];
let errorTimestamps = [];

// Discord embed field values cap at 1024 chars; names at 256. Oversized fields
// get rejected with HTTP 400 `{"embeds": ["0"]}` — the cause of webhook-send
// failures on long navigation histories / client info / stacks.
const clampField = (value, max = 1024) => {
    const s = String(value ?? '');
    return s.length > max ? s.slice(0, max - 3) + '...' : s;
};

const processDiscordErrorQueue = async () => {
    if (isProcessingDiscordQueue || discordErrorWebhookQueue.length === 0) return;

    isProcessingDiscordQueue = true;
    const payload = discordErrorWebhookQueue.shift();
    try {
        await triggerWebhookProxy('error', payload);
    } catch (e) {
        // Marked so the console interceptor does NOT re-forward this as another
        // "unhandled error" (which would recurse: report failure → report the
        // failure → ...).
        console.error("[Discord Error Webhook] CRITICAL: Failed to send Discord error webhook.", e);
    } finally {
        setTimeout(() => {
            isProcessingDiscordQueue = false;
            processDiscordErrorQueue();
        }, 2000);
    }
};

export const sendDiscordErrorWebhook = (errorDetails, sentryBlocked = false) => {
    const ERROR_RATE_LIMIT_WINDOW = 5 * 60 * 1000;
    const MAX_ERRORS_PER_WINDOW = 10;
    const RATE_LIMIT_DURATION = 60 * 1000;

    const now = Date.now();

    errorTimestamps = errorTimestamps.filter(timestamp => (now - timestamp) < RATE_LIMIT_DURATION);

    if (errorTimestamps.length >= MAX_ERRORS_PER_WINDOW) {
        console.warn(`[Discord Error Webhook] Rate limit exceeded. Suppressing error:`, errorDetails.message);
        return;
    }

    const errorMessage = String(errorDetails.message || '').substring(0, 1000);

    // Suppress the Firebase IndexedDB cascade (same root cause every time) —
    // the startup probe reports it once as a tagged event instead.
    if (isIndexedDBCascadeError(errorMessage)) {
        console.warn('[Discord Error Webhook] Suppressing IndexedDB cascade error:', errorMessage);
        return;
    }

    // Sentry's own browser-extension self-warning (Sentry already disabled).
    if (isSentryExtensionWarning(errorMessage)) {
        console.warn('[Discord Error Webhook] Suppressing Sentry browser-extension warning:', errorMessage);
        return;
    }

    const normalizeErrorMessage = (msg) => {
        return msg.replace(/^(TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|InternalError):\s*/i, '');
    };
    const normalizedErrorMessage = normalizeErrorMessage(errorMessage);

    if (
        normalizedErrorMessage === normalizeErrorMessage(lastDiscordErrorMessage) &&
        (now - lastDiscordErrorTimestamp) < ERROR_RATE_LIMIT_WINDOW
    ) {
        console.warn('[Discord Error Webhook] Duplicate error suppressed:', errorMessage);
        return;
    }

    // Message-keyed dedup — collapses retry bursts that ALTERNATE between two
    // messages (e.g. a callable wrapper + its DataContext catch), which the
    // last-only check above can't catch. One report per distinct message per window.
    const dedupKey = normalizedErrorMessage || errorMessage;
    const lastSentForMessage = recentDiscordErrors.get(dedupKey) || 0;
    if (now - lastSentForMessage < ERROR_RATE_LIMIT_WINDOW) {
        console.warn('[Discord Error Webhook] Repeated error suppressed (dedup):', errorMessage);
        return;
    }
    recentDiscordErrors.set(dedupKey, now);
    if (recentDiscordErrors.size > 50) {
        for (const [k, v] of recentDiscordErrors) {
            if (now - v >= ERROR_RATE_LIMIT_WINDOW) recentDiscordErrors.delete(k);
        }
    }

    errorTimestamps.push(now);

    lastDiscordErrorMessage = errorMessage;
    lastDiscordErrorTimestamp = now;

    let sentryEventId = null;
    if (window.Sentry && window.Sentry.lastEventId) {
        sentryEventId = window.Sentry.lastEventId();
    } else if (Sentry && Sentry.lastEventId) {
        sentryEventId = Sentry.lastEventId();
    }

    const userIdentity = getUserOAuthIdentity();

    const embed = {
        title: errorDetails.isButtonClickError ? "Button Click Error" : errorDetails.isLogicalError ? "Logical Inconsistency Detected" : "Unhandled Application Error",
        description: errorDetails.isLogicalError ? "A logical error or data inconsistency was detected by the application." : "An unhandled error was caught by the global error handler.",
        color: errorDetails.isLogicalError ? 0x3498db : (sentryBlocked ? 0xFFA500 : 0xDE354C),
        fields: [
            { name: "Error Type", value: clampField(errorDetails.isLogicalError ? "Logical/Data" : (errorDetails.isButtonClickError ? "UI Button Interaction" : (errorDetails.isInputFieldError ? "Input Field Interaction" : "General"))), inline: true },
            userIdentity ? { name: "User Identity", value: clampField(`**Username:** \`${userIdentity.username || 'Unknown'}\`\n**Character:** \`${userIdentity.characterName || 'Unknown'}\`\n**Character ID:** \`${userIdentity.characterId || 'Unknown'}\`\n**Faction:** \`${userIdentity.faction || 'Unknown'}\``), inline: false } : null,
            { name: "Error Message", value: clampField(`\`${errorMessage}\``), inline: false },
            { name: "Context / Location", value: clampField(`**${errorDetails.context || errorDetails.source || "Unknown Location"}**`), inline: true },
            !errorDetails.isLogicalError ? { name: "Line/Col", value: clampField(`L${errorDetails.lineno || "N/A"}:C${errorDetails.colno || "N/A"}`), inline: true } : null,
            { name: "User Agent", value: clampField(`\`${navigator.userAgent}\``), inline: false },
            sentryEventId ? { name: "Sentry Trace/Event ID", value: clampField(`\`${sentryEventId}\``), inline: false } : null,
            errorDetails.navigationHistory && errorDetails.navigationHistory.length > 0 ? {
                name: "Navigation History (Last 15)",
                value: clampField(`\`\`\`\n${errorDetails.navigationHistory.map(h => `[${h.timestamp}] (${h.type}) ${h.path}`).join('\n')}\n\`\`\``),
                inline: false
            } : null,
            errorDetails.clientInfo ? { name: "Client Info", value: clampField(`\`\`\`json\n${JSON.stringify(errorDetails.clientInfo, null, 2)}\n\`\`\``), inline: false } : null,
        ].filter(Boolean),
        timestamp: new Date().toISOString(),
        footer: { text: `PHMC Tools - Global Error Handler` }
    };
    // No user mention: every error post used to ping the owner on every
    // occurrence (multi-tab testing = ping storm). Errors land in-channel
    // silently; the hourly telemetry Errors field aggregates flaps.
    discordErrorWebhookQueue.push({ embeds: [embed] });
    processDiscordErrorQueue();

    // VPS error archive (2026-12-15): the same event for later review —
    // Discord is alert-only and not searchable. Inherits this function's
    // rate-limit + dedup, so archive volume stays bounded. Fire-and-forget:
    // the archive must never break error reporting itself.
    try {
        triggerLogClientError({
            message: errorMessage,
            stack: String(errorDetails.stack || '').slice(0, 2000),
            userIdentity: userIdentity ? {
                username: userIdentity.username || null,
                characterName: userIdentity.characterName || null,
                characterId: userIdentity.characterId || null,
                faction: userIdentity.faction || null,
            } : null,
            context: String(errorDetails.context || errorDetails.source || ''),
            url: typeof window !== 'undefined' ? window.location.href : '',
            formType: getCurrentFormType(),
            build: (typeof window !== 'undefined' && window.__PHMC_BUILD__ && window.__PHMC_BUILD__.index) || null,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        }).catch(() => {});
    } catch { /* archive must never break error reporting */ }
};

export const reportLogicalError = (title, message, context = {}) => {
    const timestamp = new Date().toISOString();

    Sentry.captureMessage(`[Logical Error] ${title}`, {
        level: "warning",
        tags: {
            errorType: 'logical_inconsistency',
            formType: getCurrentFormType()
        },
        extra: {
            description: message,
            ...context,
            navigationHistory: window.visitedForms || [],
            timestamp
        }
    });

    const errorDetails = {
        message: `${title}: ${message}`,
        context: "Logical Error Handler",
        currentFormType: getCurrentFormType(),
        isLogicalError: true,
        userInfo: context.userInfo || null,
        clientInfo: {
            timestamp,
            ...context
        }
    };

    sendDiscordErrorWebhook(errorDetails);
};

/**
 * Log a Firebase data version bump to the admin webhook.
 * Call this right after bumping a version node to track what triggered it.
 *
 * @param {string} versionPath — Firebase path like "appMetadata/formsDataVersion"
 * @param {string} source — component or function name that triggered it
 * @param {string} [detail] — optional context like "Form: ER Protocol"
 */
export const logDataVersionBump = (versionPath, source, detail = '') => {
    const embed = {
        title: 'Data Version Bumped',
        description: [
            '**Path:** `' + versionPath + '`',
            '**Source:** ' + source,
            detail ? '**Detail:** ' + detail : null,
        ].filter(Boolean).join('\n'),
        color: 0x6366f1,
        footer: { text: 'Version Bump Tracker' },
        timestamp: new Date().toISOString(),
    };
    return triggerWebhookProxy('admin', { embeds: [embed] }).catch(() => {});
};
