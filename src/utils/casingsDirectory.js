/**
 * casingsDirectory.js — pure grouping/filtering for the Casings Directory.
 *
 * Source data: each morgue record carries `bullets[] = { type, id }[]`:
 *   - `id`   = striation ID (the cross-death join key)
 *   - `type` = calibre string (free-ish text, e.g. "9mm", ".45 ACP", "12 gauge")
 *
 * A row is one striation ID. `deaths` are distinct case records; repeating the
 * same ID twice on one body counts as one death (with `count` on that body).
 * Calibre never links records — it is only a display attribute and filter.
 */

/**
 * Short numeric IDs (<= 6 digits) are GTA World Law Enforcement character IDs
 * recorded when an officer submits/recovers the casing — NOT ballistic
 * striation fingerprints. They must never be treated as cross-death links
 * (the same officer ID recurs across many unrelated deaths and calibres).
 * Real striation IDs observed in the morgue data are 7-9+ digits.
 */
export function isOfficerCharacterId(id) {
    return /^\d{1,6}$/.test(String(id ?? '').trim());
}

const normalizeCalibreKey = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const displayCalibre = (value) => {
    const s = String(value ?? '').trim().replace(/\s+/g, ' ');
    return s || 'Unknown';
};

export const casingsRecordKey = (record) => String(record?.firebaseKey || record?.caseId || '');

const bulletsOf = (record) => {
    const b = record?.bullets;
    if (Array.isArray(b)) return b.filter(Boolean);
    if (b && typeof b === 'object' && Object.keys(b).length) return [b];
    return [];
};

const compareDeathNewest = (a, b) =>
    String(b.timeOfDeathISO || '').localeCompare(String(a.timeOfDeathISO || ''))
    || (Number(b.caseId) || 0) - (Number(a.caseId) || 0)
    || String(b.caseId || '').localeCompare(String(a.caseId || ''), undefined, { numeric: true });

/**
 * Build the casings index from a list of morgue records.
 * @returns {{
 *   rows: Array<object>,
 *   totalCasings: number,
 *   casingsWithId: number,
 *   noIdCount: number,
 *   bodiesWithCasings: number,
 *   multiDeathCount: number,
 * }}
 */
export function buildCasingsIndex(records) {
    const list = Array.isArray(records) ? records : [];
    const byId = new Map();
    const calibreForms = new Map(); // calibre key -> Map(display label -> occurrences)
    let totalCasings = 0;
    let noIdCount = 0;
    let bodiesWithCasings = 0;

    const noteCalibre = (key, label) => {
        let forms = calibreForms.get(key);
        if (!forms) { forms = new Map(); calibreForms.set(key, forms); }
        forms.set(label, (forms.get(label) || 0) + 1);
    };

    for (const rec of list) {
        const bullets = bulletsOf(rec);
        if (!bullets.length) continue;
        bodiesWithCasings += 1;
        const caseKey = casingsRecordKey(rec);
        for (const b of bullets) {
            totalCasings += 1;
            const id = String(b?.id ?? '').trim();
            const label = displayCalibre(b?.type);
            const calKey = normalizeCalibreKey(label);
            noteCalibre(calKey, label);
            if (!id) { noIdCount += 1; continue; }

            let entry = byId.get(id);
            if (!entry) { entry = { id, deaths: new Map() }; byId.set(id, entry); }
            let death = entry.deaths.get(caseKey);
            if (!death) {
                death = {
                    caseId: String(rec?.caseId ?? ''),
                    recordKey: caseKey,
                    name: rec?.name || 'Unknown',
                    timeOfDeath: rec?.timeOfDeath || '',
                    timeOfDeathISO: rec?.timeOfDeathISO || '',
                    location: rec?.location || '',
                    causeOfDeath: rec?.causeOfDeath || '',
                    count: 0,
                    calibreCounts: new Map(),
                    lastUpdated: Number(rec?.lastUpdated) || 0,
                };
                entry.deaths.set(caseKey, death);
            }
            death.count += 1;
            death.calibreCounts.set(calKey, (death.calibreCounts.get(calKey) || 0) + 1);
        }
    }

    // One canonical display label per calibre key (most common raw form).
    const labelForKey = new Map();
    for (const [key, forms] of calibreForms) {
        let best = 'Unknown';
        let bestN = -1;
        for (const [label, n] of forms) {
            if (n > bestN || (n === bestN && label.localeCompare(best) < 0)) {
                best = label; bestN = n;
            }
        }
        labelForKey.set(key, best);
    }

    const rows = [];
    for (const entry of byId.values()) {
        const rawDeaths = [...entry.deaths.values()];
        const keyCounts = new Map(); // calibre key -> occurrences across all deaths
        let latestIso = '';
        let latestCaseNum = 0;
        let latestUpdated = 0;
        let recoveredCount = 0;
        for (const d of rawDeaths) {
            recoveredCount += d.count;
            latestCaseNum = Math.max(latestCaseNum, Number(d.caseId) || 0);
            latestUpdated = Math.max(latestUpdated, d.lastUpdated || 0);
            if (String(d.timeOfDeathISO || '') > latestIso) latestIso = String(d.timeOfDeathISO || '');
            for (const [k, n] of d.calibreCounts) keyCounts.set(k, (keyCounts.get(k) || 0) + n);
        }

        const calibreEntries = [...keyCounts.keys()]
            .map((key) => ({ key, label: labelForKey.get(key) || 'Unknown', count: keyCounts.get(key) }))
            .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label))
            .map(({ key, label }) => ({ key, label }));

        const deaths = rawDeaths
            .map((d) => ({
                caseId: d.caseId,
                recordKey: d.recordKey,
                name: d.name,
                timeOfDeath: d.timeOfDeath,
                timeOfDeathISO: d.timeOfDeathISO,
                location: d.location,
                causeOfDeath: d.causeOfDeath,
                count: d.count,
                calibreKeys: [...d.calibreCounts.keys()],
                calibreLabels: [...d.calibreCounts.keys()].map((k) => labelForKey.get(k) || 'Unknown'),
            }))
            .sort(compareDeathNewest);

        const deathCount = deaths.length;
        const officerId = isOfficerCharacterId(entry.id);
        rows.push({
            id: entry.id,
            officerId,
            calibre: calibreEntries[0]?.label || 'Unknown',
            calibreEntries,
            // Calibre variation is expected on officer-ID entries (different
            // recoveries under the same officer), not a data mismatch.
            calibreConflict: !officerId && calibreEntries.length > 1,
            deaths,
            deathCount,
            multiple: !officerId && deathCount >= 2,
            recoveredCount,
            latestIso,
            latestCaseNum,
            latestUpdated,
        });
    }

    return {
        rows,
        totalCasings,
        casingsWithId: rows.reduce((sum, r) => sum + r.recoveredCount, 0),
        noIdCount,
        bodiesWithCasings,
        striationCount: rows.filter((r) => !r.officerId).length,
        officerIdCount: rows.filter((r) => r.officerId).length,
        officerIdCasings: rows.filter((r) => r.officerId).reduce((sum, r) => sum + r.recoveredCount, 0),
        multiDeathCount: rows.filter((r) => r.multiple).length,
    };
}

/** Calibre facet list with counts of casing rows per calibre key. */
export function getCalibreFacets(rows) {
    const facets = new Map(); // key -> { key, label, count }
    for (const row of rows || []) {
        for (const entry of row.calibreEntries || []) {
            let facet = facets.get(entry.key);
            if (!facet) { facet = { key: entry.key, label: entry.label, count: 0 }; facets.set(entry.key, facet); }
            facet.count += 1;
        }
    }
    return [...facets.values()].sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
}

/**
 * Filter + sort casing rows. Default sort is newest-first (the UI also lists
 * Newest first first in the picker).
 * @param {Array<object>} rows
 * @param {{ query?: string, calibreKey?: string, multipleOnly?: boolean, sort?: 'linked'|'newest' }} [options]
 */
export function filterCasings(rows, { query = '', calibreKey = '', multipleOnly = false, sort = 'newest' } = {}) {
    let out = Array.isArray(rows) ? rows : [];
    if (multipleOnly) out = out.filter((r) => r.multiple);
    if (calibreKey && calibreKey !== 'all') {
        out = out.filter((r) => (r.calibreEntries || []).some((c) => c.key === calibreKey));
    }
    const q = String(query || '').trim().toLowerCase();
    if (q) {
        const idQ = q.startsWith('#') ? q.slice(1) : q;
        out = out.filter((r) =>
            String(r.id).toLowerCase().includes(idQ)
            || String(r.lspdOfficer?.name || '').toLowerCase().includes(q)
            || String(r.lspdOfficer?.rank || '').toLowerCase().includes(q)
            || r.deaths.some((d) =>
                String(d.caseId || '').toLowerCase().includes(idQ)
                || String(d.recordKey || '').toLowerCase().includes(idQ)
                || String(d.name || '').toLowerCase().includes(q)),
        );
    }
    const sorted = [...out];
    if (sort === 'newest') {
        sorted.sort((a, b) =>
            (Number(!!a.officerId) - Number(!!b.officerId))
            || String(b.latestIso || '').localeCompare(String(a.latestIso || ''))
            || (b.latestCaseNum - a.latestCaseNum)
            || (b.latestUpdated - a.latestUpdated)
            || String(b.id).localeCompare(String(a.id)));
    } else {
        sorted.sort((a, b) =>
            (Number(!!a.officerId) - Number(!!b.officerId))
            || (Number(b.multiple) - Number(a.multiple))
            || (b.deathCount - a.deathCount)
            || String(b.latestIso || '').localeCompare(String(a.latestIso || ''))
            || (b.latestCaseNum - a.latestCaseNum)
            || String(b.id).localeCompare(String(a.id), undefined, { numeric: true }));
    }
    return sorted;
}
