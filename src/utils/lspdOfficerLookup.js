/**
 * lspdOfficerLookup.js — developer-only LSPD character-id resolution for the
 * Forensic Medicine Lab - Casings directory.
 *
 * Accepts either:
 *   - the VPS /api/roster/lspd member array: [{ characterId, name, rank, ... }]
 *   - the getOfficerRoster `lspdCharacterIds` map: { [id]: { name, rank } }
 * and returns a clean `{ [id]: { name, rank? } }` lookup keyed by numeric id.
 */

const cleanText = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function normalizeLspdOfficerLookup(input) {
    const out = {};
    const add = (rawId, rawName, rawRank) => {
        const id = String(rawId ?? '').trim();
        if (!/^\d{1,7}$/.test(id)) return;
        const name = cleanText(rawName, 120);
        if (!name) return;
        const rank = cleanText(rawRank, 120);
        out[id] = rank ? { name, rank } : { name };
    };
    if (Array.isArray(input)) {
        for (const member of input) add(member?.characterId, member?.name, member?.rank);
    } else if (input && typeof input === 'object') {
        for (const [id, val] of Object.entries(input)) add(id, val?.name, val?.rank);
    }
    return out;
}

export function resolveLspdOfficer(lookup, id) {
    if (!lookup || typeof lookup !== 'object') return null;
    const key = String(id ?? '').trim();
    if (!key) return null;
    const hit = lookup[key];
    return hit && hit.name ? hit : null;
}
