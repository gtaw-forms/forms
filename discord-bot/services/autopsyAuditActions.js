/**
 * autopsyAuditActions.js - per-body audit embeds and supervisor decisions.
 *
 * One embed per submitted case/body. Approve is transactional
 * (pending/changes -> approved), files that body's DRDB and, when the whole
 * collection is resolved, releases it once. Changes/Reject need a reason and
 * return only that body. Shadow mode is a mirror: no audit state is written and
 * nothing is released.
 */

import { MessageFlags } from 'discord.js';
import { isAutopsyAuditor } from './permissions.js';
import { state } from './deployState.js';
import {
    AUDIT_ACTIONS,
    auditChannelId,
    auditMode,
    auditRoleId,
    bodyAuditStatus,
    buildAuditReasonModal,
    buildBodyAuditEmbed,
    buildBodyAuditRow,
    collectionAudit,
    collectionAuditState,
    auditCaseLabel,
    buildAuditLinkRow,
    parseAuditCustomId,
    AUDIT_PANEL_TTL_MS,
} from './autopsyAudit.js';

// Shadow mirror message ids (no audit state is written in shadow).
const shadowMessages = new Map();

const keyOf = (topicId, caseIdx) => `${topicId}:${caseIdx == null ? 'single' : caseIdx}`;
const auditPath = (topicId, caseIdx) => (caseIdx == null
    ? `autopsy-requested/${topicId}`
    : `autopsy-requested/${topicId}/cases/${caseIdx}`);

async function getDb() {
    const { default: firebase } = await import('./firebase.js');
    firebase.init();
    return firebase.db;
}

function roleMention() {
    return `<@&${auditRoleId()}>`;
}

function nameOf(user) {
    return user?.tag || user?.username || 'Supervisor';
}

// Four-eyes: a supervisor cannot decide their own submission. The only
// exception is the configured bot owner USER id (not the owner/supervisor role,
// which overlap by default), and it is logged loudly.
function isOwnerUser(interaction) {
    const ownerId = String(process.env.BOT_OWNER_ID || '').trim();
    return !!ownerId && interaction.user.id === ownerId;
}

async function ephemeral(interaction, content) {
    try {
        if (interaction.deferred || interaction.replied) await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch { /* interaction already closed */ }
}

/**
 * Post the pending-review embed after submit. `off` posts nothing; `shadow`
 * posts to the shadow channel with no state writes; `live` posts to the audit
 * channel and stores the message id on the audit record.
 */
export async function postBodyAudit({ db, mode, kind, topicId, caseIdx = null, entry, caseRec, round = 1 } = {}) {
    if (!db || !entry || mode === 'off') return null;
    const existingId = caseRec?.audit?.messageId || entry.audit?.messageId;
    const existingRound = Number(caseRec?.audit?.round || entry.audit?.round || 0);
    if (existingId && existingRound >= Number(round)) return null;
    if (mode === 'shadow') {
        const shadow = shadowMessages.get(keyOf(topicId, caseIdx));
        if (shadow && Number(shadow.round) >= Number(round)) return null;
    }
    const client = state.discordClient;
    if (!client) return null;
    const channelId = auditChannelId(mode);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || typeof channel.send !== 'function') {
        console.warn(`[AUDIT] channel ${channelId} unavailable - no embed posted for ${topicId}`);
        return null;
    }

    const bodyCount = entry.decedentCount
        || (entry.cases ? Object.keys(entry.cases).filter((k) => /^\d+$/.test(k)).length : null);
    const bodyIndex = caseIdx == null ? null : Number(caseIdx) + 1;
    const decedent = caseRec?.name || entry.name || '';
    const caseNumber = caseRec?.caseNum || entry.caseNum || '';
    const caseUrl = entry.caseUrl || entry.topicUrl || '';
    const embed = buildBodyAuditEmbed({
        kind,
        status: 'pending',
        topicId,
        caseIdx,
        round,
        caseNumber,
        caseTitle: caseRec?.caseTitle || entry.caseTitle || entry.title || '',
        decedent,
        ooc: caseRec?.oocName || entry.oocName || '',
        me: caseRec?.assignedTo || entry.assignedTo || '',
        deathType: caseRec?.deathType || entry.parsed?.deathType || '',
        bodyIndex,
        bodyCount,
        caseUrl,
        submittedAt: Date.now(),
    });
    const row = buildBodyAuditRow({
        kind,
        topicId,
        caseIdx,
        round,
        caseUrl,
        rejectLabel: kind === 'body' ? 'CANCEL BODY' : 'REJECT',
    });
    // The role lives in the PHMC guild; the trial channel is in the dev server,
    // where the mention cannot resolve. Fall back to plain text there.
    let mention = roleMention();
    try {
        const role = await channel.guild?.roles?.fetch(auditRoleId()).catch(() => null);
        if (!role) mention = '**Coroner Supervisor**';
    } catch { mention = '**Coroner Supervisor**'; }
    const content = kind === 'body'
        ? `${mention} A Mass Autopsy Report (Body ${bodyIndex}/${bodyCount || '?'} - ${decedent || 'Unknown'}) has been submitted. Review when you have time.`
        : `${mention} An Autopsy Report (${caseNumber ? `Case #${caseNumber} - ` : ''}${decedent || 'Unknown'}) has been submitted. Review when you have time.`;

    const message = await channel.send({
        content,
        embeds: [embed],
        components: [row],
        allowedMentions: { roles: [auditRoleId()] },
    }).catch((err) => {
        console.warn(`[AUDIT] embed post failed for ${topicId}: ${err.message}`);
        return null;
    });
    if (!message) return null;

    // A new round supersedes the old embed; retire it so a stale panel cannot
    // offer an approval against the previous version. The ping that announced
    // the previous decision goes with it: the ME has acted on it, so leaving a
    // "Changes requested" mention behind only clutters the channel.
    if (existingId && existingRound < Number(round)) {
        try {
            const oldChannelId = caseRec?.audit?.channelId || entry.audit?.channelId || channelId;
            const oldChannel = await client.channels.fetch(oldChannelId).catch(() => null);
            const oldMessage = await oldChannel?.messages?.fetch(existingId).catch(() => null);
            await oldMessage?.delete().catch(() => {});

            const pingId = caseRec?.audit?.pingMessageId || entry.audit?.pingMessageId;
            if (pingId) {
                const pingChannelId = caseRec?.audit?.pingChannelId || entry.audit?.pingChannelId || oldChannelId;
                const pingChannel = pingChannelId === oldChannelId
                    ? oldChannel
                    : await client.channels.fetch(pingChannelId).catch(() => null);
                const ping = await pingChannel?.messages?.fetch(pingId).catch(() => null);
                await ping?.delete().catch(() => {});
            }
        } catch { /* old panel cleanup is best effort */ }
    }

    if (mode === 'shadow') {
        shadowMessages.set(keyOf(topicId, caseIdx), { id: message.id, round });
    } else {
        await db.ref(`${auditPath(topicId, caseIdx)}/audit`).update({
            messageId: message.id,
            channelId,
            pingMessageId: null,
            pingChannelId: null,
        }).catch(() => {});
    }
    console.log(`[AUDIT] ${mode} embed posted for ${topicId}${caseIdx != null ? ` body ${caseIdx}` : ''}`);
    return message;
}

async function readTarget(db, topicId, caseIdx) {
    const entry = (await db.ref(`autopsy-requested/${topicId}`).once('value')).val();
    if (!entry) return null;
    const caseRec = caseIdx == null ? null : (entry.cases?.[String(caseIdx)] || null);
    if (caseIdx != null && !caseRec) return null;
    const audit = caseRec?.audit || entry.audit || {};
    return { entry, caseRec, audit, record: caseRec || entry };
}

async function auditMessageId(interaction, parsed, target) {
    const stored = target.audit?.messageId;
    if (stored) return { id: stored, channelId: target.audit?.channelId || auditChannelId(auditMode()) };
    const shadowId = shadowMessages.get(keyOf(parsed.topicId, parsed.caseIdx));
    if (shadowId?.id) return { id: shadowId.id, channelId: auditChannelId('shadow') };
    return null;
}

function decisionEmbed({ parsed, target, status, decidedBy, note, expiresAt = null }) {
    const { entry, caseRec } = target;
    const bodyCount = entry.decedentCount
        || (entry.cases ? Object.keys(entry.cases).filter((k) => /^\d+$/.test(k)).length : null);
    const embed = buildBodyAuditEmbed({
        kind: parsed.kind,
        status,
        topicId: parsed.topicId,
        caseIdx: parsed.caseIdx,
        round: parsed.round,
        caseNumber: caseRec?.caseNum || entry.caseNum || '',
        caseTitle: caseRec?.caseTitle || entry.caseTitle || entry.title || '',
        decedent: caseRec?.name || entry.name || '',
        ooc: caseRec?.oocName || entry.oocName || '',
        me: caseRec?.assignedTo || entry.assignedTo || '',
        deathType: caseRec?.deathType || entry.parsed?.deathType || '',
        bodyIndex: parsed.caseIdx == null ? null : Number(parsed.caseIdx) + 1,
        bodyCount,
        caseUrl: entry.caseUrl || entry.topicUrl || '',
        submittedAt: Date.parse(target.audit?.submittedAt) || Date.now(),
        decidedBy,
        decisionNote: note || '',
        expiresAt,
    });
    if (status === 'changes_requested') {
        embed.setDescription(`${embed.data.description || ''}\n\nEdit the report in PHMC Forms and save - a new review round starts automatically.`);
    }
    return embed;
}

async function editAuditEmbed(interaction, parsed, target, status, decidedBy, note = '') {
    // Decided panels retire themselves after the TTL; the countdown renders as a
    // live Discord relative timestamp.
    const expiresAt = Date.now() + AUDIT_PANEL_TTL_MS;
    const embed = decisionEmbed({ parsed, target, status, decidedBy, note, expiresAt });
    // Every decided panel keeps the two links: the case thread and the web form
    // (a changes round is restarted by saving there, and an approved/rejected
    // panel is the record staff may still want to open).
    const components = [buildAuditLinkRow({
        topicId: parsed.topicId,
        caseIdx: parsed.caseIdx,
        caseUrl: target.entry?.caseUrl || target.entry?.topicUrl || '',
    })];
    let messageId = null;
    let channelId = null;
    if (interaction.isButton()) {
        const payload = { embeds: [embed], components };
        if (interaction.deferred || interaction.replied) await interaction.message.edit(payload).catch(() => {});
        else await interaction.update(payload).catch(() => {});
        messageId = interaction.message.id;
        channelId = interaction.channelId;
    } else {
        const ref = await auditMessageId(interaction, parsed, target);
        if (!ref) return;
        const channel = await interaction.client.channels.fetch(ref.channelId).catch(() => null);
        const message = await channel?.messages?.fetch(ref.id).catch(() => null);
        await message?.edit({ embeds: [embed], components }).catch(() => {});
        messageId = ref.id;
        channelId = ref.channelId;
    }

    // Shadow mode touches no state.
    if (messageId && channelId && auditMode() !== 'shadow') {
        const db = await getDb();
        await db.ref(`audit-panel-cleanup/${messageId}`).set({
            channelId,
            deleteAfter: expiresAt,
            topicId: parsed.topicId,
            caseIdx: parsed.caseIdx,
        }).catch(() => {});
    }
}

/**
 * Delete decided audit panels whose TTL elapsed. Markers live under a tiny
 * node so this never scans autopsy-requested. A panel already removed by a
 * newer round yields Unknown Message, which just drops its marker.
 */
export async function sweepAuditPanels(db, client = state.discordClient) {
    if (!client) return { deleted: 0 };
    let markers;
    try {
        markers = (await db.ref('audit-panel-cleanup').once('value')).val() || {};
    } catch {
        return { deleted: 0 };
    }
    const now = Date.now();
    let deleted = 0;
    for (const [messageId, marker] of Object.entries(markers)) {
        if (!marker || Number(marker.deleteAfter) > now) continue;
        const channel = await client.channels.fetch(marker.channelId).catch(() => null);
        if (!channel?.messages) {
            await db.ref(`audit-panel-cleanup/${messageId}`).remove().catch(() => {});
            continue;
        }
        let message;
        try {
            message = await channel.messages.fetch(messageId);
        } catch (err) {
            // 10008 Unknown Message: already retired (superseded round or manual
            // delete). Any other error is transient — keep the marker.
            if (err?.code === 10008) {
                await db.ref(`audit-panel-cleanup/${messageId}`).remove().catch(() => {});
            }
            continue;
        }
        await message.delete().catch(() => {});
        await db.ref(`audit-panel-cleanup/${messageId}`).remove().catch(() => {});
        deleted++;
    }
    if (deleted) console.log(`[AUDIT] retired ${deleted} decided panel(s) past their TTL`);
    return { deleted };
}

async function updateRollup(db, topicId) {
    const cases = (await db.ref(`autopsy-requested/${topicId}/cases`).once('value')).val();
    if (cases) await db.ref(`autopsy-requested/${topicId}/auditState`).set(collectionAuditState(cases)).catch(() => {});
}

async function pingMe(interaction, parsed, target, kind, note) {
    const meName = String(target.caseRec?.assignedTo || target.entry.assignedTo || '').trim();
    if (!meName) return;
    let meId = null;
    try {
        const mapped = (await (await getDb()).ref(`autopsy-requests/discord-members/${meName.toLowerCase()}`).once('value')).val();
        meId = typeof mapped === 'string' ? mapped : (mapped?.discordId || null);
    } catch { /* best effort */ }
    if (!meId) return;
    const ref = await auditMessageId(interaction, parsed, target);
    const label = kind === 'changes' ? 'Changes requested' : (parsed.kind === 'body' ? 'Body cancelled' : 'Report rejected');
    const bodyCount = target.entry.decedentCount
        || (target.entry.cases ? Object.keys(target.entry.cases).filter((k) => /^\d+$/.test(k)).length : null);
    const subject = auditCaseLabel({
        caseNum: target.caseRec?.caseNum || target.entry.caseNum || '',
        name: target.caseRec?.name || target.entry.name || '',
        ooc: target.caseRec?.oocName || target.entry.oocName || '',
        bodyIndex: parsed.caseIdx == null ? null : Number(parsed.caseIdx) + 1,
        bodyCount,
    }) || String(parsed.topicId);
    const text = `<@${meId}> ${label} on ${subject}.${note ? ` Reason: ${note}` : ''}`;
    try {
        const channel = interaction.channel || await interaction.client.channels.fetch(ref?.channelId || auditChannelId(auditMode()));
        const ping = await channel.send({
            content: text,
            ...(ref ? { reply: { messageReference: ref.id, failIfNotExists: false } } : {}),
            allowedMentions: { users: [meId], parse: [] },
        });
        // Remember it so the next round can retire it as soon as the ME acts,
        // instead of waiting out the fallback timer.
        if (auditMode() !== 'shadow') {
            await (await getDb()).ref(`${auditPath(parsed.topicId, parsed.caseIdx)}/audit`)
                .update({ pingMessageId: ping.id, pingChannelId: ping.channelId || channel.id })
                .catch(() => {});
        }
        setTimeout(() => ping.delete().catch(() => {}), 5 * 60 * 1000);
    } catch { /* ping is best effort */ }
}

async function approveAudit(interaction, db, parsed, target) {
    await interaction.deferUpdate();
    const shadow = auditMode() === 'shadow';
    const decidedAt = new Date().toISOString();
    const by = nameOf(interaction.user);

    if (!shadow) {
        const stateRef = db.ref(`${auditPath(parsed.topicId, parsed.caseIdx)}/auditState`);
        const tx = await stateRef.transaction((cur) => {
            if (cur === 'approved' || cur === 'cancelled' || cur === 'rejected') return; // abort
            return 'approved';
        });
        if (!tx.committed) return ephemeral(interaction, 'This report has already been decided.');

        await db.ref(auditPath(parsed.topicId, parsed.caseIdx)).update({
            approvedAt: decidedAt,
            'audit/state': 'approved',
            'audit/decidedAt': decidedAt,
            'audit/decidedBy': by,
            'audit/decisionNote': '',
        }).catch(() => {});
        if (parsed.kind === 'body') await updateRollup(db, parsed.topicId);
    }

    await editAuditEmbed(interaction, parsed, target, 'approved', by);
    if (shadow) return ephemeral(interaction, 'Shadow decision recorded; production distribution is unchanged.');

    const actor = { discordId: interaction.user.id, name: by };
    let result = null;
    let drdbIssue = '';
    try {
        const { releaseAutopsyBodyDrdb, releaseAutopsyDistribution } = await import('./deployAutopsyReply.js');
        if (parsed.kind === 'body') {
            const drdb = await releaseAutopsyBodyDrdb({ db, requestTopicId: parsed.topicId, caseIdx: parsed.caseIdx, actor });
            if (drdb && drdb.ok === false && !drdb.skipped) {
                drdbIssue = ` DRDB filing failed (${drdb.reason || drdb.detail || 'unknown'}) and will retry.`;
            }
            const cases = (await db.ref(`autopsy-requested/${parsed.topicId}/cases`).once('value')).val() || {};
            if (collectionAudit(cases).allResolved) {
                result = await releaseAutopsyDistribution({
                    db, requestTopicId: parsed.topicId, caseIdx: parsed.caseIdx,
                    scope: 'collection', mode: auditMode(), skipDrdb: true, actor,
                });
            }
        } else {
            result = await releaseAutopsyDistribution({
                db, requestTopicId: parsed.topicId, scope: 'collection', mode: auditMode(), actor,
            });
        }
    } catch (err) {
        console.error(`[AUDIT] approve release error for ${parsed.topicId}: ${err.message}`);
        result = { released: false, reason: err.message };
    }

    const msg = result?.released
        ? 'Approved and released.'
        : (parsed.kind === 'body'
            ? 'Approved. This body is complete; the collection releases when every body is approved or cancelled.'
            : `Approved. Release pending: ${result?.reason || 'queued'}.`);
    return ephemeral(interaction, msg + drdbIssue);
}

export async function handleAuditButton(interaction) {
    const parsed = parseAuditCustomId(interaction.customId);
    if (!parsed || parsed.kind === 'modal-single' || parsed.kind === 'modal-body') return false;
    if (!interaction.inGuild() || interaction.channelId !== auditChannelId(auditMode())) {
        await ephemeral(interaction, 'This decision must be made in the audit channel.');
        return true;
    }
    if (!(await isAutopsyAuditor(interaction))) {
        await ephemeral(interaction, 'Only autopsy auditors can decide these reports.');
        return true;
    }

    const db = await getDb();
    const target = await readTarget(db, parsed.topicId, parsed.caseIdx);
    if (!target) {
        await ephemeral(interaction, 'Case not found.');
        return true;
    }

    const currentRound = Number(target.audit?.round) || 1;
    if (Number(parsed.round) !== currentRound) {
        await ephemeral(interaction, `This panel is round ${parsed.round}; the report is now on round ${currentRound}. Use the current panel.`);
        return true;
    }

    const submittedBy = target.audit?.submittedByDiscordId;
    if (submittedBy && submittedBy === interaction.user.id) {
        if (!isOwnerUser(interaction)) {
            await ephemeral(interaction, 'You submitted this report; another supervisor must review it.');
            return true;
        }
        console.warn(`[AUDIT] owner self-approval override by ${interaction.user.id} on ${parsed.topicId}`);
    }

    if (parsed.action === AUDIT_ACTIONS.APPROVE) {
        await approveAudit(interaction, db, parsed, target);
        return true;
    }
    if (parsed.action === AUDIT_ACTIONS.CHANGES || parsed.action === AUDIT_ACTIONS.REJECT) {
        await interaction.showModal(buildAuditReasonModal({
            kind: parsed.kind,
            topicId: parsed.topicId,
            caseIdx: parsed.caseIdx,
            round: parsed.round,
            action: parsed.action,
        }));
        return true;
    }
    return false;
}

export async function handleAuditModal(interaction) {
    const parsed = parseAuditCustomId(interaction.customId);
    if (!parsed || (parsed.kind !== 'modal-single' && parsed.kind !== 'modal-body')) return false;
    if (!(await isAutopsyAuditor(interaction))) {
        await ephemeral(interaction, 'Only autopsy auditors can decide these reports.');
        return true;
    }

    const kind = parsed.kind === 'modal-body' ? 'body' : 'single';
    const reason = String(interaction.fields.getTextInputValue('reason') || '').trim();
    if (reason.length < 3) {
        await ephemeral(interaction, 'A reason of at least 3 characters is required.');
        return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const db = await getDb();
    const target = await readTarget(db, parsed.topicId, parsed.caseIdx);
    if (!target) {
        await interaction.editReply({ content: 'Case not found.' });
        return true;
    }

    const currentRound = Number(target.audit?.round) || 1;
    if (Number(parsed.round) !== currentRound) {
        await interaction.editReply({ content: `This panel is round ${parsed.round}; the report is now on round ${currentRound}. Use the current panel.` });
        return true;
    }

    const submittedBy = target.audit?.submittedByDiscordId;
    if (submittedBy && submittedBy === interaction.user.id) {
        if (!isOwnerUser(interaction)) {
            await interaction.editReply({ content: 'You submitted this report; another supervisor must review it.' });
            return true;
        }
        console.warn(`[AUDIT] owner self-decision override by ${interaction.user.id} on ${parsed.topicId}`);
    }

    const nextState = parsed.action === AUDIT_ACTIONS.CHANGES
        ? 'changes_requested'
        : (kind === 'body' ? 'cancelled' : 'rejected');
    const shadow = auditMode() === 'shadow';
    if (!shadow) {
        const stateRef = db.ref(`${auditPath(parsed.topicId, parsed.caseIdx)}/auditState`);
        const tx = await stateRef.transaction((cur) => {
            if (cur === 'approved' || cur === 'cancelled' || cur === 'rejected') return; // abort
            return nextState;
        });
        if (!tx.committed) {
            await interaction.editReply({ content: 'This report has already been decided.' });
            return true;
        }

        const at = new Date().toISOString();
        const by = nameOf(interaction.user);
        await db.ref(auditPath(parsed.topicId, parsed.caseIdx)).update({
            'audit/state': nextState,
            'audit/decidedAt': at,
            'audit/decidedBy': by,
            'audit/decisionNote': reason,
            ...(nextState === 'cancelled' ? { cancelledAt: at } : {}),
            ...(nextState === 'rejected' ? { rejectedAt: at } : {}),
        }).catch(() => {});
        if (kind === 'body') await updateRollup(db, parsed.topicId);
    }

    await editAuditEmbed(interaction, parsed, target, nextState, nameOf(interaction.user), reason);
    if (!shadow) await pingMe(interaction, parsed, target, parsed.action, reason);
    await interaction.editReply({
        content: shadow
            ? 'Shadow decision recorded; production distribution is unchanged.'
            : `Decision recorded: ${nextState.replace('_', ' ')}.`,
    });
    return true;
}
