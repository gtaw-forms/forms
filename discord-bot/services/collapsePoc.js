/**
 * collapsePoc.js — dev-only prototype of an expandable audit panel.
 *
 * Discord's documented component types stop at 23 (checkboxes). There is no
 * API type 24 "collapsible"; type 24 is rejected with 50035 Invalid Form Body.
 * Two supported patterns reproduce the experience:
 *   1. repaint — the bot edits the message with/without the detail block
 *      (shared: every viewer sees the same state, and the message is marked
 *      edited);
 *   2. ephemeral detail — the button answers only the clicker, so each
 *      supervisor opens the detail for themselves and the panel never changes.
 *
 * Scoped to the dev guild's #autopsy-dev channel. Nothing in production paths
 * imports it except a custom_id branch in index.js.
 */

import { MessageFlags } from 'discord.js';

export const POC_GUILD_ID = '476171890105384963';
export const POC_CHANNEL_ID = '1577056249445486652';
export const POC_PREFIX = 'collapsepoc:';

const ACCENT = 0x5865f2;

const detailText = () => [
    '**Case 567 - Unknown ((Autopsy Test)) [LSPD]**',
    '**Decedent:** Unknown ((Autopsy Test))',
    '**Medical Examiner:** Alyson Frost',
    '**Manner of death:** Natural',
    '',
    '**Detail block.** This is the content that stays hidden while the panel is collapsed. In production it could hold the synopsis, toxicology and evidence list, so the supervisor sees the three decision buttons first and opens the detail only when needed.',
].join('\n');

/** Raw Components V2 payload for the closed (`open: false`) or open panel. */
export function buildCollapsePocPayload({ open = false } = {}) {
    const td = (content) => ({ type: 10, content: String(content).slice(0, 4000) });
    const children = [
        td([
            '## Collapsible panel - prototype',
            'Discord does **not** have a type 24 collapsible component yet: the documented set ends at 23 and the API rejects 24 with `50035`.',
            'Two shipped alternatives. **Show details** repaints this message for everyone; **Details (only me)** replies privately to whoever presses it.',
        ].join('\n')),
    ];

    if (open) {
        children.push(
            { type: 14, divider: true, spacing: 1 },
            td(detailText()),
        );
    }

    children.push({
        type: 1,
        components: [
            {
                type: 2,
                style: 2,
                custom_id: open ? `${POC_PREFIX}close` : `${POC_PREFIX}open`,
                label: open ? 'Hide details' : 'Show details',
            },
            {
                type: 2,
                style: 1,
                custom_id: `${POC_PREFIX}detail`,
                label: 'Details (only me)',
            },
        ],
    });

    return {
        flags: MessageFlags.IsComponentsV2,
        components: [{ type: 17, accent_color: ACCENT, components: children }],
    };
}

/** Ephemeral, per-viewer detail block. */
export function buildEphemeralDetailPayload() {
    return {
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        components: [{
            type: 17,
            accent_color: ACCENT,
            components: [
                { type: 10, content: `## Case 567 - details\nOnly you can see this.\n\n${detailText()}` },
            ],
        }],
    };
}

/**
 * The real Type 24 payload, kept dormant until Discord enables it for this
 * application. Shape reported from Discord Previews:
 *   { type: 24, items: [{ label, description, expanded, components }] }
 * The API currently answers `UNION_TYPE_CHOICES` (24 is not in the allowed
 * set), so nothing sends this. When the type appears, swap the prototype's
 * repaint for this builder.
 */
export function buildType24Payload({
    label = 'Case 567 - Unknown ((Autopsy Test)) [LSPD]',
    description = 'Synopsis, toxicology and evidence',
    expanded = false,
    detail = detailText(),
} = {}) {
    return {
        flags: MessageFlags.IsComponentsV2,
        components: [{
            type: 24,
            items: [{
                label,
                description,
                expanded,
                components: [{ type: 10, content: detail }],
            }],
        }],
    };
}

/** Button route for the prototype. Returns false for anything else. */
export async function handleCollapsePoc(interaction) {
    if (!interaction.isButton() || !String(interaction.customId).startsWith(POC_PREFIX)) return false;
    if (interaction.guildId !== POC_GUILD_ID || interaction.channelId !== POC_CHANNEL_ID) {
        await interaction.reply({
            content: 'This prototype only runs in the dev autopsy channel.',
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }
    if (interaction.customId === `${POC_PREFIX}detail`) {
        await interaction.reply(buildEphemeralDetailPayload()).catch(() => {});
        return true;
    }
    const open = interaction.customId === `${POC_PREFIX}open`;
    await interaction.update(buildCollapsePocPayload({ open })).catch(() => {});
    return true;
}
