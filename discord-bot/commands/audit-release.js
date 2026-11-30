/**
 * /audit-release - retry the release of an APPROVED autopsy case (or one body
 * of a mass collection). This is the manual recovery path when the automatic
 * release failed after approval and its `release/{status}` claim is `failed` or
 * stale. Auditors/admins only.
 */
import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { isAutopsyAuditor } from '../services/permissions.js';
import { auditMode } from '../services/autopsyAudit.js';

export const data = new SlashCommandBuilder()
    .setName('audit-release')
    .setDescription('Retry the release of an approved autopsy (auditors)')
    .addStringOption((o) => o
        .setName('case_id')
        .setDescription('Request topic id, e.g. 10519')
        .setRequired(true))
    .addIntegerOption((o) => o
        .setName('body')
        .setDescription('Mass body index (0-based). Omit for a single case or the last approved body.')
        .setRequired(false));

export async function execute(interaction) {
    if (!(await isAutopsyAuditor(interaction))) {
        await interaction.reply({
            content: 'Only autopsy auditors can release reports.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const caseId = String(interaction.options.getString('case_id') || '').trim();
    const body = interaction.options.getInteger('body');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
        const firebase = (await import('../services/firebase.js')).default;
        firebase.init();
        const { releaseAutopsyDistribution } = await import('../services/deployAutopsyReply.js');
        const result = await releaseAutopsyDistribution({
            db: firebase.db,
            requestTopicId: caseId,
            caseIdx: body == null ? null : body,
            scope: 'collection',
            mode: auditMode(),
            actor: {
                discordId: interaction.user.id,
                name: interaction.user.tag || interaction.user.username,
            },
        });
        await interaction.editReply({
            content: result.released
                ? `Released ${caseId}${body == null ? '' : ` body ${body}`}.`
                : `Not released: ${result.reason || 'unknown'}${result.error ? ` (${result.error})` : ''}.`,
        });
    } catch (err) {
        await interaction.editReply({ content: `Release error: ${err.message}` });
    }
}
