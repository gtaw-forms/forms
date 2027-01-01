#!/usr/bin/env node
/**
 * discord-member-watch.mjs - PHMC Discord server member-list watcher.
 *
 * Polls the guild member list over REST (no gateway/privileged intents needed),
 * keeps a baseline snapshot at discord-bot/data/member-watch/member_list.json,
 * and prints ONLY new joins and role changes (added/removed roles per member).
 *
 * Normally run every minute by tools/discord-member-watch-daemon.mjs, which
 * feeds the printed change summary directly into the OpenChamber session:
 *   - baseline saved silently on the first run
 *   - no changes      -> prints nothing, exit 0
 *   - changes found   -> prints the change summary, exit 0
 *   - fetch/API error -> logs to <state dir>/watch-errors.log, exit 1
 *
 * Usage:
 *   node tools/discord-member-watch.mjs                 # poll + report changes
 *   node tools/discord-member-watch.mjs --init          # reseed baseline now
 *   node tools/discord-member-watch.mjs --state <file>  # alternate state file
 *
 * The bot token is read from discord-bot/.env and never printed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const ENV_PATH = resolve(REPO_ROOT, 'discord-bot', '.env');
const DEFAULT_STATE = resolve(REPO_ROOT, 'discord-bot', 'data', 'member-watch', 'member_list.json');
const DEFAULT_GUILD_ID = '860254678653992992';
const ROLE_REFRESH_MS = 60 * 60 * 1000;

const args = process.argv.slice(2);
const FORCE_INIT = args.includes('--init');
const stateIdx = args.indexOf('--state');
const STATE_PATH = stateIdx >= 0 && args[stateIdx + 1] ? resolve(args[stateIdx + 1]) : DEFAULT_STATE;

if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node tools/discord-member-watch.mjs [--init] [--state <file>]');
    process.exit(0);
}

function loadEnvValue(key) {
    if (process.env[key]) return process.env[key];
    try {
        if (!existsSync(ENV_PATH)) return '';
        const m = readFileSync(ENV_PATH, 'utf8').match(new RegExp(`^${key}=(.+)$`, 'm'));
        return (m?.[1] || '').trim().replace(/^["']|["']$/g, '');
    } catch {
        return '';
    }
}

const TOKEN = loadEnvValue('DISCORD_BOT_TOKEN');
const GUILD_ID = loadEnvValue('PHMC_GUILD_ID') || DEFAULT_GUILD_ID;

if (!TOKEN) {
    console.error('[member-watch] DISCORD_BOT_TOKEN not found in environment or discord-bot/.env');
    process.exit(1);
}

function logError(message) {
    try {
        mkdirSync(dirname(STATE_PATH), { recursive: true });
        const line = `${new Date().toISOString()} ${message}\n`;
        appendFileSync(resolve(dirname(STATE_PATH), 'watch-errors.log'), line, 'utf8');
    } catch { /* best effort */ }
    console.error(`[member-watch] ${message}`);
}

async function api(path) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await fetch(`https://discord.com/api/v10${path}`, {
                headers: { Authorization: `Bot ${TOKEN}` },
                signal: AbortSignal.timeout(20000),
            });
            if (res.status === 429) {
                const body = await res.json().catch(() => ({}));
                const waitMs = Math.min(10000, Math.max(500, Math.ceil((Number(body.retry_after) || 1) * 1000)));
                await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(`GET ${path.split('?')[0]} -> HTTP ${res.status} ${text.slice(0, 200)}`);
            }
            return await res.json();
        } catch (err) {
            lastErr = err;
            if (err?.name === 'TimeoutError' && attempt < 2) continue;
            if (String(err?.message || '').startsWith('GET ')) throw err;
            if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 1000));
                continue;
            }
            throw err;
        }
    }
    throw lastErr || new Error('request failed');
}

async function fetchRoles() {
    const raw = await api(`/guilds/${GUILD_ID}/roles`);
    const roles = {};
    for (const r of Array.isArray(raw) ? raw : []) {
        if (!r?.id) continue;
        roles[String(r.id)] = { name: String(r.name || r.id), position: Number(r.position) || 0 };
    }
    return roles;
}

function normalizeMember(m) {
    const user = m?.user || {};
    const id = String(user.id || m?.id || '').trim();
    if (!id) return null;
    const username = String(user.username || '').trim();
    const globalName = user.global_name ? String(user.global_name) : null;
    const nick = m?.nick ? String(m.nick) : null;
    const displayName = nick || globalName || username || id;
    const roles = [...new Set((Array.isArray(m?.roles) ? m.roles : []).map(String))].sort();
    return {
        id,
        username,
        globalName,
        nick,
        displayName,
        bot: !!user.bot,
        roles,
        joinedAt: m?.joined_at || null,
    };
}

async function fetchMembers() {
    const members = {};
    let after = '0';
    for (let page = 0; page < 30; page++) {
        const batch = await api(`/guilds/${GUILD_ID}/members?limit=1000&after=${encodeURIComponent(after)}`);
        if (!Array.isArray(batch) || batch.length === 0) break;
        for (const raw of batch) {
            const norm = normalizeMember(raw);
            if (norm) members[norm.id] = norm;
        }
        if (batch.length < 1000) break;
        const last = normalizeMember(batch[batch.length - 1]);
        if (!last || last.id === after) break;
        after = last.id;
    }
    return members;
}

function loadState() {
    try {
        if (!existsSync(STATE_PATH)) return null;
        const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !parsed.members) return null;
        return parsed;
    } catch {
        return null;
    }
}

function saveState(state) {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, STATE_PATH);
}

function roleName(roles, id) {
    return roles?.[id]?.name || `role:${id}`;
}

function fmtJoined(iso) {
    if (!iso) return 'unknown join date';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function fmtMember(m) {
    const handle = m.username && m.username !== m.displayName ? ` (@${m.username})` : m.username ? ` (@${m.username})` : '';
    return `${m.displayName}${handle}, id ${m.id}`;
}

function buildChangeMessage(additions, roleChanges, roles) {
    const lines = [`PHMC member watch - ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`];

    if (additions.length) {
        lines.push('', `New members (${additions.length}):`);
        for (const m of additions) {
            const botTag = m.bot ? ' [BOT]' : '';
            lines.push(`- ${fmtMember(m)}${botTag} - joined ${fmtJoined(m.joinedAt)}`);
        }
    }

    if (roleChanges.length) {
        lines.push('', `Role changes (${roleChanges.length}):`);
        for (const rc of roleChanges) {
            const parts = [];
            if (rc.added.length) parts.push(`+${rc.added.map((id) => roleName(roles, id)).join(', +')}`);
            if (rc.removed.length) parts.push(`-${rc.removed.map((id) => roleName(roles, id)).join(', -')}`);
            lines.push(`- ${fmtMember(rc.member)}: ${parts.join(' / ')}`);
        }
    }

    return lines.join('\n');
}

async function main() {
    const previous = loadState();
    const now = Date.now();

    let roles = previous?.roles || {};
    const rolesFresh = previous?.rolesFetchedAt && now - new Date(previous.rolesFetchedAt).getTime() < ROLE_REFRESH_MS;
    let rolesUpdated = false;

    const currentMembers = await fetchMembers();

    // Refresh roles on baseline/init, when stale, or when a member carries an unknown role id.
    const unknownRole = Object.values(currentMembers).some((m) => m.roles.some((id) => !roles[id]));
    if (!previous || FORCE_INIT || !rolesFresh || unknownRole) {
        roles = await fetchRoles();
        rolesUpdated = true;
    }

    const baseline = {
        guildId: GUILD_ID,
        initializedAt: FORCE_INIT || !previous ? new Date().toISOString() : previous.initializedAt,
        updatedAt: new Date().toISOString(),
        rolesFetchedAt: rolesUpdated ? new Date().toISOString() : previous?.rolesFetchedAt || new Date().toISOString(),
        roles,
        members: currentMembers,
    };

    if (!previous || FORCE_INIT) {
        saveState(baseline);
        if (FORCE_INIT) {
            console.log(`[OK] Baseline saved: ${Object.keys(currentMembers).length} members, ${Object.keys(roles).length} roles -> ${STATE_PATH}`);
        }
        return;
    }

    const prevMembers = previous.members || {};
    const additions = [];
    const roleChanges = [];
    let snapshotChanged = rolesUpdated;

    for (const m of Object.values(currentMembers)) {
        const prev = prevMembers[m.id];
        if (!prev) {
            additions.push(m);
            snapshotChanged = true;
            continue;
        }
        const prevRoles = new Set(prev.roles || []);
        const curRoles = new Set(m.roles || []);
        const added = [...curRoles].filter((id) => !prevRoles.has(id)).sort((a, b) => roleName(roles, a).localeCompare(roleName(roles, b)));
        const removed = [...prevRoles].filter((id) => !curRoles.has(id)).sort((a, b) => roleName(roles, a).localeCompare(roleName(roles, b)));
        if (added.length || removed.length) {
            roleChanges.push({ member: m, added, removed });
        }
        if (
            added.length || removed.length ||
            prev.displayName !== m.displayName || prev.username !== m.username ||
            prev.nick !== m.nick || prev.globalName !== m.globalName ||
            prev.bot !== m.bot || prev.joinedAt !== m.joinedAt
        ) {
            snapshotChanged = true;
        }
    }

    // Members no longer in the guild are dropped from the snapshot but not reported.
    if (Object.keys(currentMembers).length !== Object.keys(prevMembers).length) snapshotChanged = true;

    additions.sort((a, b) => String(a.joinedAt || '').localeCompare(String(b.joinedAt || '')) || a.displayName.localeCompare(b.displayName));
    roleChanges.sort((a, b) => a.member.displayName.localeCompare(b.member.displayName));

    if (snapshotChanged || additions.length || roleChanges.length) {
        saveState(baseline);
    }

    if (!additions.length && !roleChanges.length) return;

    const message = buildChangeMessage(additions, roleChanges, roles);

    try {
        mkdirSync(dirname(STATE_PATH), { recursive: true });
        appendFileSync(resolve(dirname(STATE_PATH), 'changes.log'), `${message}\n\n`, 'utf8');
    } catch { /* history log is best effort */ }

    console.log(message);
}

main().catch((err) => {
    logError(err?.stack || err?.message || String(err));
    process.exit(1);
});
