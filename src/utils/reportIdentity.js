/**
 * reportIdentity.js — stable identity for merging VPS saved-report rows with
 * RTDB scheduledReports rows.
 *
 * The VPS store sanitises report keys (e.g. `Case_Unknown_Dequan_Brown_123`)
 * while RTDB keeps `Case_Unknown_((Dequan_Brown))_123`, so the same report can
 * appear twice in the Saved Reports / Fix Deployed Report / DEBUG Fix Broken
 * Deploys lists. The report timestamp (created once in the web app and copied
 * to both stores) is the stable identity.
 */
export function reportIdentity(report) {
    if (!report) return '';
    const ts = Number(report.timestamp);
    if (Number.isFinite(ts) && ts > 0) return `ts:${ts}`;
    const key = String(report.key || '').replace(/[()]/g, '');
    return key ? `key:${key}` : '';
}

/** Keep the RTDB scheduled row (live deploy status + edit target) over the VPS mirror. */
export function preferReportRow(existing, candidate) {
    if (!existing) return candidate;
    if (candidate._src === 'scheduled' && existing._src !== 'scheduled') return candidate;
    if (existing._src === 'scheduled' && candidate._src !== 'scheduled') return existing;
    return (Number(candidate.timestamp) || 0) > (Number(existing.timestamp) || 0) ? candidate : existing;
}

/** Collapse duplicate VPS/scheduled rows for the same report. */
export function dedupeReports(list = []) {
    const byId = new Map();
    for (const report of list || []) {
        if (!report) continue;
        const id = reportIdentity(report);
        if (!id) continue;
        byId.set(id, preferReportRow(byId.get(id), report));
    }
    return [...byId.values()];
}
