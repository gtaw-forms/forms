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
            if (raw) parts.push(label.replace(/\?$/, ''));
            continue;
        }
        if (field.type === 'image') {
            const n = Array.isArray(raw) ? raw.length : 0;
            if (n > 0) parts.push(`${label}: ${n} image${n === 1 ? '' : 's'}`);
            continue;
        }
        if (Array.isArray(raw)) {
            const items = raw.map((v) => String(v ?? '').trim()).filter(Boolean);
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
    return parts.slice(0, 5).join(' · ');
}

/** Count fillable fields in a group (checkbox/info/section excluded, matching footer progress). */
export function countSectionFields(fields, fillableTypes) {
    const counted = new Set(Array.isArray(fillableTypes) ? fillableTypes : []);
    const list = (Array.isArray(fields) ? fields : []).filter(
        (f) => f && f.name && counted.has(f.type) && f.type !== 'checkbox' && f.type !== 'body_tampered',
    );
    return list.length;
}
