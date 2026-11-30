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

    beforeEach(() => {
        prevRole = process.env.AUTOPSY_AUDIT_ROLE_ID;
        prevOwnerId = process.env.BOT_OWNER_ID;
        prevOwnerRoles = process.env.BOT_OWNER_ROLE_IDS;
        delete process.env.AUTOPSY_AUDIT_ROLE_ID;
        delete process.env.BOT_OWNER_ID;
        delete process.env.BOT_OWNER_ROLE_IDS;
    });

    afterEach(() => {
        if (prevRole !== undefined) process.env.AUTOPSY_AUDIT_ROLE_ID = prevRole;
        if (prevOwnerId !== undefined) process.env.BOT_OWNER_ID = prevOwnerId;
        if (prevOwnerRoles !== undefined) process.env.BOT_OWNER_ROLE_IDS = prevOwnerRoles;
    });

    it('defaults to the dedicated audit role', () => {
        expect(autopsyAuditRoleId()).toBe(AUDIT_ROLE);
    });

    it('allows the dedicated audit role', () => {
        expect(isAutopsyAuditor(mockInteraction({ roles: [AUDIT_ROLE] }))).toBe(true);
    });

    it('allows a guild Administrator', () => {
        expect(isAutopsyAuditor(mockInteraction({ admin: true }))).toBe(true);
    });

    it('denies an unrelated role', () => {
        expect(isAutopsyAuditor(mockInteraction({ roles: ['860595219472842753'] }))).toBe(false);
    });

    it('still honours an env override', () => {
        process.env.AUTOPSY_AUDIT_ROLE_ID = '999999999999999999';
        expect(isAutopsyAuditor(mockInteraction({ roles: ['999999999999999999'] }))).toBe(true);
    });
});
