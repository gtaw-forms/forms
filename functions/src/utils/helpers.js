import { getConfigValue } from './config.js';

// P2 (i) cost plan: secretsExist + sendWebhookWithFile removed — zero callers
// repo-wide (verified). sendWebhook below is the only live helper.

const MORGUE_API_URL = process.env.MORGUE_API_URL || 'https://api.frosty-dev.uk';
const MORGUE_API_KEY = process.env.MORGUE_API_KEY;

/**
 * Bot-native notify (2026-12-12) — the migration target for every legacy
 * direct-Discord sendWebhook() call. Server-side equivalent of the
 * sendWebhookProxy bot path: POSTs to morgue-api /api/notify and the bot
 * delivers to the allowlisted channel (admin/coroner/dev/...) with its own
 * client. No webhook URLs anywhere. Never throws; returns boolean so
 * callers can keep their sent/not-sent logging.
 */
export const notifyBot = async (channel, payload) => {
    if (!MORGUE_API_KEY) {
        console.error(`[notifyBot:${channel}] MORGUE_API_KEY is not set — cannot reach notify transport.`);
        return false;
    }
    try {
        const response = await fetch(`${MORGUE_API_URL}/api/notify`, {
            method: 'POST',
            headers: { 'x-api-key': MORGUE_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel, content: payload?.content, embeds: payload?.embeds }),
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            console.error(`[notifyBot:${channel}] Notify transport returned ${response.status}: ${String(text).slice(0, 200)}`);
            return false;
        }
        return true;
    } catch (error) {
        console.error(`[notifyBot:${channel}] Notify transport unreachable:`, error?.message || error);
        return false;
    }
};

export const sendWebhook = async (payload, urlOverride = null) => {
    // Priority: urlOverride -> DISCORD_WEBHOOK_FUNCTIONS -> ADMIN_ACTION_WEBHOOK_URL
    const webhookURL = urlOverride || getConfigValue("DISCORD_WEBHOOK_FUNCTIONS") || getConfigValue("ADMIN_ACTION_WEBHOOK_URL");

    if (!webhookURL) {
        console.error("FATAL: Webhook URL is not set. Webhook cannot be sent.");
        return false;
    }

    console.log(`Webhook URL is configured. Length: ${webhookURL.length}. Sending payload.`);

    try {
        // P1 (b) cost plan: 15s cap — a stalled Discord POST previously held the
        // instance for the remainder of the caller's timeout (up to 1200s).
        const response = await fetch(webhookURL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15000),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`Error sending webhook. Status: ${response.status} ${response.statusText}. Response: ${errorText}`);
            return false;
        } else {
            console.log("Webhook sent successfully.");
            return true;
        }
    } catch (error) {
        console.error("Error sending webhook from Cloud Function:", error);
        return false;
    }
};
