/**
 * formSections.js — group a form's visible fields into collapsible section
 * cards (used by the ui-new form renderer), plus a one-line value summary
 * shown while a section is collapsed.
 */

const NON_VALUE_TYPES = new Set(['section', 'small_header', 'hr', 'fake_line', 'information_state']);

export const isSectionField = (field) => field?.type === 'section';

/**
 * Split an ordered field list into section groups. Forms without any section
 * fields return a single header-less group (rendered as the original flat grid).
 * @param {Array<object>} fields
 * @returns {Array<{ key: string, header: object|null, fields: Array<object> }>}
 */
export function groupFieldsIntoSections(fields) {
    const list = Array.isArray(fields) ? fields.filter(Boolean) : [];
    const hasSections = list.some(isSectionField);
    if (!hasSections) {
        return list.length ? [{ key: '__all__', header: null, fields: list }] : [];
    }
    const groups = [];
    let current = { key: '__preamble__', header: null, fields: [] };
    for (const field of list) {
        if (isSectionField(field)) {
            if (current.header || current.fields.length) groups.push(current);
            current = {
                key: field.id || `section-${groups.length}-${field.label || ''}`,
                header: field,
                fields: [],
            };
            continue;
        }
        current.fields.push(field);
    }
    if (current.header || current.fields.length) groups.push(current);
    return groups;
}

/**
 * Build a compact human summary of a section's filled values, for the
 * collapsed state (e.g. "Dispatched 21:40 · Time of death 22:05 · M. Lee").
 * Pure; returns '' when nothing is filled.
 */
export function summarizeSection(fields, values) {
    const parts = [];
    for (const field of Array.isArray(fields) ? fields : []) {
        if (!field || !field.name || NON_VALUE_TYPES.has(field.type)) continue;
        const raw = values?.[field.name];
        const label = field.label || field.name;
        if (field.type === 'checkbox' || field.type === 'body_tampered') {
            if (!raw) continue;
            parts.push(label.replace(/\?$/, ''));
            const assocKey = field.associatedInputField?.name
                || (field.type === 'body_tampered' ? `${field.name || 'bodyTampered'}Reason` : null);
            const assocText = assocKey ? String(values?.[assocKey] ?? '').trim().replace(/\s+/g, ' ') : '';
            if (assocText) parts.push(assocText.length > 42 ? `${assocText.slice(0, 42)}…` : assocText);
            if (field.name === 'ReportRequested') {
                const dept = String(values?.department ?? '').trim();
                if (dept) parts.push(dept.toUpperCase());
            }
            continue;
        }
        if (field.type === 'image') {
            const n = Array.isArray(raw) ? raw.length : 0;
            if (n > 0) parts.push(`${label}: ${n} image${n === 1 ? '' : 's'}`);
            continue;
        }
        if (Array.isArray(raw)) {
            // Arrays may hold objects (e.g. multi_officer rows { officer, department })
            // — render their display field instead of \`[object Object]\`.
            const items = raw.map((v) => {
                if (v && typeof v === 'object') {
                    return String(v.officer ?? v.name ?? v.label ?? '').trim();
                }
                return String(v ?? '').trim();
            }).filter(Boolean);
            if (items.length) parts.push(`${label}: ${items.join(', ')}`);
            continue;
        }
        if (raw && typeof raw === 'object') {
            const keys = Object.values(raw).filter((v) => v !== '' && v != null && v !== false).length;
            if (keys) parts.push(`${label} (${keys})`);
            continue;
        }
        const text = String(raw ?? '').trim().replace(/\s+/g, ' ');
        if (!text) continue;
        const short = text.length > 42 ? `${text.slice(0, 42)}…` : text;
        parts.push(short);
        if (parts.length >= 4) break;
    }
    return parts.slice(0, 6).join(' · ');
}

/** Count fillable fields in a group (checkbox/info/section excluded, matching footer progress). */
export function countSectionFields(fields, fillableTypes) {
    const counted = new Set(Array.isArray(fillableTypes) ? fillableTypes : []);
    const list = (Array.isArray(fields) ? fields : []).filter(
        (f) => f && f.name && counted.has(f.type) && f.type !== 'checkbox' && f.type !== 'body_tampered',
    );
    return list.length;
}

const hasValue = (v) => {
    if (Array.isArray(v)) return v.some((x) => x !== '' && x != null);
    if (typeof v === 'object' && v !== null) return Object.values(v).some(Boolean);
    return !!(v && String(v).trim());
};

/**
 * Section progress mirroring the footer's rules + conditional associated
 * fields: a ticked checkbox/body_tampered counts its associated input (and
 * ReportRequested also counts the always-required `department`), and filled
 * multi_officer recipient rows count too. Without this, Request Details has no
 * directly fillable fields and never reaches "complete".
 */
// Optional-when-blank fields: they count only once filled, so leaving one
// empty never blocks a section from showing as complete.
const OPTIONAL_IF_BLANK = new Set(['additionalstaff']);

export function getSectionProgress(fields, values, fillableTypes) {
    const counted = new Set(Array.isArray(fillableTypes) ? fillableTypes : []);
    let total = 0;
    let filled = 0;
    const seen = new Set();
    const addKey = (key) => {
        if (!key || seen.has(key)) return;
        seen.add(key);
        total += 1;
        if (hasValue(values?.[key])) filled += 1;
    };
    for (const f of Array.isArray(fields) ? fields : []) {
        if (!f) continue;
        if (f.name && counted.has(f.type) && f.type !== 'checkbox' && f.type !== 'body_tampered' && f.type !== 'multi_officer') {
            if ((OPTIONAL_IF_BLANK.has(f.name) || f.required === false) && !hasValue(values?.[f.name])) continue;
            addKey(f.name);
            continue;
        }
        if ((f.type === 'checkbox' || f.type === 'body_tampered') && hasValue(values?.[f.name])) {
            const assocKey = f.associatedInputField?.name || (f.type === 'body_tampered' ? `${f.name || 'bodyTampered'}Reason` : null);
            addKey(assocKey);
            if (f.name === 'ReportRequested') addKey('department');
            continue;
        }
        if (f.type === 'multi_officer') {
            const rows = Array.isArray(values?.[f.name]) ? values[f.name] : [];
            for (const row of rows) {
                total += 1;
                if (String(row?.officer || '').trim()) filled += 1;
            }
        }
    }
    return { total, filled, complete: total > 0 && filled === total };
}
