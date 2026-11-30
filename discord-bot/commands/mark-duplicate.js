import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { isSupervisorUp } from '../services/permissions.js';
import firebase from '../services/firebase.js';
import { performMarkDuplicate } from '../services/markDuplicate.js';

async function resolveCase(db, needle) {
    const snap = await db.ref('autopsy-requested').once('value');
    const all = snap.val() || {};
    const q = String(needle).trim().toLowerCase();
    const digits = q.replace(/^#/, '');
    for (const [topicId, e] of Object.entries(all)) {
        if (!e || typeof e !== 'object') continue;
        const caseNum = String(e.caseNum || e.caseNumber || '');
        const caseTopicId = String(e.caseTopicId || topicId || '');
        const title = e.caseTitle || e.title || '';
        if (
            caseNum.toLowerCase() === digits ||
            caseTopicId.toLowerCase() === digits ||
            topicId.toLowerCase() === digits ||
            String(title).toLowerCase().includes(q)
        ) {
            return { topicId, entry: e };
        }
    }
    return null;
}

export const data = new SlashCommandBuilder()
    .setName('mark-duplicate')
    .setDescription('Mark an autopsy request as a duplicate (Supervisors+): thread notice, skip, collapse panels')
    .addStringOption((opt) =>
        opt.setName('case')
            .setDescription('Case number, topic id, or title fragment (e.g. 564, 10507, Sorrentino)')
            .setRequired(true))
    .addStringOption((opt) =>
        opt.setName('duplicate_of')
            .setDescription('Original case(s), e.g. "Case #559 + #560 — already completed 17 Nov"')
            .setRequired(true))
    .addStringOption((opt) =>
        opt.setName('note')
            .setDescription('Optional note, posted to the case thread')
            .setRequired(false));

export async function execute(interaction) {
    if (!isSupervisorUp(interaction)) {
        await interaction.reply({ content: 'Only Supervisors and up can mark duplicates.', flags: MessageFlags.Ephemeral });
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const caseQuery = interaction.options.getString('case').trim();
    const duplicateOf = interaction.options.getString('duplicate_of').trim();
    const note = interaction.options.getString('note')?.trim() || '';

    firebase.init();
    const db = firebase.db;

    try {
        const found = await resolveCase(db, caseQuery);
        if (!found) {
            await interaction.editReply({ content: `No case found matching "${caseQuery}" in autopsy-requested. Use a case number, topic id, or title fragment.` });
            return;
        }
        const markedBy = interaction.user?.tag || interaction.user?.username || 'Supervisor';
        const res = await performMarkDuplicate({ db, topicId: found.topicId, duplicateOf, note, markedBy });
        if (!res.ok) {
            await interaction.editReply({ content: `Duplicate marking failed: ${res.error || 'unknown error'}` });
            return;
        }

        // Best-effort: collapse any live panels (single V2, mass V2, legacy).
        const collapses = [];
        try {
            const { collapseSinglePanelToDuplicate } = await import('../services/singlePanelV2.js');
            const entry = found.entry || {};
            if (entry.cases && typeof entry.cases === 'object') {
                for (const ci of Object.keys(entry.cases)) {
                    if (!/^\d+$/.test(ci)) continue;
                    const r = await collapseSinglePanelToDuplicate(db, interaction.client, {
                        requestTopicId: found.topicId, caseIdx: ci, result: res,
                    }).catch(() => ({ collapsed: false }));
                    if (r.collapsed) collapses.push(`single body ${ci}`);
                }
            }
            const r = await collapseSinglePanelToDuplicate(db, interaction.client, {
                requestTopicId: found.topicId, caseIdx: null, result: res,
            }).catch(() => ({ collapsed: false }));
            if (r.collapsed) collapses.push('single panel');
        } catch { /* panel collapse best-effort */ }
        try {
            const { collapseMassPanelToDuplicate } = await import('../services/massPanelV2.js');
            const r = await collapseMassPanelToDuplicate(db, interaction.client, {
                requestTopicId: found.topicId, result: res,
            }).catch(() => ({ collapsed: false }));
            if (r.collapsed) collapses.push('mass V2 panel');
        } catch { /* panel collapse best-effort */ }
        try {
            const { collapseLegacyMassPanelByTopic } = await import('../services/massAssignmentPanel.js');
            const r = await collapseLegacyMassPanelByTopic(db, interaction.client, {
                requestTopicId: found.topicId, result: res,
            }).catch(() => ({ collapsed: false }));
            if (r.collapsed) collapses.push('mass panel');
        } catch { /* panel collapse best-effort */ }

        const names = res.bodies.map((b) => (b.ooc ? `${b.name} ((${b.ooc}))` : b.name)).join(', ');
        await interaction.editReply({
            content: `Marked as DUPLICATE: **${names}** (dup of ${duplicateOf}).` +
                (res.threadOk ? '' : ' (thread notice failed — check the case thread manually)') +
                (collapses.length ? ` Collapsed: ${collapses.join(', ')}.` : ' No live panels found to collapse.'),
        });
    } catch (err) {
        console.error('[CMD] mark-duplicate error:', err.message);
        await interaction.editReply({ content: `Error: ${err.message}` });
    }
}
