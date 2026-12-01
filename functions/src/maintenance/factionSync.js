import { db } from '../utils/firebase.js';
import { sendWebhook } from '../utils/helpers.js';

// UCP overhauled its app (2026-11-30): the old DataTables populate endpoint
// 404s, and the faction page is now an Inertia SPA whose roster ships inside
// the page's data-page JSON. members_per_page=1000 returns the whole roster in
// a single response (62 members on 2026-12-01), so no pagination loop is needed.
const UCP_ORIGIN = 'https://ucp.gta.world';
const FACTION_ROSTER_PATH = '/factions/364?members_direction=desc&members_page=1&members_per_page=1000&members_sort=rank&tab=members';

const RTDB_PATH = '/factions/364/members';
const AUTH_STATE_PATH = '/factions/364/ucp_auth_state';

/** Pull the Inertia page object out of a rendered UCP page. */
function extractInertiaPage(html) {
    const match = html.match(/<script[^>]*\bdata-page\b[^>]*>([\s\S]*?)<\/script>/i);
    if (!match) return null;
    try {
        return JSON.parse(match[1]);
    } catch {
        return null;
    }
}

/**
 * Syncs faction data from GTA World UCP to Firebase RTDB.
 */
export const syncFactionMembers = async (triggerSource = 'scheduled') => {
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

        // 1. Get Auth State from DB
        const authSnapshot = await db.ref(AUTH_STATE_PATH).once('value');
        if (!authSnapshot.exists()) {
            throw new Error("UCP Auth State not found in database. Please upload it via the Admin panel.");
        }
        const authData = authSnapshot.val();

        // 2. Prepare Cookies (only GTA World cookies belong in this header)
        if (!authData.cookies || !Array.isArray(authData.cookies)) {
            throw new Error("Invalid Auth State format in database.");
        }
        const cookieHeader = authData.cookies
            .filter(c => c && c.name && String(c.domain || '').includes('gta.world'))
            .map(c => `${c.name}=${c.value}`)
            .join('; ');

        // 3. Fetch the roster page — Inertia SPA, roster lives in data-page JSON
        const response = await fetch(UCP_ORIGIN + FACTION_ROSTER_PATH, {
            headers: {
                'Cookie': cookieHeader,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-GB,en;q=0.9'
            },
            redirect: 'follow'
        });

        if (response.status === 401 || response.status === 403) {
            throw new Error("UCP Session Expired. Please refresh and upload a new auth state.");
        }
        if (!response.ok) {
            throw new Error(`UCP Fetch Failed: ${response.status} ${response.statusText}`);
        }
        // A signed-out session lands on the login page as a 200.
        if (/\/login(?:$|[?#])/i.test(response.url || '')) {
            throw new Error("UCP Session Expired. Please refresh and upload a new auth state.");
        }

        const html = await response.text();
        const page = extractInertiaPage(html);
        if (!page || page.component === 'auth/login') {
            throw new Error("UCP Session Expired. Please refresh and upload a new auth state.");
        }

        const membersData = page?.props?.roster;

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
                statistics: {
                    totalRecords: membersData.length,
                    validRecords: count
                }
            });

            // Invalidate Client Cache — only when data actually changed
            await db.ref('appMetadata/factionsDataVersion').set(Date.now());

            console.log(`[Faction Sync] Data changed. Synced ${count} members, cache version bumped.`);
            sendWebhook({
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
            // Still update the metadata timestamp so admins can see the last check time
            await db.ref('factions/364/metadata').update({
                lastChecked: new Date().toISOString(),
            });
        }

        // 7. Notify via Webhook (Optional/Throttled)
        if (triggerSource === 'manual') {
            await sendWebhook({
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
        
        await sendWebhook({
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
