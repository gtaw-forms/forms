import { describe, it, expect } from 'vitest';
import {
    DEFAULT_ME_ROLE_ID,
    DEFAULT_PHMC_GUILD_ID,
    stripMeCredentials,
    resolveMeEntriesFromRoleMembers,
    fetchMeRoleMembers,
    syncRotationFromDiscordRole,
} from '../discord-bot/services/meRoleRoster.js';

// ── Helpers ──

function makeDb(initial = {}) {
    const data = JSON.parse(JSON.stringify(initial));
    const writes = [];

    const split = (path) => String(path).split('/').filter(Boolean);
    const get = (path) => {
        let cur = data;
        for (const part of split(path)) {
            if (cur == null || typeof cur !== 'object') return undefined;
            cur = cur[part];
        }
        return cur;
    };
    const set = (path, value) => {
        const parts = split(path);
        let cur = data;
        for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i];
            if (cur[part] == null || typeof cur[part] !== 'object') cur[part] = {};
            cur = cur[part];
        }
        const last = parts[parts.length - 1];
        if (value === null || value === undefined) delete cur[last];
        else cur[last] = JSON.parse(JSON.stringify(value));
    };

    const ref = (path) => ({
        once: async () => {
            const v = get(path);
            return { exists: () => v !== undefined, val: () => (v === undefined ? null : JSON.parse(JSON.stringify(v))) };
        },
        set: async (v) => {
            writes.push({ path, v });
            set(path, v);
        },
    });

    return { db: { ref }, data, writes };
}

function makeRoleMember(id, nickname, roleIds = [DEFAULT_ME_ROLE_ID], extra = {}) {
    return {
        id,
        nickname,
        user: { id, username: extra.username || id, globalName: extra.globalName || nickname, bot: !!extra.bot },
        roles: { cache: new Map((roleIds || []).map((r) => [r, {}])) },
    };
}

function makeClient(membersByPageOrAll, guildId = DEFAULT_PHMC_GUILD_ID) {
    const pages = Array.isArray(membersByPageOrAll[0]) ? membersByPageOrAll : [membersByPageOrAll];
    const guild = {
        id: guildId,
        members: {
            list: async ({ limit = 1000, after = '0' } = {}) => {
                const all = pages.flat();
                const startIdx = after === '0' ? 0 : all.findIndex((m) => m.id === after) + 1;
                const slice = all.slice(startIdx, startIdx + limit);
                return new Map(slice.map((m) => [m.id, m]));
            },
        },
    };
    return { guilds: { cache: new Map([[guildId, guild]]), fetch: async () => guild }, __guild: guild };
}

// ── Tests ──

describe('stripMeCredentials', () => {
    it('strips PHMC credential and status suffixes', () => {
        expect(stripMeCredentials('Anne Carter, M.D.')).toBe('Anne Carter');
        expect(stripMeCredentials('Arthur Blackwood, M.D., D-ABMDI')).toBe('Arthur Blackwood');
        expect(stripMeCredentials('Alyson Frost, M.D | Form Dev')).toBe('Alyson Frost');
        expect(stripMeCredentials('Alyson Frost M.D.')).toBe('Alyson Frost');
        expect(stripMeCredentials('Elena Hill')).toBe('Elena Hill');
    });
});

describe('resolveMeEntriesFromRoleMembers', () => {
    const discordMembers = {
        'anne carter': '101',
        'arthur blackwood': '102',
    };

    it('prefers canonical display casing when it matches the Discord mapping', () => {
        const entries = resolveMeEntriesFromRoleMembers(
            [
                makeRoleMember('101', 'Anne Carter, M.D.'),
                makeRoleMember('102', 'Arthur Blackwood, M.D., D-ABMDI'),
            ],
            discordMembers,
            [],
        );
        expect(entries).toEqual([
            { name: 'Anne Carter', discordId: '101', mapped: true },
            { name: 'Arthur Blackwood', discordId: '102', mapped: true },
        ]);
    });

    it('keeps the existing rotation casing when the nickname differs from the mapping', () => {
        const entries = resolveMeEntriesFromRoleMembers(
            [makeRoleMember('101', 'Dr. Carter | Coroner')],
            { 'anne carter': '101' },
            ['Anne Carter'],
        );
        expect(entries[0].name).toBe('Anne Carter');
    });

    it('derives names for unmapped role holders and skips bots', () => {
        const entries = resolveMeEntriesFromRoleMembers(
            [
                makeRoleMember('201', 'New Examiner, M.D.'),
                makeRoleMember('202', 'PHMC Bot', [DEFAULT_ME_ROLE_ID], { bot: true }),
            ],
            {},
            [],
        );
        expect(entries).toEqual([{ name: 'New Examiner', discordId: '201', mapped: false }]);
    });
});

describe('fetchMeRoleMembers', () => {
    it('paginates the REST member list and returns only ME-role holders', async () => {
        const page1 = Array.from({ length: 1000 }, (_, i) => makeRoleMember(String(1000 + i), `Member ${i}`, []));
        const page2 = [
            makeRoleMember('2001', 'Anne Carter, M.D.'),
            makeRoleMember('2002', 'Arthur Blackwood, M.D.'),
            makeRoleMember('2003', 'Not an ME', []),
        ];
        const client = makeClient([page1, page2]);
        const found = await fetchMeRoleMembers(client);
        expect(found.map((m) => m.id)).toEqual(['2001', '2002']);
    });
});

describe('syncRotationFromDiscordRole', () => {
    const existing = ['Alyson Frost', 'Sarah Bell', 'Brandy Smith', 'Eun Jae', 'Elena Hill', 'Sadie Voss'];

    it('restores missing ME-role holders (Anne Carter, Arthur Blackwood) and keeps the pointer', async () => {
        const { db, data } = makeDb({
            'autopsy-requests': {
                rotation: { list: existing, position: 1 },
                'discord-members': {
                    'alyson frost': '1',
                    'anne carter': '2',
                    'arthur blackwood': '3',
                    'brandy smith': '4',
                    'eun jae': '5',
                    'elena hill': '6',
                    'sadie voss': '7',
                    'sarah bell': '8',
                },
            },
        });
        const members = [
            makeRoleMember('1', 'Alyson Frost, M.D | Form Dev'),
            makeRoleMember('2', 'Anne Carter, M.D.'),
            makeRoleMember('7', 'Sadie Voss, M.E'),
            makeRoleMember('6', 'Elena Hill'),
            makeRoleMember('3', 'Arthur Blackwood, M.D., D-ABMDI'),
            makeRoleMember('5', 'Eun Jae, M.D.'),
            makeRoleMember('4', 'Brandy Smith, M.D.'),
            makeRoleMember('8', 'Sarah Bell, MD.'),
        ];
        const client = makeClient(members);

        const result = await syncRotationFromDiscordRole(db, { client });

        expect(result.added.sort()).toEqual(['Anne Carter', 'Arthur Blackwood']);
        expect(result.removed).toEqual([]);
        const list = data['autopsy-requests'].rotation.list;
        expect(list).toHaveLength(8);
        for (const name of [...existing, 'Anne Carter', 'Arthur Blackwood']) {
            expect(list).toContain(name);
        }
        expect(data['autopsy-requests'].rotation.position).toBe(1);
    });

    it('auto-maps new role holders into autopsy-requests/discord-members', async () => {
        const { db, data } = makeDb({
            'autopsy-requests': {
                rotation: { list: existing, position: 0 },
                'discord-members': { 'alyson frost': '1' },
            },
        });
        const client = makeClient([
            makeRoleMember('1', 'Alyson Frost, M.D | Form Dev'),
            makeRoleMember('999', 'Jane Doe, M.D.'),
        ]);

        const result = await syncRotationFromDiscordRole(db, { client });

        expect(result.added).toEqual(['Jane Doe']);
        expect(data['autopsy-requests']['discord-members']['jane doe']).toBe('999');
        expect(data['autopsy-requests'].rotation.list).toContain('Jane Doe');
    });

    it('prunes stale LOA entries for people who no longer hold the ME role', async () => {
        const { db, data } = makeDb({
            'autopsy-requests': {
                rotation: { list: ['Alyson Frost', 'Brandy Smith'], position: 0 },
                'discord-members': { 'alyson frost': '1', 'brandy smith': '4' },
                loa: {
                    'brandy smith': true,
                    'edward baskin': true,
                    'yuri zhou': true,
                },
            },
        });
        const client = makeClient([
            makeRoleMember('1', 'Alyson Frost, M.D | Form Dev'),
            makeRoleMember('4', 'Brandy Smith, M.D.'),
        ]);

        const result = await syncRotationFromDiscordRole(db, { client });

        expect(result.prunedLoa.sort()).toEqual(['edward baskin', 'yuri zhou']);
        expect(data['autopsy-requests'].loa).toEqual({ 'brandy smith': true });
    });

    it('removes departed MEs no longer holding the role', async () => {
        const { db, data } = makeDb({
            'autopsy-requests': {
                rotation: { list: ['Alyson Frost', 'Departed ME'], position: 0 },
                'discord-members': {},
            },
        });
        const client = makeClient([makeRoleMember('1', 'Alyson Frost, M.D | Form Dev')]);

        const result = await syncRotationFromDiscordRole(db, { client });

        expect(result.removed).toEqual(['Departed ME']);
        expect(data['autopsy-requests'].rotation.list).toEqual(['Alyson Frost']);
    });

    it('fails safe and leaves the rotation unchanged when the role has no members', async () => {
        const { db, data } = makeDb({
            'autopsy-requests': {
                rotation: { list: existing, position: 1 },
                'discord-members': {},
            },
        });
        const client = makeClient([]);

        const result = await syncRotationFromDiscordRole(db, { client });

        expect(result).toBeNull();
        expect(data['autopsy-requests'].rotation.list).toEqual(existing);
    });
});
