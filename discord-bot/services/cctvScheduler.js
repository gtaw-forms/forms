/**
 * CCTV Scheduler — runs fetch-all.cjs daily and posts results to bot-spam.
 *
 * Daily cadence (was 6-hourly): footage logs are incremental by ID so nothing
 * is lost between runs, and manual checks via the frontend API cover gaps.
 * The script runs fetch-all.cjs --headless, waits for it to complete,
 * then sends a summary message to the bot log channel.
 *
 * Restart-safe: the last attempt is persisted to
 * `discord-bot/data/cctv-last-fetch.json` (env override CCTV_STATE_PATH) and the
 * next run is scheduled from it. Restarting the bot no longer forces a fetch;
 * an interrupted run ("running" left behind by a crash) retries after the boot
 * settle, and a failed run retries after an hour instead of a full day.
 *
 * Manual fetches via the frontend API are independent of this timer.
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendLogMessage } from './logChannel.js';
import { registerTick, unregisterTick } from './scheduler.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = '/opt/phmc-bot/cctv-script';
const FETCH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours (daily)
const RETRY_DELAY_MS = 60 * 60 * 1000;         // failed run: retry in 1h
const BOOT_SETTLE_MS = 5 * 60 * 1000;          // let startup Playwright tasks settle

const STATE_PATH = process.env.CCTV_STATE_PATH || join(__dirname, '..', 'data', 'cctv-last-fetch.json');

let _registered = false;

function readState() {
    try {
        const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function writeState(patch) {
    try {
        fs.mkdirSync(dirname(STATE_PATH), { recursive: true });
        const next = { ...readState(), ...patch };
        const tmp = STATE_PATH + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
        fs.renameSync(tmp, STATE_PATH);
    } catch (err) {
        console.warn('[CCTV] State write failed:', err.message);
    }
}

/**
 * Start the CCTV fetch scheduler.
 * Called once from index.js on bot ready.
 */
export function startCctvScheduler() {
    if (_registered) {
        console.log('[CCTV] Scheduler already running.');
        return;
    }

    const state = readState();
    const now = Date.now();
    const lastAttempt = Number(state.lastAttemptAt) || 0;
    // A "running" marker at boot means the previous process died mid-fetch.
    const interrupted = state.lastStatus === 'running';
    const failed = state.lastStatus === 'error' || state.lastStatus === 'timeout';

    let dueAt = now;
    if (lastAttempt && !interrupted) {
        dueAt = lastAttempt + (failed ? RETRY_DELAY_MS : FETCH_INTERVAL_MS);
    }
    const delay = Math.max(BOOT_SETTLE_MS, dueAt - now);
    const nextInH = (delay / 3600000).toFixed(1);

    if (interrupted) {
        console.log(`[CCTV] Previous run was interrupted — retrying in ${nextInH}h.`);
    } else if (!lastAttempt) {
        console.log(`[CCTV] No previous run recorded — first fetch in ${nextInH}h.`);
    } else if (failed) {
        const ageH = ((now - lastAttempt) / 3600000).toFixed(1);
        console.log(`[CCTV] Last run ${state.lastStatus} ${ageH}h ago — retrying in ${nextInH}h.`);
    } else {
        const ageH = ((now - lastAttempt) / 3600000).toFixed(1);
        console.log(`[CCTV] Last attempt ${ageH}h ago — next fetch in ${nextInH}h (no boot fetch).`);
    }

    // One tick owns the cadence: first fire after the persisted delay, then
    // every 24h. runAtStart stays false so startScheduler() cannot re-arm it.
    registerTick('cctv-fetch', {
        intervalMs: FETCH_INTERVAL_MS,
        runAtStart: false,
        initialDelayMs: delay,
        fn: () => runCctvFetch(),
    });
    _registered = true;
}

/**
 * Stop the scheduler (cleanup on shutdown).
 */
export function stopCctvScheduler() {
    if (_registered) {
        unregisterTick('cctv-fetch');
        _registered = false;
    }
    console.log('[CCTV] Scheduler stopped.');
}

/**
 * Run fetch-all.cjs --headless and send the result to bot-spam.
 */
async function runCctvFetch() {
    const startTime = Date.now();
    writeState({ lastAttemptAt: startTime, lastStatus: 'running', lastError: null });
    console.log('[CCTV] Running scheduled fetch...');

    try {
        const child = spawn('node', ['fetch-all.cjs', '--headless'], {
            cwd: SCRIPT_PATH,
            stdio: ['ignore', 'pipe', 'pipe'],
            // Own process group so we can kill the whole tree on timeout —
            // SIGTERM to the node wrapper alone orphans the headless-browser
            // grandchildren, which leak RAM on this small (1.8GB, no-swap) box.
            detached: true,
        });

        let stdout = '';
        child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk) => { stdout += chunk.toString(); }); // merge stderr too

        const killTree = () => {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        };

        const exitCode = await new Promise((resolve) => {
            const timeout = setTimeout(() => {
                killTree();
                resolve('TIMEOUT');
            }, 150_000); // 2.5 min timeout
            child.on('close', (code) => {
                clearTimeout(timeout);
                killTree(); // sweep any lingering browser grandchildren
                resolve(code);
            });
        });

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        // Self-diagnosis: keep the tail so a dead/empty run arrives with its
        // own cause attached instead of a bare "?/? cameras".
        const outTail = String(stdout || '').trim().split('\n').slice(-15).join('\n') || '(no output captured)';
        const exitDesc = exitCode === 'TIMEOUT' ? 'TIMEOUT (killed after 150s)' : `exit code ${exitCode}`;

        if (exitCode === 'TIMEOUT') {
            console.warn(`[CCTV] Scheduled fetch timed out after 150s\n--- output tail ---\n${outTail}`);
            writeState({ lastStatus: 'timeout', lastFinishedAt: Date.now(), lastDurationMs: Date.now() - startTime });
            sendLogMessage(`[CCTV] Scheduled fetch timed out after 150s.\n\`\`\`\n${outTail.slice(0, 1500)}\n\`\`\``);
            return;
        }

        // Parse summary from stdout (try multiple patterns for robustness)
        const newEntriesMatch = stdout.match(/[Nn]ew.*[Tt]otal.*lines:\s+(\d+)/);
        const newEntries = newEntriesMatch ? parseInt(newEntriesMatch[1], 10) : 0;
        const failedMatch = stdout.match(/[Ff]ailed:\s+(\d+)/);
        const failed = failedMatch ? parseInt(failedMatch[1], 10) : 0;
        const successMatch = stdout.match(/[Cc]ameras fetched:\s*(\d+)\s*\/\s*(\d+)/);
        const successCount = successMatch ? successMatch[1] : '?';
        const totalCameras = successMatch ? successMatch[2] : '?';

        const message = [
            `[CCTV] Logs fetched — ${newEntries} new entries across ${successCount}/${totalCameras} cameras`,
            failed > 0 ? ` (${failed} failed)` : '',
            ` | ${elapsed}s`,
        ].filter(Boolean).join('');

        console.log(message);
        writeState({
            lastStatus: exitCode === 0 ? 'ok' : 'error',
            lastFinishedAt: Date.now(),
            lastDurationMs: Date.now() - startTime,
            lastSummary: message.slice(0, 300),
            ...(exitCode === 0 ? {} : { lastError: exitDesc }),
        });

        // Brief summary for Discord (avoid spam with full camera list)
        let detail = `**CCTV Logs Fetched**\n\`${newEntries}\` new entries | \`${elapsed}s\` | \`${successCount}/${totalCameras}\` cameras`;
        // Unparseable run (crash / empty output / non-zero exit): attach the
        // exit code + output tail so the cause is visible without VPS access.
        if (!successMatch || exitCode !== 0) {
            const diag = `\n\`exit: ${exitDesc}\`\n\`\`\`\n${outTail.slice(0, 1500)}\n\`\`\``;
            detail += diag;
            console.warn(`[CCTV] Unparseable run (${exitDesc})\n--- output tail ---\n${outTail}`);
        }
        // Only add cameras that got new entries
        if (newEntries > 0) {
            const cameraLines = stdout.split('\n').filter(l => l.includes('#') && l.includes('stored'));
            const activeCameras = cameraLines.filter(l => l.includes('new entries'));
            if (activeCameras.length > 0) {
                detail += '\n```';
                activeCameras.slice(0, 5).forEach(l => {
                    const clean = l.trim().replace(/─/g, '');
                    if (clean) detail += `\n${clean}`;
                });
                if (activeCameras.length > 5) detail += `\n...and ${activeCameras.length - 5} more`;
                detail += '\n```';
            }
        }

        sendLogMessage(detail);

    } catch (err) {
        console.error('[CCTV] Scheduled fetch error:', err.message);
        writeState({
            lastStatus: 'error',
            lastError: String(err.message || err).slice(0, 300),
            lastFinishedAt: Date.now(),
            lastDurationMs: Date.now() - startTime,
        });
        sendLogMessage(`[CCTV] Fetch error: ${err.message}`);
    }
}
