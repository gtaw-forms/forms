import { db } from '../utils/firebase.js';
import { notifyBot } from '../utils/helpers.js';

// Throttled dev-Discord alert for GTA World UCP API outages. One alert per
// 15 minutes globally (RTDB-backed across function instances, with an
// in-memory fallback if the RTDB write fails). Never throws.
export const UCP_ALERT_STATE_PATH = 'authHealth/ucpOutageAlert';
export const UCP_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
let lastAlertMemoryAt = 0;

export async function reportUcpOutage({ reason, detail = '', endpoint = 'https://ucp.gta.world/api/user' } = {}) {
    const now = Date.now();
    if (now - lastAlertMemoryAt < UCP_ALERT_COOLDOWN_MS) {
        return { sent: false, throttled: true };
    }

    let shouldSend = true;
    try {
        const result = await db.ref(UCP_ALERT_STATE_PATH).transaction((current) => {
            const lastSentAt = Number(current?.lastSentAt || 0);
            if (lastSentAt && now - lastSentAt < UCP_ALERT_COOLDOWN_MS) {
                return; // abort transaction: another instance already alerted recently
            }
            return {
                lastSentAt: now,
                reason: String(reason || 'unavailable').slice(0, 200),
                endpoint,
            };
        });
        shouldSend = !!result?.committed;
    } catch (err) {
        // If the cooldown store is unavailable, still alert (memory guard below
        // limits repeats on this instance).
        console.warn('[UCP Alert] Cooldown check failed; sending unthrottled:', err?.message || err);
    }

    if (!shouldSend) return { sent: false, throttled: true };

    lastAlertMemoryAt = now;
    const lines = [
        `**Endpoint:** \`${endpoint}\``,
        `**Issue:** ${String(reason || 'UCP unavailable').slice(0, 300)}`,
        detail ? `**Detail:** ${String(detail).slice(0, 500)}` : null,
        '**Session handling:** Kept alive - users are NOT logged out.',
    ].filter(Boolean);

    let sent = false;
    try {
        sent = await notifyBot('dev', {
            embeds: [{
                title: '[WARN] GTA World UCP API Outage',
                description: lines.join('\n'),
                color: 0xE8A33D,
                footer: { text: 'PHMC Tools - GTAW Auth Monitor' },
                timestamp: new Date().toISOString(),
            }],
        });
    } catch (err) {
        console.error('[UCP Alert] Failed to send dev alert:', err?.message || err);
    }
    console.log(`[UCP Alert] Dev outage alert ${sent ? 'sent' : 'failed to send'} (${reason}).`);
    return { sent, throttled: false };
}
