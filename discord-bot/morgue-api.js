import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync,
readdirSync, rmSync, statSync, appendFileSync, createWriteStream } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID, createHash } from 'crypto';
import { getFactionRoster } from './services/ucpRoster.js';
import { uploadImageToImgLink } from './services/imageUpload.js';
import { initializeApp as initAdminApp, getApps as getAdminApps, cert as adminCert } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ──────────────────────────────────────────
// Load .env manually (same as index.js)
// ──────────────────────────────────────────
function loadEnv() {
    const envPath = resolve(__dirname, '.env');
    if (!existsSync(envPath)) {
        console.warn('[MORGUE-API] No .env file found at', envPath);
        return;
    }

    const content = readFileSync(envPath, 'utf-8');
    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const sepIndex = trimmed.indexOf('=');
        if (sepIndex === -1) continue;
        const key = trimmed.slice(0, sepIndex).trim();
        const value = trimmed.slice(sepIndex + 1).trim();
        if (!process.env[key]) {
            process.env[key] = value;
        }
    }
}

loadEnv();

// ── Per-session file logger (logs/api-<timestamp>.log) ──
const { initLogger } = await import('./services/logger.js');
initLogger('api');

// ──────────────────────────────────────────
// Validate required env vars
// ──────────────────────────────────────────
if (!process.env.MORGUE_API_KEYS && !process.env.MORGUE_WRITE_API_KEYS && !process.env.LEO_REPORTS_API_KEYS) {
    console.error('[MORGUE-API] No API keys configured.');
    console.error('[MORGUE-API] Set MORGUE_API_KEYS (read-only), MORGUE_WRITE_API_KEYS (write-allowed),');
    console.error('[MORGUE-API] and/or LEO_REPORTS_API_KEYS (LEO report routes only) in .env');
    console.error('[MORGUE-API] Example: MORGUE_API_KEYS=pmc_morgue_abc123');
    process.exit(1);
}

import { API_KEY_LABEL_RE } from './services/apiKeyUtil.js';
import { isExcludedAuthor } from './services/statsExclusions.js';
import { getClientIp, isLoopbackIp, parseTrustedProxies, detectForwardedSpoof } from './services/clientIp.js';
import { BLOCKED_MESSAGE, parseBlockedLabels, isBlockedLabel } from './services/apiConsumerBlock.js';
import { getDrdbSentSet, isDrdbSent } from './services/drdbAudit.js';

// ── Labeled API keys ──
// MORGUE_API_KEYS="forms-functions:pmc_morgue_xxx,facebrowser:pmc_morgue_yyy"
// Bare keys without a label keep working. Logs/activity show the label
// (e.g. [key_forms-functions]) so abuse can be attributed per consumer;
// unlabeled keys log as key_<sha256 fingerprint> (never raw key material).
const KEY_LABELS = new Map();
function parseLabeledKeys(raw) {
    const keys = [];
    // .env values are often quoted (`KEY="label:value,label2:value2"`); the
    // manual loader keeps the quotes, so strip them per entry before parsing.
    const cleanEntry = (s) => String(s || '').trim().replace(/^["']|["']$/g, '').trim();
    for (const entry of String(raw || '').split(',').map(cleanEntry).filter(Boolean)) {
        const ci = entry.indexOf(':');
        if (ci > 0) {
            const maybeLabel = entry.slice(0, ci).trim();
            const maybeKey = entry.slice(ci + 1).trim();
            if (API_KEY_LABEL_RE.test(maybeLabel) && maybeKey) {
                keys.push(maybeKey);
                if (!KEY_LABELS.has(maybeKey)) KEY_LABELS.set(maybeKey, maybeLabel);
                continue;
            }
        }
        keys.push(entry);
    }
    return keys;
}
function keyFingerprint(key) {
    try { return createHash('sha256').update(String(key)).digest('hex').slice(0, 12); }
    catch { return 'unknown'; }
}
// Display name for logs/activity/rate-limit — never the raw key.
function displayKeyName(key, admin = false) {
    if (!key) return 'no-key';
    const label = KEY_LABELS.get(key);
    const base = label ? `key_${label}` : `key_${keyFingerprint(key)}`;
    return admin ? base.replace(/^key_/, 'admin_') : base;
}
const API_KEYS = parseLabeledKeys(process.env.MORGUE_API_KEYS);
const WRITE_KEYS = parseLabeledKeys(process.env.MORGUE_WRITE_API_KEYS || '');
// Morgue-only developer keys: accepted by the /api/morgue* GET routes only.
const MORGUE_REPORT_KEYS = parseLabeledKeys(process.env.MORGUE_REPORTS_API_KEYS || '');
// LEO-only developer keys. Accepted by /api/reports/leo* ONLY — they are not in
// API_KEYS, so every other route rejects them with 401. Main read/write keys
// remain accepted on the LEO routes (the Cloud Functions proxy uses the main key).
//
// Optional department scope as a third segment:
//   LEO_REPORTS_API_KEYS="lspd-drdb-leo:lspd:pmc_leo_xxx,generic:pmc_leo_yyy"
// A scoped key is forced to that department (the list ignores ?agency, and
// open/view of another department's report returns 404).
const AGENCY_SCOPES = new Set(['lspd', 'lssd', 'sadcr', 'dao', 'lsfd', 'saaa']);
const LEO_KEY_AGENCY = new Map();
function parseLeoKeys(raw) {
    const keys = [];
    const cleanEntry = (s) => String(s || '').trim().replace(/^["']|["']$/g, '').trim();
    for (const entry of String(raw || '').split(',').map(cleanEntry).filter(Boolean)) {
        const parts = entry.split(':');
        if (parts.length >= 3 && API_KEY_LABEL_RE.test(parts[0].trim())) {
            const label = parts[0].trim();
            const agency = parts[1].trim().toLowerCase();
            const key = parts.slice(2).join(':').trim();
            if (key && AGENCY_SCOPES.has(agency)) {
                keys.push(key);
                if (!KEY_LABELS.has(key)) KEY_LABELS.set(key, label);
                LEO_KEY_AGENCY.set(key, agency);
                continue;
            }
        }
        const ci = entry.indexOf(':');
        if (ci > 0) {
            const label = entry.slice(0, ci).trim();
            const key = entry.slice(ci + 1).trim();
            if (API_KEY_LABEL_RE.test(label) && key) {
                keys.push(key);
                if (!KEY_LABELS.has(key)) KEY_LABELS.set(key, label);
                continue;
            }
        }
        keys.push(entry);
    }
    return keys;
}
const LEO_KEYS = parseLeoKeys(process.env.LEO_REPORTS_API_KEYS || '');
// ── Blocked consumers (revoked with an explicit reason, not a silent 401) ──
// LSSD staff request, Nov 2026: their key keeps validating but every request
// is rejected with 403 + the contact message. Label-based (never key
// material); env-overridable without a code change, default covers lssd-pengu.
const BLOCKED_LABELS = parseBlockedLabels(process.env.MORGUE_BLOCKED_KEY_LABELS || 'lssd-pengu');
// Shared gate for the three key validators below. Runs AFTER the validity
// check so only the real blocked key sees the message — forged keys still
// get the generic 401 and the block list never leaks to probers.
// Returns true when it already answered (caller must stop).
function rejectBlockedConsumer(req, res) {
    const label = KEY_LABELS.get(req.headers['x-api-key']) || '';
    if (!isBlockedLabel(label, BLOCKED_LABELS)) return false;
    console.log(`[MORGUE-API] [WARN] BLOCKED req=${req.requestId} ${req.method} ${req.originalUrl} consumer=key_${label} — access revoked, restore via coroner leadership`);
    res.status(403).json({ error: 'Forbidden', message: BLOCKED_MESSAGE });
    return true;
}
const PORT = parseInt(process.env.MORGUE_API_PORT || '3001', 10);
if (MORGUE_REPORT_KEYS.length > 0) {
    console.log(`[MORGUE-API] ${MORGUE_REPORT_KEYS.length} morgue report key(s) loaded (morgue routes only)`);
}
if (LEO_KEYS.length > 0) {
    const scoped = [...LEO_KEY_AGENCY.entries()].map(([key, agency]) => `${KEY_LABELS.get(key) || 'key'}=${agency}`);
    console.log(`[MORGUE-API] ${LEO_KEYS.length} LEO report key(s) loaded (LEO routes only)${scoped.length ? ` — scoped: ${scoped.join(', ')}` : ''}`);
}

// ──────────────────────────────────────────
// Discord bot transport (webhook migration)
// ──────────────────────────────────────────
// Channel IDs are NOT secrets — safe to commit. Auth is the bot token
// (server-side only). /api/notify ONLY delivers to these keys; anything
// else is rejected (allowlist, not blocklist).
const NOTIFY_CHANNELS = {
    admin:   process.env.NOTIFY_CHANNEL_ADMIN   || '1455291752327024721', // staging #admin-action-logs
    auth:    process.env.NOTIFY_CHANNEL_AUTH    || '1455291780135125229', // staging #oauth-login-logs
    forms:   process.env.NOTIFY_CHANNEL_FORMS   || '1455291961861869723', // staging #report-saving-logs
    error:   process.env.NOTIFY_CHANNEL_ERROR   || '1455291999963058247', // staging #global-error-handler-logs
    dev:     process.env.NOTIFY_CHANNEL_DEV     || '1521662195820265635', // staging #discord-bot-spam
    coroner: process.env.NOTIFY_CHANNEL_CORONER || '1384993245968207922', // staging #coroner-webhook-main
    phmc:    process.env.NOTIFY_CHANNEL_PHMC    || '1384993223608369342', // staging #phmc-webhook-main
    autopsies: process.env.AUTOPSIES_CHANNEL_ID || '1367217501137797252', // PHMC #autopsies
    apilogs: process.env.NOTIFY_CHANNEL_APILOGS || '1455291911740067921', // staging #debug-logs-crash-sentry (this API's own logs)
    // LEO panel access audit. NOTIFY_CHANNEL_LEO can point at a dedicated
    // channel; otherwise fall back to the admin action log. Channel IDs are
    // not secrets — the bot token is the auth.
    leo:     process.env.NOTIFY_CHANNEL_LEO     || process.env.NOTIFY_CHANNEL_ADMIN || '1455291752327024721',
    // Saved-form/report view embeds. Dedicated channel override; otherwise the
    // admin action log channel (1455291752327024721).
    formviews: process.env.NOTIFY_CHANNEL_FORM_VIEWS || '1455291752327024721',
};

import { Client, GatewayIntentBits } from 'discord.js';
let discordClient = null;
let discordReady = false;

async function initDiscord() {
    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token) {
        console.warn('[MORGUE-API] No DISCORD_BOT_TOKEN — /api/notify disabled (fail-closed)');
        return;
    }
    try {
        discordClient = new Client({ intents: [GatewayIntentBits.Guilds] });
        discordClient.once('clientReady', () => {
            discordReady = true;
            console.log(`[MORGUE-API] Discord client ready as ${discordClient.user.tag} — notify transport live`);
        });
        await discordClient.login(token);
    } catch (err) {
        console.warn(`[MORGUE-API] Discord login failed — /api/notify disabled: ${err.message}`);
        discordClient = null;
    }
}
initDiscord().catch(() => {});

/**
 * Post a content/embeds payload — or a Components-V2 payload — to a channel
 * via the bot client.
 * V2 passthrough (telemetry rollups, dashboards): { components, flags } are
 * forwarded verbatim after light shape validation. No pings are ever added
 * here (callers set allowed_mentions explicitly; default parses nothing).
 * Fail-closed: never throws, returns { ok:false } when offline/unsendable.
 */
const V2_FLAG = 32768; // MessageFlags.IsComponentsV2
async function sendToChannel(channelId, { content, embeds, components, flags } = {}) {
    if (!discordClient || !discordReady) return { ok: false, reason: 'discord-offline' };
    try {
        const channel = await discordClient.channels.fetch(channelId);
        if (!channel || typeof channel.send !== 'function') return { ok: false, reason: 'not-sendable' };
        const payload = {
            content: typeof content === 'string' && content ? content.slice(0, 2000) : undefined,
            embeds: Array.isArray(embeds) ? embeds.slice(0, 10) : undefined,
            // Preserved: legacy content/embeds callers may mention users.
            allowed_mentions: { parse: ['users'] },
        };
        if (Array.isArray(components) && components.length > 0 && Number(flags) === V2_FLAG) {
            payload.content = undefined;
            payload.embeds = undefined;
            payload.components = components.slice(0, 10);
            payload.flags = V2_FLAG;
            // V2 status posts never ping.
            payload.allowed_mentions = { parse: [] };
        }
        const msg = await channel.send(payload);
        return { ok: true, messageId: msg.id };
    } catch (err) {
        return { ok: false, reason: err.message };
    }
}

// ── IP ban config ──
// Bans are PERMANENT and persisted to disk (data/ban-state.json), so they
// survive restarts. An IP is banned after BAN_THRESHOLD suspicious requests.
const BAN_THRESHOLD = parseInt(process.env.MORGUE_BAN_THRESHOLD || '2', 10);       // suspicious requests before a permanent ban
const BAN_STATE_PATH = resolve(__dirname, 'data', 'ban-state.json');

console.log(`[MORGUE-API] Loaded ${API_KEYS.length} API key(s) (read-only) and ${WRITE_KEYS.length} write key(s)`);
console.log(`[MORGUE-API] Key labels: read=[${API_KEYS.map(k => KEY_LABELS.get(k) || 'unlabeled').join(', ') || '(none)'}] write=[${WRITE_KEYS.map(k => KEY_LABELS.get(k) || 'unlabeled').join(', ') || '(none)'}]`);
console.log(`[MORGUE-API] Configured port: ${PORT}`);
console.log(`[MORGUE-API] IP ban: ${BAN_THRESHOLD} suspicious request(s) → permanent ban (persisted to ${BAN_STATE_PATH})`);
console.log(`[MORGUE-API] Notify transport: ${Object.keys(NOTIFY_CHANNELS).length} mapped channels (bot-native, no webhooks)`);

// ──────────────────────────────────────────
// Initialize Firebase
// ──────────────────────────────────────────
import firebase from './services/firebase.js';
firebase.init();

// ──────────────────────────────────────────
// Local file storage (mirrors Firebase RTDB structure)
// ──────────────────────────────────────────
const MORGUE_DATA_PATH = resolve(__dirname, 'morgue-data.json');
const MORGUE_META_PATH = resolve(__dirname, 'morgue-meta.json');

/**
 * Load all records from the local data file.
 * Structure: { "caseId": { ...record }, "caseId2": { ...record } }
 * Mirrors Firebase RTDB: morgue-records/{caseId}
 */
function loadLocalData() {
    if (!existsSync(MORGUE_DATA_PATH)) return {};
    try {
        return JSON.parse(readFileSync(MORGUE_DATA_PATH, 'utf-8'));
    } catch (err) {
        console.warn('[MORGUE-API] Failed to parse local morgue data:', err.message);
        return {};
    }
}

/**
 * Upsert a single record into the local data file.
 * Returns the saved record with updated lastUpdated and firebaseKey.
 */
function saveLocalRecord(caseId, record) {
    const data = loadLocalData();
    data[caseId] = {
        ...record,
        caseId,
        firebaseKey: caseId,
        lastUpdated: Date.now(),
        source: record.source || 'API',
    };
    writeFileSync(MORGUE_DATA_PATH, JSON.stringify(data, null, 2), 'utf-8');
    return data[caseId];
}

/**
 * Delete a record from the local data file by caseId.
 */
function deleteLocalRecord(caseId) {
    const data = loadLocalData();
    const deleted = data[caseId] || null;
    if (data[caseId]) {
        delete data[caseId];
        writeFileSync(MORGUE_DATA_PATH, JSON.stringify(data, null, 2), 'utf-8');
    }
    return deleted;
}

/**
 * Read the local version meta file.
 */
function getLocalVersion() {
    if (!existsSync(MORGUE_META_PATH)) return null;
    try {
        return JSON.parse(readFileSync(MORGUE_META_PATH, 'utf-8')).version || null;
    } catch { return null; }
}

/**
 * Write the local version meta file.
 */
function setLocalVersion(version) {
    writeFileSync(MORGUE_META_PATH, JSON.stringify({ version }), 'utf-8');
}

// ──────────────────────────────────────────
// Express setup
// ──────────────────────────────────────────
import express from 'express';
const app = express();

// ── Body parser for write endpoints ──
// Bulk upload routes accept large payloads (343 morgue records exceed the
// default 1mb cap — that 413s before any handler runs). Everything else keeps
// the tight 1mb cap so the general DoS posture is unchanged.
const jsonDefault = express.json({ limit: '1mb' });
const jsonBulk = express.json({ limit: '25mb' });
const BULK_PATHS = new Set(['/api/morgue/bulk', '/api/reports/bulk', '/api/image/upload']);
app.use((req, res, next) => {
    if (req.method === 'POST' && BULK_PATHS.has(req.path)) return jsonBulk(req, res, next);
    return jsonDefault(req, res, next);
});

// ── Input sanitization middleware ──
function sanitizeInputs(req, _res, next) {
    if (req.query) {
        for (const [k, v] of Object.entries(req.query)) {
            // eslint-disable-next-line no-control-regex -- strips control chars from untrusted query input (ban-evasion + log-injection defense)
            if (typeof v === 'string') req.query[k] = v.replace(/[\x00-\x1f\x7f]/g, '');
        }
    }
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
        for (const [k, v] of Object.entries(req.body)) {
            // eslint-disable-next-line no-control-regex -- strips control chars from untrusted body input (ban-evasion + log-injection defense)
            if (typeof v === 'string') req.body[k] = v.replace(/[\x00-\x1f\x7f]/g, '').trim();
        }
    }
    next();
}
app.use(sanitizeInputs);

// ── Rate limiting (simple in-memory) ──
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW = 60_000;     // 1 minute
const RATE_LIMIT_MAX = 60;            // 60 requests per minute per key

function rateLimiter(req, res, next) {
    const key = req.apiKeyName || 'unknown';
    const now = Date.now();

    if (!rateLimitMap.has(key)) {
        rateLimitMap.set(key, { count: 1, windowStart: now });
        return next();
    }

    const entry = rateLimitMap.get(key);
    if (now - entry.windowStart > RATE_LIMIT_WINDOW) {
        entry.count = 1;
        entry.windowStart = now;
        return next();
    }

    entry.count++;
    if (entry.count > RATE_LIMIT_MAX) {
        return res.status(429).json({
            error: 'Too many requests',
            message: `Rate limit of ${RATE_LIMIT_MAX} requests per minute exceeded.`,
        });
    }

    next();
}

// Clean up stale rate-limit entries every 5 minutes
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitMap) {
        if (now - entry.windowStart > RATE_LIMIT_WINDOW * 2) {
            rateLimitMap.delete(key);
        }
    }
}, 300_000);

// ── IP ban tracking (per suspicious request count) ──
// An IP is PERMANENTLY banned after BAN_THRESHOLD suspicious requests. Bans and
// strike counts are persisted to disk (data/ban-state.json) so they survive
// restarts — a banned scanner doesn't get a fresh slate on reboot.
const ipBanMap = new Map();

function isIpBanned(ip) {
    const entry = ipBanMap.get(ip);
    return !!(entry && entry.banned);
}

/** Load persisted ban state (bans + strike counts) on startup. */
function loadBanState() {
    try {
        if (!existsSync(BAN_STATE_PATH)) return;
        const data = JSON.parse(readFileSync(BAN_STATE_PATH, 'utf-8'));
        for (const [ip, entry] of Object.entries(data)) {
            if (!entry || typeof entry !== 'object') continue;
            ipBanMap.set(ip, {
                count: entry.count || 0,
                banned: !!entry.banned,
                reason: entry.reason || '',
                bannedAt: entry.bannedAt || 0,
                lastSeen: entry.lastSeen || Date.now(),
            });
        }
        console.log(`[MORGUE-API] Loaded ${ipBanMap.size} persisted IP ban-state entr${ipBanMap.size === 1 ? 'y' : 'ies'}`);
    } catch (e) {
        console.warn(`[MORGUE-API] Could not load ban state: ${e.message}`);
    }
}

let _persistTimer = null;
/** Debounced atomic write of the ban map to disk. */
function persistBanState() {
    if (_persistTimer) clearTimeout(_persistTimer);
    _persistTimer = setTimeout(() => {
        try {
            const out = {};
            for (const [ip, entry] of ipBanMap) {
                out[ip] = {
                    count: entry.count,
                    banned: !!entry.banned,
                    reason: entry.reason || '',
                    bannedAt: entry.bannedAt || 0,
                    lastSeen: entry.lastSeen,
                };
            }
            const tmp = BAN_STATE_PATH + '.tmp';
            writeFileSync(tmp, JSON.stringify(out, null, 2));
            renameSync(tmp, BAN_STATE_PATH);
        } catch (e) {
            console.warn(`[MORGUE-API] Could not persist ban state: ${e.message}`);
        }
    }, 500);
}

/**
 * High-confidence scanner/CVE probes (label starts with CVE- or SCAN-) are
 * banned on FIRST hit — e.g. phpunit eval, .env, wp-admin, git config scans.
 * Ambiguous attack attempts (RCE/SQLi/path-traversal/SSTI) use the strike rule.
 */
function isObviousScanner(label) {
    return /^(CVE|SCAN)-/i.test(label || '');
}

/**
 * Trust-list guard so OUR OWN tooling can never ban itself: loopback addresses
 * are always trusted, plus any IP listed in MORGUE_API_TRUSTED_IPS (comma-
 * separated). Trusted IPs skip strike/ban registration entirely.
 */
const TRUSTED_IPS_ENV = (process.env.MORGUE_API_TRUSTED_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
// Reverse proxies whose forwarded headers we honour. Loopback (nginx on this
// host) is always trusted; add anything else via MORGUE_API_TRUSTED_PROXIES.
// See services/clientIp.js — the leftmost X-Forwarded-For hop is never trusted
// (that is how the 2026-10-24 Stripe scan impersonated 127.0.0.1).
const TRUSTED_PROXY_IPS = parseTrustedProxies(process.env.MORGUE_API_TRUSTED_PROXIES);
console.log(
    `[MORGUE-API] Trusted proxies: loopback${TRUSTED_PROXY_IPS.size ? ` + ${[...TRUSTED_PROXY_IPS].join(', ')}` : ''}` +
    ' — forwarded headers from any other peer are treated as spoofing and banned'
);
function isTrustedIp(ip) {
    if (!ip) return false;
    if (isLoopbackIp(ip)) return true;
    return TRUSTED_IPS_ENV.includes(ip);
}

/**
 * Record a suspicious request for an IP. Obvious scanner/CVE probes ban
 * immediately; other attempts permanently ban the IP once the threshold is
 * hit. Returns true if this call triggered a ban.
 */
function registerSuspiciousRequest(ip, reason, instant = false) {
    const now = Date.now();
    let entry = ipBanMap.get(ip);
    if (!entry) {
        entry = { count: 0, banned: false, reason: '', bannedAt: 0, lastSeen: now };
        ipBanMap.set(ip, entry);
    }
    entry.lastSeen = now;

    // Already permanently banned — nothing more to do.
    if (entry.banned) return true;

    // Obvious scanner/CVE probe → permanent ban on first hit.
    if (instant) {
        entry.banned = true;
        entry.reason = reason || 'suspicious request(s)';
        entry.bannedAt = now;
        console.warn(
            `[MORGUE-API] [WARN] IP BANNED ${ip} permanently (instant) for ${entry.reason}`
        );
        sendIpBanAlert(ip, entry.reason).catch(() => {});
        persistBanState();
        return true;
    }

    entry.count++;
    if (entry.count >= BAN_THRESHOLD) {
        entry.banned = true;
        entry.reason = reason || 'suspicious request(s)';
        entry.bannedAt = now;
        console.warn(
            `[MORGUE-API] [WARN] IP BANNED ${ip} permanently for ${entry.reason} after ${BAN_THRESHOLD} suspicious request(s)`
        );
        sendIpBanAlert(ip, entry.reason).catch(() => {});
        persistBanState();
        return true;
    }
    // Persist the running strike count too, so strikes survive restarts.
    persistBanState();
    return false;
}

/** Immediate high-priority Discord alert confirming a permanent ban. */
async function sendIpBanAlert(ip, reason) {
    const msg = [
        `**[MORGUE-API] [WARN] IP permanently banned**`,
        `IP \`${ip}\` was banned for \`${reason || 'suspicious request(s)'}\``,
        `**Threshold:** ${BAN_THRESHOLD} suspicious request(s)`,
        `**Duration:** permanent`,
        `**Time:** ${new Date().toISOString()}`,
    ].join('\n');
    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.apilogs, { content: msg.slice(0, 1990) });
        if (!result.ok) console.warn(`[MORGUE-API] IP ban alert send failed: ${result.reason}`);
    } catch (err) {
        console.warn(`[MORGUE-API] IP ban alert webhook failed: ${err.message}`);
    }
}

// ── CORS ──
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'x-api-key, content-type, authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// ── Write method restriction ──
// PUT and DELETE require a key from MORGUE_WRITE_API_KEYS. Regular API keys
// (MORGUE_API_KEYS) are blocked. Write operations are always flagged prominently.
app.use((req, res, next) => {
    if (req.method === 'PUT' || req.method === 'DELETE') {
        const ip = req.clientIp || 'unknown';
        // eslint-disable-next-line no-control-regex -- sanitizes User-Agent before audit logging (log-injection defense)
        const ua = (req.headers['user-agent'] || '').replace(/[\x00-\x1f]/g, '').slice(0, 120);
        const key = req.headers['x-api-key'] || '';

        // Check if this is a write/allowed key
        const isWriteKey = WRITE_KEYS.length > 0 && WRITE_KEYS.includes(key);

        if (isWriteKey) {
            // Admin write key — allow but flag prominently
            req.apiKeyName = displayKeyName(key, true);
            req.isAdminKey = true;
            console.warn(
                `[MORGUE-API] [INFO] WRITE ${req.method} ${req.originalUrl} ` +
                `by admin key from ${ip} ua="${ua}"`
            );

            sendToChannel(NOTIFY_CHANNELS.apilogs, {
                content: [
                    `**[MORGUE-API] Write operation**`,
                    `**Method:** \`${req.method}\``,
                    `**Route:** \`${req.originalUrl}\``,
                    `**By:** \`admin key\``,
                    `**IP:** \`${ip}\``,
                    `**UA:** \`${ua}\``,
                ].join('\n').slice(0, 1990),
            }).catch(() => {});
            return next();
        }

        // Regular key or no key — block
        const keyLabel = displayKeyName(key);
        console.warn(
            `[MORGUE-API] [WARN] Blocked ${req.method} ${req.originalUrl} ` +
            `from ${ip} [${keyLabel}] ua="${ua}"`
        );

        sendToChannel(NOTIFY_CHANNELS.apilogs, {
            content: [
                `**[MORGUE-API] [WARN] Blocked write attempt**`,
                `**Method:** \`${req.method}\``,
                `**Route:** \`${req.originalUrl}\``,
                `**IP:** \`${ip}\``,
                `**Key:** \`${keyLabel}\``,
                `**UA:** \`${ua}\``,
            ].join('\n').slice(0, 1990),
        }).catch(() => {});

        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: 'Write operations (PUT/DELETE) require a write API key.',
        });
    }
    next();
});

// ── Morgue data version (from local meta file, NOT Firebase) ──
let cachedVersion = null;
let versionLastFetched = 0;
const VERSION_CACHE_TTL = 30_000; // 30 seconds

function getMorgueVersion() {
    const now = Date.now();
    if (cachedVersion !== null && now - versionLastFetched < VERSION_CACHE_TTL) {
        return cachedVersion;
    }
    cachedVersion = getLocalVersion();
    versionLastFetched = now;
    return cachedVersion;
}

// Refresh version from meta file every 30 seconds
setInterval(() => {
    cachedVersion = getLocalVersion();
    versionLastFetched = Date.now();
}, VERSION_CACHE_TTL).unref();

// ── Health maintenance cache (P4: avoid 2 RTDB reads per health poll) ──
let cachedMaintenance = null;
let cachedMaintenanceTime = 0;
let cachedDeployPaused = false;
const MAINT_CACHE_TTL = 60_000; // 60 seconds

async function getCachedMaintenance() {
    const now = Date.now();
    if (cachedMaintenance !== null && now - cachedMaintenanceTime < MAINT_CACHE_TTL) {
        return { maintenance: cachedMaintenance, deployQueuePaused: cachedDeployPaused };
    }
    try {
        const botSnap = await firebase.db.ref('appMetadata/botMaintenance').once('value');
        cachedDeployPaused = botSnap.val() === true;
        const maintSnap = await firebase.db.ref('appMetadata/maintenance').once('value');
        const m = maintSnap.val() || {};
        if (m.active) {
            cachedMaintenance = {
                active: true,
                message: m.message || null,
                splashActive: !!(m.splash && m.splash.active),
                splashTitle: (m.splash && m.splash.title) || null,
                splashEta: (m.splash && m.splash.eta) || null,
            };
        } else {
            cachedMaintenance = null;
        }
        cachedMaintenanceTime = now;
    } catch (err) {
        console.warn('[HEALTH] Could not read maintenance state:', err.message);
        // return stale if available, else null
    }
    return { maintenance: cachedMaintenance, deployQueuePaused: cachedDeployPaused };
}

/**
 * Load records from local data file, returned as an array.
 * Each record has the local-caseId key set as firebaseKey for API consistency.
 */
function getLocalRecords() {
    const data = loadLocalData();
    return Object.values(data).map(r => ({
        ...r,
        firebaseKey: r.firebaseKey || r.caseId,
    }));
}

/**
 * Generate tolerant spelling variants of one search token: the token itself,
 * all adjacent-transposition swaps, and all single-character deletions.
 * Catches common typos like "Autospy" -> "Autopsy" without any heavyweight
 * edit-distance machinery. Length floor keeps variants meaningful.
 */
function queryTokenVariants(token) {
    const q = String(token || '').toLowerCase().trim();
    if (!q) return [];
    const set = new Set([q]);
    for (let i = 0; i < q.length - 1; i++) {
        if (q[i] !== q[i + 1]) set.add(q.slice(0, i) + q[i + 1] + q[i] + q.slice(i + 2));
    }
    for (let i = 0; i < q.length; i++) {
        const v = q.slice(0, i) + q.slice(i + 1);
        if (v.length >= 4) set.add(v);
    }
    return [...set];
}

/** True when EVERY query token (or a typo-variant of it) appears in hay. */
function fuzzyTokenMatch(hay, qLower) {
    if (hay.includes(qLower)) return true;
    const tokens = qLower.split(/\s+/).filter(t => t.length >= 3);
    if (tokens.length === 0) return false;
    return tokens.every(tok => {
        for (const v of queryTokenVariants(tok)) {
            if (hay.includes(v)) return true;
        }
        return false;
    });
}

/**
 * Search local records by name, caseId, or location.
 * Matching is case-insensitive substring AND typo-tolerant per token
 * (one adjacent swap or one dropped character), so external consumers'
 * near-miss queries — "Autospy Test", "Jane Doe!" — still resolve.
 */
function searchLocalRecords(query) {
    const records = getLocalRecords();
    if (!query || !query.trim()) return records;
    const q = query.toLowerCase().trim();
    const hays = new Map();
    return records.filter(r => {
        let hay = hays.get(r);
        if (hay === undefined) {
            hay = `${r.name || ''} ${String(r.caseId || '')} ${r.location || ''}`.toLowerCase();
            hays.set(r, hay);
        }
        return fuzzyTokenMatch(hay, q);
    });
}

// ── API key validation middleware ──
// Regular API keys (MORGUE_API_KEYS) get read-only access (GET + POST).
// Write keys (MORGUE_WRITE_API_KEYS) can also do PUT/DELETE.
// LEO keys (LEO_REPORTS_API_KEYS) are accepted ONLY by validateLeoApiKey.
function validateApiKey(req, res, next) {
    const key = req.headers['x-api-key'];

    if (!key) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Missing API key. Provide it via x-api-key header.',
        });
    }

    // Check both key sets
    const isWriteKey = WRITE_KEYS.length > 0 && WRITE_KEYS.includes(key);
    const isReadKey = API_KEYS.includes(key);

    if (!isWriteKey && !isReadKey) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Invalid API key.',
        });
    }

    if (rejectBlockedConsumer(req, res)) return;

    req.apiKeyName = displayKeyName(key, isWriteKey);
    req.isAdminKey = isWriteKey;
    next();
}

// LEO report routes accept LEO keys in addition to the normal read/write keys.
// A LEO key sent anywhere else falls through validateApiKey and gets a 401 —
// so handing a developer this key does not expose morgue records, rosters,
// saved reports, agency credentials, or the write routes.
function validateLeoApiKey(req, res, next) {
    const key = req.headers['x-api-key'];

    if (!key) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Missing API key. Provide it via x-api-key header.',
        });
    }

    const isWriteKey = WRITE_KEYS.length > 0 && WRITE_KEYS.includes(key);
    const isReadKey = API_KEYS.includes(key);
    const isLeoKey = LEO_KEYS.length > 0 && LEO_KEYS.includes(key);

    if (!isWriteKey && !isReadKey && !isLeoKey) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Invalid API key.',
        });
    }

    if (rejectBlockedConsumer(req, res)) return;

    req.apiKeyName = displayKeyName(key, isWriteKey);
    req.isAdminKey = isWriteKey;
    req.leoKeyOnly = isLeoKey && !isReadKey && !isWriteKey;
    // '' = all departments; otherwise the key is locked to this department.
    req.leoKeyAgency = LEO_KEY_AGENCY.get(key) || '';
    next();
}

// Morgue report routes accept morgue-only keys in addition to the normal
// read/write keys. A morgue-only key cannot reach LEO, rosters, saved reports,
// agency credentials or any write route.
function validateMorgueApiKey(req, res, next) {
    const key = req.headers['x-api-key'];

    if (!key) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Missing API key. Provide it via x-api-key header.',
        });
    }

    const isWriteKey = WRITE_KEYS.length > 0 && WRITE_KEYS.includes(key);
    const isReadKey = API_KEYS.includes(key);
    const isMorgueKey = MORGUE_REPORT_KEYS.length > 0 && MORGUE_REPORT_KEYS.includes(key);

    if (!isWriteKey && !isReadKey && !isMorgueKey) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Invalid API key.',
        });
    }

    if (rejectBlockedConsumer(req, res)) return;

    req.apiKeyName = displayKeyName(key, isWriteKey);
    req.isAdminKey = isWriteKey;
    req.morgueKeyOnly = isMorgueKey && !isReadKey && !isWriteKey;
    next();
}

// ── Activity log (last 200 calls in memory) + per-key abuse stats ──
const activityLog = [];
const MAX_ACTIVITY = 200;
const keyStats = new Map(); // apiKeyName -> { count, lastSeen, lastIp, lastStatus, suspicious }

function recordActivity(req, statusCode, ms, ip, ua, suspicious) {
    const source = req.query.source || '';
    const keyName = req.apiKeyName || 'no-key';
    const st = keyStats.get(keyName) || { count: 0, lastSeen: null, lastIp: null, lastStatus: null, suspicious: 0 };
    st.count += 1;
    st.lastSeen = new Date().toISOString();
    st.lastIp = ip || req.clientIp || null;
    st.lastStatus = statusCode;
    if (suspicious) st.suspicious += 1;
    keyStats.set(keyName, st);
    const entry = {
        id: req.requestId || null,
        time: new Date().toISOString(),
        method: req.method,
        path: req.path,
        query: req.query.q || null,
        source: source || null,
        key: req.apiKeyName || 'no-key',
        status: statusCode,
        ms,
        ip: ip || req.clientIp || null,
        requestedBy: formatRequesterIdentity(req),
        ua: ua || null,
        suspicious: suspicious || null,
        note: req.fetchSummary || null,
    };
    activityLog.push(entry);
    if (activityLog.length > MAX_ACTIVITY) activityLog.shift();
}

// ── Persistent morgue access audit (data/morgue-access.log) ──
// Console/pm2 logs rotate and the in-memory activity log holds 200 entries,
// so per-user attribution for a past incident ages out within days (this is
// what lost the 2026-10-01 burst attribution). This append-only file keeps
// one line per authenticated morgue access and rotates at 5 MB (one spare).
// Only identified callers are recorded — anonymous probes stay in
// console/activity as before.
const MORGUE_AUDIT_PATH = resolve(__dirname, 'data', 'morgue-access.log');
const MORGUE_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function appendMorgueAccessAudit(line) {
    try {
        try {
            const st = statSync(MORGUE_AUDIT_PATH);
            if (st.size >= MORGUE_AUDIT_MAX_BYTES) {
                renameSync(MORGUE_AUDIT_PATH, `${MORGUE_AUDIT_PATH}.1`);
            }
        } catch {
            // Missing file (first write) — append creates it below.
        }
        appendFileSync(MORGUE_AUDIT_PATH, `${line}\n`);
    } catch (err) {
        console.warn(`[MORGUE-API] Access audit write failed: ${err.message}`);
    }
}

// ── Discord webhook logging (batched) ──
const webhookBatch = [];
const WEBHOOK_FLUSH_INTERVAL = 30_000; // flush every 30 seconds
const WEBHOOK_BATCH_MAX = 10;          // or every 10 entries, whichever first
let webhookTimer = null;

// ── Routine poll metrics (hourly rollup) ──
// Internal health checks (dashboard 10-min refresh + system monitor) hit
// GET /api/morgue?limit=1 from loopback every ~10 min. Logging each one to
// Discord is noisy ("1 call(s)" every few minutes), so they are aggregated
// here and reported once per hour. Full per-request detail stays in the
// console/file logs + in-memory activity log (/api/activity).
const POLL_METRICS_INTERVAL_MS = (() => {
    const v = parseInt(process.env.MORGUE_POLL_METRICS_INTERVAL_MS || '3600000', 10);
    return Number.isFinite(v) && v >= 60_000 ? v : 3600000;
})();
const pollMetrics = new Map(); // bucket -> { count, totalMs, maxMs, firstAt, lastAt }

function isRoutinePoll(entry) {
    if (!entry || entry.method !== 'GET') return false;
    if (entry.path !== '/api/morgue') return false;
    if (entry.query) return false; // real search (q=...) stays verbose
    if (entry.suspicious) return false;
    if (entry.status < 200 || entry.status >= 300) return false; // errors stay verbose
    if (entry.requestedBy && entry.requestedBy !== 'external/unknown') return false;
    return isLoopbackIp(entry.ip || '');
}

function recordPollMetric(entry) {
    const bucket = `${entry.method} ${entry.path} [${entry.key}]`;
    let st = pollMetrics.get(bucket);
    if (!st) {
        st = { count: 0, totalMs: 0, maxMs: 0, firstAt: entry.time, lastAt: entry.time };
        pollMetrics.set(bucket, st);
    }
    st.count += 1;
    st.totalMs += entry.ms || 0;
    if ((entry.ms || 0) > st.maxMs) st.maxMs = entry.ms || 0;
    st.lastAt = entry.time;
}

async function flushPollMetrics() {
    if (pollMetrics.size === 0) return;
    const lines = [];
    for (const [bucket, st] of pollMetrics) {
        const avg = st.count ? Math.round(st.totalMs / st.count) : 0;
        lines.push(`\`${st.count}x ${bucket}\` avg ${avg}ms max ${st.maxMs}ms`);
    }
    pollMetrics.clear();
    const msg = `**[MORGUE-API] Poll metrics (last 1h)**\n${lines.join('\n')}`;
    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.apilogs, { content: msg.slice(0, 1990) });
        if (!result.ok) console.warn(`[MORGUE-API] Poll metrics send failed: ${result.reason}`);
    } catch (err) {
        console.warn(`[MORGUE-API] Failed to send poll metrics: ${err.message}`);
    }
}

const _pollMetricsTimer = setInterval(flushPollMetrics, POLL_METRICS_INTERVAL_MS);
if (_pollMetricsTimer.unref) _pollMetricsTimer.unref();

function queueWebhookLog(entry) {
    if (isRoutinePoll(entry)) {
        recordPollMetric(entry);
        return;
    }
    webhookBatch.push(entry);
    if (webhookBatch.length >= WEBHOOK_BATCH_MAX) {
        if (webhookTimer) {
            clearTimeout(webhookTimer);
            webhookTimer = null;
        }
        flushWebhookBatch();
    } else if (!webhookTimer) {
        webhookTimer = setTimeout(flushWebhookBatch, WEBHOOK_FLUSH_INTERVAL);
    }
}

async function flushWebhookBatch() {
    webhookTimer = null;
    const batch = webhookBatch.splice(0);
    if (!batch.length) return;

    // Build a compact message — group lines into one embed
    let lines = [];
    for (const e of batch) {
        const q = e.query ? ` q="${e.query}"` : '';
        const s = e.source ? ` src="${e.source}"` : '';
        const n = e.note ? ` ${e.note}` : '';
        const d = e.detail ? ` ${e.detail}` : '';
        const r = e.requestedBy ? ` requestedBy="${e.requestedBy}"` : '';
        // UA always shown (sliced for the 2000-char Discord budget) — '-' when
        // absent, which is itself signal (scanners often send none).
        const u = e.ua ? ` ua="${e.ua.slice(0, 60)}"` : ' ua="-"';
        lines.push(`\`${e.time.slice(11, 19)}\` **${e.method}** \`${e.path}\` → ${e.status} (${e.ms}ms) [${e.key}]${q}${s}${r}${n}${d}${u}`);
    }

    // Discord has a 2000-char limit on webhook content
    let msg = `**[MORGUE-API]** ${batch.length} call(s)\n${lines.join('\n')}`;
    if (msg.length > 1900) {
        msg = msg.slice(0, 1897) + '...';
    }

    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.apilogs, { content: msg });
        if (!result.ok) console.warn(`[MORGUE-API] Channel log send failed: ${result.reason}`);
    } catch (err) {
        console.warn(`[MORGUE-API] Failed to send webhook log: ${err.message}`);
    }
}

// ──────────────────────────────────
// Security: input sanitization
// ──────────────────────────────────

/** Strip control characters from string inputs (prevents log injection, etc.) */
function sanitize(val) {
    // eslint-disable-next-line no-control-regex -- sanitize helper strips control chars from untrusted input (ban-evasion + log-injection defense)
    if (typeof val === 'string') return val.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (Array.isArray(val)) return val.map(sanitize);
    if (val && typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) out[k] = sanitize(v);
        return out;
    }
    return val;
}

// ──────────────────────────────────
// Security: suspicious pattern detection
// ──────────────────────────────────
const SUSPICIOUS_PATTERNS = [
    // RCE / command injection
    { pattern: /eval\s*\(/i,              label: 'RCE-eval' },
    { pattern: /exec\s*\(/i,              label: 'RCE-exec' },
    { pattern: /system\s*\(/i,            label: 'RCE-system' },
    { pattern: /passthru\s*\(/i,          label: 'RCE-passthru' },
    { pattern: /shell_exec/i,             label: 'RCE-shell_exec' },
    { pattern: /pcntl_exec/i,             label: 'RCE-pcntl_exec' },
    { pattern: /popen\s*\(/i,             label: 'RCE-popen' },
    { pattern: /proc_open/i,              label: 'RCE-proc_open' },
    { pattern: /`[^`]+`/,                 label: 'RCE-backtick' },
    { pattern: /\$\(/,                    label: 'RCE-subshell' },
    { pattern: /\|\s*(sh|bash|cmd|ping|nslookup|wget|curl)\s/i,
                                           label: 'RCE-pipe-shell' },
    { pattern: /;\s*(touch|curl|wget|chmod|rm|bash|sh|python|perl)\b/i,
                                           label: 'RCE-semicolon-shell' },

    // Path traversal
    { pattern: /\.\.(\/|\\){2,}/,         label: 'TRAVERSAL-double' },
    { pattern: /%2e%2e%2f/i,             label: 'TRAVERSAL-url-encoded' },
    { pattern: /%c0%ae/i,                label: 'TRAVERSAL-unicode' },
    { pattern: /\.\.\/\.\.\//,            label: 'TRAVERSAL-updir' },

    // Known CVE / scanner probes
    { pattern: /eval-stdin\.php/i,        label: 'CVE-phpunit-eval' },
    { pattern: /phpunit/i,                label: 'SCAN-phpunit' },
    { pattern: /\.env/i,                  label: 'SCAN-dotenv' },
    { pattern: /wp-admin/i,               label: 'SCAN-wordpress' },
    { pattern: /xmlrpc/i,                 label: 'SCAN-xmlrpc' },
    { pattern: /actuator/i,               label: 'SCAN-actuator' },
    { pattern: /swagger/i,                label: 'SCAN-swagger' },
    { pattern: /server-status/i,          label: 'SCAN-server-status' },
    { pattern: /adminer/i,                label: 'SCAN-adminer' },
    // API-scanner families observed hitting morgue-api in the wild (2026-08)
    { pattern: /hassio(_ingress)?\//i,     label: 'SCAN-hassio' },
    { pattern: /\/api\/auth\/cognito/i,    label: 'SCAN-cognito' },
    { pattern: /\/api\/jmeter/i,           label: 'SCAN-jmeter' },
    { pattern: /\/api\/runscript/i,        label: 'SCAN-runscript' },
    { pattern: /supervisor\/info/i,        label: 'SCAN-supervisor' },
    { pattern: /router\/mesh\/status/i,    label: 'SCAN-mesh-probe' },
    // Encoded-traversal variants missed by the earlier traversal rules
    // eslint-disable-next-line no-control-regex -- intentional tab char in scanner signature matching tab-based encoded traversal evasion (%\t. / .\x09.)
    { pattern: /%252e|%252f|%255c|%\t\.|\.\x09\./i, label: 'SCAN-traversal-encoded' },
    { pattern: /phpmyadmin/i,             label: 'SCAN-phpmyadmin' },
    { pattern: /\.git\/config/i,          label: 'SCAN-git-config' },
    // Version-discovery spray observed in the wild (2026-09): scanners cycle
    // /api/v1/*, /api/v2/*, /api/<status|info|meta|about|system|...> — none
    // of these are real routes (ours are /api/version + /api/health, matched
    // by nothing here). Keyed callers are exempt upstream, so a keyless hit
    // on these shapes is never legit → instant ban via SCAN- prefix.
    { pattern: /\/api\/v\d/i,              label: 'SCAN-api-version-probe' },
    { pattern: /\/api\/(status|info|meta|about|system|cluster|vip|environment|hoverfly)\b/i,
                                           label: 'SCAN-api-discovery' },
    { pattern: /\.git\/HEAD/i,            label: 'SCAN-git-head' },
    { pattern: /composer\.json/i,         label: 'SCAN-composer' },
    { pattern: /laravel/i,                label: 'SCAN-laravel' },

    // SQL injection probes
    { pattern: /'?\s*OR\s+['"]?\d*['"]?\s*=\s*['"]?\d*['"]?/i,
                                           label: 'SQLI-or-tautology' },
    { pattern: /union\s+(all\s+)?select/i, label: 'SQLI-union' },
    { pattern: /waitfor\s+delay/i,        label: 'SQLI-timing' },
    { pattern: /pg_sleep/i,               label: 'SQLI-pg_sleep' },
    { pattern: /';.*--/i,                 label: 'SQLI-comment' },
    { pattern: /1=1/i,                    label: 'SQLI-1=1' },

    // Prototype pollution
    { pattern: /__proto__/i,              label: 'PROTO-pollution' },
    { pattern: /constructor/i,             label: 'PROTO-constructor' },

    // Server-side template injection
    { pattern: /\{\{.*\}\}/i,             label: 'SSTI-double-brace' },
    { pattern: /<%=.*%>/i,               label: 'SSTI-erb' },
    { pattern: /\$\{.*\}/i,              label: 'SSTI-dollar-brace' },
];

/**
 * Check a string against all suspicious patterns.
 * Returns first match { pattern, label, match } or null.
 */
function detectSuspicious(input) {
    if (!input || typeof input !== 'string') return null;
    for (const check of SUSPICIOUS_PATTERNS) {
        const match = input.match(check.pattern);
        if (match) return { label: check.label, match: match[0] };
    }
    return null;
}

/**
 * Send an immediate high-priority alert for suspicious requests.
 * Bypasses the batched webhook queue — sends right away.
 */
async function sendSuspiciousAlert(req, finding, ip) {
    const bodySnippet = req.body && typeof req.body === 'object'
        ? '```json\n' + JSON.stringify(req.body).slice(0, 500) + '\n```'
        : '_no body_';

    const msg = [
        `**[MORGUE-API] [WARN] Suspicious request detected**`,
        `**Pattern:** \`${finding.label}\``,
        `**Match:** \`${finding.match}\``,
        `**IP:** \`${ip}\``,
        `**Route:** \`${req.method} ${req.originalUrl}\``,
        `**UA:** \`${(req.headers['user-agent'] || 'none').slice(0, 200)}\``,
        `**Key:** \`${req.apiKeyName || 'no-key'}\``,
        `**Body:** ${bodySnippet}`,
    ].join('\n');

    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.apilogs, { content: msg.slice(0, 1990) });
        if (!result.ok) console.warn(`[MORGUE-API] Suspicious alert send failed: ${result.reason}`);
    } catch (err) {
        console.warn(`[MORGUE-API] Suspicious alert webhook failed: ${err.message}`);
    }
}

// ──────────────────────────────────
// Security & logging middleware
// ──────────────────────────────────

// Set only by the Firebase callable proxy after Auth verification. These are
// used for abuse/audit attribution; direct API callers remain external/unknown.
function getRequesterIdentity(req) {
    // eslint-disable-next-line no-control-regex -- strips control chars from requester identity headers for abuse/audit attribution (log-injection defense)
    const clean = (value, max = 120) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
    const characterName = clean(req.headers['x-phmc-requester-character']);
    const oauthName = clean(req.headers['x-phmc-requester-oauth']);
    const uid = clean(req.headers['x-phmc-requester-uid'], 160);
    const ip = clean(req.headers['x-phmc-requester-ip'], 64);
    if (!characterName && !oauthName && !uid) return null;
    return {
        characterName: characterName || 'Unknown',
        oauthName: oauthName || 'Unknown',
        uid: uid || null,
        ip: ip || null,
    };
}

function formatRequesterIdentity(req) {
    const identity = getRequesterIdentity(req);
    if (!identity) return 'external/unknown';
    return `${identity.characterName} | ${identity.oauthName}${identity.uid ? ` | uid=${identity.uid}` : ''}`;
}

// ── Request detail for logs — shows WHAT was sent, not just the path ──
// Large values (e.g. a full report BBCode) are summarized as "<N chars>"
// instead of dumped, so logs stay readable while still identifying the request.
const summarizeLogValue = (v) => {
    if (v == null) return 'null';
    if (typeof v === 'string') return v.length > 40 ? `<${v.length} chars>` : JSON.stringify(v);
    if (typeof v === 'object') {
        try {
            const s = JSON.stringify(v);
            return s.length > 80 ? `<object ${s.length} chars>` : s;
        } catch { return '<object>'; }
    }
    return String(v);
};

const requestLogDetail = (req) => {
    const hasBody = req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0;
    if (hasBody && ['POST', 'PUT', 'PATCH'].includes(req.method)) {
        const keys = Object.keys(req.body);
        const shown = keys.slice(0, 8).map(k => `${k}=${summarizeLogValue(req.body[k])}`);
        if (keys.length > 8) shown.push(`+${keys.length - 8} more`);
        return ` body={${shown.join(' ')}}`;
    }
    const q = req.query;
    const qKeys = Object.keys(q).filter(k => k !== 'source');
    if (qKeys.length > 0) {
        return ` query={${qKeys.slice(0, 8).map(k => `${k}=${summarizeLogValue(q[k])}`).join(' ')}}`;
    }
    return '';
};

app.use((req, res, next) => {
    // ── Attach unique request ID ──
    req.requestId = randomUUID().slice(0, 8);

    // ── Attach client IP ──
    // Forwarded headers are only honoured from a trusted proxy (nginx on
    // loopback); see services/clientIp.js.
    req.clientIp = getClientIp(req, TRUSTED_PROXY_IPS);

    const ip = req.clientIp;

    // Authorized API clients (valid x-api-key) are never IP-reputation blocked.
    // Cloud Functions egresses from shared Google Cloud IPs that scanners have
    // been banned on; a keyed request must not 403/ban based on IP alone.
    const apiKeyHeader = req.headers['x-api-key'];
    const hasValidApiKey = !!apiKeyHeader && (
        (API_KEYS.length > 0 && API_KEYS.includes(apiKeyHeader)) ||
        (WRITE_KEYS.length > 0 && WRITE_KEYS.includes(apiKeyHeader))
    );
    req.hasValidApiKey = hasValidApiKey;

    // ── Ban check: reject known-bad IPs before doing anything else ──
    if (isIpBanned(ip) && !hasValidApiKey) {
        const banReason = ipBanMap.get(ip)?.reason || 'suspicious request(s)';
        console.warn(
            `[MORGUE-API] [WARN] BLOCKED req=${req.requestId} ${req.method} ${req.originalUrl} ` +
            `BANNED_IP ip=${ip}`
        );
        recordActivity(req, 403, 0, ip,
            // eslint-disable-next-line no-control-regex -- sanitizes User-Agent before activity-log write (log-injection defense)
            (req.headers['user-agent'] || '').replace(/[\x00-\x1f]/g, '').slice(0, 120),
            `BANNED:${banReason}`
        );
        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: `IP permanently banned (${banReason}).`,
        });
    }

    // ── Forwarded-header spoof: instant ban ──
    // Only a trusted proxy may set X-Real-IP / X-Forwarded-For. A caller that
    // reaches the API directly and sends either header is impersonating another
    // IP — on 2026-10-24 a Stripe scanner sent `X-Forwarded-For: 127.0.0.1` so
    // it resolved to a trusted IP and skipped every strike/ban check.
    const forwardedSpoof = detectForwardedSpoof(req, TRUSTED_PROXY_IPS);
    if (forwardedSpoof && !hasValidApiKey) {
        const spoofFinding = {
            label: 'SPOOF-forwarded-header',
            match: `${forwardedSpoof.header}=${forwardedSpoof.value}`.slice(0, 160),
        };
        sendSuspiciousAlert(req, spoofFinding, ip).catch(() => {});
        console.warn(
            `[MORGUE-API] [WARN] BLOCKED req=${req.requestId} ${req.method} ${req.originalUrl} ` +
            `SPOOFED_FORWARDED_HEADER ${spoofFinding.match} ip=${ip}`
        );
        recordActivity(req, 403, 0, ip,
            // eslint-disable-next-line no-control-regex -- sanitizes User-Agent before activity-log write (log-injection defense)
            (req.headers['user-agent'] || '').replace(/[\x00-\x1f]/g, '').slice(0, 120),
            spoofFinding.label
        );
        registerSuspiciousRequest(ip, spoofFinding.label, true);
        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: 'Request blocked.',
        });
    }

    // ── Check all attack surfaces for suspicious patterns ──
    const checkTargets = [req.path, req.originalUrl];
    if (req.query.q) checkTargets.push(req.query.q);
    if (req.query.source) checkTargets.push(req.query.source);
    if (req.query.name) checkTargets.push(req.query.name);
    if (req.body && typeof req.body === 'object') {
        for (const val of Object.values(req.body)) {
            if (typeof val === 'string') checkTargets.push(val);
        }
    }

    let suspiciousFinding = null;
    for (const target of checkTargets) {
        const finding = detectSuspicious(target);
        if (finding) {
            suspiciousFinding = finding;
            break;
        }
    }

    // ── Fire-and-forget alert if suspicious, THEN BLOCK ──
    // (Trusted IPs — loopback / MORGUE_API_TRUSTED_IPS — skip strikes & bans
    // so our own probes and health checks can never self-ban.)
    if (suspiciousFinding && !isTrustedIp(ip) && !hasValidApiKey) {
        sendSuspiciousAlert(req, suspiciousFinding, ip).catch(() => {});
        console.warn(
            `[MORGUE-API] [WARN] BLOCKED req=${req.requestId} ${req.method} ${req.originalUrl} ` +
            `SUSPICIOUS=${suspiciousFinding.label} match="${suspiciousFinding.match}" ip=${ip}`
        );
        // Record the blocked attempt in activity log
        recordActivity(req, 403, 0, ip,
            // eslint-disable-next-line no-control-regex -- sanitizes User-Agent before activity-log write (log-injection defense)
            (req.headers['user-agent'] || '').replace(/[\x00-\x1f]/g, '').slice(0, 120),
            `BLOCKED:${suspiciousFinding.label}`
        );
        // Count toward the IP ban — obvious scanner/CVE probes ban instantly.
        registerSuspiciousRequest(ip, suspiciousFinding.label, isObviousScanner(suspiciousFinding.label));
        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: 'Request blocked.',
        });
    }

    // ── Timing + logging ──
    const start = Date.now();
    res.on('finish', () => {
        const ms = Date.now() - start;

        const source = req.query.source ? ` src="${sanitize(req.query.source)}"` : '';
        // eslint-disable-next-line no-control-regex -- sanitizes User-Agent before request logging (log-injection defense)
        const ua = (req.headers['user-agent'] || '').replace(/[\x00-\x1f]/g, '').slice(0, 120);
        const label = suspiciousFinding
            ? ` [SUSPICIOUS:${suspiciousFinding.label}]`
            : '';

        const summary = req.fetchSummary ? ` note="${sanitize(req.fetchSummary)}"` : '';
        const detail = requestLogDetail(req);
        const requester = formatRequesterIdentity(req);
        console.log(
            `[MORGUE-API] [${req.requestId}] ${req.method} ${req.path} ` +
            `→ ${res.statusCode} (${ms}ms) [${req.apiKeyName || 'no-key'}]` +
            ` ip=${ip}${source} requestedBy="${requester}" ua="${ua}"${label}${summary}${detail}`
        );

        // Store in activity log with new fields
        recordActivity(req, res.statusCode, ms, ip, ua, suspiciousFinding?.label);

        // Authenticated morgue access → persistent audit line (who + what).
        // Loopback health probes carry no identity and are skipped here.
        if ((req.path === '/api/morgue' || req.path.startsWith('/api/morgue/')) &&
            requester !== 'external/unknown') {
            const aq = req.query.q ? ` q=${JSON.stringify(sanitize(String(req.query.q)).slice(0, 80))}` : '';
            appendMorgueAccessAudit(
                `${new Date().toISOString()} ${req.method} ${req.path} → ${res.statusCode} ` +
                `(${ms}ms) requestedBy="${requester}" ip=${ip}${source}${aq}`
            );
        }

        // Queue webhook log
        queueWebhookLog({
            time: new Date().toISOString(),
            method: req.method,
            path: req.path,
            query: req.query.q || null,
            source: req.query.source || null,
            key: req.apiKeyName || 'no-key',
            status: res.statusCode,
            ms,
            ip,
            requestedBy: requester,
            ua: ua.slice(0, 80),
            suspicious: suspiciousFinding?.label || null,
            note: req.fetchSummary || null,
            detail: detail || null,
        });
    });
    next();
});

// ──────────────────────────────────────────
// Routes
// ──────────────────────────────────────────

/**
 * GET /api/morgue
 * Returns all morgue records.
 *
 * Query params:
 *   q       - Search term (matches name, caseId, location)
 *   limit   - Max records to return (default 100, max 500)
 *
 * Headers:
 *   x-api-key - Your API key (query param ?key= is no longer supported)
 */
app.get('/api/morgue', validateMorgueApiKey, rateLimiter, (req, res) => {
    try {
        const query = (req.query.q || '').trim();
        const limit = Math.min(parseInt(req.query.limit || '10000', 10) || 10000, 10000);

        let records = query ? searchLocalRecords(query) : getLocalRecords();

        // Sort by lastUpdated descending (most recent first)
        records.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));

        const paginated = records.slice(0, limit);
        const version = getMorgueVersion();

        res.json({
            success: true,
            count: paginated.length,
            total: records.length,
            query: query || null,
            morgueDataVersion: version,
            records: paginated,
        });
    } catch (error) {
        console.error('[MORGUE-API] Error fetching morgue records:', error.message);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: 'Failed to fetch morgue records.',
        });
    }
});

/**
 * GET /api/morgue/drug
 * Returns only morgue records that have narcotics data.
 * Records with empty/null/"N/A"/"None" narcotics are excluded.
 *
 * Query params:
 *   q       - Search term (matches name, caseId, location)
 *   limit   - Max records to return (default 100, max 500)
 *
 * Headers:
 *   x-api-key - Your API key
 */
app.get('/api/morgue/drug', validateMorgueApiKey, rateLimiter, (req, res) => {
    try {
        const query = (req.query.q || '').trim();
        const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500);

        let records = query ? searchLocalRecords(query) : getLocalRecords();

        const drugRecords = records.filter(r => {
            const narc = (r.narcotics || '').trim();
            return narc && narc !== 'N/A' && narc !== 'None' && narc !== 'Unknown' && narc !== '';
        });

        drugRecords.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));

        const paginated = drugRecords.slice(0, limit);

        res.json({
            success: true,
            count: paginated.length,
            total: drugRecords.length,
            query: query || null,
            morgueDataVersion: getMorgueVersion(),
            records: paginated,
        });
    } catch (error) {
        console.error('[MORGUE-API] Error fetching drug records:', error.message);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: 'Failed to fetch drug records.',
        });
    }
});

/**
 * GET /api/morgue/:firebaseKey
 * Returns a single morgue record by its Firebase key.
 *
 * Headers:
 *   x-api-key - Your API key
 */
app.get('/api/morgue/:firebaseKey', validateMorgueApiKey, rateLimiter, (req, res) => {
    try {
        const { firebaseKey } = req.params;

        if (!firebaseKey || firebaseKey.trim().length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'Invalid firebaseKey.',
            });
        }

        const records = getLocalRecords();
        const record = records.find(r => r.firebaseKey === firebaseKey || String(r.caseId) === firebaseKey);

        if (!record) {
            return res.status(404).json({
                success: false,
                error: 'Not found',
                message: `No record found with key: ${firebaseKey}`,
            });
        }

        res.json({
            success: true,
            record: record,
        });
    } catch (error) {
        console.error('[MORGUE-API] Error fetching record:', error.message);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: 'Failed to fetch record.',
        });
    }
});

/**
 * GET /api/version
 * Returns just the current morgueDataVersion (no auth required).
 * Third-party tools can check this first — if the version hasn't
 * changed since their last fetch, they can skip re-downloading records.
 */
app.get('/api/version', (req, res) => {
    res.json({
        morgueDataVersion: getMorgueVersion(),
    });
});

/**
 * GET /api/health
 * Lightweight health check (no API key required).
 * Reports system maintenance state so API consumers can tell whether an outage /
 * maintenance window is in effect (e.g. upstream forum provider down), vs the
 * API itself being up.
 */
app.get('/api/health', async (req, res) => {
    const { maintenance, deployQueuePaused } = await getCachedMaintenance();

    const maintenanceActive = !!(maintenance && maintenance.active);
    res.json({
        status: 'ok', // the API itself is serving; maintenance is reported below
        degraded: maintenanceActive,
        service: 'phmc-morgue-api',
        morgueDataVersion: getMorgueVersion(),
        maintenance: {
            active: maintenanceActive,
            deployQueuePaused,
            ...(maintenance || {}),
        },
        timestamp: new Date().toISOString(),
    });
});

/**
 * GET /api/activity
 * Returns recent API calls (past 200). Useful for checking who's using the API.
 * Requires the same API key auth as other endpoints.
 */
app.get('/api/activity', validateApiKey, rateLimiter, (req, res) => {
    const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);
    const recent = activityLog.slice(-limit).reverse();

    res.json({
        success: true,
        count: recent.length,
        total: activityLog.length,
        activity: recent,
        byKey: Object.fromEntries(keyStats),
    });
});

/**
 * POST /api/admin/ban
 * Immediately + permanently ban an IP (same machinery as the automatic bans:
 * Discord alert, persisted to disk so it survives restarts).
 * Loopback and trusted IPs (MORGUE_API_TRUSTED_IPS) are refused — a typo
 * there would self-DoS local health checks and monitoring.
 *
 * Body: { ip: string, reason?: string }
 * Auth: WRITE API key only (x-api-key header)
 */
app.post('/api/admin/ban', validateApiKey, rateLimiter, (req, res) => {
    if (!req.isAdminKey) {
        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: 'Write operations require a write API key.',
        });
    }
    const ip = String(req.body?.ip || '').trim();
    if (!ip || !/^[\da-fA-F.:]{3,45}$/.test(ip)) {
        return res.status(400).json({
            success: false,
            error: 'Bad request',
            message: 'Valid ip required.',
        });
    }
    if (isTrustedIp(ip)) {
        return res.status(400).json({
            success: false,
            error: 'Bad request',
            message: 'Refusing to ban a trusted/loopback IP.',
        });
    }
    const reason = String(req.body?.reason || 'manual-ban').slice(0, 80);
    const already = isIpBanned(ip);
    registerSuspiciousRequest(ip, reason, true);
    console.warn(`[MORGUE-API] [WARN] Manual ban ${ip} (${reason}) by ${req.apiKeyName}`);
    res.json({ success: true, ip, alreadyBanned: already, reason });
});

/**
 * POST /api/admin/unban
 * Lift a ban (safety valve for typos). Removes the IP from the ban map and
 * persists immediately.
 *
 * Body: { ip: string }
 * Auth: WRITE API key only (x-api-key header)
 */
app.post('/api/admin/unban', validateApiKey, rateLimiter, (req, res) => {
    if (!req.isAdminKey) {
        return res.status(403).json({
            success: false,
            error: 'Forbidden',
            message: 'Write operations require a write API key.',
        });
    }
    const ip = String(req.body?.ip || '').trim();
    if (!ip) {
        return res.status(400).json({
            success: false,
            error: 'Bad request',
            message: 'Valid ip required.',
        });
    }
    const wasBanned = ipBanMap.delete(ip);
    persistBanState();
    console.warn(`[MORGUE-API] [WARN] Manual unban ${ip} (wasBanned=${wasBanned}) by ${req.apiKeyName}`);
    res.json({ success: true, ip, wasBanned });
});

// ──────────────────────────────────────────
// Write endpoints (local file storage)
// ──────────────────────────────────────────

/**
 * PUT /api/morgue/records/:caseId
 * Upsert a single morgue record to local file storage.
 * Mirrors the Firebase RTDB PUT pattern used by morgue-logger.ps1.
 *
 * Body: Full record JSON (name, sex, location, bullets, findings, etc.)
 * Auth: x-api-key header (query param ?key= is no longer supported)
 *
 * Dual-writes to local file + Firebase RTDB for now.
 * When migration is complete, the Firebase write is removed.
 */
app.put('/api/morgue/records/:caseId', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const { caseId } = req.params;
        if (!caseId || !/^\d+$/.test(caseId)) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'caseId must be a numeric string.',
            });
        }

        const record = saveLocalRecord(caseId, req.body);

        // P3: Dual-write removed — VPS local file is canonical. Set MORGUE_DUAL_WRITE=true to re-enable during rollback.
        if (process.env.MORGUE_DUAL_WRITE === 'true') {
            try { await firebase.db.ref(`morgue-records/${caseId}`).set(record); } catch (fbErr) { console.warn(`[MORGUE-API] Firebase write warning: ${fbErr.message}`); }
        }

        console.log(`[MORGUE-API] PUT /api/morgue/records/${caseId} → saved (${record.name})`);
        res.json({ success: true, record });
    } catch (err) {
        console.error('[MORGUE-API] Error saving record:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * DELETE /api/morgue/records/:caseId
 * Delete a morgue record from the local file (and Firebase for consistency).
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.delete('/api/morgue/records/:caseId', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const { caseId } = req.params;
        if (!caseId || !/^\d+$/.test(caseId)) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'caseId must be a numeric string.',
            });
        }

        const deleted = deleteLocalRecord(caseId);
        if (!deleted) {
            return res.status(404).json({
                success: false,
                error: 'Not found',
                message: `No record found with caseId: ${caseId}`,
            });
        }

        // P3: Firebase delete removed (local canonical)
        if (process.env.MORGUE_DUAL_WRITE === 'true') {
            try { await firebase.db.ref(`morgue-records/${caseId}`).remove(); } catch (fbErr) { console.warn(`[MORGUE-API] Firebase delete warning: ${fbErr.message}`); }
        }

        // Bump version
        const now = Date.now();
        cachedVersion = now;
        versionLastFetched = now;
        setLocalVersion(now);
        try {
            await firebase.db.ref('appMetadata/morgueDataVersion').set(now);
        } catch { /* best effort */ }

        console.log(`[MORGUE-API] DELETE /api/morgue/records/${caseId} → deleted (${deleted.name})`);
        res.json({ success: true, deleted: { caseId, name: deleted.name } });
    } catch (err) {
        console.error('[MORGUE-API] Error deleting record:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/morgue/purge
 * Delete ALL morgue records from local file and Firebase.
 * Requires confirmed=true in the body.
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.post('/api/morgue/purge', validateApiKey, rateLimiter, async (req, res) => {
    try {
        if (!req.body?.confirmed) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'Set confirmed=true in the request body to purge all records.',
            });
        }

        // Wipe local file
        writeFileSync(MORGUE_DATA_PATH, '{}', 'utf-8');

        // P3: Firebase purge removed
        if (process.env.MORGUE_DUAL_WRITE === 'true') {
            try { await firebase.db.ref('morgue-records').remove(); } catch (fbErr) { console.warn(`[MORGUE-API] Firebase purge warning: ${fbErr.message}`); }
        }

        // Bump version
        const now = Date.now();
        cachedVersion = now;
        versionLastFetched = now;
        setLocalVersion(now);
        try {
            await firebase.db.ref('appMetadata/morgueDataVersion').set(now);
        } catch { /* best effort */ }

        console.log('[MORGUE-API] PURGE → all morgue records deleted');
        res.json({ success: true });
    } catch (err) {
        console.error('[MORGUE-API] Error purging records:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/morgue/bulk
 * Upload multiple records in a single request (avoids per-record rate limits).
 * Accepts an array of records, writes each to local storage + Firebase,
 * then auto-bumps the version so web clients refresh.
 *
 * Body: { records: [{ caseId: "12345", name: "...", ... }, ...] }
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
const MAX_BULK_RECORDS = 5000;

app.post('/api/morgue/bulk', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const { records } = req.body;
        if (!Array.isArray(records) || records.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'Send { records: [...] } with at least one record.',
            });
        }
        if (records.length > MAX_BULK_RECORDS) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: `Send at most ${MAX_BULK_RECORDS} records per request — split into smaller batches.`,
            });
        }

        const results = { ok: 0, failed: 0, errors: [] };

        // Load local data once, batch all writes, then write file once
        const data = loadLocalData();
        const fbPromises = [];

        for (const record of records) {
            const caseId = String(record.caseId || '').trim();
            if (!caseId || !/^\d+$/.test(caseId)) {
                results.failed++;
                results.errors.push({ caseId, error: 'Invalid or missing caseId' });
                continue;
            }

            data[caseId] = {
                ...record,
                caseId,
                firebaseKey: caseId,
                lastUpdated: Date.now(),
                source: record.source || 'API',
            };
            results.ok++;

            // P3: Dual-write removed
            if (process.env.MORGUE_DUAL_WRITE === 'true') {
                fbPromises.push(
                    firebase.db.ref(`morgue-records/${caseId}`).set(data[caseId])
                        .catch((fbErr) => { console.warn(`[MORGUE-API] Bulk Firebase write warning for ${caseId}: ${fbErr.message}`); })
                );
            }
        }

        // Write local file once (batch write)
        writeFileSync(MORGUE_DATA_PATH, JSON.stringify(data, null, 2), 'utf-8');

        // Fire Firebase writes if enabled
        if (process.env.MORGUE_DUAL_WRITE === 'true') await Promise.allSettled(fbPromises);

        // Auto-bump version
        const now = Date.now();
        cachedVersion = now;
        versionLastFetched = now;
        setLocalVersion(now);
        try {
            await firebase.db.ref('appMetadata/morgueDataVersion').set(now);
        } catch { /* best effort */ }

        console.log(`[MORGUE-API] Bulk upload complete: ${results.ok} ok, ${results.failed} failed`);
        res.json({ success: true, ...results, morgueDataVersion: now });
    } catch (err) {
        console.error('[MORGUE-API] Error in bulk upload:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/morgue/lookup-by-names
 * Batch-lookup morgue records by an array of names.
 * Useful for checking which names from a group roster have morgue records.
 *
 * Body: { names: string[], exact?: boolean }
 *   names - Array of name strings to search for (required, min 1)
 *   exact - If true, exact case-insensitive match. If false (default), substring includes match.
 *
 * Returns each query name with matched records (or empty array if no match).
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.post('/api/morgue/lookup-by-names', validateApiKey, rateLimiter, (req, res) => {
    try {
        const { names, exact } = req.body || {};

        if (!Array.isArray(names) || names.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'Send { names: [...] } with at least one name.',
            });
        }

        const allRecords = getLocalRecords();
        const results = names.map((query) => {
            const q = String(query || '').trim().toLowerCase();
            if (!q) return { query: query || '', matched: false, records: [] };

            const matches = allRecords.filter((r) => {
                const recordName = (r.name || '').toLowerCase();
                return exact
                    ? recordName === q
                    : recordName.includes(q);
            });

            return {
                query: query,
                matched: matches.length > 0,
                records: matches,
            };
        });

        const matchedCount = results.filter((r) => r.matched).length;

        res.json({
            success: true,
            totalNames: names.length,
            matchedCount,
            unmatchedCount: names.length - matchedCount,
            results,
        });
    } catch (err) {
        console.error('[MORGUE-API] Error in lookup-by-names:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/morgue/version-bump
 * Bump the morgue data version cache so web app clients refresh.
 * Called by morgue-logger.ps1 after a batch upload completes.
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.post('/api/morgue/version-bump', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const now = Date.now();
        cachedVersion = now;
        versionLastFetched = now;
        setLocalVersion(now);

        // Also bump in Firebase
        try {
            await firebase.db.ref('appMetadata/morgueDataVersion').set(now);
        } catch (fbErr) {
            console.warn(`[MORGUE-API] Firebase version bump warning (non-fatal): ${fbErr.message}`);
        }

        console.log(`[MORGUE-API] Version bumped to ${now}`);
        res.json({ success: true, morgueDataVersion: now });
    } catch (err) {
        console.error('[MORGUE-API] Error bumping version:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/morgue/export
 * Export all records from Firebase into the local data file.
 * Useful for the initial migration or re-sync if local file is corrupted.
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.post('/api/morgue/export', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const records = await firebase.getMorgueRecords();
        const data = {};
        for (const r of records) {
            if (r.caseId) data[r.caseId] = r;
        }
        writeFileSync(MORGUE_DATA_PATH, JSON.stringify(data, null, 2), 'utf-8');
        console.log(`[MORGUE-API] Exported ${records.length} records from Firebase to local file`);
        res.json({ success: true, count: records.length });
    } catch (err) {
        console.error('[MORGUE-API] Error exporting records:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

/**
 * POST /api/notify
 * Bot-native Discord delivery (webhook migration). Sends a content/embeds
 * payload — or a Components-V2 payload — to a mapped channel via the bot's
 * Discord client.
 *
 * Body: { channel: <NOTIFY_CHANNELS key>, content?: string, embeds?: array,
 *         components?: array, flags?: number }
 *   V2 mode requires flags === 32768 (IsComponentsV2) plus a non-empty
 *   components array; content/embeds are then ignored and nothing pings.
 * Auth: x-api-key (any valid key) + per-key rate limit. The channel key MUST
 * be in the allowlist — arbitrary channel IDs are rejected.
 */
app.post('/api/notify', validateApiKey, rateLimiter, async (req, res) => {
    const { channel, content, embeds, components, flags } = req.body || {};
    const channelId = NOTIFY_CHANNELS[channel];
    if (!channel || !channelId) {
        return res.status(400).json({ success: false, error: 'Unknown channel key' });
    }
    const hasContent = typeof content === 'string' && content.trim().length > 0;
    const hasEmbeds = Array.isArray(embeds) && embeds.length > 0;
    const hasV2 = Array.isArray(components) && components.length > 0 && Number(flags) === 32768;
    if (!hasContent && !hasEmbeds && !hasV2) {
        return res.status(400).json({ success: false, error: 'content, embeds, or V2 components required' });
    }
    if (typeof content === 'string' && content.length > 2000) {
        return res.status(400).json({ success: false, error: 'content exceeds 2000 chars' });
    }
    if (Array.isArray(embeds) && embeds.length > 10) {
        return res.status(400).json({ success: false, error: 'max 10 embeds' });
    }
    if (Array.isArray(components) && components.length > 10) {
        return res.status(400).json({ success: false, error: 'max 10 top-level components' });
    }
    const result = await sendToChannel(channelId, { content, embeds, components, flags });
    if (!result.ok) {
        console.warn(`[MORGUE-API] /api/notify ${channel} failed: ${result.reason}`);
        return res.status(502).json({ success: false, error: 'Discord send failed', reason: result.reason });
    }
    res.json({ success: true, messageId: result.messageId });
});

/**
 * POST /api/morgue/push-to-firebase
 * Push all records from the local file into Firebase, overwriting everything.
 * Re-seeds Firebase from the VPS source of truth.
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.post('/api/morgue/push-to-firebase', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const data = loadLocalData();
        const entries = Object.entries(data);

        if (entries.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Bad request',
                message: 'No records in local data file to push.',
            });
        }

        // Write each record to Firebase
        let pushed = 0;
        for (const [caseId, record] of entries) {
            try {
                await firebase.db.ref(`morgue-records/${caseId}`).set(record);
                pushed++;
            } catch (err) {
                console.warn(`[MORGUE-API] Failed to push record ${caseId}: ${err.message}`);
            }
        }

        // Bump version
        const now = Date.now();
        cachedVersion = now;
        versionLastFetched = now;
        setLocalVersion(now);
        try {
            await firebase.db.ref('appMetadata/morgueDataVersion').set(now);
        } catch { /* best effort */ }

        console.log(`[MORGUE-API] Pushed ${pushed}/${entries.length} records from local file to Firebase`);
        res.json({ success: true, pushed, total: entries.length });
    } catch (err) {
        console.error('[MORGUE-API] Error pushing to Firebase:', err.message);
        res.status(500).json({
            success: false,
            error: 'Internal error',
            message: err.message,
        });
    }
});

// ── Roster Endpoints (Faction Member Lists) ──
// Served from local JSON files synced daily by factionRosterSync.js
// Data path: /opt/phmc-bot/discord-bot/data/{faction}-roster.json

const ROSTER_DIR = resolve(__dirname, 'data');

function getRosterPath(faction) {
    return resolve(ROSTER_DIR, `${faction}-roster.json`);
}

function loadRoster(faction) {
    try {
        const path = getRosterPath(faction);
        if (!existsSync(path)) return null;
        return JSON.parse(readFileSync(path, 'utf-8'));
    } catch { return null; }
}

// ── Agency Credentials Endpoint ──
// Shared faction-forum account credentials, stored ONLY on the VPS
// (data/agency-credentials.json) — never shipped to the web client. Served to
// authenticated callers (the Firebase getAgencyCredentials function) via the
// morgue-api key.
const AGENCY_CREDENTIALS_PATH = resolve(__dirname, 'data', 'agency-credentials.json');

function loadAgencyCredentials() {
    try {
        if (!existsSync(AGENCY_CREDENTIALS_PATH)) return null;
        return JSON.parse(readFileSync(AGENCY_CREDENTIALS_PATH, 'utf-8'));
    } catch { return null; }
}

/**
 * GET /api/agency-credentials
 * Returns the faction-forum account credentials map (keyed by forum hostname).
 * Auth: x-api-key header (server-side only — the web client must go through
 * the Firebase function, never call this directly).
 */
app.get('/api/agency-credentials', validateApiKey, rateLimiter, (req, res) => {
    const data = loadAgencyCredentials();
    if (!data) return res.status(404).json({ error: 'No agency credentials configured' });
    return res.json(data);
});

// ── Forms Cache Endpoints ──
// Cached copies of the RTDB `forms` / `forms_staging` nodes, hosted on the VPS
// (data/forms.json / data/forms-staging.json) to cut per-client RTDB egress —
// N client reads become 1 server-side read + N cheap VPS GETs. Seeded via
// tools/seed-forms-vps.mjs --apply + SCP + `pm2 restart morgue-api`.
const FORMS_PATH = resolve(__dirname, 'data', 'forms.json');
const FORMS_STAGING_PATH = resolve(__dirname, 'data', 'forms-staging.json');

function loadForms(filePath) {
    try {
        if (!existsSync(filePath)) return null;
        return JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch { return null; }
}

/**
 * GET /api/forms
 * Returns the cached `forms` node (raw RTDB value shape). Auth: x-api-key
 * header (the web client goes through the Firebase function).
 */
app.get('/api/forms', validateApiKey, rateLimiter, (req, res) => {
    const data = loadForms(FORMS_PATH);
    if (!data) return res.status(404).json({ error: 'No forms cache configured — run tools/seed-forms-vps.mjs --apply + SCP' });
    return res.json(data);
});

/**
 * GET /api/forms-staging
 * Returns the cached `forms_staging` node (raw RTDB value shape). Auth:
 * x-api-key header (the web client goes through the Firebase function).
 */
app.get('/api/forms-staging', validateApiKey, rateLimiter, (req, res) => {
    const data = loadForms(FORMS_STAGING_PATH);
    if (!data) return res.status(404).json({ error: 'No forms cache configured — run tools/seed-forms-vps.mjs --apply + SCP' });
    return res.json(data);
});

/**
 * GET /api/roster/check?name=XXX&dept=lspd
 * Checks a name against the LSPD/LSSD/SADCR/DAO rosters.
 *
 * If `dept` is provided (lspd/lssd/sadcr/dao): checks that department first,
 * cross-references the others if not found.
 *
 * If `dept` is omitted: checks ALL rosters and returns ALL matches
 * in a `matches` array.
 *
 * Returns (with dept):
 *   { found: true, department: "lspd", name: "Richard Kovchin" }
 *   { found: false, department: "lspd", name: "Richard Kovchin", altMatch: { ... } }
 *
 * Returns (auto-detect, no dept):
 *   { found: true, count: 2, matches: [{ name: "...", department: "lspd" }, ...] }
 *   { found: false, count: 0, matches: [] }
 *
 * Auth: x-api-key header
 */
app.get('/api/roster/check', validateApiKey, rateLimiter, (req, res) => {
    const name = (req.query.name || '').trim().toLowerCase();
    const rawName = req.query.name || '';
    const dept = (req.query.department || req.query.dept || '').trim().toLowerCase();
    const hasDept = dept === 'lspd' || dept === 'lssd' || dept === 'sadcr' || dept === 'dao';

    if (!name || name.length < 2) {
        return res.status(400).json({ error: 'name parameter is required (min 2 chars)' });
    }

    const rosters = ['lspd', 'lssd', 'sadcr', 'dao'];

    if (hasDept) {
        // ── Specific department mode (original) ──
        const primaryRoster = loadRoster(dept);
        const primaryMatch = primaryRoster?.members?.find(m =>
            m.name?.toLowerCase() === name || m.name?.toLowerCase().includes(name)
        );
        if (primaryMatch) {
            return res.json({ found: true, department: dept, name: primaryMatch.name });
        }

        const otherDept = rosters.find(r => r !== dept);
        const otherRoster = loadRoster(otherDept);
        const otherMatch = otherRoster?.members?.find(m =>
            m.name?.toLowerCase() === name || m.name?.toLowerCase().includes(name)
        );

        return res.json({
            found: false,
            department: dept,
            name: rawName.trim(),
            altMatch: otherMatch
                ? { name: otherMatch.name, department: otherDept }
                : null,
        });
    }

    // ── Auto-detect mode (no department specified) ──
    // Check all rosters, return ALL matches found
    const matches = [];
    for (const r of rosters) {
        const roster = loadRoster(r);
        const rosterMatches = roster?.members?.filter(m =>
            m.name?.toLowerCase() === name || m.name?.toLowerCase().includes(name)
        ) || [];
        for (const m of rosterMatches) {
            matches.push({ name: m.name, department: r });
        }
    }

    return res.json({
        found: matches.length > 0,
        count: matches.length,
        matches,
    });
});

/**
 * GET /api/roster/lspd
 * GET /api/roster/lssd
 * GET /api/roster/sadcr
 * GET /api/roster/dao
 * Returns the full member list for a faction.
 *
 * Auth: x-api-key header (query param ?key= is no longer supported)
 */
app.get('/api/roster/:faction', validateApiKey, rateLimiter, (req, res) => {
    const faction = req.params.faction;
    if (faction !== 'lspd' && faction !== 'lssd' && faction !== 'sadcr' && faction !== 'dao') {
        return res.status(404).json({ error: 'Unknown faction. Use lspd, lssd, sadcr, or dao.' });
    }
    const data = loadRoster(faction);
    if (!data) {
        return res.status(503).json({ error: 'Roster not yet synced. Try again after the next sync cycle.' });
    }
    res.json(data);
});

/**
 * GET /api/ucp/faction-roster
 * The PHMC faction roster as the new UCP serves it, fetched on the VPS (which
 * holds the UCP session + passkey). The factionSync Cloud Function consumes
 * this instead of calling ucp.gta.world with cookies from RTDB.
 * ?force=1 bypasses the 10-minute cache.
 */
app.get('/api/ucp/faction-roster', validateApiKey, rateLimiter, async (req, res) => {
    try {
        const data = await getFactionRoster({ force: req.query.force === '1' });
        res.json(data);
    } catch (err) {
        console.error('[MORGUE-API] UCP roster fetch failed:', err.message);
        res.status(502).json({ ok: false, error: err.message });
    }
});

// ── Image upload (moved off the uploadImageProxy Cloud Function) ──
let _adminAuth = null;
function adminAuthOrNull() {
    if (_adminAuth) return _adminAuth;
    try {
        if (!getAdminApps().length) {
            const keyPath = process.env.FIREBASE_ADMIN_KEY_PATH;
            if (!keyPath || !existsSync(keyPath)) return null;
            initAdminApp({ credential: adminCert(JSON.parse(readFileSync(keyPath, 'utf-8'))) });
        }
        _adminAuth = getAdminAuth();
    } catch (err) {
        console.warn('[MORGUE-API] admin auth init failed:', err.message);
        return null;
    }
    return _adminAuth;
}

/**
 * POST /api/image/upload  { image: <base64> }
 * Auth: Firebase ID token (Bearer, browser/bot) or a read/write API key.
 * Files the image in the ImgLink "Coroners" album; returns { url, thumb, viewer }.
 */
app.post('/api/image/upload', async (req, res) => {
    const { image } = req.body || {};
    if (typeof image !== 'string' || image.length === 0) {
        return res.status(400).json({ success: false, error: "The request must include an 'image' base64 string." });
    }
    if (image.length > 12 * 1024 * 1024) {
        return res.status(413).json({ success: false, error: 'Image payload is too large.' });
    }

    let caller = null;
    const authz = String(req.headers.authorization || '');
    if (authz.startsWith('Bearer ')) {
        const authSdk = adminAuthOrNull();
        if (authSdk) {
            try {
                const decoded = await authSdk.verifyIdToken(authz.slice(7));
                caller = decoded.uid;
            } catch { /* fall through to key auth */ }
        }
    }
    if (!caller) {
        const key = req.headers['x-api-key'];
        if (!key || !(API_KEYS.includes(key) || WRITE_KEYS.includes(key))) {
            return res.status(401).json({ success: false, error: 'Authentication required (Bearer Firebase ID token or x-api-key).' });
        }
        caller = 'api-key';
    }

    try {
        const raw = image.includes(',') && image.startsWith('data:') ? image.slice(image.indexOf(',') + 1) : image;
        const buffer = Buffer.from(raw, 'base64');
        const result = await uploadImageToImgLink(buffer);
        console.log(`[MORGUE-API] image upload ok caller=${caller} bytes=${buffer.length} id=${result.id || '-'}`);
        res.json(result);
    } catch (err) {
        // Upstream ImgLink failures never reach the console/file logs' Discord
        // mirror (the image route skips the batched activity logger), and the
        // client only reports to Sentry — so a dead ImgLink key/quota was
        // invisible in Discord. Notify apilogs directly (low volume).
        console.error('[MORGUE-API] image upload failed:', err.message);
        sendToChannel(NOTIFY_CHANNELS.apilogs, {
            content: [
                `**[MORGUE-API] image upload failed**`,
                `**Caller:** \`${String(caller).slice(0, 120)}\``,
                `**Error:** \`${String(err.message).slice(0, 300)}\``,
                `**Time:** ${new Date().toISOString()}`,
            ].join('\n').slice(0, 1990),
        }).catch(() => {});
        res.status(502).json({ success: false, error: err.message });
    }
});

// ----------------------------------------------------------------------------
// CCTV Data Routes
// ----------------------------------------------------------------------------
const CCTV_DATA_PATH = '/opt/phmc-bot/cctv-script/output/cctv-data.json';
const CCTV_CAMERAS_PATH = '/opt/phmc-bot/cctv-script/cameras.json';

function loadCctvData() {
    if (!existsSync(CCTV_DATA_PATH)) return null;
    try { return JSON.parse(readFileSync(CCTV_DATA_PATH, 'utf-8')); }
    catch { return null; }
}

function loadCctvCameras() {
    if (!existsSync(CCTV_CAMERAS_PATH)) return null;
    try { return JSON.parse(readFileSync(CCTV_CAMERAS_PATH, 'utf-8')); }
    catch { return null; }
}

/**
 * GET /api/cctv/cameras
 * Returns list of all cameras with metadata (log count, latestId, recent activity)
 */
app.get('/api/cctv/cameras', validateApiKey, rateLimiter, (req, res) => {
    const cameras = loadCctvCameras();
    const data = loadCctvData();

    if (!cameras) {
        return res.status(503).json({ success: false, error: 'Camera config not available.' });
    }

    const result = cameras.map(cam => {
        const stored = data?.cameras?.[String(cam.id)];
        return {
            id: cam.id,
            name: cam.name,
            logCount: stored?.logs?.length ?? 0,
            latestId: stored?.latestId ?? 0,
            hasLogs: (stored?.logs?.length ?? 0) > 0,
        };
    });

    res.json({ success: true, data: result });
});

/**
 * GET /api/cctv/search?q=keyword
 * Searches all camera logs for a keyword (case-insensitive).
 * Returns matches grouped by camera.
 */
app.get('/api/cctv/search', validateApiKey, rateLimiter, (req, res) => {
    const data = loadCctvData();
    if (!data) {
        return res.status(503).json({ success: false, error: 'CCTV data not available.' });
    }

    const query = (req.query.q || '').trim().toLowerCase();
    if (!query) {
        return res.status(400).json({ success: false, error: 'Search query "q" is required.' });
    }

    const cameras = data.cameras || {};
    const results = [];

    for (const [camId, camData] of Object.entries(cameras)) {
        const matches = (camData.logs || []).filter(
            (entry) =>
                (entry.message || '').toLowerCase().includes(query) ||
                (entry.date || '').toLowerCase().includes(query)
        );
        if (matches.length > 0) {
            results.push({
                cameraId: parseInt(camId, 10),
                cameraName: camData.name || `Camera ${camId}`,
                matchCount: matches.length,
                logs: matches,
            });
        }
    }

    // Sort by cameraId for consistent ordering
    results.sort((a, b) => a.cameraId - b.cameraId);

    const totalMatches = results.reduce((sum, r) => sum + r.matchCount, 0);

    res.json({
        success: true,
        data: {
            query: req.query.q,
            totalMatches,
            camerasWithMatches: results.length,
            results,
        },
    });
});

/**
 * GET /api/cctv/cameras/:id
 * Returns full log entries for a specific camera.
 */
app.get('/api/cctv/cameras/:id', validateApiKey, rateLimiter, (req, res) => {
    const data = loadCctvData();
    if (!data) {
        return res.status(503).json({ success: false, error: 'CCTV data not available.' });
    }

    const camData = data.cameras?.[req.params.id];
    if (!camData) {
        return res.status(404).json({ success: false, error: `Camera ${req.params.id} not found.` });
    }

    res.json({
        success: true,
        data: {
            id: parseInt(req.params.id, 10),
            name: camData.name,
            latestId: camData.latestId,
            logs: camData.logs || [],
        },
    });
});

/**
 * GET /api/cctv/stats
 * Aggregate statistics for all cameras.
 */
app.get('/api/cctv/stats', validateApiKey, rateLimiter, (req, res) => {
    const data = loadCctvData();
    if (!data) {
        return res.status(503).json({ success: false, error: 'CCTV data not available.' });
    }

    const cameras = data.cameras || {};
    const camIds = Object.keys(cameras);
    let totalEntries = 0;
    let camerasWithData = 0;

    for (const id of camIds) {
        const count = cameras[id]?.logs?.length ?? 0;
        totalEntries += count;
        if (count > 0) camerasWithData++;
    }

    res.json({
        success: true,
        data: {
            totalCameras: camIds.length,
            camerasWithData,
            totalLogEntries: totalEntries,
            lastFetched: data.metadata?.lastFetched || null,
        },
    });
});

/**
 * POST /api/cctv/fetch
 * Triggers fetch-all.cjs on the VPS to pull latest CCTV data.
 * Returns immediately -- the script runs in the background.
 * (Firebase callable functions have a 60s timeout, so we can't wait.)
 */
app.post('/api/cctv/fetch', validateApiKey, rateLimiter, async (req, res) => {
    const scriptPath = '/opt/phmc-bot/cctv-script';
    const logFile = 'output/fetch-trigger.log';

    try {
        const { spawn } = await import('child_process');
        const child = spawn('node', ['fetch-all.cjs', '--headless'], {
            cwd: scriptPath,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const timestamp = new Date().toISOString();
        const logStream = createWriteStream(`${scriptPath}/${logFile}`, { flags: 'a' });
        logStream.write(`\n[${timestamp}] Manual fetch triggered via API\n`);
        child.stdout.pipe(logStream);
        child.stderr.pipe(logStream);
        child.unref();

        console.log('[CCTV] Manual fetch triggered via API');
        req.fetchSummary = 'Fetch triggered';

        res.json({
            success: true,
            message: 'Fetch triggered in background.',
        });
    } catch (err) {
        console.error('[CCTV] Failed to trigger fetch:', err.message);
        res.status(500).json({ success: false, error: `Failed to trigger fetch: ${err.message}` });
    }
});

// ── Saved-report store (P3: report metadata + BBCode off RTDB) ──
// NOTE (3b-11): the P2 BBCode-only store (GET/POST /api/report-bbcode +
// data/saved-report-bbcode/) was retired 2026-09-14 — all 15 legacy files were
// merged into the P3 store first (gap-fill verified byte-exact). The directory
// is left on disk as a cold backup; the endpoints are gone.
// Scheduled/deployment-tracked reports remain in RTDB. These endpoints are for
// normal saved reports and are called by authenticated Firebase Functions.
const REPORTS_DIR = resolve(__dirname, 'data', 'saved-reports');
const REFERENCE_DIR = resolve(__dirname, 'data', 'reference');
const REPORT_BACKUP_DIR = resolve(__dirname, 'data', 'report-backups');

function safeReportSegment(value) {
    return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function reportFile(author, key) {
    const safeAuthor = safeReportSegment(author);
    const safeKey = safeReportSegment(key);
    if (!safeAuthor || !safeKey) return null;
    const fileKey = safeKey.length > 100
        ? `key-${createHash('sha256').update(safeKey).digest('hex').slice(0, 32)}`
        : safeKey;
    return {
        author: safeAuthor,
        key: safeKey,
        file: join(REPORTS_DIR, safeAuthor, `${fileKey}.json`),
    };
}

function readSavedReport(author, key) {
    const target = reportFile(author, key);
    if (!target || !existsSync(target.file)) return null;
    try {
        return JSON.parse(readFileSync(target.file, 'utf-8'));
    } catch (err) {
        console.warn(`[MORGUE-API] Could not parse saved report ${target.author}/${target.key}:`, err.message);
        return null;
    }
}

// Live-feed version. Bumped whenever the VPS saved-report store changes; the
// migration UI listens to appMetadata/reportsDataVersion and drops its
// IndexedDB feed cache so other users see new reports without waiting for the
// 5-minute TTL (or pressing Refresh). Best-effort: a version bump failure must
// never fail the report write itself.
let lastReportsDataVersion = 0;
function bumpReportsDataVersion() {
    try {
        const now = Math.max(Date.now(), lastReportsDataVersion + 1);
        lastReportsDataVersion = now;
        return firebase.db.ref('appMetadata/reportsDataVersion').set(now).catch((err) => {
            console.warn(`[MORGUE-API] reportsDataVersion bump failed: ${err.message}`);
        });
    } catch (err) {
        console.warn(`[MORGUE-API] reportsDataVersion bump failed: ${err.message}`);
        return Promise.resolve();
    }
}

function writeSavedReport(author, key, report, bbCode = '', { bumpVersion = true } = {}) {
    const target = reportFile(author, key);
    if (!target) throw new Error('Invalid author/key.');
    const dir = join(REPORTS_DIR, target.author);
    mkdirSync(dir, { recursive: true });
    const payload = {
        author: target.author,
        key: target.key,
        report,
        bbCode: typeof bbCode === 'string' ? bbCode : '',
        savedAt: report?.timestamp || Date.now(),
        updatedAt: Date.now(),
    };
    const tempFile = `${target.file}.tmp-${process.pid}`;
    writeFileSync(tempFile, JSON.stringify(payload), 'utf-8');
    renameSync(tempFile, target.file);
    if (bumpVersion) bumpReportsDataVersion();
    return payload;
}

function reportSummary(payload) {
    const report = payload?.report || {};
    return {
        ...report,
        key: payload.key,
        author: payload.author,
        hasBbCode: typeof payload.bbCode === 'string' && payload.bbCode.length > 0,
        savedAt: payload.savedAt,
        updatedAt: payload.updatedAt,
    };
}

app.get('/api/reports', validateApiKey, rateLimiter, (req, res) => {
    try {
        const author = safeReportSegment(req.query.author);
        if (!author) return res.status(400).json({ success: false, error: 'author is required.' });
        const authorDir = join(REPORTS_DIR, author);
        if (!existsSync(authorDir)) return res.json({ success: true, reports: [], total: 0 });

        const allReports = readdirSync(authorDir)
            .filter(name => name.endsWith('.json'))
            .map(name => readSavedReport(author, name.slice(0, -5)))
            .filter(Boolean)
            .map(reportSummary)
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
        // Paginated list: ?limit=50&offset=0. No limit = all (admin/backfill paths).
        const rawLimit = Number(req.query.limit);
        const rawOffset = Number(req.query.offset);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 0;
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        const reports = limit > 0 ? allReports.slice(offset, offset + limit) : allReports.slice(offset);
        return res.json({ success: true, reports, total: allReports.length });
    } catch (err) {
        console.error('[MORGUE-API] Saved report list error:', err.message);
        return res.status(500).json({ success: false, error: 'Report list failed.' });
    }
});

app.post('/api/reports/bulk', validateApiKey, rateLimiter, (req, res) => {
    try {
        const reports = req.body?.reports;
        if (!Array.isArray(reports) || reports.length === 0 || reports.length > 50) {
            return res.status(400).json({ success: false, error: 'reports must contain 1 to 50 records.' });
        }
        for (const item of reports) {
            if (!item?.author || !item?.key || !item.report || typeof item.report !== 'object' || Array.isArray(item.report)) {
                return res.status(400).json({ success: false, error: 'Each record requires author, key and report.' });
            }
        }
        for (const item of reports) writeSavedReport(item.author, item.key, item.report, item.bbCode || '', { bumpVersion: false });
        bumpReportsDataVersion();
        return res.json({ success: true, migrated: reports.length });
    } catch (err) {
        console.error('[MORGUE-API] Bulk saved report write error:', err.message);
        return res.status(500).json({ success: false, error: 'Bulk report write failed.' });
    }
});

app.get('/api/reports/recent', validateApiKey, rateLimiter, (req, res) => {
    // Global recent-reports feed for the migration UI. Scans the local VPS
    // store across ALL authors, newest first. Always paginated (default 25,
    // max 100) so no client can pull the whole ~17MB store. Returns
    // lightweight listing rows only — open a report via GET
    // /api/reports/:author/:key for the full payload.
    // MUST stay above /:author/:key or Express parses "recent" as an author.
    try {
        const rawLimit = Number(req.query.limit);
        const rawOffset = Number(req.query.offset);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 25;
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        const formId = String(req.query.formId || '').trim();
        const q = String(req.query.q || '').trim().toLowerCase();
        if (!existsSync(REPORTS_DIR)) return res.json({ success: true, reports: [], total: 0, limit, offset });
        const rows = [];
        for (const author of readdirSync(REPORTS_DIR)) {
            const authorDir = join(REPORTS_DIR, author);
            let files = [];
            try {
                if (!existsSync(authorDir)) continue;
                files = readdirSync(authorDir).filter(name => name.endsWith('.json'));
            } catch { continue; }
            for (const file of files) {
                const payload = readSavedReport(author, file.slice(0, -5));
                const report = payload?.report;
                if (!report || typeof report !== 'object') continue;
                const rFormId = report.formId || '';
                if (formId && rFormId !== formId) continue;
                const title = report.originalKey || 'Untitled';
                const decedent = report?.data?.decedentName || report?.data?.patientName || '';
                if (q && !(title.toLowerCase().includes(q)
                    || String(author).toLowerCase().includes(q)
                    || String(report.authorName || '').toLowerCase().includes(q)
                    || String(decedent).toLowerCase().includes(q))) continue;
                rows.push({
                    key: payload.key,
                    author: payload.author,
                    authorName: report.authorName || author,
                    formId: rFormId || 'unknown',
                    formName: report.formName || rFormId || 'unknown',
                    title,
                    timestamp: Number(report.timestamp) || 0,
                    hasBbCode: typeof payload.bbCode === 'string' && payload.bbCode.length > 0,
                });
            }
        }
        rows.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        return res.json({ success: true, reports: rows.slice(offset, offset + limit), total: rows.length, limit, offset });
    } catch (err) {
        console.error('[MORGUE-API] Recent reports error:', err.message);
        return res.status(500).json({ success: false, error: 'Recent reports failed.' });
    }
});

// ── LEO forwarded-report feed + access audit ──
// A saved report is "forwarded" when its values carry ReportRequested === true.
// The platform's LEO tab shows the newest 50 forwarded reports (the client
// caches exactly those in IndexedDB) and every open is appended to
// data/leo-report-access.log with the Auth-derived requester identity.
const LEO_AUDIT_PATH = resolve(__dirname, 'data', 'leo-report-access.log');
const LEO_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function appendLeoAccessAudit(line) {
    try {
        try {
            const st = statSync(LEO_AUDIT_PATH);
            if (st.size >= LEO_AUDIT_MAX_BYTES) {
                renameSync(LEO_AUDIT_PATH, `${LEO_AUDIT_PATH}.1`);
            }
        } catch {
            // Missing file (first write) — append creates it below.
        }
        appendFileSync(LEO_AUDIT_PATH, `${line}\n`);
    } catch (err) {
        console.warn(`[MORGUE-API] LEO access audit write failed: ${err.message}`);
    }
}

// Panel-open audit is separate from per-report views: one JSONL line every
// time the LEO Reports panel is opened, plus a bot-native Discord embed.
const LEO_PANEL_AUDIT_PATH = resolve(__dirname, 'data', 'leo-panel-access.log');
const LEO_PANEL_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function appendLeoPanelAudit(line) {
    try {
        try {
            const st = statSync(LEO_PANEL_AUDIT_PATH);
            if (st.size >= LEO_PANEL_AUDIT_MAX_BYTES) {
                renameSync(LEO_PANEL_AUDIT_PATH, `${LEO_PANEL_AUDIT_PATH}.1`);
            }
        } catch {
            // Missing file (first write) — append creates it below.
        }
        appendFileSync(LEO_PANEL_AUDIT_PATH, `${line}\n`);
    } catch (err) {
        console.warn(`[MORGUE-API] LEO panel audit write failed: ${err.message}`);
    }
}

const DEPARTMENT_NAME_TO_KEY = {
    'los santos police department': 'lspd',
    'los santos county sheriffs department': 'lssd',
    "los santos county sheriff's department": 'lssd',
    'san andreas department of corrections and rehabilitation': 'sadcr',
    "district attorney's office": 'dao',
    'district attorney’s office': 'dao',
    'los santos fire department': 'lsfd',
    'san andreas aviation administration': 'saaa',
};

/** Accept both the short key ("lspd") and the legacy full department name. */
function normalizeDepartmentKey(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return '';
    return DEPARTMENT_NAME_TO_KEY[raw] || raw;
}

function isForwardedReport(report) {
    const data = report?.data || {};
    // Coroner reports opt in explicitly.
    if (data.ReportRequested === true || data.ReportRequested === 'true') return true;
    const formId = String(report?.formId || '').trim();
    if (formId === 'mass-ftality-test' || formId === 'mass-fatality') {
        // Mass Fatality uses the `requesting_officer` compound field: its
        // "Requested" checkbox writes requestingOfficer (a single space when
        // checked but unnamed). Department alone is NOT the request signal.
        if (Object.prototype.hasOwnProperty.call(data, 'ReportRequested')) {
            return data.ReportRequested === true || data.ReportRequested === 'true';
        }
        return String(data.requestingOfficer || '').length > 0;
    }
    return false;
}

function leoReportRows() {
    if (!existsSync(REPORTS_DIR)) return [];
    // drdb-sent is derived from the send audit (one cached scan per change).
    const drdbSent = getDrdbSentSet();
    const rows = [];
    for (const author of readdirSync(REPORTS_DIR)) {
        const authorDir = join(REPORTS_DIR, author);
        let files = [];
        try {
            if (!existsSync(authorDir)) continue;
            files = readdirSync(authorDir).filter(name => name.endsWith('.json'));
        } catch { continue; }
        for (const file of files) {
            const payload = readSavedReport(author, file.slice(0, -5));
            const report = payload?.report;
            if (!report || typeof report !== 'object' || !isForwardedReport(report)) continue;
            const values = report.data || {};
            const decedentNames = Array.isArray(values.decedents)
                ? values.decedents.map(d => d?.decedentName).filter(Boolean).join(', ')
                : '';
            rows.push({
                key: payload.key,
                author: payload.author,
                authorName: report.authorName || author,
                formId: report.formId || 'unknown',
                formName: report.formName || report.formId || 'unknown',
                title: report.originalKey || 'Untitled',
                timestamp: Number(report.timestamp) || 0,
                updatedAt: Number(payload.updatedAt) || 0,
                department: normalizeDepartmentKey(values.department),
                requestingOfficer: String(values.requestingOfficer || '').trim(),
                decedentName: values.decedentName || values.patientName || decedentNames,
                forwarded: true,
                // Derived from the DRDB send audit: true only when the
                // automatic LSPD filing (or a DRDB pull) was recorded.
                'drdb-sent': drdbSent.has(`${payload.author}/${payload.key}`),
                hasBbCode: typeof payload.bbCode === 'string' && payload.bbCode.length > 0,
            });
        }
    }
    rows.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return rows;
}

app.get('/api/reports/leo', validateLeoApiKey, rateLimiter, (req, res) => {
    // MUST stay above /api/reports/:author/:key (same reason as /recent).
    try {
        const rawLimit = Number(req.query.limit);
        const rawOffset = Number(req.query.offset);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 50;
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        const requestedAgency = String(req.query.agency || '').trim().toLowerCase();
        // A department-scoped key cannot widen the feed: ?agency is ignored.
        const agency = req.leoKeyAgency || requestedAgency;
        const q = String(req.query.q || '').trim().toLowerCase();

        let rows = leoReportRows();
        if (agency && agency !== 'all') rows = rows.filter(row => row.department === agency);
        if (q) {
            rows = rows.filter(row => `${row.title} ${row.author} ${row.authorName} ${row.department} ${row.requestingOfficer} ${row.decedentName}`
                .toLowerCase().includes(q));
        }
        return res.json({
            success: true,
            reports: rows.slice(offset, offset + limit),
            total: rows.length,
            limit,
            offset,
            agency: agency || 'all',
            agencyLocked: req.leoKeyAgency || null,
            cachedWindow: 50,
        });
    } catch (err) {
        console.error('[MORGUE-API] LEO report list error:', err.message);
        return res.status(500).json({ success: false, error: 'LEO report list failed.' });
    }
});

app.post('/api/reports/leo/access', validateLeoApiKey, rateLimiter, async (req, res) => {
    // Panel-open audit: called by the logLeoPanelAccess Firebase callable when
    // the LEO Reports panel is opened. Identity comes from the Auth-derived
    // x-phmc-requester-* headers, never from the client body.
    try {
        const allowedSources = new Set(['migration-ui', 'prototype', 'panel']);
        const source = allowedSources.has(req.body?.source) ? req.body.source : 'panel';
        const clientCharacterName = req.body?.characterName;
        const clientAppBuild = req.body?.appBuild;
        const result = await recordLeoPanelAccess({ req, source, clientCharacterName, clientAppBuild });
        return res.json({ success: true, logged: true, notified: Boolean(result?.ok) });
    } catch (err) {
        console.error('[MORGUE-API] LEO panel audit error:', err.message);
        return res.status(500).json({ success: false, error: 'LEO panel audit failed.' });
    }
});

app.get('/api/reports/leo/:author/:key', validateLeoApiKey, rateLimiter, (req, res) => {
    // Read + audit one forwarded report. The Firebase callable sets the
    // x-phmc-requester-* headers from verified Auth claims, so a client
    // cannot spoof who viewed the report.
    try {
        const author = safeReportSegment(req.params.author);
        const key = String(req.params.key || '').trim();
        if (!author || !key) return res.status(400).json({ success: false, error: 'Invalid report identity.' });

        const payload = readSavedReport(author, key);
        const report = payload?.report;
        if (!report || !isForwardedReport(report)) {
            return res.status(404).json({ success: false, error: 'Forwarded report not found.' });
        }
        // Department-scoped keys must not see (or audit) another agency's report.
        if (req.leoKeyAgency && normalizeDepartmentKey(report?.data?.department) !== req.leoKeyAgency) {
            return res.status(404).json({ success: false, error: 'Forwarded report not found.' });
        }
        recordLeoReportView({ req, author, key, report, source: 'live', clientCharacterName: req.query.viewer });
        return res.json({ success: true, report: report, bbCode: payload.bbCode || '', 'drdb-sent': isDrdbSent(author, key) });
    } catch (err) {
        console.error('[MORGUE-API] LEO report read error:', err.message);
        return res.status(500).json({ success: false, error: 'LEO report read failed.' });
    }
});

app.post('/api/reports/leo/:author/:key/view', validateLeoApiKey, rateLimiter, (req, res) => {
    // Cache-hit audit path: the client serves a cached payload instantly and
    // tells us it opened the report, so cached views stay attributable.
    try {
        const author = safeReportSegment(req.params.author);
        const key = String(req.params.key || '').trim();
        if (!author || !key) return res.status(400).json({ success: false, error: 'Invalid report identity.' });

        const payload = readSavedReport(author, key);
        const report = payload?.report;
        if (!report || !isForwardedReport(report)) {
            return res.status(404).json({ success: false, error: 'Forwarded report not found.' });
        }
        if (req.leoKeyAgency && normalizeDepartmentKey(report?.data?.department) !== req.leoKeyAgency) {
            return res.status(404).json({ success: false, error: 'Forwarded report not found.' });
        }
        const source = req.body?.source === 'cache' ? 'cache' : 'live';
        recordLeoReportView({ req, author, key, report, source, clientCharacterName: req.body?.characterName });
        return res.json({ success: true, logged: true, source, 'drdb-sent': isDrdbSent(author, key) });
    } catch (err) {
        console.error('[MORGUE-API] LEO view audit error:', err.message);
        return res.status(500).json({ success: false, error: 'LEO view audit failed.' });
    }
});

/** Resolve the attribution identity once for LEO audit paths. */
function resolveLeoAuditIdentity(req, clientCharacterName = '') {
    const identity = getRequesterIdentity(req) || {};
    // eslint-disable-next-line no-control-regex -- strips control chars from identity/hint before audit logging (log-injection defense)
    const clean = (value, max = 120) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
    const claimViewer = clean(identity.characterName);
    const hintViewer = clean(clientCharacterName);
    const hasClaim = claimViewer && claimViewer !== 'Unknown';
    return {
        identity,
        viewer: hintViewer || (hasClaim ? claimViewer : '') || 'Unknown',
        viewerSource: hintViewer ? 'client' : (hasClaim ? 'claim' : 'none'),
        verifiedViewer: hasClaim ? claimViewer : 'none',
        oauth: clean(identity.oauthName || 'Unknown') || 'Unknown',
        uid: clean(identity.uid || 'none', 160) || 'none',
        ip: clean(identity.ip || req.clientIp || 'unknown', 64) || 'unknown',
    };
}

/** Append one attributed LEO view line (file + console/pm2 log). */
function recordLeoReportView({ req, author, key, report, source, clientCharacterName = '' }) {
    const { viewer, viewerSource, verifiedViewer, oauth, uid, ip } = resolveLeoAuditIdentity(req, clientCharacterName);
    const values = report?.data || {};
    // eslint-disable-next-line no-control-regex -- strips control chars from untrusted report text before audit logging (log-injection defense)
    const clean = (value, max = 200) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
    const line = [
        new Date().toISOString(),
        `viewer=${viewer}`,
        `viewerSource=${viewerSource}`,
        `verifiedViewer=${verifiedViewer}`,
        `oauth=${oauth}`,
        `uid=${uid}`,
        `report=${author}/${key}`,
        `title=${clean(report?.originalKey || 'Untitled')}`,
        `agency=${clean(values.department || 'unassigned')}`,
        `source=${source}`,
        `ip=${ip}`,
    ].join(' | ');
    appendLeoAccessAudit(line);
    console.log(`[MORGUE-API] LEO report view: ${line}`);
    void sendFormViewEmbed({
        viewer,
        oauth,
        uid,
        ip,
        formId: report?.formId,
        formName: report?.formName || report?.formId,
        title: report?.originalKey || 'Untitled',
        author,
        authorName: report?.authorName || author,
        agency: values.department,
        context: source,
        kind: 'LEO Form',
    }).catch((err) => {
        console.warn(`[MORGUE-API] LEO form view embed error: ${err.message}`);
    });
}

/** Append + Discord-embed one LEO panel open. Metadata only, never reports. */
async function recordLeoPanelAccess({ req, source, clientCharacterName = '', clientAppBuild = '' }) {
    const { viewer, viewerSource, verifiedViewer, oauth, uid, ip } = resolveLeoAuditIdentity(req, clientCharacterName);
    // eslint-disable-next-line no-control-regex -- strips control chars from client build string before audit logging (log-injection defense)
    const appBuild = String(clientAppBuild || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'unknown';
    const entry = {
        time: new Date().toISOString(),
        event: 'leo_panel_access',
        viewer,
        viewerSource,
        verifiedViewer,
        oauth,
        uid,
        ip,
        source,
        appBuild,
    };
    appendLeoPanelAudit(JSON.stringify(entry));
    console.log(`[MORGUE-API] LEO panel access: viewer=${viewer} (${viewerSource}, verified=${verifiedViewer}) oauth=${oauth} uid=${uid} source=${source} build=${appBuild} ip=${ip}`);

    // Bot-native embed (same PHMC Bot as the rest of the audit trail).
    const safeViewer = viewer.replace(/[*_`~|]/g, '');
    const embed = {
        title: 'LEO Panel Access',
        description: `**${safeViewer}** opened the LEO Reports panel.`,
        color: 0x3aa08a,
        fields: [
            { name: 'Character', value: viewer, inline: true },
            { name: 'OAuth', value: oauth, inline: true },
            { name: 'Source', value: source, inline: true },
            { name: 'IP', value: ip, inline: true },
            { name: 'Build', value: appBuild, inline: false },
            { name: 'UID', value: uid, inline: false },
        ],
        timestamp: entry.time,
        footer: { text: 'PHMC Bot • LEO access audit' },
    };
    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.leo, { embeds: [embed] });
        if (!result?.ok) {
            console.warn(`[MORGUE-API] LEO panel embed failed: ${result?.reason || 'unknown'}`);
        }
        return result;
    } catch (err) {
        console.warn(`[MORGUE-API] LEO panel embed error: ${err.message}`);
        return { ok: false, reason: err.message };
    }
}

// ── Form/report view embeds ──
// A saved report ("form") open posts one bot-native embed. Deduplicated for
// 2 minutes per viewer+report so cache/live re-renders and rapid reopens do
// not spam the channel; the audit files are still written for every open.
const FORM_VIEW_EMBED_WINDOW_MS = 120_000;
const formViewEmbedSeen = new Map();

async function sendFormViewEmbed({
    viewer, oauth, uid, ip, formId, formName, title, author, authorName, agency, context, kind = 'Form',
}) {
    const dedupeKey = `${oauth}|${uid}|${author}|${title}`;
    const now = Date.now();
    if (now - (formViewEmbedSeen.get(dedupeKey) || 0) < FORM_VIEW_EMBED_WINDOW_MS) {
        return { ok: true, skipped: 'dedupe' };
    }
    formViewEmbedSeen.set(dedupeKey, now);
    if (formViewEmbedSeen.size > 1000) {
        for (const [key, at] of formViewEmbedSeen) {
            if (now - at > FORM_VIEW_EMBED_WINDOW_MS) formViewEmbedSeen.delete(key);
        }
    }

    const clamp = (value, max = 200) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
    const safeViewer = clamp(viewer, 120).replace(/[*_`~|]/g, '') || 'Unknown';
    const safeTitle = clamp(title, 300) || 'Untitled';
    const fields = [
        { name: 'Form', value: clamp(formName || formId || 'Unknown', 120), inline: true },
        { name: 'Author', value: clamp(authorName || author || 'Unknown', 120), inline: true },
        { name: 'Character', value: clamp(viewer, 120) || 'Unknown', inline: true },
        { name: 'OAuth', value: clamp(oauth, 120) || 'Unknown', inline: true },
        { name: 'Source', value: clamp(context || 'ui', 60), inline: true },
        { name: 'IP', value: clamp(ip, 64) || 'unknown', inline: true },
        { name: 'UID', value: clamp(uid, 160) || 'none', inline: false },
    ];
    if (agency) fields.splice(5, 0, { name: 'Agency', value: clamp(agency, 60), inline: true });
    const embed = {
        title: `${kind} Viewed`,
        description: `**${safeViewer}** viewed **${safeTitle}**.`,
        color: 0x6366f1,
        fields,
        timestamp: new Date().toISOString(),
        footer: { text: 'PHMC Bot • Form view audit' },
    };
    try {
        const result = await sendToChannel(NOTIFY_CHANNELS.formviews, { embeds: [embed] });
        if (!result?.ok) console.warn(`[MORGUE-API] Form view embed failed: ${result?.reason || 'unknown'}`);
        return result;
    } catch (err) {
        console.warn(`[MORGUE-API] Form view embed error: ${err.message}`);
        return { ok: false, reason: err.message };
    }
}

// ── Report view audit (migration UI + any future readers) ──
// Append-only JSONL: one line per report open, metadata only (who + which
// report), never the report contents. Identity comes from the Firebase
// callable's Auth-derived x-phmc-requester-* headers.
const REPORT_VIEW_AUDIT_PATH = resolve(__dirname, 'data', 'report-view-access.log');
const REPORT_VIEW_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function appendReportViewAudit(entry) {
    try {
        try {
            const st = statSync(REPORT_VIEW_AUDIT_PATH);
            if (st.size >= REPORT_VIEW_AUDIT_MAX_BYTES) {
                renameSync(REPORT_VIEW_AUDIT_PATH, `${REPORT_VIEW_AUDIT_PATH}.1`);
            }
        } catch {
            // Missing file (first write) — append creates it below.
        }
        appendFileSync(REPORT_VIEW_AUDIT_PATH, `${JSON.stringify(entry)}\n`);
    } catch (err) {
        console.warn(`[MORGUE-API] Report view audit write failed: ${err.message}`);
    }
}

app.post('/api/reports/:author/:key/view', validateApiKey, rateLimiter, async (req, res) => {
    // Generic saved-report view audit (migration UI records/detail/dataset).
    // LEO reports use their own /api/reports/leo/:author/:key/view endpoint.
    try {
        const author = safeReportSegment(req.params.author);
        const key = String(req.params.key || '').trim();
        if (!author || !key) return res.status(400).json({ success: false, error: 'Invalid report identity.' });

        const payload = readSavedReport(author, key);
        if (!payload?.report) return res.status(404).json({ success: false, error: 'Report not found.' });

        const { viewer, viewerSource, verifiedViewer, oauth, uid, ip } = resolveLeoAuditIdentity(req, req.body?.characterName);
        const report = payload.report;
        // eslint-disable-next-line no-control-regex -- strips control chars from untrusted context (log-injection defense)
        const context = String(req.body?.context || 'ui').replace(/[^\w-]/g, '').slice(0, 40) || 'ui';
        const entry = {
            time: new Date().toISOString(),
            viewer,
            viewerSource,
            verifiedViewer,
            oauth,
            uid,
            author: payload.author,
            key: payload.key,
            formId: report.formId || null,
            title: String(report.originalKey || 'Untitled').slice(0, 300),
            context,
            ip,
        };
        appendReportViewAudit(entry);
        console.log(`[MORGUE-API] Report view: ${viewer} (${viewerSource}, verified=${verifiedViewer}; ${oauth}${uid !== 'none' ? ` uid=${uid}` : ''}) ${entry.author}/${entry.key} context=${context}`);
        const embedResult = await sendFormViewEmbed({
            viewer,
            oauth,
            uid,
            ip,
            formId: report.formId,
            formName: report.formName || report.formId,
            title: entry.title,
            author: payload.author,
            authorName: report.authorName || payload.author,
            agency: report.data?.department,
            context,
            kind: 'Form',
        });
        return res.json({ success: true, logged: true, notified: Boolean(embedResult?.ok) });
    } catch (err) {
        console.error('[MORGUE-API] Report view audit error:', err.message);
        return res.status(500).json({ success: false, error: 'Report view audit failed.' });
    }
});

app.get('/api/reports/views', validateApiKey, rateLimiter, (req, res) => {
    // Reader for the audit trail (protected by the API key like every other
    // admin-ish endpoint). Newest first, default 200, max 1000.
    try {
        const rawLimit = Number(req.query.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 200;
        if (!existsSync(REPORT_VIEW_AUDIT_PATH)) return res.json({ success: true, views: [], count: 0 });
        const lines = readFileSync(REPORT_VIEW_AUDIT_PATH, 'utf8').split('\n').filter(Boolean);
        const views = [];
        for (let i = lines.length - 1; i >= 0 && views.length < limit; i--) {
            try { views.push(JSON.parse(lines[i])); } catch { /* skip a torn line */ }
        }
        return res.json({ success: true, views, count: views.length });
    } catch (err) {
        console.error('[MORGUE-API] Report view read error:', err.message);
        return res.status(500).json({ success: false, error: 'Report view read failed.' });
    }
});

app.get('/api/reports/attribution', validateApiKey, rateLimiter, (req, res) => {
    // Per-person per-month counts across saved reports, for the /forms-stats
    // command. Filters by report type(s); attributes each report to its
    // examining staffer (coronerEmployee/phmcEmployee on the report, falling
    // back to the report author). Includes EVERY author — no leadership
    // exclusions; this is an owner-only leadership breakdown.
    // MUST stay above /:author/:key or Express parses "attribution" as an author.
    try {
        const CORONER_FORMS = ['autopsy', 'coroner-report', 'coroner_email', 'death_record', 'mass-ftality-test'];
        const FORM_ALIASES = { 'mass-fatality': 'mass-ftality-test', all: 'all-coroners', coroners: 'all-coroners', 'all-coroners': 'all-coroners' };
        const rawForms = String(req.query.forms || req.query.formId || 'all-coroners').trim().toLowerCase();
        let forms;
        if (rawForms === 'all-coroners' || rawForms === 'all' || rawForms === 'coroners') {
            forms = [...CORONER_FORMS];
        } else {
            forms = rawForms.split(',').map((s) => FORM_ALIASES[s.trim()] || s.trim()).filter(Boolean);
            if (forms.includes('all-coroners')) forms = [...CORONER_FORMS];
        }
        forms = [...new Set(forms)];
        if (forms.length === 0) return res.status(400).json({ success: false, error: 'No report types selected.' });

        const monthRe = /^\d{4}-(0[1-9]|1[0-2])$/;
        const from = String(req.query.from || '').trim();
        const to = String(req.query.to || '').trim();
        if ((from && !monthRe.test(from)) || (to && !monthRe.test(to))) {
            return res.status(400).json({ success: false, error: 'from/to must be YYYY-MM.' });
        }
        if (from && to && from > to) return res.status(400).json({ success: false, error: 'from must not be after to.' });

        const formSet = new Set(forms);
        const counts = new Map(); // person -> Map(month -> n)
        let skippedNoTimestamp = 0;
        if (existsSync(REPORTS_DIR)) {
            for (const author of readdirSync(REPORTS_DIR)) {
                const authorDir = join(REPORTS_DIR, author);
                let files = [];
                try {
                    if (!existsSync(authorDir)) continue;
                    files = readdirSync(authorDir).filter((name) => name.endsWith('.json'));
                } catch { continue; }
                for (const file of files) {
                    const payload = readSavedReport(author, file.slice(0, -5));
                    const report = payload?.report;
                    if (!report || typeof report !== 'object') continue;
                    if (!formSet.has(String(report.formId || ''))) continue;
                    const t = Number(report.timestamp) || 0;
                    if (!t) { skippedNoTimestamp++; continue; }
                    const d = new Date(t);
                    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
                    if ((from && month < from) || (to && month > to)) continue;
                    const data = report.data || {};
                    const person = String(data.coronerEmployee || data.phmcEmployee || report.authorName || author || '')
                        .replace(/\s+/g, ' ').trim() || 'Unknown';
                    if (!counts.has(person)) counts.set(person, new Map());
                    const pm = counts.get(person);
                    pm.set(month, (pm.get(month) || 0) + 1);
                }
            }
        }

        // Month axis: explicit from..to range when both are given, else the
        // months actually observed in the matching reports.
        let months = [];
        if (from && to) {
            let [y, m] = from.split('-').map(Number);
            const [ey, em] = to.split('-').map(Number);
            let guard = 0;
            while ((y < ey || (y === ey && m <= em)) && guard++ < 36) {
                months.push(`${y}-${String(m).padStart(2, '0')}`);
                if (++m > 12) { m = 1; y++; }
            }
        } else {
            const seen = new Set();
            for (const pm of counts.values()) for (const k of pm.keys()) seen.add(k);
            months = [...seen].sort();
            if (from) months = months.filter((k) => k >= from);
            if (to) months = months.filter((k) => k <= to);
        }

        const people = [...counts.entries()]
            .map(([name, pm]) => {
                const c = {};
                let total = 0;
                for (const k of months) {
                    const n = pm.get(k) || 0;
                    c[k] = n;
                    total += n;
                }
                return { name, counts: c, total };
            })
            .filter((p) => p.total > 0)
            .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

        const monthTotals = {};
        for (const k of months) monthTotals[k] = 0;
        for (const p of people) for (const k of months) monthTotals[k] += p.counts[k];
        const grandTotal = people.reduce((s, p) => s + p.total, 0);

        return res.json({
            success: true,
            forms,
            from: from || months[0] || null,
            to: to || months[months.length - 1] || null,
            months,
            people,
            monthTotals,
            grandTotal,
            skippedNoTimestamp,
        });
    } catch (err) {
        console.error('[MORGUE-API] Attribution error:', err.message);
        return res.status(500).json({ success: false, error: 'Attribution failed.' });
    }
});

app.get('/api/reports/:author/:key', validateApiKey, rateLimiter, (req, res) => {
    const payload = readSavedReport(req.params.author, req.params.key);
    if (!payload) return res.status(404).json({ success: false, error: 'Report not found.' });
    return res.json({ success: true, report: payload.report, bbCode: payload.bbCode || '' });
});

app.post('/api/reports', validateApiKey, rateLimiter, (req, res) => {
    try {
        const { author, key, report, bbCode = '' } = req.body || {};
        if (!author || !key || !report || typeof report !== 'object' || Array.isArray(report)) {
            return res.status(400).json({ success: false, error: 'author, key and report are required.' });
        }
        const payload = writeSavedReport(author, key, report, bbCode);
        return res.json({ success: true, report: reportSummary(payload) });
    } catch (err) {
        console.error('[MORGUE-API] Saved report write error:', err.message);
        return res.status(500).json({ success: false, error: 'Report write failed.' });
    }
});

app.delete('/api/reports/:author/:key', validateApiKey, rateLimiter, (req, res) => {
    const target = reportFile(req.params.author, req.params.key);
    if (!target || !existsSync(target.file)) return res.status(404).json({ success: false, error: 'Report not found.' });
    try {
        rmSync(target.file, { force: true });
        bumpReportsDataVersion();
        return res.json({ success: true });
    } catch (err) {
        console.error('[MORGUE-API] Saved report delete error:', err.message);
        return res.status(500).json({ success: false, error: 'Report delete failed.' });
    }
});

app.get('/api/reports/coroner-stats', validateApiKey, rateLimiter, (req, res) => {
    // 3b-4: field-level aggregates for the coroner weekly/monthly/yearly
    // summaries. Scans the local VPS store (never RTDB egress) filtered by
    // report.timestamp in [start, end] (ms). Classification mirrors the legacy
    // Functions RTDB loop exactly (coroner-report / coroner_email /
    // mass-ftality-test). Location matching + agency URL resolution stay in
    // Functions; this endpoint returns raw place/department value counts.
    try {
        const start = Number(req.query.start) || 0;
        const end = Number(req.query.end) || Date.now();
        if (end < start) return res.status(400).json({ success: false, error: 'end must be >= start.' });
        const stats = {
            totalReports: 0,
            reportBreakdown: {},
            topUsers: {},
            coronerReports: { total: 0, mannerOfDeath: {}, placeOfDeathRaw: {} },
            coronerEmails: { total: 0, departments: {} },
            massFatalities: { total: 0, locations: {}, totalDecedents: 0, reports: [] },
        };
        if (existsSync(REPORTS_DIR)) {
            for (const author of readdirSync(REPORTS_DIR)) {
                const authorDir = join(REPORTS_DIR, author);
                let files = [];
                try {
                    if (!existsSync(authorDir)) continue;
                    files = readdirSync(authorDir).filter(name => name.endsWith('.json'));
                } catch (readErr) {
                    console.warn(`[MORGUE-API] Skipping unreadable author dir ${author}:`, readErr.message);
                    continue;
                }
                for (const file of files) {
                    const payload = readSavedReport(author, file.slice(0, -5));
                    const report = payload?.report;
                    if (!report || typeof report !== 'object') continue;
                    const timestamp = Number(report.timestamp) || 0;
                    if (!timestamp || timestamp < start || timestamp > end) continue;
                    const data = (report.data && typeof report.data === 'object') ? report.data : report;
                    const formId = report.formId || data.formId;
                    const displayAuthor = report.authorName || author || 'Unknown';
                    stats.totalReports++;
                    stats.reportBreakdown[formId || 'unknown'] = (stats.reportBreakdown[formId || 'unknown'] || 0) + 1;
                    stats.topUsers[displayAuthor] = (stats.topUsers[displayAuthor] || 0) + 1;
                    let reportType = 'unknown';
                    if (formId === 'coroner-report' || (!formId && data.mannerOfDeath)) reportType = 'coroner-report';
                    else if (formId === 'coroner_email') reportType = 'coroner_email';
                    else if (formId === 'mass-ftality-test') reportType = 'mass-fatality';
                    if (reportType === 'coroner-report') {
                        stats.coronerReports.total++;
                        const manner = data.mannerOfDeath || 'Undetermined';
                        stats.coronerReports.mannerOfDeath[manner] = (stats.coronerReports.mannerOfDeath[manner] || 0) + 1;
                        const place = data.placeOfDeath || 'Unknown';
                        stats.coronerReports.placeOfDeathRaw[place] = (stats.coronerReports.placeOfDeathRaw[place] || 0) + 1;
                    } else if (reportType === 'coroner_email') {
                        stats.coronerEmails.total++;
                        const rawDept = (typeof data.department === 'object' && data.department !== null) ? data.department.value : data.department;
                        const dept = rawDept || 'Unknown';
                        stats.coronerEmails.departments[dept] = (stats.coronerEmails.departments[dept] || 0) + 1;
                    } else if (reportType === 'mass-fatality') {
                        stats.massFatalities.total++;
                        const location = data.location || report.originalKey || 'Unknown Location';
                        stats.massFatalities.locations[location] = (stats.massFatalities.locations[location] || 0) + 1;
                        let decedentCount = 0;
                        if (data.decedentCount) {
                            decedentCount = Number(data.decedentCount) || 0;
                        } else if (report.originalKey) {
                            const match = String(report.originalKey).match(/\(x(\d+)\)/);
                            if (match && match[1]) decedentCount = Number(match[1]);
                        }
                        stats.massFatalities.totalDecedents += decedentCount;
                        stats.massFatalities.reports.push({
                            key: payload.key,
                            originalKey: report.originalKey || 'Untitled',
                            title: report.originalKey || 'Untitled',
                            decedents: decedentCount,
                            author,
                        });
                    }
                }
            }
        }
        return res.json({ success: true, start, end, ...stats });
    } catch (err) {
        console.error('[MORGUE-API] Coroner stats error:', err.message);
        return res.status(500).json({ success: false, error: 'Coroner stats failed.' });
    }
});

app.get('/api/reports/stats', validateApiKey, rateLimiter, (_req, res) => {
    try {
        let total = 0;
        let authors = 0;
        const byForm = {};
        const byAuthor = {};
        const byAuthorForm = {};
        const byAuthorNameForm = {};
        const byMonth = {};
        const heat = Array.from({ length: 7 }, () => new Array(24).fill(0));
        if (existsSync(REPORTS_DIR)) {
            for (const author of readdirSync(REPORTS_DIR)) {
                const authorDir = join(REPORTS_DIR, author);
                if (!existsSync(authorDir)) continue;
                // Leadership-excluded authors (see services/statsExclusions.js) —
                // skipped here so byForm/byAuthor/byMonth/heat/total stay consistent.
                if (isExcludedAuthor(author)) continue;
                const files = readdirSync(authorDir).filter(name => name.endsWith('.json'));
                if (files.length === 0) continue;
                authors++;
                for (const file of files) {
                    const payload = readSavedReport(author, file.slice(0, -5));
                    const formId = payload?.report?.formId || 'unknown';
                    const displayAuthor = payload?.report?.authorName || author;
                    byForm[formId] = (byForm[formId] || 0) + 1;
                    byAuthor[author] = (byAuthor[author] || 0) + 1;
                    if (!byAuthorForm[author]) byAuthorForm[author] = {};
                    byAuthorForm[author][formId] = (byAuthorForm[author][formId] || 0) + 1;
                    if (!byAuthorNameForm[displayAuthor]) byAuthorNameForm[displayAuthor] = {};
                    byAuthorNameForm[displayAuthor][formId] = (byAuthorNameForm[displayAuthor][formId] || 0) + 1;
                    const timestamp = Number(payload?.report?.timestamp) || 0;
                    if (timestamp) {
                        const date = new Date(timestamp);
                        const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
                        byMonth[month] = (byMonth[month] || 0) + 1;
                        heat[date.getUTCDay()][date.getUTCHours()]++;
                    }
                    total++;
                }
            }
        }
        return res.json({ success: true, total, authors, byForm, byAuthor, byAuthorForm, byAuthorNameForm, byMonth, heat });
    } catch (err) {
        console.error('[MORGUE-API] Saved report stats error:', err.message);
        return res.status(500).json({ success: false, error: 'Report stats failed.' });
    }
});

app.get('/api/reference/:dataset', validateApiKey, rateLimiter, (req, res) => {
    const allowed = new Set(['agencies', 'locationData', 'verified_locations']);
    const dataset = String(req.params.dataset || '');
    if (!allowed.has(dataset)) return res.status(404).json({ success: false, error: 'Reference dataset not found.' });
    const file = join(REFERENCE_DIR, `${dataset}.json`);
    if (!existsSync(file)) return res.status(404).json({ success: false, error: 'Reference dataset not synced.' });
    try {
        return res.json({ success: true, dataset, data: JSON.parse(readFileSync(file, 'utf8')) });
    } catch (err) {
        console.error('[MORGUE-API] Reference dataset read error:', err.message);
        return res.status(500).json({ success: false, error: 'Reference dataset read failed.' });
    }
});

app.post('/api/reports/backup', validateApiKey, rateLimiter, (_req, res) => {
    try {
        const backupId = `reports-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        const backupFile = join(REPORT_BACKUP_DIR, `${backupId}.json`);
        const reports = [];
        if (existsSync(REPORTS_DIR)) {
            for (const author of readdirSync(REPORTS_DIR)) {
                const dir = join(REPORTS_DIR, author);
                if (!existsSync(dir)) continue;
                for (const file of readdirSync(dir)) {
                    if (!file.endsWith('.json')) continue;
                    const payload = readSavedReport(author, file.slice(0, -5));
                    if (payload) reports.push(payload);
                }
            }
        }
        mkdirSync(REPORT_BACKUP_DIR, { recursive: true });
        writeFileSync(backupFile, JSON.stringify({ backupId, createdAt: new Date().toISOString(), reports }), 'utf8');
        return res.json({ success: true, backupId, count: reports.length });
    } catch (err) {
        console.error('[MORGUE-API] Report backup error:', err.message);
        return res.status(500).json({ success: false, error: 'Report backup failed.' });
    }
});

app.post('/api/reports/restore', validateApiKey, rateLimiter, (req, res) => {
    try {
        const backupId = safeReportSegment(req.body?.backupId);
        if (!backupId || req.body?.confirm !== true) return res.status(400).json({ success: false, error: 'backupId and confirm=true are required.' });
        const file = join(REPORT_BACKUP_DIR, `${backupId}.json`);
        if (!existsSync(file)) return res.status(404).json({ success: false, error: 'Backup not found.' });
        const backup = JSON.parse(readFileSync(file, 'utf8'));
        const reports = Array.isArray(backup.reports) ? backup.reports : [];
        for (const payload of reports) writeSavedReport(payload.author, payload.key, payload.report, payload.bbCode || '', { bumpVersion: false });
        bumpReportsDataVersion();
        return res.json({ success: true, restored: reports.length, backupId });
    } catch (err) {
        console.error('[MORGUE-API] Report restore error:', err.message);
        return res.status(500).json({ success: false, error: 'Report restore failed.' });
    }
});

// ── 404 handler (+ unknown-path enumeration strike) ──
// Junk API scanners cycle through many distinct nonexistent endpoints
// (/api/status, /api/v1/me/, /api/server/version, ...) that no single pattern
// catches. Cycling N DISTINCT unknown paths inside the window is a scanner
// signature -> instant permanent ban. Repeat-hammering ONE missing path is a
// buggy client, not an attacker, so only distinct paths count.
//
// On top of that: ANY keyless hit on an unmapped /api/* route bans instantly.
// All real endpoints live under /api/* and the only keyless 200s are
// /api/health + /api/version — so a keyless /api/* 404 is never legitimate
// traffic. Keyed callers (version drift, bad caseIds) and trusted IPs stay
// exempt, and non-/api/* junk (/, /favicon.ico) is ignored so uptime monitors
// and stray browsers can't self-ban.
const UNKNOWN_PATH_WINDOW_MS = 10 * 60 * 1000;
const UNKNOWN_PATH_BAN_COUNT = 12;
const unknownPathMap = new Map(); // ip -> { start: ts, paths: Set(path) }

app.use((req, res) => {
    const ip = req.clientIp || req.ip || 'unknown';
    if (!req.hasValidApiKey && !isIpBanned(ip) && !isTrustedIp(ip)) {
        // Instant ban: keyless 404 on an unmapped /api/* route.
        if (req.path.startsWith('/api/')) {
            console.warn(
                `[MORGUE-API] [WARN] UNKNOWN-ROUTE ip=${ip} hit unmapped ${req.method} ${req.path} keyless — banning permanently`
            );
            registerSuspiciousRequest(ip, 'unknown-api-route', true);
        }
        const now = Date.now();
        let entry = unknownPathMap.get(ip);
        if (!entry || now - entry.start > UNKNOWN_PATH_WINDOW_MS) {
            entry = { start: now, paths: new Set() };
            unknownPathMap.set(ip, entry);
        }
        entry.paths.add(`${req.method} ${req.path}`);
        if (unknownPathMap.size > 500) {
            // Opportunistic prune so abandoned scanners don't grow the map.
            for (const [k, v] of unknownPathMap) {
                if (now - v.start > UNKNOWN_PATH_WINDOW_MS) unknownPathMap.delete(k);
            }
        }
        if (entry.paths.size >= UNKNOWN_PATH_BAN_COUNT) {
            console.warn(
                `[MORGUE-API] [WARN] ENUMERATOR ip=${ip} hit ${entry.paths.size} distinct unknown API paths ` +
                `in ${Math.round((now - entry.start) / 1000)}s — banning permanently`
            );
            registerSuspiciousRequest(ip, 'SCAN-path-enumeration', true);
            unknownPathMap.delete(ip);
        }
    }
    res.status(404).json({
        success: false,
        error: 'Not found',
        message: `Route ${req.method} ${req.path} not found.`,
    });
});

// ──────────────────────────────────────────
// Start server
// ──────────────────────────────────────────
// MORGUE_API_BIND defaults to all interfaces so the tailnet dev proxy can reach
// it; the host firewall (ufw) is what keeps port 3001 off the public internet
// (only 80 → nginx → 127.0.0.1:3001 is public). Set MORGUE_API_BIND=127.0.0.1
// to bind loopback only.
const BIND_ADDRESS = process.env.MORGUE_API_BIND || '0.0.0.0';
const server = app.listen(PORT, BIND_ADDRESS, () => {
    // Load persisted IP bans / strike counts so they survive restarts.
    loadBanState();
    console.log('═══════════════════════════════════════════');
    console.log(`[MORGUE-API] Server running on ${BIND_ADDRESS}:${PORT}`);
    console.log(`[MORGUE-API] Endpoint:     http://${BIND_ADDRESS}:${PORT}/api/morgue`);
    console.log(`[MORGUE-API] Health:       http://${BIND_ADDRESS}:${PORT}/api/health`);
    console.log(`[MORGUE-API] Local data:   ${MORGUE_DATA_PATH}`);
    console.log(`[MORGUE-API] Write API:    PUT /api/morgue/records/:caseId`);
    console.log(`[MORGUE-API] Data source:  LOCAL FILE (${MORGUE_DATA_PATH}) — Firebase RTDB deprecated for reads`);
    console.log('═══════════════════════════════════════════');
});

// ── Graceful shutdown ──
function shutdown(signal) {
    console.log(`\n[MORGUE-API] ${signal} received. Shutting down...`);
    server.close(() => {
        console.log('[MORGUE-API] Server closed.');
        process.exit(0);
    });
    setTimeout(() => {
        console.error('[MORGUE-API] Forced shutdown after timeout.');
        process.exit(1);
    }, 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
