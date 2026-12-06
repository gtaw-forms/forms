import { describe, it, expect } from 'vitest';
import { buildSupervisorMention } from '../discord-bot/services/autopsyAuditActions.js';

const collection = (members) => new Map(members.map((m) => [m.user.id, m]));

function channel({ guildId = 'g1', members = [], roleExists = true } = {}) {
    return {
        guild: {
            id: guildId,
            roles: {
                fetch: async () => (roleExists ? { id: 'role-1' } : null),
            },
            members: {
                list: async () => collection(members),
            },
        },
    };
}

const member = (id, bot = false) => ({
    user: { id, bot },
    _roles: ['role-1'],
});

describe('buildSupervisorMention', () => {
    it('mentions each role member as a user, skipping bots', async () => {
        const result = await buildSupervisorMention(channel({
            guildId: 'g-mentions',
            members: [member('111'), member('222'), member('333', true)],
        }), 'role-1');

        expect(result.count).toBe(2);
        expect(result.text).toBe('<@111> <@222>');
        expect(result.allowed).toEqual({ users: ['111', '222'], parse: [] });
        expect(result.fallback).toBeNull();
    });

    it('falls back to the role mention when no members resolve', async () => {
        const result = await buildSupervisorMention(channel({ guildId: 'g-empty', members: [] }), 'role-1');
        expect(result.count).toBe(0);
        expect(result.text).toBe('<@&role-1>');
        expect(result.allowed).toEqual({ roles: ['role-1'] });
        expect(result.fallback).toBe('role');
    });

    it('falls back to plain text when the role does not exist (dev guild)', async () => {
        const result = await buildSupervisorMention(channel({ guildId: 'g-norole', roleExists: false }), 'role-1');
        expect(result.count).toBe(0);
        expect(result.text).toBe('**Coroner Supervisor**');
        expect(result.fallback).toBe('text');
    });

    it('does not ping members who do not hold the role', async () => {
        const outsider = { user: { id: '999', bot: false }, _roles: ['other-role'] };
        const result = await buildSupervisorMention(channel({
            guildId: 'g-filter',
            members: [member('111'), outsider],
        }), 'role-1');
        expect(result.allowed.users).toEqual(['111']);
    });
});
