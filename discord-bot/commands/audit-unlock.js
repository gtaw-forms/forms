/**
 * /audit-unlock - inspect or recover a stuck autopsy completion step.
 *
 * `attempting` steps are never auto-retried (the sweep skips them to avoid a
 * duplicate post). This command lets an auditor mark one completed (verified in
 * the forum/DM) or reset it to failed and run the retry sweep. Retrying can
 * duplicate a send if the original actually succeeded, so verify first.
 */
import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { isAutopsyAuditor } from '../services/permissions.js';

export const data = new SlashCommandBuilder()
    .setName('audit-unlock')
    .setDescription('Inspect or recover a stuck autopsy completion step (auditors)')
    .addStringOption((o) => o
        .setName('case_id')
        .setDescription('Request topic id, e.g. 10519')
        .setRequired(true))
    .addStringOption((o) => o
        .setName('step')
        .setDescription('Completion step name (omit to list the steps)')
        .setRequired(false))
    .addStringOption((o) => o
        .setName('action')
        .setDescription('What to do with the step')
        .setRequired(false)
        .addChoices(
            { name: 'Retry (mark failed and run the sweep)', value: 'retry' },
            { name: 'Mark completed (verified in forum/DM)', value: 'resolve' },
        ));

export async function execute(interaction) {
    if (!(await isAutopsyAuditor(interaction))) {
        await interaction.reply({
            content: 'Only autopsy auditors can recover completion steps.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const caseId = String(interaction.options.getString('case_id') || '').trim();
    const step = String(interaction.options.getString('step') || '').trim();
    const action = interaction.options.getString('action') || '';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
        const firebase = (await import('../services/firebase.js')).default;
        firebase.init();
        const db = firebase.db;
        const entry = (await db.ref(`autopsy-requested/${caseId}`).once('value')).val();
        if (!entry) {
            await interaction.editReply({ content: `No request found for ${caseId}.` });
            return;
        }

        const steps = entry.completionSteps || {};
        if (!step || !action) {
            const lines = Object.entries(steps).map(([name, s]) => {
                const detail = s?.detail ? ` — ${String(s.detail).slice(0, 120)}` : '';
                return `- \`${name}\`: **${s?.status || '?'}**${detail}`;
            });
            await interaction.editReply({
                content: lines.length
                    ? `Completion steps for ${caseId}:\n${lines.join('\n')}\n\nPass \`step\` and \`action\` to change one.`
                    : `No completion steps recorded for ${caseId}.`,
            });
            return;
        }

        if (!steps[step]) {
            await interaction.editReply({ content: `Step \`${step}\` not found on ${caseId}. Run the command without \`step\` to list them.` });
            return;
        }

        if (action === 'resolve') {
            await db.ref(`autopsy-requested/${caseId}/completionSteps/${step}`).update({
                status: 'completed',
                detail: `Manually resolved by ${interaction.user.tag || interaction.user.username} (verified)`,
                resolvedAt: new Date().toISOString(),
                resolvedBy: interaction.user.tag || interaction.user.username,
            }).catch(() => {});
            try {
                const { clearStepRetry } = await import('../services/deployAutopsyReply.js');
                clearStepRetry(caseId, step);
            } catch { /* marker index is best effort */ }
            await interaction.editReply({ content: `\`${step}\` marked completed.` });
            return;
        }

        // Retry: reset to failed with no cooldown, seed the retry marker, then run
        // the sweep so the operator sees the result immediately.
        await db.ref(`autopsy-requested/${caseId}/completionSteps/${step}`).update({
            status: 'failed',
            retriedAt: null,
            detail: `Manually unlocked by ${interaction.user.tag || interaction.user.username}`,
        }).catch(() => {});
        const { markStepRetry, retryFailedCompletionSteps } = await import('../services/deployAutopsyReply.js');
        try { markStepRetry(caseId, step, 'manual unlock'); } catch { /* best effort */ }

        const updated = (await db.ref(`autopsy-requested/${caseId}`).once('value')).val() || {};
        await retryFailedCompletionSteps(db, { entries: { [caseId]: updated } });

        const after = (await db.ref(`autopsy-requested/${caseId}`).once('value')).val() || {};
        const remaining = Object.entries(after.completionSteps || {})
            .filter(([, s]) => s?.status !== 'completed')
            .map(([name, s]) => `\`${name}\`:${s?.status || '?'}`);
        if (remaining.length === 0 && after.auditState === 'approved') {
            const bodyMatch = step.match(/@(\d+)$/);
            const auditScope = bodyMatch ? `cases/${bodyMatch[1]}/audit` : 'audit';
            await db.ref(`autopsy-requested/${caseId}/${auditScope}`).update({ releasedAt: new Date().toISOString() }).catch(() => {});
        }

        await interaction.editReply({
            content: remaining.length
                ? `Retry run. Still outstanding: ${remaining.join(', ')}`
                : 'Retry run. Every completion step is now completed.',
        });
    } catch (err) {
        await interaction.editReply({ content: `Unlock error: ${err.message}` });
    }
}
