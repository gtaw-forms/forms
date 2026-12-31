import { describe, it, expect } from 'vitest';
import {
    groupFieldsIntoSections,
    summarizeSection,
    countSectionFields,
    getSectionProgress,
} from '../src/utils/formSections.js';

const section = (label, extra = {}) => ({ type: 'section', label, ...extra });
const field = (name, type = 'input', extra = {}) => ({ type, name, label: name, ...extra });

describe('groupFieldsIntoSections', () => {
    it('returns a single header-less group when a form has no sections', () => {
        const groups = groupFieldsIntoSections([field('a'), field('b')]);
        expect(groups).toHaveLength(1);
        expect(groups[0].header).toBeNull();
        expect(groups[0].fields.map((f) => f.name)).toEqual(['a', 'b']);
    });

    it('groups fields under each section header and keeps preamble fields', () => {
        const groups = groupFieldsIntoSections([
            field('pre'),
            section('One', { id: 'sec-one' }),
            field('a'),
            field('b'),
            section('Two'),
            field('c'),
        ]);
        expect(groups.map((g) => g.header?.label || null)).toEqual([null, 'One', 'Two']);
        expect(groups[1].key).toBe('sec-one');
        expect(groups[1].fields.map((f) => f.name)).toEqual(['a', 'b']);
        expect(groups[2].fields.map((f) => f.name)).toEqual(['c']);
    });

    it('keeps small_header fields inside their section and handles empty input', () => {
        const groups = groupFieldsIntoSections([section('S'), { type: 'small_header', label: 'Sub' }, field('x')]);
        expect(groups[0].fields.map((f) => f.type)).toEqual(['small_header', 'input']);
        expect(groupFieldsIntoSections(null)).toEqual([]);
    });
});

describe('summarizeSection', () => {
    it('joins filled values and skips empty / decorative fields', () => {
        const fields = [
            { type: 'information_state', content: 'ignore me' },
            field('dateTime', 'timer', { label: 'Dispatched' }),
            field('pronouncedTimeOfDeath', 'timer', { label: 'Time of Death' }),
            field('additionalstaff', 'multi_employee_select', { label: 'Assisting Staff' }),
            field('ReportRequested', 'checkbox', { label: 'Report Requested?' }),
            field('scenePhotosBBCode', 'image', { label: 'Scene Photos' }),
        ];
        expect(summarizeSection(fields, {
            dateTime: '2026-12-31T21:40',
            additionalstaff: ['M. Lee'],
            ReportRequested: true,
            scenePhotosBBCode: ['a.png', 'b.png'],
        })).toBe('2026-12-31T21:40 · Assisting Staff: M. Lee · Report Requested · Scene Photos: 2 images');
    });

    it('returns an empty string when nothing is filled', () => {
        expect(summarizeSection([field('n1'), field('n2')], {})).toBe('');
        expect(summarizeSection(null, {})).toBe('');
    });

    it('truncates long text values', () => {
        const long = 'a '.repeat(60).trim();
        const out = summarizeSection([field('x')], { x: long });
        expect(out.length).toBeLessThanOrEqual(43);
        expect(out.endsWith('…')).toBe(true);
    });

    it('summarizes Report Details objects as officer names (no [object Object])', () => {
        const fields = [
            { type: 'checkbox', name: 'ReportRequested', label: 'Report Requested?', associatedInputField: { name: 'requestingOfficer' } },
            { type: 'multi_officer', name: 'additionalRecipients', label: 'Additional Officers' },
            { type: 'body_tampered', name: 'bodyTampered', label: 'Body Tampered', associatedInputField: { name: 'bodyTamperedReason' } },
        ];
        const out = summarizeSection(fields, {
            ReportRequested: true,
            requestingOfficer: 'Felix Guillen',
            department: 'lssd',
            additionalRecipients: [{ officer: 'Blair Bennett', department: 'lssd' }, { officer: '', department: '' }],
            bodyTampered: true,
            bodyTamperedReason: 'looted',
        });
        expect(out).not.toContain('[object Object]');
        expect(out).toBe('Report Requested · Felix Guillen · LSSD · Additional Officers: Blair Bennett · Body Tampered · looted');
    });
});

describe('countSectionFields', () => {
    const fillable = ['input', 'select', 'textarea', 'radio', 'timer', 'checkbox', 'image', 'information_state', 'section', 'body_tampered', 'multi_officer'];
    it('counts fillable named fields, excluding checkboxes and decorative types', () => {
        const fields = [
            { type: 'information_state', content: 'x' },
            field('a', 'input'),
            field('b', 'select'),
            field('c', 'checkbox'),
            field('d', 'body_tampered'),
            { type: 'section', label: 'S' },
        ];
        expect(countSectionFields(fields, fillable)).toBe(2);
    });
});

describe('getSectionProgress', () => {
    const fillable = ['input', 'select', 'radio', 'timer', 'checkbox', 'body_tampered', 'multi_officer', 'multi_employee_select'];
    const requestFields = [
        { type: 'information_state', content: 'x' },
        { type: 'checkbox', name: 'ReportRequested', associatedInputField: { name: 'requestingOfficer' } },
        { type: 'body_tampered', name: 'bodyTampered', associatedInputField: { name: 'bodyTamperedReason' } },
        { type: 'multi_officer', name: 'additionalRecipients' },
    ];

    it('counts Request Details as complete when requested officer + department are filled', () => {
        const p = getSectionProgress(requestFields, {
            ReportRequested: true,
            requestingOfficer: 'Felix Guillen',
            department: 'lssd',
            bodyTampered: false,
            additionalRecipients: [{ officer: 'Blair Bennett', department: 'lssd' }],
        }, fillable);
        expect(p).toEqual({ total: 3, filled: 3, complete: true });
    });

    it('is incomplete when a ticked checkbox associated input / department is missing', () => {
        const p = getSectionProgress(requestFields, {
            ReportRequested: true,
            requestingOfficer: 'Felix Guillen',
            department: '',
        }, fillable);
        expect(p).toEqual({ total: 2, filled: 1, complete: false });
    });

    it('counts body-tampered reason only when ticked and flags blank recipient rows', () => {
        const withTamper = getSectionProgress(requestFields, {
            bodyTampered: true,
            bodyTamperedReason: 'looted',
            additionalRecipients: [{ officer: '' }],
        }, fillable);
        expect(withTamper).toEqual({ total: 2, filled: 1, complete: false });
        const unticked = getSectionProgress(requestFields, { bodyTampered: false }, fillable);
        expect(unticked).toEqual({ total: 0, filled: 0, complete: false });
    });

    it('Scene Information completes with the timers even when optional Assisting Staff is blank', () => {
        const sceneFields = [
            field('dateTime', 'timer'),
            field('pronouncedTimeOfDeath', 'timer'),
            field('additionalstaff', 'multi_employee_select'),
        ];
        expect(getSectionProgress(sceneFields, {
            dateTime: '2026-12-31T21:40',
            pronouncedTimeOfDeath: '22:05',
            additionalstaff: [],
        }, fillable)).toEqual({ total: 2, filled: 2, complete: true });
        // Filled staff counts as an extra completed item; missing timer stays incomplete.
        expect(getSectionProgress(sceneFields, {
            dateTime: '2026-12-31T21:40',
            pronouncedTimeOfDeath: '22:05',
            additionalstaff: ['M. Lee'],
        }, fillable)).toEqual({ total: 3, filled: 3, complete: true });
        expect(getSectionProgress(sceneFields, {
            dateTime: '2026-12-31T21:40',
            pronouncedTimeOfDeath: '',
            additionalstaff: [],
        }, fillable)).toEqual({ total: 2, filled: 1, complete: false });
    });
});
