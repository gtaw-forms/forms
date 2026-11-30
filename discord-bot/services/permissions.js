import { PermissionFlagsBits } from 'discord.js';

const DEFAULT_OWNER_ROLE_IDS = [
    '860257102324301864',
    '860257063182925874',
];

// PHMC guild roles (IDs overridable via env for future moves).
const DEFAULT_STAFF_ROLE_ID = '860595219472842753'; // PHMC Staff — /card etc.
const DEFAULT_SUPERVISOR_ROLE_ID = '860257102324301864'; // Supervisors+ — /reassign-autopsy etc.
const DEFAULT_AUDIT_ROLE_ID = '1478871468141052077'; // Autopsy auditors — APPROVE/CHANGES/REJECT

function getEnvId(key, fallback) {
    const raw = process.env[key];
    return raw && raw.trim() ? raw.trim() : fallback;
}

export function staffRoleId() {
    return getEnvId('PHMC_STAFF_ROLE_ID', DEFAULT_STAFF_ROLE_ID);
}

export function supervisorRoleId() {
    return getEnvId('PHMC_SUPERVISOR_ROLE_ID', DEFAULT_SUPERVISOR_ROLE_ID);
}

/** Role allowed to approve/return/reject autopsy reports. */
export function autopsyAuditRoleId() {
    return getEnvId('AUTOPSY_AUDIT_ROLE_ID', DEFAULT_AUDIT_ROLE_ID);
}

function getOwnerRoleIds() {
    const raw = process.env.BOT_OWNER_ROLE_IDS;
    if (raw && raw.trim()) {
        return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return DEFAULT_OWNER_ROLE_IDS;
}

export function isOwnerOrWhitelisted(interaction) {
    const ownerId = process.env.BOT_OWNER_ID;
    if (ownerId && interaction.user.id === ownerId) return true;

    const roles = interaction.member?.roles?.cache;
    if (!roles) return false;

    return getOwnerRoleIds().some((id) => roles.has(id));
}

function hasRole(interaction, roleId) {
    const roles = interaction.member?.roles?.cache;
    if (!roles || !roleId) return false;
    return roles.has(roleId);
}

// PHMC Staff + up (owner always bypasses so the owner is never locked out).
export function isPhmcStaff(interaction) {
    if (isOwnerOrWhitelisted(interaction)) return true;
    return hasRole(interaction, staffRoleId());
}

// Supervisors + up (owner/leadership bypass via the owner whitelist).
export function isSupervisorUp(interaction) {
    if (isOwnerOrWhitelisted(interaction)) return true;
    return hasRole(interaction, supervisorRoleId());
}

// Autopsy auditors: the dedicated audit role, guild Administrators, or the
// owner/leadership bypass. The role lives in the PHMC guild while the trial
// audit channel is in the dev server, so a member of the PHMC guild holding the
// role also passes. Four-eyes (no self-approval) is enforced separately.
export async function isAutopsyAuditor(interaction) {
    if (isOwnerOrWhitelisted(interaction)) return true;
    if (hasRole(interaction, autopsyAuditRoleId())) return true;
    const perms = interaction.memberPermissions;
    if (perms && typeof perms.has === 'function' && perms.has(PermissionFlagsBits.Administrator)) return true;

    const phmcGuildId = process.env.PHMC_GUILD_ID || '860254678653992992';
    if (interaction.guildId && interaction.guildId !== phmcGuildId) {
        try {
            const guild = await interaction.client.guilds.fetch(phmcGuildId);
            const member = await guild.members.fetch(interaction.user.id);
            if (member?.roles?.cache?.has(autopsyAuditRoleId())) return true;
        } catch { /* not a PHMC member or fetch failed */ }
    }
    return false;
}