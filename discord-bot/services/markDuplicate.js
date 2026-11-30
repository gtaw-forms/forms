/**
 * Mark-duplicate core — shared by the single V2 panel, mass V2 panel,
 * legacy mass panel and /mark-duplicate.
 *
 * A duplicate request is a LIVE request (assigned, not examined) whose
 * decedents were already completed under earlier cases (seen live: #564
 * re-requested Anthony Sorrentino + Charles Gaeta, already completed as
 * #559 + #560). Marking it:
 *   1. posts a DUPLICATE notice to the case thread (f=266),
 *   2. marks the request (and every body on it) skipped with a skipReason,
 *   3. frees every assigned ME in the rotation tracker.
 *
 * Whole-request only by design: the outstanding/dashboard lists only honor
 * top-level terminal states, so a per-body skip would leave the body listed
 * as outstanding. Entire collections are marked or nothing is.
 *
 * Errors come back as {ok:false} instead of throwing (deferred interactions
 * must always be able to answer).
 */
import { clearAssignment } from './autopsyRotation.js';
import { getForumClient } from './forumClient.js';

const TERMINAL = new Set(['dry_run', 'skipped', 'cancelled', 'denied']);

function cleanStr(v) {
    return String(v ?? '').trim();
}

/**
 * @param {object} opts
 * @param {object} opts.db — Firebase database
 * @param {string|number} opts.topicId — autopsy-requested/<id> key
 * @param {string} opts.duplicateOf — required: the original case(s), e.g. "Case #559 + #560"
 * @param {string} [opts.note] — optional supervisor note, posted to the thread
 * @param {string} [opts.markedBy] — Discord tag / name for the audit trail
 * @param {string} [opts.basePath] — default 'autopsy-requested'
 * @param {object} [opts.forumClient] — override (tests); defaults to the shared client
 * @param {boolean} [opts.dryRun] — validate + preview only, no writes of any kind
 * @returns {Promise<{ok:boolean, ...}>}
 */
export async function performMarkDuplicate({
    db,
    topicId,
    duplicateOf = '',
    note = '',
    markedBy = 'Supervisor',
    basePath = 'autopsy-requested',
    forumClient = null,
    dryRun = false,
} = {}) {
    const dup = cleanStr(duplicateOf);
    if (!db || !topicId) return { ok: false, error: 'Missing db or request id' };
    if (!dup) return { ok: false, error: 'Name the original case(s) — e.g. "Case #559 + #560"' };

    const key = String(topicId);
    let entry;
    try {
        entry = ((await db.ref(`${basePath}/${key}`).once('value')).val()) || null;
    } catch (err) {
        return { ok: false, error: `Could not load request #${key}: ${err.message}` };
    }
    if (!entry || typeof entry !== 'object') return { ok: false, error: `No autopsy request found for #${key}` };
    if (entry.completedAt) return { ok: false, error: 'This request is already completed — it cannot be marked duplicate' };
    if (TERMINAL.has(cleanStr(entry.caseState).toLowerCase())) {
        return { ok: false, error: `This request is already ${cleanStr(entry.caseState).toLowerCase()} — nothing to mark` };
    }

    const isMulti = cleanStr(entry.caseState) === 'multi' && entry.cases && typeof entry.cases === 'object';
    const bodyRecs = isMulti
        ? Object.entries(entry.cases)
            .filter(([ci]) => /^\d+$/.test(ci))
            .map(([ci, rec]) => ({ ci, rec: rec || {} }))
            .filter(({ rec }) => !rec.completedAt && !TERMINAL.has(cleanStr(rec.caseState).toLowerCase()))
        : [{ ci: null, rec: entry }];
    if (bodyRecs.length === 0) return { ok: false, error: 'Every body on this request is already completed or skipped — nothing to mark' };

    const bodies = bodyRecs.map(({ rec }) => ({ name: cleanStr(rec.name) || cleanStr(entry.name) || 'Unknown', ooc: cleanStr(rec.oocName) || cleanStr(entry.oocName) }));
    const mes = [...new Set(bodyRecs.map(({ rec }) => cleanStr(rec.assignedTo)).filter(Boolean))];
    const caseNumber = cleanStr(entry.caseNum || entry.caseNumber);
    const caseTitle = cleanStr(entry.caseTitle || entry.title);
    const caseTopicId = cleanStr(entry.caseTopicId) || (/^\d+$/.test(key) ? key : '');
    const baseUrl = process.env.FORUM_BASE_URL || 'https://phmc.gta.world';
    const caseUrl = entry.caseUrl || (caseTopicId ? `${baseUrl}/viewtopic.php?t=${caseTopicId}` : null);

    const stamp = new Date().toISOString();
    const skipReason = `DUPLICATE of ${dup} (marked by ${cleanStr(markedBy) || 'Supervisor'})`;
    const threadBb = [
        '[b]Marked as DUPLICATE[/b]',
        `[b]Duplicate of:[/b] ${dup}`,
        `[b]Bodies:[/b] ${bodies.map((b) => (b.ooc ? `${b.name} ((${b.ooc}))` : b.name)).join(', ')}`,
        `[b]Marked by:[/b] ${cleanStr(markedBy) || 'Supervisor'}`,
        cleanStr(note) ? `[b]Note:[/b] ${cleanStr(note)}` : '',
        '[i]No action required on this thread — the original case(s) stand as the record of truth.[/i]',
    ].filter(Boolean).join('\n');

    let threadUrl = null;
    let threadOk = false;
    if (!dryRun && caseTopicId) {
        try {
            const forum = forumClient || getForumClient();
            await forum.ensureBrowser();
            await forum.login(process.env.FORUM_USERNAME, process.env.FORUM_PASSWORD, { baseUrl });
            const res = await forum.replyToTopic(caseTopicId, 266, threadBb, { dryRun: false, baseUrl }).catch((err) => {
                console.warn(`[DUPLICATE] Thread reply failed for #${key}: ${err.message}`);
                return { ok: false };
            });
            threadOk = !!(res && res.ok);
            threadUrl = (res && res.url) || null;
        } catch (err) {
            console.warn(`[DUPLICATE] Thread reply failed for #${key}: ${err.message}`);
        }
    }

    if (!dryRun) {
        const updates = {
            caseState: 'skipped',
            skippedAt: stamp,
            skippedBy: `duplicate-mark (${cleanStr(markedBy) || 'Supervisor'})`,
            skipReason,
        };
        try {
            await db.ref(`${basePath}/${key}`).update(updates);
            if (isMulti) {
                for (const { ci } of bodyRecs) {
                    await db.ref(`${basePath}/${key}/cases/${ci}`).update({
                        caseState: 'skipped', skippedAt: stamp, skipReason,
                    }).catch((err) => console.warn(`[DUPLICATE] Body ${ci} skip failed: ${err.message}`));
                }
            }
        } catch (err) {
            return { ok: false, error: `Firebase skip failed: ${err.message}`, threadUrl, threadOk };
        }
        for (const me of mes) {
            await clearAssignment(db, me, key).catch((err) => {
                console.warn(`[DUPLICATE] Rotation clear failed for ${me}: ${err.message}`);
            });
        }
    }

    console.log(`[DUPLICATE] #${key} marked duplicate of ${dup} by ${markedBy}${dryRun ? ' [DRY]' : ''} (thread: ${threadOk ? 'posted' : 'skipped/failed'})`);
    return {
        ok: true, dryRun, topicId: key, caseNumber, caseTitle, caseUrl,
        bodies, mes, duplicateOf: dup, markedBy: cleanStr(markedBy) || 'Supervisor',
        note: cleanStr(note), threadUrl, threadOk,
    };
}
