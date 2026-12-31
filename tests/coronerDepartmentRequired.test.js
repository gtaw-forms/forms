import { describe, it, expect } from 'vitest';
import {
    isRequestingDepartmentRequired,
    isRequestingDepartmentMissing,
} from '../src/utils/formValidation.js';

const fields = [{ type: 'checkbox', name: 'ReportRequested' }, { type: 'section', label: 'X' }];

describe('Coroner Report requesting department requirement', () => {
    it('is required only for forms with the ReportRequested control', () => {
        expect(isRequestingDepartmentRequired(fields)).toBe(true);
        expect(isRequestingDepartmentRequired([{ name: 'other' }])).toBe(false);
        expect(isRequestingDepartmentRequired(null)).toBe(false);
    });

    it('flags a missing/blank department on forms that require it', () => {
        expect(isRequestingDepartmentMissing(fields, {})).toBe(true);
        expect(isRequestingDepartmentMissing(fields, { department: '' })).toBe(true);
        expect(isRequestingDepartmentMissing(fields, { department: '   ' })).toBe(true);
        expect(isRequestingDepartmentMissing(fields, { department: 'lspd' })).toBe(false);
    });

    it('never flags forms without ReportRequested', () => {
        expect(isRequestingDepartmentMissing([{ name: 'other' }], {})).toBe(false);
    });
});
