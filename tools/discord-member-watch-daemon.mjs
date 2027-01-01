#!/usr/bin/env node
/**
 * discord-member-watch-daemon.mjs - feeds PHMC Discord member-watch results
 * directly into the current OpenChamber session (no scheduled tasks, no new
 * sessions).
 *
 * Every 60 seconds it runs tools/discord-member-watch.mjs and, only when that
 * prints new joins / role changes, posts the output as a prompt into the
 * target OpenChamber session via the local desktop API. Pending messages are
 * persisted so a temporary OpenChamber outage does not lose them.
 *
 * Usage:
 *   node tools/discord-member-watch-daemon.mjs [--session <id>] [--directory <path>]
 *   node tools/discord-member-watch-daemon.mjs --status
 *   node tools/discord-member-watch-daemon.mjs --stop
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, statSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const WATCHER = resolve(HERE, 'discord-member-watch.mjs');
const STATE_DIR = resolve(REPO_ROOT, 'discord-bot', 'data', 'member-watch');
const PID_FILE = resolve(STATE_DIR, 'daemon.pid');
const PENDING_FILE = resolve(STATE_DIR, 'pending-feed.json');
const LOG_FILE = resolve(STATE_DIR, 'daemon.log');
const PORT = Number(process.env.OPENCHAMBER_PORT || 57123);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const POLL_MS = 60 * 1000;
const MAX_LOG_BYTES = 1024 * 1024;

const args = process.argv.slice(2);
function argValue(name) {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : '';
}

mkdirSync(STATE_DIR, { recursive: true });

function log(message) {
    try {
        if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > MAX_LOG_BYTES) {
            writeFileSync(LOG_FILE, '', 'utf8');
        }
        appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf8');
    } catch { /* best effort */ }
}

function readPid() {
    try {
        return Number(readFileSync(PID_FILE, 'utf8').trim()) || 0;
    } catch {
        return 0;
    }
}

function isAlive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

if (args.includes('--status')) {
    const pid = readPid();
    console.log(pid && isAlive(pid) ? `running (pid ${pid})` : 'not running');
    process.exit(0);
}

if (args.includes('--stop')) {
    const pid = readPid();
    if (pid && isAlive(pid)) {
        try { process.kill(pid); } catch { /* already gone */ }
        try { unlinkSync(PID_FILE); } catch { /* ignore */ }
        console.log(`stopped (pid ${pid})`);
    } else {
        console.log('not running');
    }
    process.exit(0);
}

const existingPid = readPid();
if (existingPid && existingPid !== process.pid && isAlive(existingPid)) {
    console.error(`member-watch daemon already running (pid ${existingPid})`);
    process.exit(1);
}
writeFileSync(PID_FILE, String(process.pid), 'utf8');

const SESSION_ID = argValue('--session') || process.env.OPENCODE_SESSION_ID || '';
const DIRECTORY = argValue('--directory') || REPO_ROOT;
if (!SESSION_ID) {
    log('no session id (pass --session or set OPENCODE_SESSION_ID)');
    console.error('No session id: pass --session <id> or set OPENCODE_SESSION_ID');
    try { unlinkSync(PID_FILE); } catch { /* ignore */ }
    process.exit(1);
}

let cachedClientToken = '';

function discoverClientToken() {
    try {
        const out = execFileSync(
            'powershell',
            ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='OpenChamber.exe'\" | Select-Object -ExpandProperty CommandLine"],
            { encoding: 'utf8', windowsHide: true, timeout: 15000 }
        );
        const m = out.match(/--openchamber-client-token=(oc_client_desktop_[A-Za-z0-9_-]+)/);
        return m?.[1] || '';
    } catch {
        return '';
    }
}

async function sendPrompt(prompt) {
    let token = cachedClientToken || discoverClientToken();
    cachedClientToken = token;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (!token) throw new Error('OpenChamber client token not found');
        const res = await fetch(`${BASE_URL}/api/openchamber/sessions/${encodeURIComponent(SESSION_ID)}/send`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ prompt, directory: DIRECTORY }),
            signal: AbortSignal.timeout(20000),
        });
        if (res.status === 401 && attempt === 0) {
            token = discoverClientToken();
            cachedClientToken = token;
            continue;
        }
        const text = await res.text().catch(() => '');
        if (!res.ok) throw new Error(`send -> HTTP ${res.status} ${text.slice(0, 200)}`);
        const data = text ? JSON.parse(text) : {};
        if (data?.promptError) throw new Error(`send prompt error: ${String(data.promptError).slice(0, 200)}`);
        return data;
    }
    throw new Error('send failed after token refresh');
}

function readPending() {
    try {
        if (!existsSync(PENDING_FILE)) return [];
        const parsed = JSON.parse(readFileSync(PENDING_FILE, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function writePending(queue) {
    const tmp = `${PENDING_FILE}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(queue, null, 2), 'utf8');
    try {
        renameSync(tmp, PENDING_FILE);
    } catch {
        writeFileSync(PENDING_FILE, JSON.stringify(queue, null, 2), 'utf8');
        try { unlinkSync(tmp); } catch { /* ignore */ }
    }
}

async function flushPending() {
    const queue = readPending();
    while (queue.length > 0) {
        const text = queue[0];
        await sendPrompt(text);
        queue.shift();
        writePending(queue);
        log(`posted ${text.length} chars to session ${SESSION_ID}`);
    }
}

function runWatcher() {
    return new Promise((resolvePromise) => {
        let child;
        try {
            child = spawn(process.execPath, [WATCHER], {
                cwd: REPO_ROOT,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            resolvePromise({ code: -1, out: '', err: String(err?.message || err) });
            return;
        }
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('error', (e) => resolvePromise({ code: -1, out: '', err: String(e?.message || e) }));
        child.on('close', (code) => resolvePromise({ code, out: out.trim(), err: err.trim() }));
    });
}

let busy = false;
let lastError = '';

async function tick() {
    if (busy) return;
    busy = true;
    try {
        const result = await runWatcher();
        if (result.code === 0 && result.out) {
            const queue = readPending();
            queue.push(result.out);
            writePending(queue);
            log(`change detected (${result.out.split('\n').length} lines)`);
        } else if (result.code !== 0) {
            const message = `watcher error exit=${result.code}: ${result.err.slice(0, 300)}`;
            if (message !== lastError) {
                log(message);
                lastError = message;
            }
        } else {
            lastError = '';
        }
        await flushPending();
    } catch (err) {
        const message = `tick error: ${err?.message || err}`;
        if (message !== lastError) {
            log(message);
            lastError = message;
        }
    } finally {
        busy = false;
    }
}

function scheduleNext() {
    const delay = POLL_MS - (Date.now() % POLL_MS);
    setTimeout(async () => {
        await tick();
        scheduleNext();
    }, delay);
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    try {
        process.on(sig, () => {
            log(`stopping on ${sig}`);
            try { if (readPid() === process.pid) unlinkSync(PID_FILE); } catch { /* ignore */ }
            process.exit(0);
        });
    } catch { /* unsupported signal on this platform */ }
}

log(`started pid=${process.pid} session=${SESSION_ID} port=${PORT}`);
tick().then(() => scheduleNext());
