/**
 * Autopsy audit permissions: the dedicated audit role OR guild Administrator,
 * with the owner/leadership bypass. Four-eyes is enforced separately.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { isAutopsyAuditor, autopsyAuditRoleId } from '../discord-bot/services/permissions.js';

const AUDIT_ROLE = '1478871468141052077';

const mockInteraction = ({ roles = [], admin = false, id = 'user-1' } = {}) => ({
    user: { id },
    member: { roles: { cache: new Map(roles.map((r) => [r, {}])) } },
    memberPermissions: { has: () => admin },
});

describe('isAutopsyAuditor', () => {
    let prevRole;
    let prevOwnerId;
    let prevOwnerRoles;
    let prevPhmcGuild;

    beforeEach(() => {
        prevRole = process.env.AUTOPSY_AUDIT_ROLE_ID;
        prevOwnerId = process.env.BOT_OWNER_ID;
        prevOwnerRoles = process.env.BOT_OWNER_ROLE_IDS;
        prevPhmcGuild = process.env.PHMC_GUILD_ID;
        delete process.env.AUTOPSY_AUDIT_ROLE_ID;
        delete process.env.BOT_OWNER_ID;
        delete process.env.BOT_OWNER_ROLE_IDS;
        delete process.env.PHMC_GUILD_ID;
    });

    afterEach(() => {
        if (prevRole !== undefined) process.env.AUTOPSY_AUDIT_ROLE_ID = prevRole;
        if (prevOwnerId !== undefined) process.env.BOT_OWNER_ID = prevOwnerId;
        if (prevOwnerRoles !== undefined) process.env.BOT_OWNER_ROLE_IDS = prevOwnerRoles;
        if (prevPhmcGuild !== undefined) process.env.PHMC_GUILD_ID = prevPhmcGuild;
    });

    it('defaults to the dedicated audit role', () => {
        expect(autopsyAuditRoleId()).toBe(AUDIT_ROLE);
    });

    it('allows the dedicated audit role', async () => {
        expect(await isAutopsyAuditor(mockInteraction({ roles: [AUDIT_ROLE] }))).toBe(true);
    });

    it('allows a guild Administrator', async () => {
        expect(await isAutopsyAuditor(mockInteraction({ admin: true }))).toBe(true);
    });

    it('denies an unrelated role', async () => {
        expect(await isAutopsyAuditor(mockInteraction({ roles: ['860595219472842753'] }))).toBe(false);
    });

    it('still honours an env override', async () => {
        process.env.AUTOPSY_AUDIT_ROLE_ID = '999999999999999999';
        expect(await isAutopsyAuditor(mockInteraction({ roles: ['999999999999999999'] }))).toBe(true);
    });

    it('allows the PHMC audit role from another guild', async () => {
        const interaction = mockInteraction();
        interaction.guildId = '476171890105384963';
        interaction.client = {
            guilds: {
                fetch: async () => ({
                    members: {
                        fetch: async () => ({ roles: { cache: new Map([[AUDIT_ROLE, {}]]) } }),
                    },
                }),
            },
        };
        expect(await isAutopsyAuditor(interaction)).toBe(true);
    });
});
