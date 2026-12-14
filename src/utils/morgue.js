import { sanitizeMorgueText } from './textUtils';

// ---------------------------------------------------------------------------
// Morgue Record Parsing
// ---------------------------------------------------------------------------

/**
 * Extract a DNA profile code from morgue text, supporting BOTH the current
 * "DNA PROFILE: DNA-<hex>" format and the legacy "DNA Profile<hex>" format.
 * Preserves whichever format the source used (returns 'N/A' when absent).
 */
export function parseDnaProfile(text) {
    const s = String(text || '');
    // New format: "DNA PROFILE: DNA-00011C5E" (hyphen prefix + hex code).
    const newMatch = s.match(/DNA PROFILE\s*:?\s*\n?\s*(DNA-[0-9A-F]{4,})/i);
    if (newMatch) return newMatch[1].trim();
    // Legacy format: "DNA Profile<hex>" (label + hex, no separator) or "DNA PROFILE: <hex>".
    const legacyMatch = s.match(/DNA PROFILE\s*:?\s*\n?\s*([0-9A-F]{6,})/i);
    if (legacyMatch) return legacyMatch[1].trim();
    return 'N/A';
}

const MORGUE_MONTH_INDEX = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };

/**
 * Normalize the game's "Weekday, DD Month YYYY HH:MM:SS" time-of-death into an
 * ISO string ("YYYY-MM-DDTHH:MM:SS"). The bot prefers this over the display
 * string so its date tie-break never depends on the game's format. Returns ''
 * when unparseable.
 */
export const morgueTimeToIso = (value) => {
    if (!value) return '';
    const m = String(value).match(/(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return '';
    const month = MORGUE_MONTH_INDEX[m[2].toLowerCase()];
    if (month === undefined) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${m[3]}-${pad(month + 1)}-${pad(m[1])}T${pad(m[4])}:${pad(m[5])}:${m[6] ? pad(m[6]) : '00'}`;
};

export const parseMorgueRecord = (text) => {
    if (!text || !text.trim()) return null;

    const sanitizedText = sanitizeMorgueText(text);

    const record = {};

    const caseMatch = sanitizedText.match(/CASE\s+#(\d+)/i);
    record.caseId = caseMatch ? caseMatch[1] : 'Unknown';

    const extractField = (label) => {
        const boundaries = '(?:NAME:|SEX:|IDENTIFIED:|LOCATION:|TIME OF DEATH:|CAUSE OF DEATH:|SIGNATURE:|DNA PROFILE|PHYSICAL DESCRIPTION|FORENSIC DETAILS|AUTOPSY FINDINGS|-----------------|$|\\n[A-Z\\s]+:)';
        const regex = new RegExp(`${label}:\\s*\\n?\\s*([\\s\\S]*?)(?=\\s*${boundaries})`, 'i');
        const match = sanitizedText.match(regex);
        return match ? match[1].trim() : 'Unknown';
    };

    record.name = extractField('NAME');
    record.sex = extractField('SEX');
    record.identified = extractField('IDENTIFIED');
    record.location = extractField('LOCATION');
    record.timeOfDeath = extractField('TIME OF DEATH');
    record.timeOfDeathISO = morgueTimeToIso(record.timeOfDeath);
    record.causeOfDeath = extractField('CAUSE OF DEATH');

    // DNA profile — supports BOTH the new "DNA PROFILE: DNA-<hex>" format and
    // the legacy "DNA Profile<hex>" format (preserves whichever the server sends).
    record.dnaProfile = parseDnaProfile(sanitizedText);

    const ageMatch = sanitizedText.match(/Estimated age:\s*([\s\S]*?)(?=\n[A-Z\s]{3,}:|Tattoos description:|FORENSIC DETAILS|AUTOPSY FINDINGS|Visible injuries:|$)/i);
    record.estimatedAge = ageMatch ? ageMatch[1].trim() : 'Unknown';

    const tattooMatch = sanitizedText.match(/Tattoos description:\s*([\s\S]*?)(?=\n[A-Z\s]{3,}:|Estimated age:|FORENSIC DETAILS|AUTOPSY FINDINGS|Visible injuries:|$)/i);
    record.tattoos = tattooMatch ? tattooMatch[1].trim() : 'None';

    const bacMatch = sanitizedText.match(/Blood alcohol concentration \(BAC\)\s*([\d.]+%?)/i);
    record.bac = bacMatch ? bacMatch[1].trim() : '0.00%';

    const narcoticsMatch = sanitizedText.match(/Traces of narcotics\s*([\s\S]*?)(?=\n[A-Z\s]{3,}:|Bullet|AUTOPSY FINDINGS|FORENSIC DETAILS|$)/i);
    record.narcotics = narcoticsMatch ? narcoticsMatch[1].trim() : 'None';

    const bulletMatches = [...sanitizedText.matchAll(/Bullet recovered with striation marks - (.*)\s*#(\d+)/gi)];
    record.bullets = bulletMatches.map(m => ({ type: m[1].trim(), id: m[2] }));

    const findingsSectionMatch = sanitizedText.match(/AUTOPSY FINDINGS[\s\S]*?TIME\s+WOUND TYPE\s+BODY PART\s+DIST\.([\s\S]*?)(?=\n----------------|$)/i);
    if (findingsSectionMatch) {
        const tableBody = findingsSectionMatch[1].trim();
        const rows = tableBody.split(/(?=\d{2}:\d{2}:\d{2})/).filter(r => r.trim());

        record.findings = rows.map(row => {
            const timeMatch = row.match(/(\d{2}:\d{2}:\d{2})/);
            if (!timeMatch) return null;

            const time = timeMatch[1];
            const rest = row.replace(time, '').trim();

            const parts = rest.split(/\t|\s{2,}/).map(p => p.trim()).filter(Boolean);

            return {
                time: time,
                type: parts[0] || 'Unknown',
                part: parts[1] || '—',
                dist: parts[2] || '—'
            };
        }).filter(Boolean);
    } else {
        record.findings = [];
    }

    const physicalStart = sanitizedText.indexOf('PHYSICAL DESCRIPTION');
    if (physicalStart !== -1) {
        const ageStart = sanitizedText.indexOf('Estimated age:');
        const tattooStart = sanitizedText.indexOf('Tattoos description:');
        const forensicStart = sanitizedText.indexOf('FORENSIC DETAILS');
        const stopKeywords = [ageStart, tattooStart, forensicStart].filter(idx => idx !== -1 && idx > physicalStart);
        const stopIndex = stopKeywords.length > 0 ? Math.min(...stopKeywords) : sanitizedText.length;
        record.physicalDescription = sanitizedText.substring(physicalStart + 20, stopIndex).trim();
    }

    return record;
};

export const parseBulkMorgueRecords = (text) => {
    if (!text || !text.trim()) return [];

    const blocks = text.split(/\bMORGUE\b/i).filter(block => block.trim().length > 50);
    return blocks.map(block => parseMorgueRecord(block)).filter(record => record !== null);
};

// ---------------------------------------------------------------------------
// CK marker detection
// ---------------------------------------------------------------------------

/**
 * Matches a literal "(CK)" marker (case-insensitive, tolerant of inner
 * spacing like "( CK )"). Kept strict on the parens so everyday words
 * containing "ck" (sick, stock, block) never match.
 */
export const CK_MARKER_RE = /\(\s*ck\s*\)/i;

/**
 * True when any textual field of a morgue record contains a "(CK)" marker —
 * name, cause of death, location, descriptions, notes, ballistics, findings.
 */
export const recordContainsCK = (record) => {
    if (!record || typeof record !== 'object') return false;
    const parts = [];
    for (const key of ['name', 'causeOfDeath', 'location', 'physicalDescription',
        'adminNote', 'tattoos', 'sex', 'identified', 'timeOfDeath',
        'timeOfDeathISO', 'dnaProfile', 'estimatedAge', 'bac', 'narcotics']) {
        if (record[key] != null && record[key] !== '') parts.push(String(record[key]));
    }
    if (Array.isArray(record.bullets)) {
        for (const b of record.bullets) {
            if (typeof b === 'string') parts.push(b);
            else if (b && typeof b === 'object') {
                if (b.type) parts.push(String(b.type));
                if (b.id) parts.push(String(b.id));
            }
        }
    }
    if (Array.isArray(record.findings)) {
        for (const f of record.findings) {
            if (f && typeof f === 'object') {
                parts.push([f.time, f.type, f.part, f.dist].filter(Boolean).join(' '));
            } else if (f != null) {
                parts.push(String(f));
            }
        }
    }
    return parts.some((v) => CK_MARKER_RE.test(v));
};

// ---------------------------------------------------------------------------
// Morgue BBCode Generation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Browser working set (cold-boot perf, 2026-12-10)
// ---------------------------------------------------------------------------
// Default browser view: trailing window of death dates, not the full 7000+
// records (~16MB). Older bodies are reached via the archive search
// (full-history `q`) or the on-demand full fetch the Load-case matchers use.
export const MORGUE_WINDOW_DAYS = 30;

/**
 * Normalize a loadMorgueRecords() options argument into the request shape.
 * @param {boolean|object} [options] — true = forced full fetch; otherwise
 *   { force?, q?, limit?, days? } (q = archive search, limit/days = window)
 * @returns {{ force:boolean, q:string, limit:number, days:number,
 *   isFull:boolean, key:string }} — key dedups identical in-flight requests.
 */
export function resolveMorgueFetch(options) {
    const force = options === true || !!options?.force;
    const q = typeof options?.q === 'string' ? options.q.trim() : '';
    const limit = Number.isFinite(Number(options?.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 0;
    const days = Number.isFinite(Number(options?.days)) && Number(options.days) > 0 ? Number(options.days) : 0;
    const isFull = !q && !limit && !days;
    const key = force
        ? `force:${q}|${limit}|${days}`
        : q ? `q:${q}|${limit}` : (limit || days) ? `window:${days}|${limit}` : 'full';
    return { force, q, limit, days, isFull, key };
}

// ---------------------------------------------------------------------------
// Freshness (Morgue Records panel)
// ---------------------------------------------------------------------------
// Records are transcribed from the in-game morgue by hand, roughly every two
// days. The panel states that cadence rather than promising a fixed schedule,
// and flags anything past the window as overdue.
export const MORGUE_REFRESH_CADENCE_MS = 48 * 60 * 60 * 1000;

/**
 * Latest import time, in epoch ms, across the loaded records — floored by the
 * data-version timestamp (which is the only signal that covers deletions).
 * Returns null when neither source has a timestamp.
 *
 * The version is a counter in some paths (MorgueManager increments it) and an
 * epoch in others (morgue-api stamps Date.now()), so only epoch-sized values
 * are used as a time. Epoch 1e12 ≈ Sep 2001 — anything smaller is a counter.
 */
export function morgueLastUpdatedAt(records, versionAt) {
    let latest = 0;
    if (Array.isArray(records)) {
        for (const r of records) {
            const t = Number(r?.lastUpdated) || 0;
            if (t > latest) latest = t;
        }
    }
    const version = Number(versionAt) || 0;
    if (version > 1e12 && version > latest) latest = version;
    return latest || null;
}

/** True when the data is older than the usual refresh window. */
export function isMorgueOverdue(lastUpdatedAt, now = Date.now()) {
    if (!lastUpdatedAt) return false;
    return now - Number(lastUpdatedAt) > MORGUE_REFRESH_CADENCE_MS;
}

/** Human relative age: "just now", "12 minutes ago", "2 days ago". */
export function formatMorgueAge(ts, now = Date.now()) {
    if (!ts) return 'never';
    const mins = Math.round(Math.max(0, now - Number(ts)) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

export const generateMorgueBBCode = (record, { redacted = false } = {}) => {
    if (!record) return '';

    const findingsTable = record.findings && record.findings.length > 0
        ? `[table]
[tr]
[td][b]TIME[/b][/td]
[td][b]WOUND TYPE[/b][/td]
[td][b]BODY PART[/b][/td]
[td][b]DIST.[/b][/td]
[/tr]
${record.findings.map(f => `[tr]
[td]${f.time}[/td]
[td]${f.type}[/td]
[td]${f.part}[/td]
[td]${f.dist}[/td]
[/tr]`).join('\n')}
[/table]`
        : '[i]No findings recorded.[/i]';

    const adminNoteSection = record.adminNote
        ? `[hr][/hr]
[b]ADMINISTRATIVE NOTES:[/b]
[quote]
${record.adminNote}
[/quote]`
        : '';

    const bulletsArr = Array.isArray(record.bullets) ? record.bullets : [];
    const bulletsText = redacted
        ? (bulletsArr.length > 0
            ? bulletsArr.map(b => `[*] REDACTED STRIATION - REDACTED ${(b.type || '').toLowerCase().includes('gauge') ? 'PELLET' : 'BULLET'} TYPE`).join('\n')
            : '[*] None')
        : (bulletsArr.length > 0
            ? bulletsArr.map(b => `[*] Bullet recovered with striation marks - ${b.type} #${b.id}`).join('\n')
            : '[*] None');

    return `[divbox=white]
[center][size=150][b]MORGUE INTAKE RECORD[/b][/size]
[size=120][b]CASE #${record.caseId}[/b][/size][/center]

${adminNoteSection}

[hr][/hr]

[b]NAME:[/b] ${record.name}
[b]SEX:[/b] ${record.sex}
[b]IDENTIFIED:[/b] ${record.identified}
[b]LOCATION:[/b] ${record.location}
[b]TIME OF DEATH:[/b] ${record.timeOfDeath}
[b]CAUSE OF DEATH:[/b] ${record.causeOfDeath}

[hr][/hr]

[b]DNA PROFILE:[/b] 
[code]${record.dnaProfile}[/code]

[hr][/hr]

[b]PHYSICAL DESCRIPTION:[/b]
[quote]
${record.physicalDescription}
[b]Estimated age:[/b] ${record.estimatedAge}
[b]Tattoos description:[/b] ${record.tattoos}
[/quote]

[hr][/hr]

[b]FORENSIC DETAILS:[/b]
[list]
[*] [b]Blood alcohol concentration (BAC):[/b] ${record.bac}
[*] [b]Traces of narcotics:[/b] ${record.narcotics}
${bulletsText}
[/list]

[hr][/hr]

[b]AUTOPSY FINDINGS:[/b]
${findingsTable}

[hr][/hr]

[right][size=85][i]Generated by PHMC Morgue E-Portal[/i][/size][/right]
[/divbox]`;
};
