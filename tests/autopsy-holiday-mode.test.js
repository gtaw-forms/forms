import { describe, it, expect, vi, afterEach } from 'vitest';
import * as botHoliday from '../discord-bot/services/holidayMode.js';
import * as webHoliday from '../src/utils/holidayMode.js';
import { buildSinglePanelV2Payload } from '../discord-bot/services/singlePanelV2.js';
import { buildMassPanelV2Payload } from '../discord-bot/services/massPanelV2.js';
import { rowTiming } from '../discord-bot/services/outstandingAutopsies.js';
import { buildHolidayAnnouncementPayload, buildHolidayEndPayload, HOLIDAY_END_CATCHUP_MS } from '../discord-bot/services/holidayAnnouncement.js';

const START = Date.UTC(2026, 11, 20, 0, 1, 0);   // 20 Dec 2026 00:01 UTC
const END = Date.UTC(2027, 0, 1, 17, 0, 0);      // 1 Jan 2027 17:00 UTC

afterEach(() => {
    vi.useRealTimers();
});

describe('holiday mode window', () => {
    for (const [name, helper] of [['bot', botHoliday], ['web', webHoliday]]) {
        it(`${name}: active from 00:01 20 Dec through 17:00 1 Jan (UTC)`, () => {
            expect(helper.isHolidayMode(START - 1)).toBe(false);
            expect(helper.isHolidayMode(START)).toBe(true);
            expect(helper.isHolidayMode(Date.UTC(2026, 11, 25, 12))).toBe(true);
            expect(helper.isHolidayMode(END - 1)).toBe(true);
            expect(helper.isHolidayMode(END)).toBe(false);
        });

        it(`${name}: deadlines during holiday = holiday end + normal wait window`, () => {
            const base = Date.UTC(2026, 11, 21, 12); // inside holiday
            expect(helper.effectiveDeadlineMs(base, 72)).toBe(Date.UTC(2027, 0, 4, 17)); // CK 3d
            expect(helper.effectiveDeadlineMs(base, 120)).toBe(Date.UTC(2027, 0, 6, 17)); // PK 5d
            expect(helper.effectiveDeadlineMs(base, 48)).toBe(Date.UTC(2027, 0, 3, 17)); // default 2d
            expect(helper.effectiveDeadlineUnix(base, 72)).toBe(Math.floor(Date.UTC(2027, 0, 4, 17) / 1000));
        });

        it(`${name}: cases before the holiday continue as normal`, () => {
            const base = Date.UTC(2026, 11, 19, 23); // before start; normal deadline lands in holiday
            expect(helper.effectiveDeadlineMs(base, 72)).toBe(base + 72 * 3600000);
            expect(helper.effectiveDeadlineUnix(base, 72)).toBe(Math.floor((base + 72 * 3600000) / 1000));
            // After the holiday also normal.
            const after = Date.UTC(2027, 0, 2, 0);
            expect(helper.effectiveDeadlineMs(after, 72)).toBe(after + 72 * 3600000);
        });

        it(`${name}: invalid inputs never guess a deadline`, () => {
            expect(helper.effectiveDeadlineMs('', 72)).toBeNaN();
            expect(helper.effectiveDeadlineMs(START, 0)).toBeNaN();
            expect(helper.effectiveDeadlineUnix(START, -1)).toBeNull();
        });
    }

    it('web notice text and countdown constant are present', () => {
        expect(webHoliday.HOLIDAY_WARNING_SECONDS).toBe(10);
        expect(webHoliday.HOLIDAY_WARNING_BUTTON).toBe('I UNDERSTAND');
        expect(webHoliday.HOLIDAY_WARNING_PARAGRAPHS.join(' ')).toContain('Jade Stewart');
        expect(webHoliday.HOLIDAY_WARNING_PARAGRAPHS.join(' ')).toContain('Alyson Frost');
    });
});

describe('holiday deadline integration', () => {
    it('outstanding row timing uses holiday end + wait window during holiday', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 22, 17));
        const t = rowTiming({ assignedAt: Date.UTC(2026, 11, 21, 17), deathType: 'CK' });
        expect(t).toMatchObject({ ageH: 24, limitH: 72, remainingH: 312, overdue: false, holidayMode: true });
    });

    it('outstanding row timing keeps normal window outside holiday', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 10, 17));
        const t = rowTiming({ assignedAt: Date.UTC(2026, 11, 9, 17), deathType: 'CK' });
        expect(t).toMatchObject({ ageH: 24, limitH: 72, remainingH: 48, overdue: false, holidayMode: false });
    });

    it('assignment panels suppress pings and show the holiday line', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 21, 12));
        const single = buildSinglePanelV2Payload('p1', { me: 'Alyson Frost', caseNumber: '42' }, { discordId: '123456' });
        const singleJson = JSON.stringify(single.components);
        expect(singleJson).toContain(botHoliday.HOLIDAY_PING_LINE);
        expect(singleJson).not.toContain('<@123456>');

        const groups = [{ me: 'Alyson Frost', bodies: [{ name: 'John Doe', ooc: 'Jacob Pruski', completed: false }] }];
        const mass = buildMassPanelV2Payload('p1', groups, new Map([['Alyson Frost', '123456']]), { requestTopicId: '10531' });
        const massJson = JSON.stringify(mass.components);
        expect(massJson).toContain(botHoliday.HOLIDAY_PING_LINE);
        expect(massJson).not.toContain('123456');
    });

    it('assignment panels keep normal ping line outside holiday', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 18, 12));
        const single = buildSinglePanelV2Payload('p1', { me: 'Alyson Frost', caseNumber: '42' }, { discordId: '123456' });
        expect(JSON.stringify(single.components)).toContain('<@123456>');
        expect(JSON.stringify(single.components)).not.toContain(botHoliday.HOLIDAY_PING_LINE);
    });
});

describe('holiday activation announcement', () => {
    it('builds the #autopsies message with end-date countdown and no mentions', () => {
        const payload = buildHolidayAnnouncementPayload();
        expect(payload.content).toContain('Greetings Medical Examiners');
        expect(payload.content).toContain('HOLIDAY MODE');
        expect(payload.content).toContain('1 January 2027, 5:00 PM UTC');
        expect(payload.content).toContain(`<t:${botHoliday.HOLIDAY_END_UNIX}:R>`);
        expect(payload.content).toContain('Alyson & Jade');
        expect(payload.allowedMentions).toEqual({ parse: [] });
    });
});

describe('holiday end summary announcement', () => {
    const deadline = Date.UTC(2027, 0, 3, 17, 0, 0);
    const rows = [
        { me: 'Elena Hill', label: 'Case 521', decedent: 'John Doe ((Elena Hill))', deathType: 'PK', deadlineMs: deadline, caseUrl: 'https://phmc.gta.world/t/521', overdue: false },
        { me: 'Sadie Voss', label: 'Case 522 (Body 1/2)', decedent: 'Jane Doe', deathType: 'CK', deadlineMs: deadline, caseUrl: null, overdue: false },
        { me: 'Sadie Voss', label: 'Case 522 (Body 2/2)', decedent: 'John Smith', deathType: 'PK', deadlineMs: deadline - 3600000, caseUrl: null, overdue: true },
    ];

    it('groups outstanding assignments per ME with no pings', () => {
        const payload = buildHolidayEndPayload(rows);
        expect(payload.content).toContain('Holiday mode is over');
        expect(payload.allowed_mentions).toEqual({ parse: [] });
        expect(payload.allowedMentions).toEqual({ parse: [] });
        expect(JSON.stringify(payload)).not.toContain('<@');
        expect(payload.embeds[0].description).toContain('3 outstanding cases');
        expect(payload.embeds[0].description).toContain('2 MEs');
        const fields = payload.embeds[0].fields;
        expect(fields.map((f) => f.name)).toEqual(['Elena Hill (1)', 'Sadie Voss (2)']);
        expect(fields[0].value).toContain('[Case 521](https://phmc.gta.world/t/521)');
        expect(fields[0].value).toContain('John Doe ((Elena Hill)) (PK)');
        expect(fields[0].value).toContain(`due <t:${Math.floor(deadline / 1000)}:R>`);
        expect(fields[1].value).toContain('Case 522 (Body 2/2)');
        expect(fields[1].value).toContain('**OVERDUE**');
    });

    it('handles no outstanding autopsies', () => {
        const payload = buildHolidayEndPayload([]);
        expect(payload.embeds[0].description).toContain('No outstanding autopsies');
        expect(payload.embeds[0].fields).toEqual([]);
    });

    it('caps fields at 25 MEs and says how many were not shown', () => {
        const many = Array.from({ length: 30 }, (_, i) => ({ me: `ME ${i + 1}`, label: `Case ${i + 1}`, decedent: 'Doe', deathType: 'PK' }));
        const payload = buildHolidayEndPayload(many);
        expect(payload.embeds[0].fields.length).toBe(25);
        expect(payload.embeds[0].description).toContain('and 5 more MEs not shown');
    });

    it('has a 24h catch-up window constant', () => {
        expect(HOLIDAY_END_CATCHUP_MS).toBe(24 * 60 * 60 * 1000);
    });
});
