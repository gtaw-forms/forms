import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  recordContainsCK, morgueLastUpdatedAt, isMorgueOverdue, formatMorgueAge,
} from '../../utils/morgue';
import { ref, onValue } from 'firebase/database';
import { database } from '../../firebase';
import { triggerRequestMorgueUpdate } from '../../services/firebaseFunctions';
import RequestAutopsyModal from './RequestAutopsyModal';
import MassRequestAutopsyModal from './MassRequestAutopsyModal';
import MorgueBodyMapModal from './MorgueBodyMapModal';
import MorgueRecordCard from './MorgueRecordCard';
import { downloadMorgueRecordCard, uploadMorgueRecordCard } from '../../utils/morgueRecordCard.jsx';
import { MORGUE_WINDOW_DAYS } from '../../utils/morgue';

const PAGE_SIZE = 50;
// Temporary Christmas morgue-records service notice (Dec 2026): shown at the
// top of the Morgue Records page through the end of the 27th, dismissible per
// browser (localStorage). Remove once the records service has resumed.
const MORGUE_HOLIDAY_NOTICE_END = new Date(2026, 11, 28, 0, 0, 0).getTime();
const MORGUE_HOLIDAY_NOTICE_KEY = 'morgue-holiday-notice-dismissed';
// Archive search page cap: full-history `q` matches can be large; the first
// page plus the total is enough to confirm a match before refining.
const ARCHIVE_PAGE_LIMIT = 500;

const IS_LOCALHOST = window.location.hostname === 'localhost';

// Phones get the stacked-card / Load-more layout; desktop keeps the table-like
// rows and numbered pager.
const PHONE_QUERY = '(max-width: 640px)';
const useIsPhone = () => {
  const [matches, setMatches] = useState(() => {
    try { return typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches; } catch { return false; }
  });
  useEffect(() => {
    let mql;
    try { mql = window.matchMedia(PHONE_QUERY); } catch { return undefined; }
    const onChange = () => setMatches(mql.matches);
    onChange();
    if (mql.addEventListener) mql.addEventListener('change', onChange);
    else if (mql.addListener) mql.addListener(onChange);
    return () => {
      if (mql.removeEventListener) mql.removeEventListener('change', onChange);
      else if (mql.removeListener) mql.removeListener(onChange);
    };
  }, []);
  return matches;
};

// Mirrors functions/index.js MORGUE_UPDATE_COOLDOWN_MS (one ping per window).
const REQUEST_COOLDOWN_MS = 2 * 60 * 60 * 1000;

const formatStamp = (ts) => (ts ? new Date(Number(ts)).toLocaleString() : 'unknown');

// Compact intake stamp for the card rows: "Tuesday, 24 November 2026 16:20:13"
// → "Tue 24 Nov 2026, 16:20". Falls back to the first words when unparseable.
const shortTOD = (t) => {
  const m = String(t || '').match(/(\w+),\s*(\d+)\s*(\w+)\s*(\d+)\s*(\d+):(\d+)/);
  if (!m) return String(t || '—').split(' ').slice(0, 4).join(' ') || '—';
  return `${m[1].slice(0, 3)} ${m[2]} ${m[3].slice(0, 3)} ${m[4]}, ${m[5]}:${m[6]}`;
};

// Stable selection identity — firebaseKey is the record key; caseId is the
// human-facing fallback so a cached record without firebaseKey still selects.
const recordKey = (r) => String(r?.firebaseKey || r?.caseId || r?.name || '');

const MorgueBrowser = ({ records, isLoading, loadRecords, showNotification, isAuthenticated, characterName, user, accessLevel, morgueScope }) => {
  const [search, setSearch] = useState('');
  const [ckOnly, setCkOnly] = useState(false);
  const [searchingArchive, setSearchingArchive] = useState(false);
  const isPhone = useIsPhone();
  const [mobileLimit, setMobileLimit] = useState(PAGE_SIZE);
  const [selectMode, setSelectMode] = useState(false);
  const [noticeExpanded, setNoticeExpanded] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState(null);
  const [showDetailModal, setShowDetailModal] = useState(false);
  const [requestingAutopsy, setRequestingAutopsy] = useState(null);
  const [showMassModal, setShowMassModal] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [showBodyMap, setShowBodyMap] = useState(false);
  const [exportingCard, setExportingCard] = useState(false);
  const [uploadingCard, setUploadingCard] = useState(false);
  const [uploadedCard, setUploadedCard] = useState(null); // { key, url } — shown under the buttons until the record changes
  const [page, setPage] = useState(1);
  const lastClickedIndexRef = useRef(-1);
  const selectAllRef = useRef(null);

  const canAccess = IS_LOCALHOST || isAuthenticated;

  // Auto-load guard: fire at most ONCE per access-session. `loadRecords` is not
  // referentially stable (it re-creates when its DataContext deps change), so a
  // bare [deps] effect re-fires on every render; if the fetch fails and leaves
  // `records` empty, that became an unbounded reload loop (hundreds/sec).
  // Loads the trailing window (not the full 7k+ history) — older bodies are
  // reached via the archive search below or the Load-case full fetch.
  const autoLoadFiredRef = useRef(false);

  // Morgue audit telemetry retired 2026-10-08 (hourly rollup removed).
  // Former audit helpers (logMorgueAction/requestMorgueUpdate) deleted with it.


  // ── Temporary holiday service notice (dismissible) ──
  const [holidayNoticeDismissed, setHolidayNoticeDismissed] = useState(() => {
    try { return localStorage.getItem(MORGUE_HOLIDAY_NOTICE_KEY) === '1'; } catch { return false; }
  });
  const showHolidayNotice = !holidayNoticeDismissed && Date.now() < MORGUE_HOLIDAY_NOTICE_END;
  const dismissHolidayNotice = () => {
    try { localStorage.setItem(MORGUE_HOLIDAY_NOTICE_KEY, '1'); } catch { /* dismiss is best-effort */ }
    setHolidayNoticeDismissed(true);
  };

  // ── Morgue Admin Banner ──
  const [morgueBanner, setMorgueBanner] = useState(null);
  useEffect(() => {
    const r = ref(database, 'appMetadata/morgueBanner');
    const unsub = onValue(r, (snap) => {
      const val = snap.val();
      setMorgueBanner(val && val.text ? val : null);
    });
    return () => unsub();
  }, []);

  // ── Freshness: when the records were last imported, and the last manual
  // "please refresh" request (shared across users, written by the callable). ──
  const [dataVersionAt, setDataVersionAt] = useState(null);
  const [updateRequest, setUpdateRequest] = useState(null);
  const [requestingUpdate, setRequestingUpdate] = useState(false);
  // Minute ticker so "updated 3 hours ago" / the cooldown label stay honest
  // without re-rendering the (large) record list on a timer.
  const [clockTick, setClockTick] = useState(() => Date.now());

  useEffect(() => {
    const versionUnsub = onValue(ref(database, 'appMetadata/morgueDataVersion'), (snap) => {
      const v = Number(snap.val()) || 0;
      setDataVersionAt(v || null);
    });
    const requestUnsub = onValue(ref(database, 'appMetadata/morgueUpdateRequest'), (snap) => {
      const v = snap.val();
      setUpdateRequest(v && Number(v.at) ? { at: Number(v.at), by: v.by || null } : null);
    });
    const timer = setInterval(() => setClockTick(Date.now()), 60000);
    return () => { versionUnsub(); requestUnsub(); clearInterval(timer); };
  }, []);

  // The records themselves carry `lastUpdated` (import time). The version
  // metadata is authoritative for deletions, so use whichever is newer.
  const recordsLastUpdated = useMemo(
    () => morgueLastUpdatedAt(records, dataVersionAt),
    [records, dataVersionAt],
  );

  const isOverdue = isMorgueOverdue(recordsLastUpdated, clockTick);
  const cooldownRemainingMs = updateRequest?.at
    ? Math.max(0, REQUEST_COOLDOWN_MS - (clockTick - updateRequest.at))
    : 0;

  const handleRequestUpdate = async () => {
    if (requestingUpdate || cooldownRemainingMs > 0) return;
    setRequestingUpdate(true);
    try {
      const res = await triggerRequestMorgueUpdate();
      if (res?.at) setUpdateRequest({ at: Number(res.at), by: res.by || null });
      if (res?.posted) {
        if (res.notified === false) {
          showNotification?.('Update request recorded, but the Discord ping failed — staff will still see it in the panel.', 'warning');
        } else {
          showNotification?.('Morgue update requested — the records team has been notified.', 'success');
        }
      } else {
        showNotification?.(
          `An update was already requested ${formatMorgueAge(res?.at)}${res?.by ? ` by ${res.by}` : ''} — the records team has been notified.`,
          'info',
        );
      }
    } catch (err) {
      const message = String(err?.message || '');
      const code = String(err?.code || '');
      let note = `Could not send the update request: ${message || 'unknown error'}`;
      if (code === 'functions/not-found' || /not-found|does not exist/i.test(message)) {
        note = 'Update requests are not available yet — the request service has not been deployed.';
      } else if (code === 'functions/unauthenticated' || /unauthenticated|sign in/i.test(message)) {
        note = 'Sign in to request a morgue update.';
      } else if (code === 'functions/resource-exhausted') {
        note = message;
      }
      showNotification?.(note, 'error');
    } finally {
      setRequestingUpdate(false);
    }
  };

  // ── Set banner function for admins (passed via prop) ──
  // This gets wired from the prototype's misc panel

  // Don't load records if user isn't authenticated (bypass on localhost).
  // Fires once per access-session; the "Load Records" button and the refresh
  // control remain the explicit re-fetch paths.
  useEffect(() => {
    if (!canAccess) return;
    if (autoLoadFiredRef.current) return;
    if (isLoading || records.length > 0 || !loadRecords) return;
    autoLoadFiredRef.current = true;
    loadRecords({ days: MORGUE_WINDOW_DAYS });
  }, [canAccess, isLoading, loadRecords, records.length]);

  // Archive search: full-history server search for older bodies. The local
  // search box keeps filtering the loaded window; this reaches everything.
  const runArchiveSearch = async () => {
    const q = search.trim();
    if (!q || searchingArchive || !loadRecords) return;
    setSearchingArchive(true);
    setPage(1);
    setMobileLimit(PAGE_SIZE);
    try {
      await loadRecords({ q, limit: ARCHIVE_PAGE_LIMIT });
    } finally {
      setSearchingArchive(false);
    }
  };
  const clearArchiveSearch = () => {
    setSearch('');
    setPage(1);
    setMobileLimit(PAGE_SIZE);
    if (loadRecords) loadRecords({ days: MORGUE_WINDOW_DAYS });
  };
  const isArchive = morgueScope?.type === 'archive';
  const archiveTotal = typeof morgueScope?.total === 'number' ? morgueScope.total : null;

  // Reset to page 1 when search/filter changes
  useEffect(() => { setPage(1); setMobileLimit(PAGE_SIZE); }, [search, ckOnly]);

  const ckCount = useMemo(() => records.filter(recordContainsCK).length, [records]);

  const filtered = useMemo(() => {
    let list = records;
    if (ckOnly) list = list.filter(recordContainsCK);
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(r => (r.name || '').toLowerCase().includes(q) || String(r.caseId || '').includes(q));
    }
    return [...list].sort((a, b) => String(b.caseId || '').localeCompare(String(a.caseId || ''), undefined, { numeric: true }));
  }, [records, search, ckOnly]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginated = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  // Phones render a single growing slice with a "Load more" button instead of
  // numbered pages (the desktop pager stays untouched).
  const pageItems = isPhone ? filtered.slice(0, mobileLimit) : paginated;

  // ── Batch (mass) autopsy selection ──
  // Selection is keyed by record and survives paging/filtering; the "select
  // page" checkbox operates on exactly what is on screen. Shift-click selects
  // a range inside the current page (same as a file list).
  const selectedRecords = useMemo(
    () => records
      .filter(r => selectedKeys.has(recordKey(r)))
      // Same order as the list (case id desc) so "Body 1..N" matches what the
      // user ticked, including selections hidden by an active search.
      .sort((a, b) => String(b.caseId || '').localeCompare(String(a.caseId || ''), undefined, { numeric: true })),
    [records, selectedKeys],
  );
  const selectedCount = selectedRecords.length;
  const pageSelectedCount = pageItems.filter(r => selectedKeys.has(recordKey(r))).length;
  const allPageSelected = pageItems.length > 0 && pageSelectedCount === pageItems.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = pageSelectedCount > 0 && pageSelectedCount < pageItems.length;
    }
  }, [pageSelectedCount, pageItems.length]);

  // Drop keys whose record disappeared after a reload so the batch modal can
  // never submit a body that is no longer in the morgue list.
  useEffect(() => {
    setSelectedKeys(prev => {
      if (prev.size === 0) return prev;
      const live = new Set(records.map(recordKey));
      const next = new Set();
      let changed = false;
      prev.forEach(k => { if (live.has(k)) next.add(k); else changed = true; });
      return changed ? next : prev;
    });
  }, [records]);

  const toggleSelect = (record, index) => (e) => {
    const key = recordKey(record);
    const shift = !!(e?.nativeEvent?.shiftKey || e?.shiftKey);
    setSelectedKeys(prev => {
      const next = new Set(prev);
      const anchor = lastClickedIndexRef.current;
      if (shift && anchor >= 0 && anchor < pageItems.length && anchor !== index) {
        const [a, b] = anchor < index ? [anchor, index] : [index, anchor];
        for (let i = a; i <= b; i++) next.add(recordKey(pageItems[i]));
      } else if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    lastClickedIndexRef.current = index;
  };
  const toggleSelectAllPage = () => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (allPageSelected) pageItems.forEach(r => next.delete(recordKey(r)));
      else pageItems.forEach(r => next.add(recordKey(r)));
      return next;
    });
    lastClickedIndexRef.current = -1;
  };
  const clearSelection = () => { setSelectedKeys(new Set()); lastClickedIndexRef.current = -1; };
  const toggleSelectMode = () => {
    if (selectMode) {
      clearSelection();
      setSelectMode(false);
    } else {
      setSelectMode(true);
    }
  };
  const handleRefresh = () => {
    if (isArchive) {
      runArchiveSearch();
    } else {
      setSearch('');
      setPage(1);
      setMobileLimit(PAGE_SIZE);
      loadRecords?.({ force: true, days: MORGUE_WINDOW_DAYS });
    }
  };

  // Step through the (filtered, newest-first) list from the open record.
  const stepRecord = (dir) => {
    setSelectedRecord(cur => {
      if (!cur) return cur;
      const list = (filtered && filtered.length ? filtered : pageItems);
      const i = list.findIndex(r => recordKey(r) === recordKey(cur));
      if (i < 0) return list[0] || cur;
      return list[(i + dir + list.length) % list.length];
    });
  };

  return (
    <div className={`morgue-root${selectMode ? ' morgue-selecting' : ''}${selectedCount > 0 ? ' morgue-has-selection' : ''}`} style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }}>

      {!canAccess && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '3rem', gap: 16 }}>
          <i className="fas fa-lock" style={{ fontSize: 32, color: 'var(--text-muted)', opacity: 0.4 }} />
          <div style={{ textAlign: 'center' }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 16, color: 'var(--text)' }}>Authentication Required</h3>
            <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13, maxWidth: 360 }}>
              You must be signed in to access morgue records. Sign in with a GTA World account (employee or non-employee).
            </p>
          </div>
        </div>
      )}

      {canAccess && (<>
      {showHolidayNotice && (
        <div role="note" aria-label="Christmas morgue records notice" className={`morgue-notice${noticeExpanded ? ' expanded' : ''}`} style={{
          padding: '10px 16px', margin: '8px 22px 0', borderRadius: 8,
          background: 'var(--amber-dim)', border: '1px solid var(--amber)',
          color: 'var(--amber)', fontSize: 12.5, display: 'flex', gap: 8,
          alignItems: 'flex-start',
        }}>
          <i className="fas fa-exclamation-triangle" style={{ marginTop: 1 }} />
          <span style={{ flex: 1 }} className="morgue-notice-text">
            <span className="morgue-notice-long">
              Due to the Christmas holidays, the morgue records will not be updated. If you require urgent records, please ask Alyson Frost (<strong>fr0stydev</strong> on Discord). We aim to resume this service on the 27th of December, possibly sooner.
            </span>
            <span className="morgue-notice-short">
              Morgue records paused for Christmas. Urgent requests: ask Alyson Frost (<strong>fr0stydev</strong> on Discord). Resumes ~27 Dec.
            </span>{' '}
            <button
              type="button"
              className="morgue-notice-details"
              onClick={() => setNoticeExpanded(v => !v)}
              aria-expanded={noticeExpanded}
            >
              {noticeExpanded ? 'Less' : 'Details'}
            </button>
          </span>
          <button
            type="button"
            className="btn btn-ghost morgue-notice-dismiss"
            onClick={dismissHolidayNotice}
            aria-label="Dismiss Christmas morgue records notice"
            title="Dismiss"
            style={{
              fontSize: 11, padding: '3px 10px', whiteSpace: 'nowrap', flexShrink: 0,
              color: 'var(--amber)', borderColor: 'var(--amber)',
            }}
          >
            <i className="fas fa-xmark me-1" /><span className="morgue-notice-dismiss-label">Dismiss</span>
          </button>
        </div>
      )}
      {morgueBanner && (
        <div className="morgue-admin-banner" style={{
          padding: '10px 16px', margin: '8px 22px 0', borderRadius: 8,
          background: morgueBanner.type === 'warning' ? 'var(--amber-dim)' : 'var(--teal-dim)',
          border: `1px solid ${morgueBanner.type === 'warning' ? 'var(--amber)' : 'var(--teal)'}`,
          color: morgueBanner.type === 'warning' ? 'var(--amber)' : 'var(--teal)',
          fontSize: 12.5, display: 'flex', gap: 8, alignItems: 'flex-start',
        }}>
          <i className={`fas ${morgueBanner.type === 'warning' ? 'fa-exclamation-triangle' : 'fa-info-circle'}`} style={{ marginTop: 1 }} />
          <span style={{ flex: 1 }}>{morgueBanner.text}</span>
        </div>
      )}
      <div className="morgue-header" style={{ padding: '12px 18px 10px', borderBottom: '1px solid var(--border)' }}>
        <div className="morgue-header-row" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
          <span className="morgue-title" style={{ fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>Morgue Records</span>
          <span className="morgue-subtitle" style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
            {isArchive
              ? `Archive results · ${records.length.toLocaleString()}${archiveTotal !== null ? ` of ${archiveTotal.toLocaleString()}` : ''}`
              : morgueScope?.type === 'window'
                ? `Newest ${records.length.toLocaleString()}${archiveTotal !== null ? ` of ${archiveTotal.toLocaleString()}` : ''} · last ${MORGUE_WINDOW_DAYS} days`
                : `${records.length.toLocaleString()} intakes`}
          </span>
          <span className="morgue-updated-pill" style={{
            marginLeft: 'auto', fontSize: 11, whiteSpace: 'nowrap',
            color: isOverdue ? 'var(--amber)' : 'var(--teal)',
            border: `1px solid ${isOverdue ? 'var(--amber)' : 'var(--teal)'}`,
            borderRadius: 20, padding: '4px 12px',
          }}>
            {recordsLastUpdated ? <>● Updated {formatMorgueAge(recordsLastUpdated, clockTick)} (about every 48h)</> : 'No records loaded'}
          </span>
        </div>
        <div className="lookup-bar" style={{ marginBottom: 8 }}>
          <div className="morgue-search-wrap">
            <input
              type="text"
              className="morgue-search-input"
              placeholder="Search name, case ID or street"
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label="Search morgue records"
            />
            {search && (
              <button
                type="button"
                className="morgue-search-clear"
                onClick={() => { setSearch(''); setPage(1); }}
                aria-label="Clear search"
                title="Clear search"
              >
                <i className="fas fa-xmark" />
              </button>
            )}
          </div>
          <button
            className={`btn btn-ghost morgue-archive-btn${search.trim() ? '' : ' morgue-archive-idle'}`}
            style={{ fontSize: 12, whiteSpace: 'nowrap', borderRadius: 20, padding: '8px 16px' }}
            onClick={runArchiveSearch}
            disabled={searchingArchive || !search.trim()}
            title="Search the full morgue archive (all years) on the server — the list above only holds the most recent records"
          >
            {searchingArchive ? <><i className="fas fa-spinner fa-spin me-1" />Searching…</> : <><i className="fas fa-archive me-1" />Search Morgue Archive</>}
          </button>
          <button
            className={`btn btn-ghost morgue-ck-btn${ckOnly ? ' is-active' : ''}`}
            style={{
              fontSize: 12, whiteSpace: 'nowrap', borderRadius: 20, padding: '8px 16px',
              ...(ckOnly ? { borderColor: 'var(--amber)', color: 'var(--amber)' } : {}),
            }}
            onClick={() => setCkOnly(v => !v)}
            title="Show only records with a (CK) marker in any field">
            CK only{ckOnly ? ` (${filtered.length})` : ckCount > 0 ? ` (${ckCount})` : ''}
          </button>
          {selectedCount > 0 && (
            <div className="batch-tools">
              <span className="batch-count" title="Selection is kept while paging and filtering">
                <i className="fas fa-square-check me-1" />{selectedCount} selected
              </span>
              <button
                className="btn btn-primary"
                style={{ fontSize: 12, whiteSpace: 'nowrap' }}
                disabled={selectedCount < 2}
                title={selectedCount < 2 ? 'Select at least 2 bodies — use the row action for a single autopsy' : `File one batch request for ${selectedCount} bodies`}
                onClick={() => setShowMassModal(true)}
              >
                <i className="fas fa-layer-group me-1" />
                Request {selectedCount} {selectedCount === 1 ? 'Autopsy' : 'Autopsies'}
              </button>
              <button className="btn btn-ghost" style={{ fontSize: 12, whiteSpace: 'nowrap' }} onClick={clearSelection} title="Clear the batch selection">
                <i className="fas fa-xmark me-1" /> Clear
              </button>
            </div>
          )}
          <button className="btn btn-ghost morgue-bodymap-btn" style={{ fontSize: 12, whiteSpace: 'nowrap' }}
            onClick={() => { setShowBodyMap(true); }}
            title="Show a map of body counts per street">
            <i className="fas fa-map-location-dot me-1" /> Body Map
          </button>
          <button
            type="button"
            className={`btn btn-ghost morgue-select-toggle${selectMode ? ' is-active' : ''}`}
            onClick={toggleSelectMode}
            title={selectMode ? 'Finish selecting records' : 'Select records for a batch autopsy request'}
          >
            <i className="fas fa-square-check me-1" />{selectMode ? 'Done' : 'Select'}
          </button>
        </div>
        {isArchive && (
          <div className="morgue-archive-bar" style={{
            display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 8px',
            padding: '8px 12px', borderRadius: 8,
            background: 'var(--teal-dim)', border: '1px solid var(--border-accent)',
            fontSize: 12, color: 'var(--text)',
          }}>
            <i className="fas fa-archive" style={{ color: 'var(--teal)' }} />
            <span style={{ flex: 1 }}>
              Archive results for “<strong>{morgueScope.q}</strong>”
              {archiveTotal !== null && <> — showing {records.length.toLocaleString()} of {archiveTotal.toLocaleString()} (refine your search for older or narrower matches)</>}
            </span>
            <button className="btn btn-ghost" style={{ fontSize: 11.5, whiteSpace: 'nowrap', padding: '4px 10px' }} onClick={clearArchiveSearch} title="Back to the most recent records">
              <i className="fas fa-xmark me-1" />Back to recent
            </button>
          </div>
        )}
        <div className="morgue-mobile-status">
          <span className="morgue-mobile-count">
            {isArchive
              ? `${records.length.toLocaleString()} archive results`
              : `${filtered.length.toLocaleString()} ${filtered.length === 1 ? 'record' : 'records'}${search.trim() || ckOnly ? ` of ${records.length.toLocaleString()}` : ''}`}
          </span>
          <span
            className="morgue-mobile-updated"
            style={{
              color: isOverdue ? 'var(--amber)' : 'var(--teal)',
              borderColor: isOverdue ? 'var(--amber)' : 'var(--teal)',
            }}
            title={`Morgue records are re-imported by hand about every 48 hours, sometimes longer.\nLast import: ${formatStamp(recordsLastUpdated)}`}
          >
            {recordsLastUpdated
              ? `Updated ${formatMorgueAge(recordsLastUpdated, clockTick)}${isOverdue ? ' — overdue' : ''}`
              : records.length > 0 ? 'Update time unavailable' : 'No records'}
          </span>
          <button
            type="button"
            className="morgue-status-btn"
            onClick={handleRefresh}
            title={isArchive ? 'Re-run the archive search' : `Refresh the newest ${MORGUE_WINDOW_DAYS} days`}
            aria-label="Refresh morgue records"
          >
            <i className="fas fa-sync" />
          </button>
          <button
            type="button"
            className={`morgue-status-btn morgue-status-update-btn${isOverdue ? ' is-overdue' : ''}`}
            disabled={requestingUpdate || cooldownRemainingMs > 0}
            onClick={handleRequestUpdate}
            title={
              cooldownRemainingMs > 0
                ? `A refresh was already requested ${formatMorgueAge(updateRequest?.at, clockTick)}${updateRequest?.by ? ` by ${updateRequest.by}` : ''} — the records team has been notified`
                : updateRequest?.at
                  ? `Last requested ${formatMorgueAge(updateRequest.at, clockTick)}${updateRequest?.by ? ` by ${updateRequest.by}` : ''}`
                  : 'Ask the records team to re-import the latest in-game morgue logs'
            }
            aria-label="Request morgue records update"
          >
            <i className={`fas ${requestingUpdate ? 'fa-spinner fa-spin' : cooldownRemainingMs > 0 ? 'fa-check' : 'fa-bullhorn'}`} />
          </button>
        </div>
        <div className="morgue-scan-summary" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={allPageSelected}
            onChange={toggleSelectAllPage}
            title="Select every body on this page"
            aria-label="Select every body on this page"
          />
          <span className="morgue-scan-desktop">Showing {filtered.length} of {records.length}{isArchive ? ' (archive results)' : morgueScope?.type === 'window' ? ` (newest ${MORGUE_WINDOW_DAYS} days)` : ''} · newest first · tick rows for batch requests (shift-click selects a range)</span>
          <span className="morgue-scan-mobile">Select all on this page</span>
          {selectedCount > 0 && <span style={{ color: 'var(--teal)' }}>· {selectedCount} selected</span>}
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
              Loading morgue records...
            </div>
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          </div>
        )}
        {!isLoading && records.length === 0 && !search && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '3rem', gap: 12 }}>
            <i className="fas fa-database" style={{ fontSize: 28, opacity: 0.3, color: 'var(--text-faint)' }} />
            <p style={{ color: 'var(--text-faint)', fontSize: 13, margin: 0 }}>No morgue records loaded.</p>
            <button className="btn btn-ghost" onClick={() => loadRecords?.({ force: true, days: MORGUE_WINDOW_DAYS })} style={{ fontSize: 12 }}>
              <i className="fas fa-sync me-1" /> Load Records
            </button>
          </div>
        )}
        {!isLoading && <>
        {pageItems.map((r, index) => {
          const isSelected = selectedKeys.has(recordKey(r));
          const isCK = recordContainsCK(r);
          const sexBadge = /^f/i.test(String(r.sex || '')) ? 'FEMALE' : /^m/i.test(String(r.sex || '')) ? 'MALE' : '';
          const narcRaw = String(r.narcotics || '').trim();
          const narcParts = narcRaw && !/^(n\/a|none)$/i.test(narcRaw) ? narcRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
          const narcLabel = narcParts.length > 1 ? `${narcParts[0]} +${narcParts.length - 1}` : narcParts[0] || '';
          const woundCount = Array.isArray(r.findings) ? r.findings.length : 0;
          const slugCount = Array.isArray(r.bullets) ? r.bullets.length : 0;
          return (
          <div key={r.firebaseKey || r.caseId} className="morgue-card" style={{
            display: 'flex', gap: 12, alignItems: 'center',
            background: '#111a26',
            border: `1px solid ${isSelected ? 'var(--teal)' : isCK ? '#e0494f' : '#26374c'}`,
            borderLeft: `4px solid ${isCK ? '#e0494f' : 'var(--teal)'}`,
            borderRadius: 10, padding: '12px 16px', marginBottom: 8,
          }}>
            <input
              className="morgue-row-check"
              type="checkbox"
              checked={isSelected}
              onChange={toggleSelect(r, index)}
              onClick={e => e.stopPropagation()}
              title="Add this body to a batch autopsy request (shift-click for a range)"
              aria-label={`Select ${r.name || 'record'} (case ${r.caseId || 'unknown'})`}
            />
            <div className="morgue-card-main" style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: '#8ea3b8' }}>#{r.caseId}</span>
                <span style={{ fontSize: 14, fontWeight: 700, color: '#e9f0f7' }}>{r.name || 'Unknown'}</span>
                {isCK && (
                  <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.6, padding: '2px 8px', borderRadius: 20, background: '#e0494f', color: '#fff' }}>CK</span>
                )}
                {sexBadge && (
                  <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.6, padding: '2px 8px', borderRadius: 20, background: '#33475f', color: '#fff' }}>{sexBadge}</span>
                )}
              </div>
              <div className="morgue-card-meta" style={{ fontSize: 12, color: '#8ea3b8', marginTop: 3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {r.location || '—'} · {shortTOD(r.timeOfDeath)} · {r.causeOfDeath || '—'} · {woundCount} {woundCount === 1 ? 'wound' : 'wounds'}
                {slugCount > 0 && <> · {slugCount} {slugCount === 1 ? 'projectile' : 'projectiles'}</>}
                {narcLabel && <> · <span style={{ color: '#e8b64c' }}>● {narcLabel}</span></>}
              </div>
            </div>
            <div className="morgue-card-actions" style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              <button className="btn-view morgue-view-btn" style={{ borderColor: 'transparent', color: 'var(--text-muted)' }} onClick={() => { setSelectedRecord(r); setShowDetailModal(true); }}>
                <i className="fas fa-eye me-1" style={{ fontSize: 10 }} /> View Record
              </button>
              <button className="btn-view morgue-autopsy-btn" style={{ borderColor: 'var(--teal)', color: 'var(--teal)' }} onClick={() => { setRequestingAutopsy(r); }}>
                <i className="fas fa-microscope me-1" style={{ fontSize: 10 }} /> Request Autopsy
              </button>
            </div>
          </div>
          );
        })}
        {isPhone && filtered.length > mobileLimit && (
          <button
            type="button"
            className="btn btn-ghost morgue-load-more"
            onClick={() => setMobileLimit(n => n + PAGE_SIZE)}
          >
            <i className="fas fa-chevron-down me-1" /> Load more
            <span className="morgue-load-more-count"> ({Math.min(mobileLimit, filtered.length).toLocaleString()} of {filtered.length.toLocaleString()})</span>
          </button>
        )}
        {filtered.length === 0 && !isLoading && !(records.length === 0 && !search) && (
          <div className="no-results" style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-faint)', fontSize: 13 }}>
            <i className="fas fa-microscope" style={{ fontSize: 28, display: 'block', marginBottom: 8, opacity: 0.3 }} />
            {records.length === 0 ? 'No morgue records loaded.' : ckOnly && !search.trim() ? 'No records contain a (CK) marker.' : 'No records match your search.'}
          </div>
        )}
        </>}
      </div>

      <div className="doc-footer morgue-desktop-footer" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '12px 18px' }}>
        <span style={{ fontSize: 11.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
          Page {safePage} of {totalPages} ({filtered.length} filtered of {records.length} total)
          {ckOnly && <span style={{ color: 'var(--amber)' }}> · CK only</span>}
          {selectedCount > 0 && <span style={{ color: 'var(--teal)' }}> · {selectedCount} selected for batch</span>}
          {' · '}
          <span
            style={{ color: isOverdue ? 'var(--amber)' : 'var(--text-faint)' }}
            title={`Morgue records are re-imported by hand about every 48 hours, sometimes longer.\nLast import: ${formatStamp(recordsLastUpdated)}`}
          >
            {recordsLastUpdated
              ? <>
                  Updated {formatMorgueAge(recordsLastUpdated, clockTick)}{isOverdue ? ' — overdue' : ''}
                  <span style={{ opacity: 0.7 }}> (about every 48h)</span>
                </>
              : records.length > 0 ? 'Update time unavailable' : 'No records loaded'}
          </span>
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button
            className="btn btn-ghost"
            style={{ fontSize: 11.5, padding: '6px 12px', whiteSpace: 'nowrap' }}
            disabled={requestingUpdate || cooldownRemainingMs > 0}
            title={
              cooldownRemainingMs > 0
                ? `A refresh was already requested ${formatMorgueAge(updateRequest?.at, clockTick)}${updateRequest?.by ? ` by ${updateRequest.by}` : ''} — the records team has been notified`
                : updateRequest?.at
                  ? `Last requested ${formatMorgueAge(updateRequest.at, clockTick)}${updateRequest.by ? ` by ${updateRequest.by}` : ''} — ask again if the records still look stale`
                  : 'Ask the records team to re-import the latest in-game morgue logs (about every 48 hours)'
            }
            onClick={handleRequestUpdate}
          >
            <i className={`fas ${cooldownRemainingMs > 0 ? 'fa-check' : 'fa-bullhorn'} me-1`} />
            {requestingUpdate ? 'Requesting…' : cooldownRemainingMs > 0 ? 'Update Requested' : 'Request Morgue Records Updates'}
          </button>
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
          <button className="btn btn-ghost"
            title={isArchive ? 'Re-run the archive search' : `Refresh the newest ${MORGUE_WINDOW_DAYS} days (this does not ask staff to re-import the in-game morgue)`}
            onClick={handleRefresh}
            style={{ fontSize: 11.5, padding: '6px 12px' }}>
            <i className="fas fa-sync" />
          </button>
        </div>
      </div>

      {showDetailModal && selectedRecord && (
        <div className="modal-overlay open" onClick={() => setShowDetailModal(false)} style={{ display: 'flex', zIndex: 1100 }}>
          <div className="modal-box morgue-record-modal" onClick={e => e.stopPropagation()} style={{
            width: 'auto', maxWidth: '96vw', height: '92vh', maxHeight: '92vh',
            display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden',
            position: 'relative', margin: '0 auto',
          }}>
            <div className="modal-body" style={{ flex: 1, overflowY: 'auto', padding: '14px 18px', position: 'relative' }}>
              {/* Close lives inside the scrolling body so it scrolls with the
                  card instead of floating over clipped rows on phones. */}
              <div className="modal-close" onClick={() => setShowDetailModal(false)} aria-label="Close" title="Close"
                style={{ position: 'absolute', top: 10, right: 12, zIndex: 2 }}>✕</div>
              {/* The card is the whole modal now: notice + actions live inside it. */}
              <MorgueRecordCard
                record={selectedRecord}
                actions={<>
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} onClick={() => setShowDetailModal(false)}>Close</button>
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} disabled={exportingCard} title="Save the record card image to this device" onClick={async () => {
                    // Export the designed Record Card as a PNG snapshot.
                    setExportingCard(true);
                    try {
                      await downloadMorgueRecordCard(selectedRecord);
                      showNotification?.(`Record card saved (Case #${selectedRecord?.caseId}).`, 'success');
                    } catch (err) {
                      console.warn('[MorgueBrowser] Record card export failed:', err?.message || err);
                      showNotification?.('Record card export failed.', 'error');
                    } finally {
                      setExportingCard(false);
                    }
                  }}>
                    <i className="fas fa-download me-1" /> {exportingCard ? 'Rendering…' : 'Download Record (Local)'}
                  </button>
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} disabled={uploadingCard} title="Upload the card image and copy its link" onClick={async () => {
                    // Upload the same snapshot ImgLink (same host/album as the
                    // form image uploader) and hand back the URL.
                    setUploadingCard(true);
                    try {
                      const url = await uploadMorgueRecordCard(selectedRecord);
                      try { await navigator.clipboard.writeText(url); } catch { /* clipboard best-effort */ }
                      // Open the image in a new tab too — the upload takes a
                      // few seconds, so the toast alone is easy to miss. If the
                      // popup blocker eats it, the clipboard copy + toast below
                      // still carry the link.
                      try { window.open(url, '_blank', 'noopener,noreferrer'); } catch { /* popup blocked — covered above */ }
                      setUploadedCard({ key: recordKey(selectedRecord), url });
                      showNotification?.(`Record card uploaded — link copied: ${url}`, 'success');
                    } catch (err) {
                      console.warn('[MorgueBrowser] Record card upload failed:', err?.message || err);
                      showNotification?.(`Record card upload failed: ${err?.message || 'unknown error'}`, 'error');
                    } finally {
                      setUploadingCard(false);
                    }
                  }}>
                    <i className="fas fa-link me-1" /> {uploadingCard ? 'Uploading…' : 'Download Record (URL)'}
                  </button>
                  <button className="btn btn-ghost" style={{ padding: '5px 16px', fontSize: 11.5, color: 'var(--teal)', borderColor: 'var(--teal)' }} onClick={() => {
                    setRequestingAutopsy(selectedRecord);
                    setShowDetailModal(false);
                  }}>
                    <i className="fas fa-microscope me-1" /> Request Autopsy
                  </button>
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} onClick={() => stepRecord(-1)} title="Previous record in the list">
                    <i className="fas fa-chevron-left me-1" /> Prev
                  </button>
                  <button className="btn btn-primary" style={{ padding: '5px 16px', fontSize: 11.5, fontWeight: 700, background: 'var(--teal)', borderColor: 'var(--teal)', color: '#062a26' }} onClick={() => stepRecord(1)} title="Next record in the list">
                    Next <i className="fas fa-chevron-right ms-1" />
                  </button>
                  {uploadedCard && uploadedCard.key === recordKey(selectedRecord) && (
                    <div style={{ flexBasis: '100%', fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      Card URL: <a href={uploadedCard.url} target="_blank" rel="noreferrer" style={{ color: 'var(--teal)' }}>{uploadedCard.url}</a>
                    </div>
                  )}
                </>}
              />
              <div style={{ height: 10 }} />
            </div>
          </div>
        </div>
      )}
      </>)}
      {showBodyMap && (
        <MorgueBodyMapModal
          show={showBodyMap}
          onClose={() => setShowBodyMap(false)}
          records={records}
          isLoading={isLoading}
          accessLevel={accessLevel}
        />
      )}
      {requestingAutopsy && (
        <RequestAutopsyModal
          show={!!requestingAutopsy}
          record={requestingAutopsy}
          onClose={() => setRequestingAutopsy(null)}
          showNotification={showNotification}
          characterName={characterName}
          user={user}
        />
      )}
      {showMassModal && (
        <MassRequestAutopsyModal
          show={showMassModal}
          records={selectedRecords}
          onClose={() => setShowMassModal(false)}
          onSubmitted={() => clearSelection()}
          showNotification={showNotification}
          characterName={characterName}
          user={user}
        />
      )}
    </div>
  );
};

export default MorgueBrowser;
