import { db } from '../utils/firebase.js';
import { notifyBot } from '../utils/helpers.js';

// The roster is fetched on the VPS, which holds the UCP session and the
// enrolled passkey (see discord-bot/services/ucpRoster.js). The function keeps
// only the mapping + RTDB write, so no UCP credential ever lives in Firebase.
const RTDB_PATH = '/factions/364/members';

// Single-flight guard: concurrent calls (e.g. two clients' auth-recovery
// syncs landing on the same instance) join the running sync instead of
// scraping UCP and posting duplicate "Faction Member Sync Successful" embeds.
let inFlightSync = null;

/**
 * Syncs faction data from GTA World UCP to Firebase RTDB.
 */
export const syncFactionMembers = (triggerSource = 'scheduled') => {
    if (inFlightSync) {
        console.log(`[Faction Sync] Joining in-flight sync (trigger: ${triggerSource}).`);
        return inFlightSync;
    }
    const run = runFactionSync(triggerSource);
    const tracked = run.finally(() => {
        if (inFlightSync === tracked) {
            inFlightSync = null;
        }
    });
    inFlightSync = tracked;
    return tracked;
};

const runFactionSync = async (triggerSource = 'scheduled') => {
    console.log(`[Faction Sync] Starting sync. Trigger: ${triggerSource}`);

    try {
        // Throttle: skip if checked within the last hour (unless manual trigger)
        if (triggerSource !== 'manual') {
            const metaSnapshot = await db.ref('factions/364/metadata').once('value');
            const meta = metaSnapshot.val() || {};
            const lastChecked = meta.lastChecked ? new Date(meta.lastChecked).getTime() : 0;
            const oneHour = 60 * 60 * 1000;
            if (Date.now() - lastChecked < oneHour) {
                console.log(`[Faction Sync] Skipped — last check was ${Math.round((Date.now() - lastChecked) / 1000)}s ago (within 1h throttle window).`);
                return { success: true, count: meta.statistics?.validRecords || 0, throttled: true };
            }
        }

        // 1. Fetch the roster from the VPS (it owns the UCP session + passkey)
        const apiBase = (process.env.MORGUE_API_URL || 'https://api.frosty-dev.uk').replace(/\/+$/, '');
        const apiKey = process.env.MORGUE_API_KEY;
        if (!apiKey) {
            throw new Error("MORGUE_API_KEY is not configured for the functions runtime.");
        }

        const response = await fetch(`${apiBase}/api/ucp/faction-roster`, {
            headers: { 'x-api-key': apiKey, 'Accept': 'application/json' }
        });

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`VPS roster fetch failed: ${response.status} ${text.slice(0, 160)}`);
        }

        const payload = await response.json();
        const membersData = payload?.roster;

        if (!Array.isArray(membersData) || membersData.length === 0) {
            throw new Error("UCP returned no member data. Response might be invalid.");
        }

        // 4. Merge with Existing Data (to preserve Discord info)
        const existingSnapshot = await db.ref(RTDB_PATH).once('value');
        const existingData = existingSnapshot.val() || {};

        // 5. Transform Data
        // New UCP shape: { characterId, characterName, rank (number),
        // rankName, lastLoginAt, lastDutyAt, abas, ... } — characterId is a
        // first-class field now, no href parsing.
        const membersObject = membersData.reduce((acc, member) => {
            const characterId = (member.characterId !== undefined && member.characterId !== null)
                ? parseInt(member.characterId, 10)
                : null;
            if (!characterId || Number.isNaN(characterId)) return acc;

            const characterName = String(member.characterName || '').trim() || null;
            // UCP formats rankName with a trailing separator when there is no
            // custom title ("Supervisor Medical Examiner -"); drop the orphan.
            const rank = String(member.rankName || '').replace(/\s*-\s*$/, '').trim() || null;
            const scriptRank = (member.rank !== undefined && member.rank !== null && member.rank !== '')
                ? parseInt(member.rank, 10)
                : null;

            if (!characterName || !rank || scriptRank === null || Number.isNaN(scriptRank)) return acc;

            acc[characterId] = {
                characterName,
                rank,
                scriptRank,
                lastDuty: member.lastDutyAt || null,
                lastOnline: member.lastLoginAt || null,
                activity: (member.abas !== undefined && member.abas !== null) ? String(member.abas) : null,
                discordName: existingData[characterId]?.discordName || null,
                discord: existingData[characterId]?.discord || null
            };

            return acc;
        }, {});

        const count = Object.keys(membersObject).length;
        if (count === 0) {
            throw new Error("No valid members found after transformation.");
        }

        // 6. Check if data actually changed before writing
        // Strip volatile fields (lastDuty, lastOnline, activity) that change on every
        // UCP API call and would cause false "data changed" detections.
        const stableFields = (obj) => Object.fromEntries(
            Object.entries(obj).map(([id, member]) => [
                id,
                { characterName: member.characterName, rank: member.rank, scriptRank: member.scriptRank }
            ])
        );
        const dataChanged = JSON.stringify(stableFields(existingData)) !== JSON.stringify(stableFields(membersObject));

        if (dataChanged) {
            // Log exactly what changed for debugging
            const oldKeys = new Set(Object.keys(existingData));
            const newKeys = new Set(Object.keys(membersObject));
            const added = [...newKeys].filter(k => !oldKeys.has(k));
            const removed = [...oldKeys].filter(k => !newKeys.has(k));
            const common = [...oldKeys].filter(k => newKeys.has(k));
            const changed = common.filter(id => {
                const a = stableFields(existingData)[id];
                const b = stableFields(membersObject)[id];
                return JSON.stringify(a) !== JSON.stringify(b);
            });
            if (added.length > 0) console.log(`[Faction Sync] Members added: ${added.map(id => membersObject[id]?.characterName).join(', ')}`);
            if (removed.length > 0) console.log(`[Faction Sync] Members removed: ${removed.map(id => existingData[id]?.characterName).join(', ')}`);
            if (changed.length > 0) {
                for (const id of changed.slice(0, 5)) {
                    const old = stableFields(existingData)[id];
                    const cur = stableFields(membersObject)[id];
                    console.log(`[Faction Sync] Member changed: #${id} "${old.characterName}" rank:${old.rank}(${old.scriptRank}) -> "${cur.characterName}" rank:${cur.rank}(${cur.scriptRank})`);
                }
                if (changed.length > 5) console.log(`[Faction Sync] ...and ${changed.length - 5} more members changed`);
            }
            if (added.length === 0 && removed.length === 0 && changed.length === 0) {
                console.warn(`[Faction Sync] Data changed detected but no stable-field diff found — volatile fields may still differ`);
            }

            await db.ref(RTDB_PATH).set(membersObject);

            // Update Metadata
            await db.ref('factions/364/metadata').update({
                lastUpdated: new Date().toISOString(),
                // P1 (h) cost plan: lastChecked belongs here too — the 1h
                // throttle gates on it, and the old code only set it on the
                // no-change branch, so back-to-back syncs ran unthrottled.
                lastChecked: new Date().toISOString(),
                uploadedBy: `Cloud Function (${triggerSource})`,
                // Header count on the UCP faction page (includes former /
                // unranked records) vs the current roster below. A large drift
                // is the early warning that the roster query changed.
                factionMemberCount: payload?.memberCount ?? null,
                rosterFetchedAt: payload?.fetchedAt ?? null,
                statistics: {
                    totalRecords: membersData.length,
                    validRecords: count
                }
            });

            // Invalidate Client Cache — only when data actually changed
            await db.ref('appMetadata/factionsDataVersion').set(Date.now());

            console.log(`[Faction Sync] Data changed. Synced ${count} members, cache version bumped.`);
            // Bot-native (2026-12-12): legacy direct-Discord sendWebhook had
            // no URL configured and only logged FATAL — route via the bot.
            notifyBot('admin', {
                embeds: [{
                    title: 'Data Version Bumped',
                    description: `**Path:** \`appMetadata/factionsDataVersion\`\n**Source:** Faction Sync (${triggerSource})\n**Members:** ${count}\n**Action:** UCP member data changed`,
                    color: 0x6366f1,
                    footer: { text: 'Version Bump Tracker' },
                    timestamp: new Date().toISOString(),
                }]
            }).catch(() => {});
        } else {
            console.log(`[Faction Sync] No changes detected (${count} members). Skipping write and cache bump.`);
            // Still update the metadata timestamp so admins can see the last check time,
            // plus the UCP header count / fetch time so drift is visible even on quiet runs.
            await db.ref('factions/364/metadata').update({
                lastChecked: new Date().toISOString(),
                factionMemberCount: payload?.memberCount ?? null,
                rosterFetchedAt: payload?.fetchedAt ?? null
            });
        }

        // 7. Notify via Webhook (Optional/Throttled)
        if (triggerSource === 'manual') {
            await notifyBot('admin', {
                embeds: [{
                    title: "Faction Member Sync Successful",
                    description: `Synced **${count}** members from UCP.`,
                    color: 0x28a745,
                    footer: { text: "PHMC Tools - Automated Sync" }
                }]
            });
        }

        return { success: true, count };

    } catch (error) {
        console.error(`[Faction Sync] Error: ${error.message}`);
        
        await notifyBot('admin', {
            embeds: [{
                title: "Faction Member Sync FAILED",
                description: `Error: ${error.message}`,
                color: 0xd9534f,
                footer: { text: "PHMC Tools - Automated Sync" }
            }]
        });

        return { success: false, error: error.message };
    }
};
