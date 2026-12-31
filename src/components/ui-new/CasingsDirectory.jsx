import React, { useState, useMemo, useEffect } from 'react';
import {
  MORGUE_WINDOW_DAYS, morgueLastUpdatedAt, formatMorgueAge,
} from '../../utils/morgue';
import {
  buildCasingsIndex, getCalibreFacets, filterCasings, casingsRecordKey,
} from '../../utils/casingsDirectory';
import { normalizeLspdOfficerLookup, resolveLspdOfficer } from '../../utils/lspdOfficerLookup';
import { triggerGetOfficerRoster } from '../../services/firebaseFunctions';
import { isDevAuthBypassEnabled } from '../../utils/devMode';
import MorgueRecordCard from './MorgueRecordCard';

/**
 * CasingsDirectory.jsx — Forensic Medicine Lab - Casings directory.
 *
 * One row per striation ID; rows with the same ID on >=2 distinct death records
 * are highlighted as "multiple deaths". Calibre is a filter/display attribute,
 * never a link. Casing IDs and calibres are rendered UNREDACTED here (unlike
 * the record card / BBCode export), so the nav entry is gated to PHMC staff
 * (see ui-new/index.jsx). `developerAccess` unlocks the Website
 * Developer/Maintainer-only LSPD officer-id lookup on short "Officer ID" rows.
 */

const PAGE_TITLE = 'Forensic Medicine Lab - Casings';
const PAGE_SIZE = 50;

const shortTOD = (t) => {
  const m = String(t || '').match(/(\w+),\s*(\d+)\s*(\w+)\s*(\d+)\s*(\d+):(\d+)/);
  if (!m) return String(t || '—').split(' ').slice(0, 4).join(' ') || '—';
  return `${m[1].slice(0, 3)} ${m[2]} ${m[3].slice(0, 3)} ${m[4]}, ${m[5]}:${m[6]}`;
};

const AMBER = '#E8A33D';
const RED = '#E5566B';

const CasingsDirectory = ({ records, isLoading, morgueScope, ensureFullMorgueRecords, isAuthenticated, developerAccess = false }) => {
  const [search, setSearch] = useState('');
  const [calibreKey, setCalibreKey] = useState('all');
  const [multipleOnly, setMultipleOnly] = useState(false);
  const [sort, setSort] = useState('newest');
  const [expandedId, setExpandedId] = useState(null);
  const [page, setPage] = useState(1);
  const [selectedRecord, setSelectedRecord] = useState(null);
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [lspdLookup, setLspdLookup] = useState({});

  const scopeIsFull = morgueScope?.type === 'full';

  // The directory is only meaningful over the full history: a 30-day working
  // set would call a casing linked to an older death "1 death". Load the full
  // set (existing matcher path, IndexedDB-cached) when this view opens.
  useEffect(() => {
    if (!isAuthenticated) return;
    if (scopeIsFull) return;
    ensureFullMorgueRecords?.();
  }, [isAuthenticated, scopeIsFull, ensureFullMorgueRecords]);

  useEffect(() => {
    setPage(1);
  }, [search, calibreKey, multipleOnly, sort]);

  useEffect(() => {
    const timer = setInterval(() => setClockTick(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedRecord) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setSelectedRecord(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedRecord]);

  // Developer-only LSPD officer lookup (short casing ids are LEO character ids).
  // The callable withholds the id map for non-maintainers; the localhost dev
  // bypass reads the VPS roster through the Vite dev proxy instead.
  useEffect(() => {
    if (!developerAccess || !isAuthenticated) return undefined;
    let cancelled = false;
    (async () => {
      try {
        let source;
        if (isDevAuthBypassEnabled()) {
          const res = await fetch('/dev-lspd-roster');
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          source = json?.members || [];
        } else {
          const res = await triggerGetOfficerRoster();
          source = res?.lspdCharacterIds || {};
        }
        if (!cancelled) setLspdLookup(normalizeLspdOfficerLookup(source));
      } catch (err) {
        console.warn('[CasingsDirectory] LSPD officer lookup unavailable:', err?.message || err);
        if (!cancelled) setLspdLookup({});
      }
    })();
    return () => { cancelled = true; };
  }, [developerAccess, isAuthenticated]);

  const index = useMemo(() => buildCasingsIndex(records), [records]);
  const rows = useMemo(() => {
    if (!developerAccess || Object.keys(lspdLookup).length === 0) return index.rows;
    return index.rows.map((row) => {
      if (!row.officerId) return row;
      const officer = resolveLspdOfficer(lspdLookup, row.id);
      return officer ? { ...row, lspdOfficer: officer } : row;
    });
  }, [index, developerAccess, lspdLookup]);
  const lspdMatchedCount = useMemo(() => rows.filter((r) => r.lspdOfficer).length, [rows]);
  const facets = useMemo(() => getCalibreFacets(rows), [rows]);
  const filtered = useMemo(
    () => filterCasings(rows, { query: search, calibreKey, multipleOnly, sort }),
    [rows, search, calibreKey, multipleOnly, sort],
  );
  const recordsByKey = useMemo(() => {
    const map = new Map();
    for (const r of records || []) {
      const key = casingsRecordKey(r);
      if (key) map.set(key, r);
      if (r?.firebaseKey) map.set(String(r.firebaseKey), r);
      if (r?.caseId) map.set(String(r.caseId), r);
    }
    return map;
  }, [records]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const lastUpdated = useMemo(() => morgueLastUpdatedAt(records, null), [records]);
  const updatedLabel = lastUpdated
    ? `Updated ${formatMorgueAge(lastUpdated, clockTick)}`
    : (isLoading ? 'Loading…' : 'No records loaded');

  const openRecord = (death) => {
    const rec = recordsByKey.get(death.recordKey) || recordsByKey.get(death.caseId);
    if (rec) setSelectedRecord(rec);
  };

  const clearFilters = () => {
    setSearch('');
    setCalibreKey('all');
    setMultipleOnly(false);
  };

  const hasFilters = !!search.trim() || calibreKey !== 'all' || multipleOnly;

  return (
    <div className="morgue-root" style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }}>
      {!isAuthenticated && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '3rem', gap: 16 }}>
          <i className="fas fa-lock" style={{ fontSize: 32, color: 'var(--text-muted)', opacity: 0.4 }} />
          <div style={{ textAlign: 'center' }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 16, color: 'var(--text)' }}>Authentication Required</h3>
            <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13, maxWidth: 360 }}>
              You must be signed in to access the casings directory.
            </p>
          </div>
        </div>
      )}

      {isAuthenticated && (<>
      <div className="morgue-header" style={{ padding: '12px 18px 10px', borderBottom: '1px solid var(--border)' }}>
        <div className="morgue-header-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
          <span className="morgue-title" style={{ fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>{PAGE_TITLE}</span>
          <span className="morgue-subtitle" style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
            {scopeIsFull
              ? `${index.striationCount.toLocaleString()} striation IDs${index.officerIdCount ? ` + ${index.officerIdCount} officer IDs` : ''} · ${index.bodiesWithCasings.toLocaleString()} bodies · ${index.multiDeathCount.toLocaleString()} in multiple deaths`
              : `Newest ${MORGUE_WINDOW_DAYS} days loaded — full history loading`}
          </span>
          <span className="morgue-updated-pill" style={{
            marginLeft: 'auto', fontSize: 11, whiteSpace: 'nowrap',
            color: 'var(--teal)', border: '1px solid var(--teal)',
            borderRadius: 20, padding: '4px 12px',
          }}>
            ● {updatedLabel}
          </span>
        </div>

        <div className="lookup-bar" style={{ marginBottom: 8 }}>
          <div className="morgue-search-wrap">
            <input
              type="text"
              className="morgue-search-input"
              placeholder={developerAccess ? 'Search striation ID, case #, decedent or LSPD officer' : 'Search striation ID, case # or decedent'}
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label="Search casings"
            />
            {search && (
              <button
                type="button"
                className="morgue-search-clear"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                title="Clear search"
              >
                <i className="fas fa-xmark" />
              </button>
            )}
          </div>
          <select
            value={calibreKey}
            onChange={e => setCalibreKey(e.target.value)}
            aria-label="Filter by calibre"
            title="Filter by calibre"
            style={{ width: 'auto', minWidth: 160, maxWidth: 220, margin: 0 }}
          >
            <option value="all">All calibres ({index.rows.length})</option>
            {facets.map(f => (
              <option key={f.key} value={f.key}>{f.label} ({f.count})</option>
            ))}
          </select>
          <button
            type="button"
            className={`btn btn-ghost morgue-ck-btn${multipleOnly ? ' is-active' : ''}`}
            style={{
              fontSize: 12, whiteSpace: 'nowrap', borderRadius: 20, padding: '8px 16px',
              ...(multipleOnly ? { borderColor: AMBER, color: AMBER } : {}),
            }}
            onClick={() => setMultipleOnly(v => !v)}
            title="Show only casings recovered in two or more deaths"
          >
            Multiple deaths only{multipleOnly ? ` (${filtered.length})` : index.multiDeathCount > 0 ? ` (${index.multiDeathCount})` : ''}
          </button>
          <select
            value={sort}
            onChange={e => setSort(e.target.value)}
            aria-label="Sort casings"
            title="Sort casings"
            style={{ width: 'auto', minWidth: 150, margin: 0 }}
          >
            <option value="newest">Newest first</option>
            <option value="linked">Most linked first</option>
          </select>
        </div>

        <div className="morgue-mobile-status">
          <span className="morgue-mobile-count">
            {filtered.length.toLocaleString()} {filtered.length === 1 ? 'casing' : 'casings'}
          </span>
          <span className="morgue-mobile-updated" style={{ color: 'var(--teal)', borderColor: 'var(--teal)' }}>
            {updatedLabel}
          </span>
        </div>

        <div className="morgue-scan-summary" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
          <span className="morgue-scan-desktop">
            Showing {filtered.length} of {index.rows.length} entries · grouped by striation ID, same ID on two bodies = linked · click a row to see linked deaths
          </span>
          <span className="morgue-scan-mobile">Same ID on two bodies = linked</span>
        </div>
      </div>

      <div className="morgue-list" style={{ flex: 1, overflow: 'auto', padding: '10px 18px', position: 'relative' }}>
        {isLoading && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center', gap: 12,
            background: 'rgba(11,18,32,0.85)', zIndex: 5,
          }}>
            <div style={{
              width: 40, height: 40, borderRadius: '50%',
              border: '3px solid var(--border)', borderTopColor: 'var(--teal)',
              animation: 'spin 0.8s linear infinite',
            }} />
            <div style={{ color: 'var(--text-muted)', fontSize: 13, fontFamily: 'var(--mono)' }}>
              Loading full morgue history...
            </div>
            <style>{'@keyframes spin { to { transform: rotate(360deg); } }'}</style>
          </div>
        )}

        {!isLoading && !scopeIsFull && (
          <div className="morgue-archive-bar" style={{
            display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 8px',
            padding: '8px 12px', borderRadius: 8,
            background: 'var(--amber-dim)', border: `1px solid ${AMBER}`,
            fontSize: 12, color: 'var(--text)',
          }}>
            <i className="fas fa-triangle-exclamation" style={{ color: AMBER }} />
            <span style={{ flex: 1 }}>
              Only the newest {MORGUE_WINDOW_DAYS} days are loaded — casings from older deaths are not included yet.
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11.5, whiteSpace: 'nowrap', padding: '4px 10px' }}
              onClick={() => ensureFullMorgueRecords?.()}
            >
              Load full history
            </button>
          </div>
        )}

        {!isLoading && index.rows.length === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '3rem', gap: 12 }}>
            <i className="fas fa-crosshairs" style={{ fontSize: 28, opacity: 0.3, color: 'var(--text-faint)' }} />
            <p style={{ color: 'var(--text-faint)', fontSize: 13, margin: 0 }}>
              No casings recorded in the loaded morgue records.
            </p>
          </div>
        )}

        {!isLoading && index.rows.length > 0 && (
          <div style={{ overflowX: 'auto', border: '1px solid #26374c', borderRadius: 10, background: '#111a26' }}>
            <div style={{ minWidth: 640 }}>
              <div style={{
                display: 'grid', gridTemplateColumns: '150px 110px 100px minmax(220px, 1fr) 22px',
                gap: 8, alignItems: 'center', padding: '7px 12px',
                fontSize: 9.5, letterSpacing: 0.7, textTransform: 'uppercase',
                color: '#8ea3b8', background: '#0e1620',
              }}>
                <span>Striation ID</span>
                <span>Calibre</span>
                <span>Deaths</span>
                <span>Linked bodies</span>
                <span />
              </div>

              {filtered.length === 0 && (
                <div style={{ textAlign: 'center', padding: '2.5rem 1rem', color: 'var(--text-faint)', fontSize: 13 }}>
                  <i className="fas fa-crosshairs" style={{ fontSize: 22, display: 'block', marginBottom: 8, opacity: 0.35 }} />
                  No casings match these filters.
                  {hasFilters && (
                    <div style={{ marginTop: 10 }}>
                      <button type="button" className="btn btn-ghost" style={{ fontSize: 12 }} onClick={clearFilters}>
                        Clear filters
                      </button>
                    </div>
                  )}
                </div>
              )}

              {pageRows.map((row) => {
                const isOpen = expandedId === row.id;
                const lspd = row.officerId ? (row.lspdOfficer || null) : null;
                const pillBg = row.multiple
                  ? (row.deathCount >= 3 ? RED : AMBER)
                  : lspd ? '#1f5fae' : '#1d2a3e';
                const pillColor = row.multiple ? (row.deathCount >= 3 ? '#fff' : '#1b1304') : lspd ? '#fff' : '#8ea3b8';
                const pillText = row.officerId
                  ? (lspd ? 'LSPD' : 'Officer ID')
                  : `${row.deathCount} ${row.deathCount === 1 ? 'death' : 'deaths'}`;
                return (
                  <div key={row.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => setExpandedId(isOpen ? null : row.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpandedId(isOpen ? null : row.id); }
                      }}
                      style={{
                        display: 'grid', gridTemplateColumns: '150px 110px 100px minmax(220px, 1fr) 22px',
                        gap: 8, alignItems: 'center', padding: '9px 12px',
                        borderBottom: '1px solid #26374c', cursor: 'pointer',
                        background: row.multiple ? 'rgba(232,163,61,0.055)' : 'transparent',
                        // Open-state accent is drawn INSIDE the row (inset
                        // shadow) so the grid columns stay pixel-aligned with
                        // every other row and the header (no border/padding shift).
                        ...(isOpen && row.multiple ? { boxShadow: `inset 3px 0 0 ${AMBER}` } : {}),
                      }}
                    >
                      <div
                        style={{ minWidth: 0 }}
                        title={row.officerId
                          ? (lspd
                            ? `LEO character ID — LSPD roster match: ${lspd.name}${lspd.rank ? ` (${lspd.rank})` : ''}`
                            : 'LEO character ID recorded by the officer who recovered the casing — not a striation fingerprint')
                          : undefined}
                      >
                        <span style={{
                          fontFamily: 'var(--mono)', fontSize: 12.5, fontWeight: 700,
                          color: row.multiple ? '#f2c66d' : row.officerId ? '#c3d3e6' : '#e9f0f7', wordBreak: 'break-all',
                        }}>
                          #{row.id}
                        </span>
                        {lspd && (
                          <span style={{
                            display: 'block', fontFamily: 'var(--sans)', fontSize: 10, fontWeight: 600,
                            color: '#7fb3ff', marginTop: 2, lineHeight: 1.25,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 150,
                          }}>
                            {lspd.name}
                          </span>
                        )}
                      </div>
                      <span
                        title={row.officerId
                          ? `Calibre recovered under this officer ID${lspd ? ` (${lspd.name})` : ''}`
                          : row.calibreConflict
                            ? `Calibre differs across records: ${row.calibreEntries.map(c => c.label).join(' / ')}`
                            : row.calibre}
                        style={{
                          justifySelf: 'start', fontSize: 10.5, padding: '2px 8px', borderRadius: 20,
                          background: '#223146', color: row.calibreConflict ? AMBER : '#c3d3e6', whiteSpace: 'nowrap',
                        }}
                      >
                        {row.calibre}{row.calibreConflict ? ' !' : ''}
                      </span>
                      <span
                        title={lspd ? `LSPD officer — ${lspd.name}${lspd.rank ? ` (${lspd.rank})` : ''}` : undefined}
                        style={{
                          justifySelf: 'start', fontSize: 10.5, fontWeight: 800, letterSpacing: 0.3,
                          padding: '2px 9px', borderRadius: 20, whiteSpace: 'nowrap',
                          background: pillBg, color: pillColor,
                          ...(row.multiple ? {} : { fontWeight: 600 }),
                        }}
                      >
                        {pillText}
                      </span>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                        {row.deaths.slice(0, 3).map((d) => (
                          <button
                            key={d.recordKey}
                            type="button"
                            className="bchip"
                            onClick={(e) => { e.stopPropagation(); openRecord(d); }}
                            title={`Open morgue record #${d.caseId}`}
                            style={{
                              fontSize: 11, color: '#c3d3e6', background: '#182434',
                              border: '1px solid #26374c', borderRadius: 6, padding: '2px 7px',
                              whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden',
                              textOverflow: 'ellipsis', cursor: 'pointer', fontFamily: 'inherit',
                            }}
                          >
                            <strong style={{ color: '#e9f0f7' }}>#{d.caseId}</strong> {d.name}
                          </button>
                        ))}
                        {row.deaths.length > 3 && (
                          <span style={{ fontSize: 11, color: '#8ea3b8', alignSelf: 'center' }}>
                            +{row.deaths.length - 3} more
                          </span>
                        )}
                      </div>
                      <span style={{ color: '#5D6883', fontSize: 10, textAlign: 'center' }}>{isOpen ? '▴' : '▾'}</span>
                    </div>

                    {isOpen && (
                      <div style={{ background: '#0e1620', borderBottom: '1px solid #26374c', padding: '10px 12px 10px 26px', display: 'flex', flexDirection: 'column', gap: 7 }}>
                        {row.deaths.map((d) => (
                          <div key={d.recordKey} style={{
                            display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                            padding: '7px 10px', background: '#111a26', border: '1px solid #26374c', borderRadius: 8,
                          }}>
                            <span style={{ fontFamily: 'var(--mono)', fontSize: 11.5, color: '#8ea3b8' }}>#{d.caseId}</span>
                            <span style={{ fontSize: 12.5, fontWeight: 700, color: '#e9f0f7' }}>{d.name}</span>
                            <span style={{ fontSize: 11, color: '#8ea3b8', flex: 1, minWidth: 140 }}>
                              {shortTOD(d.timeOfDeath)}
                              {d.location ? ` · ${d.location}` : ''}
                              {d.causeOfDeath ? ` · ${d.causeOfDeath}` : ''}
                              {row.calibreConflict || row.officerId ? ` · ${d.calibreLabels.join(' / ')}` : ''}
                              {d.count > 1 ? ` · recovered ×${d.count} on this body` : ''}
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost"
                              style={{ fontSize: 11, padding: '4px 10px', whiteSpace: 'nowrap', color: 'var(--teal)', borderColor: 'var(--teal)' }}
                              onClick={() => openRecord(d)}
                            >
                              Open record
                            </button>
                          </div>
                        ))}
                        {lspd && (
                          <div style={{ fontSize: 10.5, color: '#7fb3ff', fontWeight: 600 }}>
                            LSPD officer match: {lspd.name}{lspd.rank ? ` — ${lspd.rank}` : ''} (character ID {row.id})
                          </div>
                        )}
                        <div style={{ fontSize: 10.5, color: '#8ea3b8' }}>
                          {row.officerId
                            ? `Short numeric ID (6 digits or fewer) is a Law Enforcement character ID, not a striation match — these casings are not linked as the same firearm. Recorded on ${row.deathCount} ${row.deathCount === 1 ? 'body' : 'bodies'}.`
                            : row.deathCount === 1
                              ? 'Recorded on one body only.'
                              : `Same striation ID recovered across ${row.deathCount} deaths${row.calibreConflict ? ' — calibre differs across records' : ''}.`}
                          {!row.officerId && row.recoveredCount > row.deathCount ? ` Total recoveries: ${row.recoveredCount}.` : ''}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {!isLoading && index.officerIdCount > 0 && (
          <div style={{ marginTop: 8, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
            {index.officerIdCount} short numeric ID{index.officerIdCount === 1 ? '' : 's'} (6 digits or fewer) {index.officerIdCount === 1 ? 'is' : 'are'} a Law Enforcement character ID ({index.officerIdCasings} casings) — shown as &quot;Officer ID&quot;, not counted as casing links.
            {developerAccess && lspdMatchedCount > 0 ? ` ${lspdMatchedCount} matched to the LSPD roster (developer view).` : ''}
          </div>
        )}
        {!isLoading && index.noIdCount > 0 && (
          <div style={{ marginTop: 8, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
            {index.noIdCount} recovered projectile{index.noIdCount === 1 ? '' : 's'} had no striation ID recorded and cannot be linked.
          </div>
        )}
      </div>

      <div className="doc-footer" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '12px 18px', borderTop: '1px solid var(--border)' }}>
        <span style={{ fontSize: 11.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
          Page {safePage} of {totalPages} ({filtered.length} filtered of {index.rows.length} total)
          {multipleOnly && <span style={{ color: AMBER }}> · multiple deaths only</span>}
          {' · '}
          <span title="Morgue records are re-imported by hand about every 48 hours, sometimes longer.">
            {updatedLabel} (about every 48h)
          </span>
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11.5, padding: '6px 12px' }}
            disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>
            <i className="fas fa-chevron-left me-1" /> Prev
          </button>
          <span style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--mono)', padding: '0 4px' }}>
            {safePage} / {totalPages}
          </span>
          <button className="btn btn-ghost" style={{ fontSize: 11.5, padding: '6px 12px' }}
            disabled={safePage >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>
            Next <i className="fas fa-chevron-right ms-1" />
          </button>
        </div>
      </div>

      {selectedRecord && (
        <div className="modal-overlay open" onClick={() => setSelectedRecord(null)} style={{ display: 'flex', zIndex: 1100 }}>
          <div className="modal-box morgue-record-modal" onClick={e => e.stopPropagation()} style={{
            width: 'auto', maxWidth: '96vw', height: '92vh', maxHeight: '92vh',
            display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden',
            position: 'relative', margin: '0 auto',
          }}>
            <div className="modal-body" style={{ flex: 1, overflowY: 'auto', padding: '14px 18px', position: 'relative' }}>
              <div className="modal-close" onClick={() => setSelectedRecord(null)} aria-label="Close" title="Close"
                style={{ position: 'absolute', top: 10, right: 12, zIndex: 2 }}>✕</div>
              <MorgueRecordCard
                record={selectedRecord}
                actions={(
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} onClick={() => setSelectedRecord(null)}>
                    Close
                  </button>
                )}
              />
              <div style={{ height: 10 }} />
            </div>
          </div>
        </div>
      )}
      </>)}
    </div>
  );
};

export default CasingsDirectory;
