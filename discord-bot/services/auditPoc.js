/**
 * auditPoc.js - proof of concept for the autopsy supervisor audit gate.
 *
 * TEMPORARY. Gated to the dev-staging channel and the PoC panel. It exists to
 * demonstrate: supervisor-gated buttons, a reason modal, a forum reply to the
 * case thread, and the panel clearing itself after an approval.
 *
 * UX: the panel flips to a grey "processing" state immediately on a decision,
 * before the forum write. It returns to its interactive state if the write
 * fails, so the decision can be retried.
 *
 * Lock model (PoC): one decision per panel. A claim is taken BEFORE the forum
 * write, released if the write fails, and kept once the decision lands. A
 * pending claim older than LOCK_TTL_MS is treated as stale so a crashed handler
 * cannot wedge the panel. Decided claims never expire.
 *
 * Remove this file and the `audit_poc_` block in index.js when the real audit
 * service lands.
 */
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { isSupervisorUp } from './permissions.js';

export const AUDIT_POC_PREFIX = 'audit_poc_';

const MODAL_PREFIX = 'audit_poc_modal_';
const POC_CHANNEL_ID = '1521662195820265635';
const CASE_TOPIC_ID = '10524';
const CASE_FORUM_ID = 266;
const CASE_URL = 'https://phmc.gta.world/viewtopic.php?t=10524';
const PANEL_TTL_MS = 20 * 1000;
const RESUBMIT_RETIRE_MS = 3 * 1000;
const LOCK_TTL_MS = 5 * 60 * 1000;

// panelId -> { at, kind, state: 'pending' | 'decided' }
const panelLocks = new Map();
// panelId -> audit round (default 1). Each resubmission posts a new panel.
const roundByPanel = new Map();
// panelId -> { messageId, timer } for the "changes requested" ME ping.
const mePings = new Map();

function lockEntry(panelId) {
    const entry = panelLocks.get(panelId);
    if (!entry) return null;
    if (entry.state === 'decided') return entry;
    if (Date.now() - entry.at > LOCK_TTL_MS) {
        panelLocks.delete(panelId);
        return null;
    }
    return entry;
}

function busyReason(panelId) {
    const entry = lockEntry(panelId);
    if (!entry) return null;
    return entry.state === 'decided'
        ? 'This panel has already been decided.'
        : 'A decision is already being processed for this panel.';
}

function claimPanel(panelId, kind) {
    if (lockEntry(panelId)) return false;
    panelLocks.set(panelId, { at: Date.now(), kind, state: 'pending' });
    return true;
}

function releasePanel(panelId) {
    panelLocks.delete(panelId);
}

function settlePanel(panelId) {
    const entry = panelLocks.get(panelId);
    if (entry) {
        entry.state = 'decided';
        entry.at = Date.now();
    }
}

function displayName(interaction) {
    return interaction.member?.displayName || interaction.user?.username || 'Supervisor';
}

// PoC stand-in for the real case link. In the service the key is the audit
// record's own request topic id; the constant only exists because the demo
// panel is static. Override with AUDIT_POC_CASE_KEY (and _CASE_IDX for a
// mass/shared-thread body).
const POC_CASE_KEY = String(process.env.AUDIT_POC_CASE_KEY || '10519').trim();
const POC_CASE_IDX = String(process.env.AUDIT_POC_CASE_IDX || '').trim();

async function resolveAssignedMe() {
    try {
        const { default: firebase } = await import('./firebase.js');
        firebase.init();
        const db = firebase.db;

        const entry = (await db.ref(`autopsy-requested/${POC_CASE_KEY}`).once('value')).val();
        if (!entry) return { id: null, name: '', source: 'no case ' + POC_CASE_KEY };

        let name = String(entry.assignedTo || '').trim();
        let source = `autopsy-requested/${POC_CASE_KEY}`;
        if (POC_CASE_IDX && entry.cases && entry.cases[POC_CASE_IDX]?.assignedTo) {
            name = String(entry.cases[POC_CASE_IDX].assignedTo).trim();
            source += `/cases/${POC_CASE_IDX}`;
        }
        if (!name) return { id: null, name: '', source: source + ' (no assignedTo)' };

        const mapped = (await db.ref(`autopsy-requests/discord-members/${name.toLowerCase()}`).once('value')).val();
        const id = typeof mapped === 'string' ? mapped.trim() : String(mapped?.discordId || mapped?.id || '').trim();
        return { id: id || null, name, source };
    } catch (err) {
        return { id: null, name: '', source: 'lookup failed: ' + err.message };
    }
}

function escapeBb(text) {
    return String(text || '').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;');
}

function actionRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('View Case File').setStyle(ButtonStyle.Link).setURL(CASE_URL),
        new ButtonBuilder().setCustomId('audit_poc_approve').setLabel('APPROVE').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('audit_poc_changes').setLabel('CHANGES NEEDED').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('audit_poc_reject').setLabel('REJECT').setStyle(ButtonStyle.Danger),
    );
}

function caseLinkRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('View Case File').setStyle(ButtonStyle.Link).setURL(CASE_URL),
    );
}

function resubmitRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('View Case File').setStyle(ButtonStyle.Link).setURL(CASE_URL),
        new ButtonBuilder().setCustomId('audit_poc_resubmit').setLabel('CHANGES MADE (SIMULATE RESUBMISSION)').setStyle(ButtonStyle.Secondary),
    );
}

function buildPanelEmbed(round, note) {
    return new EmbedBuilder()
        .setColor(0xF0A030)
        .setAuthor({ name: 'PHMC Medical Examiner Office' })
        .setTitle('Autopsy Report Awaiting Audit')
        .setDescription('**Case #0000 - Jane Doe** ((POC Sample))\n' + (note || 'The completed report is posted in the case thread. Distribution to the requesting agency is on hold until a supervisor decision.'))
        .addFields(
            { name: 'Round', value: String(round), inline: true },
            { name: 'Medical Examiner', value: 'Dr. Sample ME', inline: true },
            { name: 'Manner of Death', value: 'CK', inline: true },
            { name: 'Requesting Agency', value: 'LSPD', inline: true },
            { name: 'Submitted', value: '<t:' + Math.floor(Date.now() / 1000) + ':R>', inline: true },
            { name: 'Case Thread', value: '[Open case file](<' + CASE_URL + '>)', inline: true },
        )
        .setFooter({ text: 'PHMC - Autopsy Audit - Proof of concept' })
        .setTimestamp();
}

function processingEmbed(base, title, detail) {
    return (base ? EmbedBuilder.from(base) : new EmbedBuilder())
        .setColor(0x95A5A6)
        .setTitle(title)
        .setDescription((base?.description || '') + `\n\n**${detail}**`)
        .setFooter({ text: 'PHMC - Autopsy Audit - PoC' });
}

async function postCaseReply(bbCode) {
    const { getForumClient } = await import('./forumClient.js');
    const client = getForumClient();
    await client.login(null, null, { force: false, baseUrl: process.env.FORUM_BASE_URL });
    return client.replyToTopic(CASE_TOPIC_ID, CASE_FORUM_ID, bbCode, {
        dryRun: false,
        baseUrl: process.env.FORUM_BASE_URL,
    });
}

async function rejectEphemeral(interaction, content) {
    try {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch { /* interaction already acknowledged */ }
}

async function handleApprove(interaction) {
    const panelId = interaction.message.id;
    const originalEmbed = interaction.message.embeds[0];

    // Instant feedback: acknowledge by swapping the panel to a processing state
    // BEFORE the (slow) forum login + reply.
    await interaction.update({
        embeds: [processingEmbed(originalEmbed, 'Autopsy Audit - Approving', 'Processing - posting to the case thread...')],
        components: [],
    });

    const name = displayName(interaction);
    let result;
    try {
        result = await postCaseReply(`[b]This autopsy has been approved by ${escapeBb(name)}.[/b]`);
    } catch (err) {
        result = { ok: false, reason: err.message };
    }

    if (!result?.ok) {
        releasePanel(panelId);
        console.warn(`[AUDIT-POC] approve failed for panel ${panelId}: ${result?.reason || 'unknown'}`);
        // Restore the interactive panel so the decision can be retried.
        await interaction.message.edit({
            embeds: originalEmbed ? [originalEmbed] : [],
            components: [actionRow()],
        }).catch(() => {});
        await interaction.followUp({
            content: 'The panel was restored: the case-thread reply failed (' + (result?.reason || 'unknown') + '). Try again.',
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return;
    }

    settlePanel(panelId);
    console.log(`[AUDIT-POC] approved by ${name} (panel ${panelId}) -> ${result.url}`);

    const embed = (originalEmbed ? EmbedBuilder.from(originalEmbed) : new EmbedBuilder())
        .setColor(0x2ECC71)
        .setTitle('Autopsy Audit - Approved')
        .setDescription((originalEmbed?.description || '') + `\n\n**Approved by ${name}**${result.url ? ` - [case reply](<${result.url}>)` : ''}`)
        .setFooter({ text: 'PHMC - Autopsy Audit - PoC - panel clears automatically' });

    await interaction.message.edit({ embeds: [embed], components: [] }).catch(() => {});
    setTimeout(() => {
        interaction.message.delete().catch(() => {});
        releasePanel(panelId);
    }, PANEL_TTL_MS);
}

async function handleResubmit(interaction) {
    const sourceId = interaction.message.id;
    const sourceRound = roundByPanel.get(sourceId) || 1;
    const nextRound = sourceRound + 1;

    await interaction.deferUpdate();

    const role = interaction.guild?.roles?.cache?.find((r) => r.name && /supervisor|coroner/i.test(r.name) && !r.managed);
    const mention = role ? '<@&' + role.id + '>' : '@Coroner Supervisor';

    const message = await interaction.channel.send({
        content: mention + ' An autopsy report has been re-submitted after changes. Round ' + nextRound + ' is ready for review.',
        embeds: [buildPanelEmbed(nextRound, 'Re-submitted by the Medical Examiner after changes. Distribution remains on hold until a supervisor decision.')],
        components: [actionRow()],
    });
    roundByPanel.set(message.id, nextRound);

    // The ME has confirmed the edits: retire the changes ping now, not on its
    // 5-minute fallback timer.
    const pendingPing = mePings.get(sourceId);
    if (pendingPing) {
        clearTimeout(pendingPing.timer);
        mePings.delete(sourceId);
        try {
            const pingMessage = await interaction.channel.messages.fetch(pendingPing.messageId);
            await pingMessage.delete();
        } catch { /* already deleted */ }
    }

    const base = interaction.message.embeds[0];
    const retiring = (base ? EmbedBuilder.from(base) : new EmbedBuilder())
        .setColor(0x95A5A6)
        .setFooter({ text: 'PHMC - Autopsy Audit - PoC - Round ' + nextRound + ' posted; this panel clears.' });
    await interaction.message.edit({ embeds: [retiring], components: [] }).catch(() => {});
    setTimeout(() => {
        interaction.message.delete().catch(() => {});
        releasePanel(sourceId);
        roundByPanel.delete(sourceId);
    }, RESUBMIT_RETIRE_MS);
    console.log(`[AUDIT-POC] resubmission: ${sourceId} (round ${sourceRound}) -> ${message.id} (round ${nextRound})`);
}

async function showReasonModal(interaction, kind) {
    const modal = new ModalBuilder()
        .setCustomId(`${MODAL_PREFIX}${kind}_${interaction.message.id}`)
        .setTitle(kind === 'changes' ? 'Changes Needed' : 'Decline Autopsy');

    const reason = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel(kind === 'changes' ? 'What needs changing?' : 'Reason for declining')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(1000);

    modal.addComponents(new ActionRowBuilder().addComponents(reason));
    await interaction.showModal(modal);
}

export async function handleAuditPocButton(interaction) {
    if (interaction.channelId !== POC_CHANNEL_ID) {
        return rejectEphemeral(interaction, 'This audit PoC only runs in the dev-staging channel.');
    }
    if (!isSupervisorUp(interaction)) {
        return rejectEphemeral(interaction, 'Only Supervisors and up can audit autopsy reports.');
    }

    const panelId = interaction.message.id;

    // Resubmission is not a decision: it is allowed on a decided CHANGES panel
    // and starts the next round with a fresh panel.
    if (interaction.customId === 'audit_poc_resubmit') {
        const entry = lockEntry(panelId);
        const title = interaction.message.embeds[0]?.title || '';
        if (!entry || entry.state !== 'decided' || title !== 'Autopsy Audit - Changes Needed') {
            return rejectEphemeral(interaction, 'Resubmission is only available after CHANGES NEEDED.');
        }
        try {
            return await handleResubmit(interaction);
        } catch (err) {
            console.warn(`[AUDIT-POC] resubmission failed for panel ${panelId}: ${err.message}`);
            await interaction.followUp({
                content: 'Could not post the next round: ' + err.message,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
            return;
        }
    }

    const busy = busyReason(panelId);
    if (busy) return rejectEphemeral(interaction, busy);

    if (interaction.customId === 'audit_poc_approve') {
        if (!claimPanel(panelId, 'approve')) {
            return rejectEphemeral(interaction, busyReason(panelId) || 'A decision is already in progress.');
        }
        try {
            return await handleApprove(interaction);
        } catch (err) {
            releasePanel(panelId);
            console.warn(`[AUDIT-POC] approve handler error for panel ${panelId}: ${err.message}`);
            await interaction.followUp({
                content: 'Approve failed before it could post: ' + err.message,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
            return;
        }
    }

    if (interaction.customId === 'audit_poc_changes') return showReasonModal(interaction, 'changes');
    if (interaction.customId === 'audit_poc_reject') return showReasonModal(interaction, 'reject');
}

export async function handleAuditPocModal(interaction) {
    const match = interaction.customId.match(/^audit_poc_modal_(changes|reject)_(\d{15,25})$/);
    if (!match) return;

    const kind = match[1];
    const panelId = match[2];
    const busy = busyReason(panelId);
    if (busy) return rejectEphemeral(interaction, busy);

    if (!claimPanel(panelId, kind)) {
        return rejectEphemeral(interaction, busyReason(panelId) || 'A decision is already in progress.');
    }

    let committed = false;
    let panelMessage = null;
    let originalEmbed = null;

    try {
        const reason = String(interaction.fields.getTextInputValue('reason') || '').trim();
        if (reason.length < 3) {
            return rejectEphemeral(interaction, 'A reason of at least 3 characters is required.');
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        // Instant feedback: grey the panel out before the forum write.
        try {
            const channel = await interaction.client.channels.fetch(POC_CHANNEL_ID);
            panelMessage = await channel.messages.fetch(panelId);
            originalEmbed = panelMessage.embeds[0];
            await panelMessage.edit({
                embeds: [processingEmbed(originalEmbed, 'Autopsy Audit - Applying Decision', 'Processing - posting to the case thread...')],
                components: [],
            });
        } catch { /* panel feedback is cosmetic; keep going */ }

        const name = displayName(interaction);
        const label = kind === 'changes' ? 'placed on CHANGES NEEDED' : 'DECLINED';
        const bbCode = `[b]This autopsy has been ${label} by ${escapeBb(name)}.[/b]\n\n[b]Reason:[/b] ${escapeBb(reason)}`;

        let result;
        try {
            result = await postCaseReply(bbCode);
        } catch (err) {
            result = { ok: false, reason: err.message };
        }

        if (!result?.ok) {
            console.warn(`[AUDIT-POC] ${kind} failed for panel ${panelId}: ${result?.reason || 'unknown'}`);
            if (panelMessage) {
                await panelMessage.edit({
                    embeds: originalEmbed ? [originalEmbed] : [],
                    components: [actionRow()],
                }).catch(() => {});
            }
            await interaction.editReply({
                content: 'Not posted to the case thread: ' + (result?.reason || 'unknown'),
            });
            return;
        }

        committed = true;
        settlePanel(panelId);
        console.log(`[AUDIT-POC] ${kind} by ${name} (panel ${panelId}) -> ${result.url}`);

        // Final panel state: CHANGES keeps a resubmission button (the next
        // round), REJECT is terminal and clears itself, APPROVE clears itself.
        const round = roundByPanel.get(panelId) || 1;
        const me = kind === 'changes' ? await resolveAssignedMe() : { id: null, name: '', source: '' };
        const meId = String(me.id || process.env.BOT_OWNER_ID || interaction.user.id).trim();
        const meLabel = me.name || 'Unassigned';
        if (kind === 'changes') {
            console.log(`[AUDIT-POC] changes ME "${meLabel}" source=${me.source || 'none'} mapped=${!!me.id}`);
        }
        try {
            if (!panelMessage) {
                const channel = await interaction.client.channels.fetch(POC_CHANNEL_ID);
                panelMessage = await channel.messages.fetch(panelId);
                originalEmbed = originalEmbed || panelMessage.embeds[0];
            }
            const embed = (originalEmbed ? EmbedBuilder.from(originalEmbed) : new EmbedBuilder())
                .setColor(kind === 'changes' ? 0xE67E22 : 0xE74C3C)
                .setTitle(kind === 'changes' ? 'Autopsy Audit - Changes Needed' : 'Autopsy Audit - Declined')
                .setDescription((originalEmbed?.description || '') + `\n\n**${kind === 'changes' ? 'Changes requested' : 'Declined'} by ${name}**\n> ${reason}\n\nRound ${round}${kind === 'changes' ? ' - waiting for the ME to make changes, then press CHANGES MADE.' : ' - case closed.'}`)
                .setFooter({ text: 'PHMC - Autopsy Audit - PoC' + (kind === 'reject' ? ' - panel clears automatically' : '') });
            if (kind === 'changes') embed.addFields({ name: 'Assigned ME', value: `${meLabel}${me.id ? ` (<@${meId}>)` : ' (no Discord mapping - pinging fallback)'}`, inline: true });
            await panelMessage.edit({
                embeds: [embed],
                components: [kind === 'changes' ? resubmitRow() : caseLinkRow()],
            });
        } catch { /* the forum reply is the record; the panel edit is cosmetic */ }

        // A changes request is only actionable by the assigned ME, so ping them.
        // Only that user id is allowed to be mentioned, never @everyone.
        if (kind === 'changes') {
            const ping = await interaction.channel.send({
                content: `<@${meId}> Changes requested on **Case #0000 - Jane Doe** (Round ${round})${me.name ? ` - assigned ME: ${me.name}` : ''}.\nReason: ${reason}\nPress **CHANGES MADE** on the audit panel above when the edits are done.`,
                ...(panelMessage ? { reply: { messageReference: panelMessage.id, failIfNotExists: false } } : {}),
                allowedMentions: { users: [meId], parse: [] },
            }).catch(() => null);
            if (ping) {
                // Fallback cleanup only: the resubmission path deletes it sooner.
                const timer = setTimeout(() => {
                    ping.delete().catch(() => {});
                    mePings.delete(panelId);
                }, 5 * 60 * 1000);
                mePings.set(panelId, { messageId: ping.id, timer });
            }
        }

        if (kind === 'reject' && panelMessage) {
            const closingPanel = panelMessage;
            setTimeout(() => {
                closingPanel.delete().catch(() => {});
                releasePanel(panelId);
                roundByPanel.delete(panelId);
            }, PANEL_TTL_MS);
        }

        await interaction.editReply({ content: `Case thread updated: ${result.url || 'reply posted'}` });
    } catch (err) {
        console.warn(`[AUDIT-POC] ${kind} handler error for panel ${panelId}: ${err.message}`);
        try {
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ content: 'Decision failed before it could post: ' + err.message });
            } else {
                await interaction.reply({ content: 'Decision failed before it could post: ' + err.message, flags: MessageFlags.Ephemeral });
            }
        } catch { /* interaction already closed */ }
    } finally {
        if (!committed) releasePanel(panelId);
    }
}
