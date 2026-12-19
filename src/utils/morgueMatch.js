/**
 * morgueMatch.js — shared scoring for matching an assigned autopsy request to
 * its morgue record.
 *
 * Used by the Assigned Autopsies "Load Case" modal (which also logs the match
 * for the bot-spam monitor) and the #/load/:requestId deep link, so both
 * paths choose the same record. Matching is by the REAL/OOC identity, never by
 * the generic "Unknown" wrapper, and prefers the record with the closest date
 * of death (with AM/PM-aware time handling).
 *
 * Regression (2026-12-19, Case #581 / t=10571): "Unknown" was included as a
 * match term and matched every unidentified record; "08:27 PM" was parsed as
 * 08:27, so a same-day Jack Sanchez record (#88273, died 08:51) got a bogus
 * +100 time bonus and tied the correct Dequan Brown record (#88281) at 530.
 * Both were synced in one batch and #88273's lastUpdated was 1ms newer, so it
 * won the tie and its body was pre-filled into Dequan Brown's autopsy report.
 */
import { matchTerms, isUsableToken, oocFromParsedName } from './doePlaceholders';

const MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Normalise a name for exact identity comparison. */
function normName(value) {
    return String(value || '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Extract the ((OOC)) inside a morgue record name, e.g. "Unknown (( Jack Sanchez ))". */
export function extractMorgueOoc(rec) {
    const name = typeof rec === 'string' ? rec : rec?.name;
    const m = String(name || '').match(/\(\(\s*([^()]*?)\s*\)\)/);
    return m ? m[1].trim() : '';
}

/** Numeric morgue case id for newest-first ordering (null when non-numeric). */
function numericCaseId(rec) {
    const raw = rec?.caseId ?? rec?.firebaseKey;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/** Newest-first order: case id first (records sync in batches with equal/skewed timestamps), then lastUpdated/death time. */
function compareNewest(a, b) {
    const na = numericCaseId(a);
    const nb = numericCaseId(b);
    if (na !== null && nb !== null && na !== nb) return nb - na;
    const updatedDiff = (Number(b?.lastUpdated) || 0) - (Number(a?.lastUpdated) || 0);
    if (updatedDiff) return updatedDiff;
    return (recordDeathMs(b) || 0) - (recordDeathMs(a) || 0);
}

function recordDeathMs(rec) {
    const iso = rec?.timeOfDeathISO;
    if (iso) {
        const t = Date.parse(iso);
        if (!Number.isNaN(t)) return t;
    }
    const text = rec?.timeOfDeath;
    if (text) {
        const t = Date.parse(text);
        if (!Number.isNaN(t)) return t;
    }
    return NaN;
}

/**
 * Parse a time of death to minutes after midnight.
 * Handles 12-hour values ("08:27 PM", "12:05 AM") and 24-hour values
 * ("20:27", "20:27:17", or a full morgue timestamp containing "20:27:17").
 * @returns {number|null}
 */
export function parseTimeToMinutes(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    // Prefer a token with an explicit AM/PM suffix; otherwise take HH:MM(:SS).
    const m = raw.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
    if (!m) return null;
    let hour = parseInt(m[1], 10);
    const minute = parseInt(m[2], 10);
    const ampm = (m[3] || '').toLowerCase();
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 23 || minute > 59) return null;
    if (ampm === 'pm' && hour < 12) hour += 12;
    else if (ampm === 'am' && hour === 12) hour = 0;
    return hour * 60 + minute;
}

/** Extract YYYY-MM-DD from a request date ("18/DEC/2026") or morgue record date. */
function parseRequestDay(value) {
    const s = String(value || '').trim();
    const m = s.match(/(\d{1,2})\/([a-z]+)\/(\d{4})/i);
    if (!m) return null;
    const month = MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (month === undefined) return null;
    return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function parseRecordDay(rec) {
    const iso = String(rec?.timeOfDeathISO || '').trim();
    const isoMatch = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    const text = String(rec?.timeOfDeath || '');
    const m = text.match(/(\d{1,2})\s+([a-z]+),?\s+(\d{4})/i);
    if (!m) return null;
    const month = MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (month === undefined) return null;
    return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

/** Typo-tolerant haystack check (kept from the modal matcher). */
function haystackMatchesTerm(hay, term) {
    if (!term) return false;
    if (hay.includes(term)) return true;
    const words = term.split(/\s+/).filter(isUsableToken);
    if (words.length === 0) return false;
    return words.every((w) => {
        const variants = new Set([w]);
        for (let i = 0; i < w.length - 1; i++) {
            if (w[i] !== w[i + 1]) variants.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));
        }
        for (let i = 0; i < w.length; i++) {
            const v = w.slice(0, i) + w.slice(i + 1);
            if (v.length >= 4) variants.add(v);
        }
        return [...variants].some((v) => hay.includes(v));
    });
}

/**
 * Score every morgue record against an assignment entry.
 * @param {object} entry — assignment row ({ name, oocName, parsed: { dateOfDeath, timeOfDeath, placeOfDeath } })
 * @param {Array<object>} records — full morgue record list
 * @returns {{ bestMatch: object|null, bestScore: number, ranked: Array<{rec:object, score:number}> }}
 */
export function pickMorgueMatch(entry, records = []) {
    const parsed = entry?.parsed || {};
    const parsedOoc = oocFromParsedName(parsed.decedentName);
    const requestOoc = String(entry?.oocName || parsedOoc || '').trim();
    const terms = matchTerms(entry?.name, requestOoc);
    const reqOocNorm = normName(requestOoc);
    if (terms.length === 0) return { bestMatch: null, bestScore: 0, ranked: [] };

    const parsedLoc = String(parsed.placeOfDeath || '').toLowerCase();
    const parsedDate = String(parsed.dateOfDeath || '').toLowerCase();
    const parsedTime = String(parsed.timeOfDeath || '').trim();
    const reqDay = parseRequestDay(parsedDate);

    const ordered = [...records].sort(compareNewest);
    const recScores = new Map(); // caseKey -> { rec, score, order }

    ordered.forEach((rec, order) => {
        const recKey = String(rec?.caseId ?? rec?.firebaseKey ?? rec?.name ?? '');
        const rn = String(rec?.name || '').toLowerCase();
        const rDay = parseRecordDay(rec);
        const dateClash = !!(reqDay && rDay && reqDay !== rDay);
        let best = recScores.get(recKey);

        for (const term of terms) {
            if (!term) continue;
            let s = 0;
            if (rn === term) s = 999;
            else if (rn.includes(term)) s = Math.max(rn.length, 60) + term.length * 10;
            else if (term.includes(rn)) s = Math.max(term.length, 60) + rn.length * 10;
            else if (haystackMatchesTerm(rn, term)) s = Math.max(rn.length, 55) + term.length * 5;
            else continue;

            // Real/OOC identity exact match: strongly prefer the actual named
            // decedent over partial-token or placeholder coincidences.
            const recOocNorm = normName(extractMorgueOoc(rec));
            if (reqOocNorm && (recOocNorm === reqOocNorm || normName(rec.name) === reqOocNorm)) s += 250;

            const cause = String(rec?.causeOfDeath || '').toLowerCase();
            const loc = String(rec?.location || '').toLowerCase();
            if (cause.includes('death reason missing') || (cause.includes('missing') && cause.includes('ck'))) s -= 200;
            if (loc.includes('location unknown') || loc === 'unknown') s -= 100;
            if (parsedLoc) {
                if (loc.includes(parsedLoc.slice(0, 10))
                    || (parsedLoc.split(',')[0].trim() && loc.includes(parsedLoc.split(',')[0].trim().toLowerCase()))) {
                    s += 50;
                } else {
                    const parsedTerms = parsedLoc.split(/[,;\s]+/).filter(Boolean);
                    const locTerms = loc.split(/[,;\s-]+/).filter((t) => t.length > 3);
                    if (locTerms.some((lt) => parsedTerms.includes(lt))) s += 50;
                }
            }
            if (reqDay) {
                // Same calendar day of death; compare time only then.
                if (rDay === reqDay) {
                    s += 300;
                    const parsedMins = parseTimeToMinutes(parsedTime);
                    const recMins = parseTimeToMinutes(rec?.timeOfDeath || rec?.timeOfDeathISO || '');
                    if (parsedMins !== null && recMins !== null) {
                        const diff = Math.abs(parsedMins - recMins);
                        if (diff <= 15) s += 200;
                        else if (diff <= 60) s += 100;
                        else if (diff <= 180) s += 50;
                    }
                }
            }
            if (dateClash) s -= 100;
            if (!best || s > best.score) {
                best = { rec, score: s, order };
                recScores.set(recKey, best);
            }
        }
    });

    const ranked = [...recScores.values()]
        .sort((a, b) => b.score - a.score || a.order - b.order)
        .map(({ rec, score }) => ({ rec, score }));
    const best = ranked[0] || null;
    const bestMatch = best && best.score >= 50 ? best.rec : null;
    return { bestMatch, bestScore: best ? best.score : 0, ranked };
}
