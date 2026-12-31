import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useData } from '../../contexts/DataContext';
import { useAuth } from '../../contexts/AuthContext';
import { useModal } from '../../contexts/ModalProvider';
import { useNotification } from '../../contexts/NotificationContext';
import useGtaWorldAuth from '../../hooks/useGtaWorldAuth';
import { evaluateFieldVisibility, isRequestingDepartmentMissing } from '../../utils/formValidation';
import { findStaticAgency, isPortalAgency, portalLoginUrl } from '../../utils/bbcodeHelpers';
import { resolveEmployeeCredentials } from '../../utils/identityUtils';
import { oocFromParsedName } from '../../utils/doePlaceholders';
import { pickMorgueMatch } from '../../utils/morgueMatch';
import useBbcodeGenerator from '../../hooks/useBbcodeGenerator';
import { useFormSaver } from '../../hooks/useFormSaver';
import { useReportAttachment } from '../../hooks/useReportAttachment';
import { useConsent, DEPLOY_TRACKED_FORMS, FORM_SECTIONS, FORM_LABELS } from '../../hooks/useConsent';
import { useAgencyCredentials } from '../../hooks/useAgencyCredentials';
import { useReportLoader } from '../../hooks/useReportLoader';
import { useReportActions } from '../../hooks/useReportActions';
import SavedReportsModal from '../Modals/SavedReportsModal';
import FixDeployedReportModal from '../Modals/FixDeployedReportModal';
import DebugFixDeployedModal from '../Modals/DebugFixDeployedModal';
import AssignedAutopsiesModal from '../Modals/AssignedAutopsiesModal';
import AutopsyDutyWarningModal from './AutopsyDutyWarningModal';
import CoronersReportsGuideModal from './CoronersReportsGuideModal';
import AuditStatusChip from './AuditStatusChip';
import MapModal from '../Modals/MapModal';
import PrototypeFieldRenderer from './PrototypeFieldRenderer';
import MorgueBrowser from './MorgueBrowser';
import CasingsDirectory from './CasingsDirectory';
import { isMaintainerSession, getMaintainerEnvValue } from '../../utils/maintainerGate';
import { groupFieldsIntoSections, summarizeSection, countSectionFields } from '../../utils/formSections';
import LeoView from '../migration-ui/LeoView';
import { useLeoReports } from '../migration-ui/useLeoReports';
import LspdGuideModal from '../migration-ui/LspdGuideModal';
import { hasSeenLspdGuide, markLspdGuideSeen } from '../migration-ui/lspdGuide';
import { buildShortReportUrl } from '../report-share/shareLink';
import { normalizeRecipients, validateRecipients } from '../../utils/recipients';
import { CK_OPINION_MIN_MORE_THAN, ckOpinionProblem } from '../../utils/autopsyOpinion';
import { loadMark, loadSummary, bootLog } from '../../utils/loadTiming';
import { isDevAuthBypassEnabled } from '../../utils/devMode';
import TimeDisplay from './TimeDisplay';
import ServiceStatusTicker from './ServiceStatusTicker';
import { ref, onValue, get, query, orderByChild, equalTo } from 'firebase/database';
import { database } from '../../firebase';
import './styles.css';
import phmcLogo from '../../assets/phmc.png';

// Static field-type list for the progress stamp (module scope: stable identity,
// so the progress memo below never recomputes on unrelated renders).
const fillableTypes = ['input', 'textarea', 'select', 'multi_select', 'checkbox', 'radio', 'timer', 'employee_select', 'multi_employee_select', 'dynamic_text_list', 'requesting_officer', 'medicine_block', 'body_tampered'];

// Forms that support multi-recipient fan-out (one save → N personalized
// copies). The editor field is injected at runtime so no Firebase
// form-template migration is needed.
const MULTI_RECIPIENT_FORM_KEYS = ['coroner-report', 'coroner_email', 'mass-ftality-test'];
// Credential fields preserved across draft restore/clear (module scope: static
// list, so effects keyed on the selected form never re-fire on its identity).
const CREDENTIAL_KEYS = [
  'coronerEmployee', 'coronerRank', 'coronerBadge', 'coronerDiscord', 'coronerPHNumber',
  'coronerFirstName', 'coronerLastName',
  'phmcEmployee', 'phmcRank', 'phmcBadge', 'phmcDiscord', 'phmcPHNumber',
  'phmcFirstName', 'phmcLastName',
];
// Compact shell breakpoint: below 1200px the right panel leaves the layout
// and opens as a sheet; below 900px the left nav becomes a drawer and the
// form gets the phone app bar + bottom action dock. Desktop (>=1200px) is
// intentionally untouched by these helpers.
const COMPACT_LAYOUT_QUERY = '(max-width: 1199px)';
const useCompactLayout = () => {
  const [matches, setMatches] = useState(() => {
    try { return typeof window !== 'undefined' && window.matchMedia(COMPACT_LAYOUT_QUERY).matches; } catch { return false; }
  });
  useEffect(() => {
    let mql;
    try { mql = window.matchMedia(COMPACT_LAYOUT_QUERY); } catch { return undefined; }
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

/**
 * New UI Prototype — grid-based form layout with
 * branded sidebar, top bar, and tabbed right panel.
 * Route: /ui-prototype
 */
const NewUIPrototype = ({ basicMode = false, initialView = null, autoLoad = null }) => {
  const [activeMiscTab, setActiveMiscTab] = useState('profile');
  const [showCharSwitch, setShowCharSwitch] = useState(false);
  const [showLoginDialog, setShowLoginDialog] = useState(false);
  // One-time LSPD-portal staff guide (auto-opens on Coroner Email select).
  const [guideOpen, setGuideOpen] = useState(false);
  const closeGuide = useCallback(() => {
    setGuideOpen(false);
    markLspdGuideSeen();
  }, []);
  const [showCoronersGuide, setShowCoronersGuide] = useState(false);
  const [selectedForm, setSelectedForm] = useState(null);
  const [formValues, setFormValues] = useState({});
  const [searchTerm, setSearchTerm] = useState('');
  const [activeView, setActiveView] = useState( // 'forms' | 'morgue' | 'leo'
    ['forms', 'morgue', 'leo'].includes(initialView) ? initialView : 'forms'
  );

  // ── Collapsible left sidebar (collapse to the left / expand back) ──
  // Persisted so a refresh keeps the user's preferred layout.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('phmc_sidebar_collapsed') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('phmc_sidebar_collapsed', sidebarCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [sidebarCollapsed]);
  const toggleSidebar = useCallback(() => setSidebarCollapsed(prev => !prev), []);

  // ── Collapsible right panel (Profile/Misc → tight icon rows) ──
  // Persisted like the sidebar. Collapse hides the tabs + BBCode info bulk;
  // Preview + Save & Queue stay visible.
  const [panelCollapsed, setPanelCollapsed] = useState(() => {
    try { return localStorage.getItem('phmc_panel_collapsed') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('phmc_panel_collapsed', panelCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [panelCollapsed]);

  // ── Mobile/compact overlays (<=1199px) ──
  // These are independent of the persisted desktop sidebar/panel preferences.
  const isCompactLayout = useCompactLayout();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const [mobilePanelView, setMobilePanelView] = useState(null); // 'profile' | 'misc' | 'preview' | null
  // Desktop (>=1200px): profile/account moves into a top-bar popover and the
  // rail becomes a quiet Tools + Output column. The compact sheet keeps the
  // Profile/Misc tabs it already had.
  const [profilePopoverOpen, setProfilePopoverOpen] = useState(false);
  const [desktopPreviewOpen, setDesktopPreviewOpen] = useState(false);
  const profileWrapRef = useRef(null);
  // On compact layouts the panel is always rendered expanded inside its sheet.
  const panelCollapsedNow = panelCollapsed && !basicMode && !isCompactLayout;

  const closeMobileOverlays = useCallback(() => {
    setMobileNavOpen(false);
    setMobilePanelOpen(false);
    setMobilePanelView(null);
  }, []);
  const openMobileNav = useCallback(() => {
    setMobilePanelOpen(false);
    setMobilePanelView(null);
    setMobileNavOpen(true);
  }, []);
  const openMobilePanel = useCallback((view) => {
    setPanelCollapsed(false);
    if (view === 'profile' || view === 'misc') setActiveMiscTab(view);
    setMobilePanelView(view);
    setMobileNavOpen(false);
    setMobilePanelOpen(true);
  }, []);
  const selectPanelTab = useCallback((tab) => {
    setActiveMiscTab(tab);
    if (isCompactLayout) setMobilePanelView(tab);
  }, [isCompactLayout]);
  const closeMobilePanel = useCallback(() => {
    setMobilePanelOpen(false);
    setMobilePanelView(null);
  }, []);

  // Close compact overlays on Escape and whenever the viewport returns to desktop.
  useEffect(() => {
    if (!mobileNavOpen && !mobilePanelOpen) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') closeMobileOverlays(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen, mobilePanelOpen, closeMobileOverlays]);
  useEffect(() => {
    if (!isCompactLayout) {
      setMobileNavOpen(false);
      setMobilePanelOpen(false);
      setMobilePanelView(null);
    } else {
      setProfilePopoverOpen(false);
      setDesktopPreviewOpen(false);
    }
  }, [isCompactLayout]);

  // Desktop profile popover + preview dialog: close on outside click / Escape.
  useEffect(() => {
    if (!profilePopoverOpen && !desktopPreviewOpen) return undefined;
    const onDown = (e) => {
      if (profilePopoverOpen && profileWrapRef.current && !profileWrapRef.current.contains(e.target)) {
        setProfilePopoverOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setProfilePopoverOpen(false);
        setDesktopPreviewOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [profilePopoverOpen, desktopPreviewOpen]);

  const { formsData, morgueRecords, isLoadingData, morgueLoading, morgueScope, loadMorgueRecords, ensureFullMorgueRecords, factionsData, agencyDataStore, selectOptions: dataContextSelectOptions, factionListData } = useData();
  const { user: realUser, isAuthenticated: realIsAuthenticated, characterName, swappableCharacters, factionData, isPhmcMember: realIsPhmcMember, accessLevel: realAccessLevel, logout, swapCharacter, canSwapCharacters, isLoading: authLoading, credentialsLoading, identityRefreshStatus } = useGtaWorldAuth();
  // Maintainer-only surfaces (Casings Directory): explicit allowlist from
  // VITE_MAINTAINER_IDS (root .env), matched against UCP username / uid / email.
  const { user: authUser, claims: authClaims } = useAuth();
  const isMaintainer = useMemo(() => isDevAuthBypassEnabled() || isMaintainerSession({
    envValue: getMaintainerEnvValue(),
    claims: authClaims,
    firebaseUser: authUser,
    oauthUser: realUser,
  }), [authClaims, authUser, realUser]);
  // Casings Directory is visible to PHMC staff (isPhmcMember: PHMC faction
  // employees + elevated GTAW staff / Google admins), with the explicit
  // maintainer allowlist + localhost dev bypass kept as a fallback.
  const canViewCasings = realIsPhmcMember || isMaintainer;
  // Never leave a non-PHMC session parked on the gated view (e.g. after logout).
  useEffect(() => {
    if (activeView === 'casings' && !canViewCasings) setActiveView('morgue');
  }, [activeView, canViewCasings]);

  // ── Initial auth check — show loader until auth is fully resolved ──
  const [authChecking, setAuthChecking] = useState(true);
  const authFinalized = useRef(false);
  // Set when auth is still loading past the watchdog deadline: the UI stops
  // blocking, but we keep treating the session as "restoring" (Login stays
  // disabled) until the restore resolves or fails.
  const [authStalled, setAuthStalled] = useState(false);

  // Localhost-only: end of the "Loading Application" window.
  useEffect(() => {
    if (!authChecking) {
      loadMark('app-ready');
      loadSummary();
    }
  }, [authChecking]);

  // Latest auth state, readable from the fallback timer when it fires — the
  // effect closure captures stale values, so a long OAuth flow would otherwise
  // be misread as "still idle" and the sign-in buttons would reappear.
  const authStateRef = useRef({ authLoading, authChecking, realIsAuthenticated, credentialsLoading });
  authStateRef.current = { authLoading, authChecking, realIsAuthenticated, credentialsLoading };

  useEffect(() => {
    if (authFinalized.current) {
      // If a fresh OAuth flow starts after we gave up (buttons shown) and the
      // user is still not signed in, let the loader come back. Never reset while
      // authenticated — that would flash the spinner on an authLoading flap.
      if (authLoading && !realIsAuthenticated) {
        authFinalized.current = false;
        setAuthChecking(true);
      }
      return;
    }
    console.log('[Auth] Progress:', { isAuthenticated: realIsAuthenticated, authLoading, credentialsLoading, user: realUser?.username || null, characterName: characterName || null, rank: factionData?.rank || null });
    if (realIsAuthenticated && !credentialsLoading) {
      authFinalized.current = true;
      consumeLogoutFlag();
      console.log('[Auth] Finalized (authenticated):', { user: realUser?.username, characterName, rank: factionData?.rank });
      bootLog('splash-reason', 'authChecking END — finalized authenticated');
      setAuthChecking(false);
    } else if (!authLoading && !credentialsLoading && !realIsAuthenticated) {
      const t = setTimeout(() => {
        // Re-check at fire time: if auth work is still in progress, don't give up.
        const latest = authStateRef.current;
        if (latest.authLoading || latest.credentialsLoading || latest.realIsAuthenticated) return;
        consumeLogoutFlag();
        authFinalized.current = true;
        console.log('[Auth] Finalized (unauthenticated): giving up after 2s');
        setAuthChecking(false);
      }, 2000);
      return () => clearTimeout(t);
    }
  }, [authLoading, realIsAuthenticated, credentialsLoading, realUser, characterName, factionData]);

  // Explicit-logout marker (set by gtaWorldAuth.logout after clearing storage).
  // Lets the next boot tell "slow Firebase init with nothing stored" apart
  // from "slow restore of a real session". Consumed on read.
  const consumeLogoutFlag = () => {
    try {
      if (localStorage.getItem('phmc_explicit_logout')) {
        localStorage.removeItem('phmc_explicit_logout');
        return true;
      }
    } catch { /* storage unavailable: treat as no flag */ }
    return false;
  };

  // ── Auth watchdog — never block the whole app behind a stalled restore ──
  // Firebase Auth's restore reads IndexedDB, and its sign-in POST can sit
  // queued in the browser (Firefox held cloudfunctions.net 10–19 s and
  // identitytoolkit ~10 s on 2026-12-10 while every other host flowed).
  // Either stall leaves authLoading false (stored session) with authChecking
  // true indefinitely — the old `authLoading`-only guard never fired and the
  // spinner ran the full stall. After the deadline we stop blocking and
  // render the login screen with Login disabled, so the user is not staring
  // at a spinner — the restore still completes in the background and takes
  // over if it succeeds. The 3 s deadline (was 1 s) keeps healthy browsers
  // — which resolve in well under a second — from ever seeing the fallback.
  //
  // Deliberately does NOT set authFinalized: the normal effect above must still
  // be able to finalize authenticated once auth resolves.
  useEffect(() => {
    if ((!authLoading && !authChecking) || authFinalized.current) return;
    const t = setTimeout(() => {
      const latest = authStateRef.current;
      if ((!latest.authLoading && !latest.authChecking) || authFinalized.current) return;
      if (consumeLogoutFlag()) {
        // Fresh boot right after an explicit logout: nothing to restore.
        // Skip the stalled UI entirely — plain login, sign-in enabled.
        setAuthChecking(false);
        return;
      }
      console.warn('[Auth] Restore still pending after 3s — showing login with sign-in disabled');
      // TEMP-DEBUG: watchdog fired — splash hands over to disabled-login UI.
      bootLog('splash-reason', `watchdog FIRED (authLoading=${latest.authLoading} authChecking=${latest.authChecking} credsLoading=${latest.credentialsLoading} authed=${latest.realIsAuthenticated}) — login shown, sign-in disabled`);
      loadMark('auth-watchdog');
      setAuthStalled(true);
      setAuthChecking(false);
    }, 3000);
    return () => clearTimeout(t);
  }, [authLoading, authChecking]);

  // Clear the stalled flag once the restore resolves either way.
  useEffect(() => {
    if (!authLoading) setAuthStalled(false);
  }, [authLoading]);

  // TEMP-DEBUG (2026-12-10): WHY the loader/splash is up — logs once per
  // transition into the loading state with the exact gate values, and once
  // when it clears. Filter console with `[BootT+`.
  const splashReasonRef = useRef(null);
  useEffect(() => {
    const reason = `authLoading=${authLoading} credsLoading=${credentialsLoading} authed=${realIsAuthenticated} stalled=${authStalled}`;
    if (authChecking) {
      if (splashReasonRef.current !== reason) {
        splashReasonRef.current = reason;
        bootLog('splash-reason', `loader UP (${reason})`);
      }
    } else if (splashReasonRef.current !== null) {
      splashReasonRef.current = null;
      bootLog('splash-reason', `loader DOWN (${reason})`);
    }
  }, [authChecking, authLoading, credentialsLoading, realIsAuthenticated, authStalled]);

  // ── Dev auth override ──
  const isAuthenticated = realIsAuthenticated;
  const isPhmcMember = realIsPhmcMember;
  const user = realUser;
  const isLocalhostDev = window.location.hostname === 'localhost';
  const isMedicalExaminer = isLocalhostDev || (factionData?.rank || '').toLowerCase().includes('medical examiner');
  // LEO Access — forwarded reports, shared with the new platform view. Loads
  // only when the LEO tab is open (and skips the API while its cache is fresh).
  const leoCharacterName = characterName
    || user?.activeCharacter?.characterName
    || user?.faction?.characterName
    || user?.character?.[0]?.name
    || user?.character?.[0]?.characterName
    || user?.characters?.[0]?.name
    || user?.characters?.[0]?.characterName
    || '';
  const leo = useLeoReports({
    enabled: isAuthenticated,
    active: activeView === 'leo',
    characterName: leoCharacterName,
  });
  const { showNotification, removeNotification } = useNotification();
  const { openImagePreview } = useModal();

  // ── Sign in handler (login-v2 cutover) ──
  // Single entry point: stash where to land after the pick (deep links
  // survive the OAuth round-trip via sessionStorage) and send the user to
  // the picker flow. Role derives from the picked character — no toggle.
  const goToLogin = () => {
    try {
      sessionStorage.setItem('phmc_post_pick_path', window.location.hash || '#/');
    } catch { /* non-fatal: picker defaults to '#/' */ }
    setShowLoginDialog(false);
    window.location.hash = '#/login-v2';
  };

  // Derive finalSelectOptions like the production FormHandler does
  const finalSelectOptions = useMemo(() => {
    const derivedAgencyOptions = {};
    if (agencyDataStore) {
      derivedAgencyOptions.agencies = Object.entries(agencyDataStore).map(([key, agency]) => ({
        label: agency.fullName || key,
        value: key,
      }));
    }
    return {
      ...(dataContextSelectOptions || {}),
      ...derivedAgencyOptions,
    };
  }, [dataContextSelectOptions, agencyDataStore]);

  // ── Consent (must be before groupedForms which references it) ──
  const { consent, setConsent, getConsent, consentLoaded } = useConsent();
  const formConsent = selectedForm ? getConsent(selectedForm.firebaseKey) : true;
  const isDeployTracked = selectedForm ? DEPLOY_TRACKED_FORMS.includes(selectedForm.firebaseKey) : false;
  // Auto-deploy hides the BBCode/title tools — opted-out users still need them for manual posting
  const bbcodeToolsVisible = !(consentLoaded && isDeployTracked && formConsent);

  // ── Manual-post guide (shown when the user is opted OUT of auto-deploy) ──
  // Coroner Email → one icon per faction the email can be posted to.
  // Coroner Report / Mass Fatality → a single PHMC button to the f=267 posting page.
  const formKey = selectedForm?.firebaseKey || '';
  const showManualPostGuide = isDeployTracked && !formConsent;
  const isCoronerEmail = formKey === 'coroner_email';
  const isCoronerOrMassFatal = formKey === 'coroner-report' || formKey === 'mass-ftality-test';
  const MANUAL_POST_FACTIONS = ['LSPD', 'LSSD', 'SADCR', 'DAO'];
  // Shared faction-forum credentials come from the VPS via the PHMC-employee
  // gated Firebase function (never bundled client-side).
  const { creds: agencyCreds } = useAgencyCredentials();

  // Selected department (short code or full name, object or string).
  const deptValRaw = formValues?.department || formValues?.requestingOfficerDepartment || '';
  const deptVal = (typeof deptValRaw === 'object' && deptValRaw !== null)
    ? (deptValRaw.label || deptValRaw.value || '')
    : String(deptValRaw || '');

  // agencyDataStore is keyed by short code (e.g. "LSPD", "DAO") — the agency
  // objects themselves have no `shortCode` field, so match the key first, then
  // fall back to fullName/shortCode. When the live store hasn't loaded
  // (localhost/offline), fall back to the static mirror so the guide still
  // resolves the selected department instead of degrading to PHMC.
  const findAgency = (code) => {
    if (agencyDataStore) {
      if (agencyDataStore[code]) return agencyDataStore[code];
      const hit = Object.values(agencyDataStore).find(
        (a) => String(a.shortCode || '').toUpperCase() === code
          || String(a.fullName || '').toUpperCase().includes(code)
      );
      if (hit) return hit;
    }
    return findStaticAgency(code);
  };
  const phmcAgency = findAgency('PHMC');

  // Resolve the selected department to an agency entry { key, agency }.
  const resolveDeptAgency = () => {
    if (!deptVal) return null;
    if (agencyDataStore) {
      const dv = deptVal.toLowerCase();
      for (const [key, a] of Object.entries(agencyDataStore)) {
        if (key.toLowerCase() === dv
          || String(a.shortCode || '').toLowerCase() === dv
          || String(a.fullName || '').toLowerCase().includes(dv)
          || dv.includes(key.toLowerCase())) {
          return { key, agency: a };
        }
      }
    }
    const snap = findStaticAgency(deptVal);
    return snap ? { key: snap.shortCode, agency: snap } : null;
  };
  const deptAgency = resolveDeptAgency();

  // Guide factions: when a department is selected show only that faction's icon
  // (PHMC fallback if the department isn't in the agency data); otherwise all.
  const displayFactions = deptVal
    ? [deptAgency ? deptAgency.key : 'PHMC']
    : MANUAL_POST_FACTIONS;

  // Dynamic credentials for a faction (based on its forum hostname).
  const credsForFaction = (code) => {
    const a = findAgency(code);
    if (!a) return null;
    let domain = '';
    try { domain = new URL(a.url).hostname; } catch { /* malformed agency URL ignored: faction shows without stored credentials */ }
    return domain ? (agencyCreds[domain] || null) : null;
  };
  const isFormOptedIn = useCallback((formId) => consent[formId] !== false, [consent]);

  const groupedForms = useMemo(() => {
    if (!formsData) return {};
    const map = {};

    const isLocalhost = window.location.hostname === 'localhost';
    const userRank = factionData?.rank || '';

    for (const form of formsData) {
      // Visibility checks (mirrors FormHandler.jsx access logic)
      if (form.isHidden && !isLocalhost) continue;

      // death_record restricted to Medical Examiners
      if (form.firebaseKey === 'death_record' && !isLocalhost) {
        const isMedicalExaminer = userRank.toLowerCase().includes('medical examiner');
        if (!isMedicalExaminer) continue;
      }

      // Restricted access types
      const isRestricted = form.accessType === "PHMC" || form.accessType === "Coroner" || form.accessType === "Mental Health";
      if (isRestricted && !isLocalhost) {
        const hasAccess = isAuthenticated && (isPhmcMember || (user && user.faction));
        if (!hasAccess) continue;
      }

      // Hide coroner_email when all source forms + email are opted in (auto-generated)
      if (form.firebaseKey === 'coroner_email') {
        if (isFormOptedIn('coroner_email') && isFormOptedIn('coroner-report') && isFormOptedIn('mass-ftality-test')) {
          continue;
        }
      }

      const matches = form.name?.toLowerCase().includes(searchTerm.toLowerCase());
      if (!matches && searchTerm) continue;
      const cat = form.category || 'Uncategorized';
      if (!map[cat]) map[cat] = [];
      map[cat].push(form);
    }
    return map;
  }, [formsData, searchTerm, isAuthenticated, isPhmcMember, user, factionData, activeView, isFormOptedIn]);

  const handleChange = useCallback((name, value) => {
    setFormValues(prev => ({ ...prev, [name]: value }));
  }, []);


  // ── Clean rank text ──
  // Strips BBCode-ish brackets/parens and leading/trailing dashes (e.g.
  // "Medical Examiner -" -> "Medical Examiner"), then collapses whitespace.
  const cleanRankText = useCallback((rank) => {
    if (!rank) return '';
    return String(rank)
      .replace(/\[.*?\]/g, '')
      .replace(/\(.*?\)/g, '')
      .replace(/^\s*[-–—]\s*|\s*[-–—]\s*$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }, []);

  // Fix A: resolve credentials synchronously this render (not via an async
  // effect writing setFormValues) so the save handler never reads stale state.
  // Computed BEFORE the BBCode generator so the generator's fallback can use
  // the same memo — this is the authoritative resolver that the save-time
  // backfill relies on, and it provably matches.
  const resolvedCredentials = useMemo(
    () => (isAuthenticated && selectedForm?.accessType && user
      ? resolveEmployeeCredentials(user, { factionListData, cleanRank: cleanRankText })
      : null),
    [user, isAuthenticated, selectedForm, factionListData, cleanRankText]
  );

  // One-time staff guide: selecting the Coroner Email form opens the LSPD
  // portal tutorial once per browser (staff only; everyone gets the manual
  // link in the post panel). Fires on form switch, not every render.
  const guideFiredRef = useRef(false);
  useEffect(() => {
    if (formKey === 'coroner_email') guideFiredRef.current = false;
  }, [formKey]);
  useEffect(() => {
    if (
      formKey === 'coroner_email'
      && !guideFiredRef.current
      && isAuthenticated
      && resolvedCredentials
      && !hasSeenLspdGuide()
    ) {
      guideFiredRef.current = true;
      setGuideOpen(true);
    }
  }, [formKey, isAuthenticated, resolvedCredentials]);

  // ── Autopsy duty warning (LFM ruling): re-opens on navigation to the autopsy
  // panel, not when a case is loaded into an already-open panel (the user has
  // just acknowledged it). No persistence, no "don't show again" — leaving and
  // returning to the panel shows it again.
  useEffect(() => {
    if (formKey === 'autopsy') setShowAutopsyWarning(true);
    else setShowAutopsyWarning(false);
  }, [formKey]);

  // ── BBCode Generator ──
  const { generatedBBCode, generatedTitle, showBBCode, generateBBCode, generateBBCodeFor, clearBBCode } = useBbcodeGenerator(
    selectedForm, formValues, finalSelectOptions, agencyDataStore, user, factionsData, factionListData, resolvedCredentials
  );

  const { saveReport, validateMembership } = useFormSaver(user, isAuthenticated, { factionListData, resolvedCredentials });

  // ── Progress stamp ──
  const { totalFields, filledFields } = useMemo(() => {
    if (!selectedForm?.fields) return { totalFields: 0, filledFields: 0 };
    const nonEmpty = (v) => {
      if (Array.isArray(v)) return v.length > 0 && v.some(i => i !== '');
      if (typeof v === 'object' && v !== null) return Object.values(v).some(x => x);
      return !!(v && String(v).trim().length > 0);
    };
    // Checkboxes are optional — never counted themselves. Their associated
    // inputs count only when actually shown (parent box ticked).
    const visible = selectedForm.fields.filter(f => fillableTypes.includes(f.type) && evaluateFieldVisibility(f, formValues) && f.type !== 'checkbox' && f.type !== 'body_tampered');
    let total = visible.length;
    let filled = visible.filter(f => nonEmpty(formValues[f.name])).length;
    for (const f of selectedForm.fields) {
      if ((f.type !== 'checkbox' && f.type !== 'body_tampered') || !formValues[f.name]) continue;
      const assocKey = f.associatedInputField?.name || (f.type === 'body_tampered' ? `${f.name || 'bodyTampered'}Reason` : null);
      if (!assocKey) continue;
      if (visible.some(vf => vf.name === assocKey)) continue; // already counted as its own field
      total += 1;
      if (nonEmpty(formValues[assocKey])) filled += 1;
    }
    return { totalFields: total, filledFields: filled };
  }, [selectedForm, formValues]);
  const pct = totalFields > 0 ? Math.round((filledFields / totalFields) * 100) : 0;

  const searchRef = useRef(null);
  useEffect(() => { searchRef.current?.focus(); }, []);

  // Log auth state changes — fires on initial load and after OAuth redirect
  useEffect(() => {
    console.log('[Auth] State:', { isAuthenticated: realIsAuthenticated, isLoading: authLoading, user: realUser?.username || null, characterName: characterName || null, isPhmcMember: realIsPhmcMember });
  }, [realIsAuthenticated, authLoading, realUser, characterName, realIsPhmcMember]);

  // ── Auto-save / restore form progress ──
  // Clobber guard (restoredKeyRef): the restore effect below runs on form
  // switch, but the form-switch click handler first resets formValues to a
  // credentials-only shell — and this save effect is declared FIRST, so on
  // the switch commit it used to persist that shell OVER the real draft
  // before restore could read it. Every re-selected form came back blank.
  // The save now waits until restore has run for the current key.
  const restoredKeyRef = useRef(null);
  useEffect(() => {
    const key = selectedForm?.firebaseKey;
    if (!key || Object.keys(formValues).length === 0 || restoredKeyRef.current !== key) return;
    try {
      localStorage.setItem(`form_progression_${key}`, JSON.stringify(formValues));
    } catch {
      /* quota/private-mode write failure: keep typing, just don't persist */
    }
  }, [formValues, selectedForm?.firebaseKey]);

  // Restore progress when selecting a form.
  // Merge instead of wholesale overwrite so a stale progression (saved before
  // OAuth credential sync) can never wipe the current coroner/phmc identity.
  useEffect(() => {
    if (selectedForm?.firebaseKey) {
      const key = selectedForm.firebaseKey;
      const saved = localStorage.getItem(`form_progression_${key}`);
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          console.log(`[Draft] Restored ${key} (${saved.length} chars, ${Object.keys(parsed).length} fields)`);
          setFormValues(prev => {
            const merged = { ...parsed };
            CREDENTIAL_KEYS.forEach(k => {
              if (prev[k]) merged[k] = prev[k];
            });
            return merged;
          });
        } catch { /* corrupt saved draft ignored: form starts fresh with current credentials */ }
      } else {
        console.log(`[Draft] No saved draft for ${key} — starting fresh`);
      }
      // Arm the save effect for this key AFTER reading (see clobber guard).
      restoredKeyRef.current = key;
    } else {
      restoredKeyRef.current = null;
    }
  }, [selectedForm?.firebaseKey]);

  // ── Draft backups (safety net for accidental clears) ──
  // form_progression is DELETED on "Clear Form", so before wiping we push the
  // draft onto a per-form stack of restore points (each tagged with the clear
  // time + a summary of key fields). Backups are cleared after a successful save.
  const BACKUPS_KEY_PREFIX = 'form_progression_backups_';
  const MAX_BACKUPS = 6;
  const BACKUP_TTL_MS = 48 * 60 * 60 * 1000; // backups are temporary — auto-delete after 48h

  const loadBackups = (formKey) => {
    try {
      const raw = localStorage.getItem(BACKUPS_KEY_PREFIX + formKey);
      const arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      const now = Date.now();
      const fresh = arr.filter(b => b && b.ts && (now - b.ts) <= BACKUP_TTL_MS);
      if (fresh.length !== arr.length) persistBackups(formKey, fresh); // prune expired
      return fresh;
    } catch { return []; }
  };

  const persistBackups = (formKey, arr) => {
    try { localStorage.setItem(BACKUPS_KEY_PREFIX + formKey, JSON.stringify(arr)); } catch { /* ignore */ }
  };

  const [formBackups, setFormBackups] = useState([]);
  const [backupMenuOpen, setBackupMenuOpen] = useState(false);

  useEffect(() => {
    if (selectedForm?.firebaseKey) {
      setFormBackups(loadBackups(selectedForm.firebaseKey));
    } else {
      setFormBackups([]);
    }
    setBackupMenuOpen(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadBackups intentionally omitted: pure localStorage reader keyed by firebaseKey (already a dep); adding the per-render closure re-runs setFormBackups on every render.
  }, [selectedForm?.firebaseKey]);

  const summarizeDraft = (data) => {
    const pick = (keys) => {
      for (const k of keys) {
        const v = data?.[k];
        if (v != null && String(v).trim()) return String(v).trim();
      }
      return '';
    };
    const name = pick(['decedentName', 'patientName', 'caseTitle', 'name']) || '(unnamed)';
    const ooc = pick(['decedentOOC', 'oocName']);
    const dept = pick(['department', 'agency', 'faction', 'placeOfDeath', 'location']);
    return [name, ooc ? `((${ooc}))` : '', dept].filter(Boolean).join(' · ');
  };

  const formatClearTime = (ts) => {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return new Date(ts).toLocaleDateString();
  };

  const handleClearForm = () => {
    if (selectedForm?.firebaseKey && Object.keys(formValues).length > 0) {
      const entry = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ts: Date.now(), data: formValues };
      const next = [entry, ...loadBackups(selectedForm.firebaseKey)].slice(0, MAX_BACKUPS);
      persistBackups(selectedForm.firebaseKey, next);
      setFormBackups(next);
      showNotification('Draft backed up — restore it anytime from the top of this form.', 'check-circle');
    }
    // Preserve identity on clear — "Clear Form" wipes inputs, never who you
    // are. A bare setFormValues({}) blanked employee/rank/badge with no
    // re-sync trigger, which surfaced later as blank-credentials-at-save
    // (Fix C backfill + alert). Seed from the resolved-credentials memo,
    // falling back to whatever identity was already present.
    const empType = selectedForm?.accessType === 'Coroner' ? 'coroner' : 'phmc';
    setFormValues(prev => {
      const kept = {};
      if (resolvedCredentials?.employeeName) {
        kept[`${empType}Employee`] = resolvedCredentials.employeeName;
        if (resolvedCredentials.rank) kept[`${empType}Rank`] = resolvedCredentials.rank;
        if (resolvedCredentials.badge) kept[`${empType}Badge`] = resolvedCredentials.badge;
        if (resolvedCredentials.discord) kept[`${empType}Discord`] = resolvedCredentials.discord;
        if (resolvedCredentials.phNumber) kept[`${empType}PHNumber`] = resolvedCredentials.phNumber;
        if (resolvedCredentials.firstName) kept[`${empType}FirstName`] = resolvedCredentials.firstName;
        if (resolvedCredentials.lastName) kept[`${empType}LastName`] = resolvedCredentials.lastName;
      } else {
        CREDENTIAL_KEYS.forEach(k => { if (prev[k]) kept[k] = prev[k]; });
      }
      return kept;
    });
    console.log(`[ClearForm] Cleared ${selectedForm?.firebaseKey || 'form'} inputs, preserved identity (${resolvedCredentials?.employeeName || 'prev values'} / matchedBy: ${resolvedCredentials?.matchedBy || 'n/a'})`);
    clearBBCode();
    setCaseInfo(null);
    setShowCaseInfo(false);
    if (selectedForm?.firebaseKey) localStorage.removeItem(`form_progression_${selectedForm.firebaseKey}`);
  };

  // ── Save & Queue (shared by the in-panel button + the floating row) ──
  const handleSaveAndQueue = async () => {
    // Validate required fields (only checks fields the form actually has)
    const formFieldNames = new Set((selectedForm?.fields || []).map(f => f.name));
    const missing = [];
    if (formFieldNames.has('decedentName') && (!formValues.decedentName || !String(formValues.decedentName).trim())) missing.push('decedentName');
    if (formFieldNames.has('decedentOOC') && (!formValues.decedentOOC || !String(formValues.decedentOOC).trim())) missing.push('decedentOOC');
    // Check death-type fields if the form has any of them
    const deathFields = ['causeOfDeath', 'typeOfDeath', 'deathType', 'causeDetail'];
    const hasDeathField = deathFields.some(f => formFieldNames.has(f));
    if (hasDeathField) {
      const deathVal = deathFields.reduce((v, f) => v || formValues[f], '');
      if (!deathVal || !String(deathVal).trim()) missing.push('cause of death');
    }
    if (isRequestingDepartmentMissing(activeForm?.fields, formValues)) {
      missing.push('Requesting Department');
    }
    if (missing.length > 0) {
      showNotification('Fill in ' + missing.join(' and ') + ' before saving.', 'warning');
      return;
    }
    // CK quality gate: a Character Kill opinion is a permanent record, so it
    // must be more than 250 characters (see utils/autopsyOpinion). Scoped to the
    // autopsy form by its own fields (deathType + synopsis) — coroner reports
    // have typeOfDeath/mannerOfDeath and are unaffected. Blocking here keeps the
    // rule identical to the field hint.
    if (formFieldNames.has('synopsis') && formFieldNames.has('deathType')) {
      const opinionIssue = ckOpinionProblem(formValues);
      if (opinionIssue) {
        showNotification(
          `CK autopsies need an Opinion longer than ${CK_OPINION_MIN_MORE_THAN} characters — `
          + `${opinionIssue.length} so far, ${opinionIssue.remaining} more needed.`,
          'warning',
          10000,
        );
        return;
      }
    }
    // Always regenerate BBCode from the LATEST formValues —
    // reusing cached output could ship an earlier (blank)
    // generation if credentials synced after a preview (Fix D).
    let bbcode;
    let title;
    const genResult = generateBBCode();
    if (genResult?.bbcode) {
      bbcode = genResult.bbcode;
      title = genResult.finalTitle;
    } else {
      showNotification('Failed to generate BBCode. Check form fields.', 'error');
      return;
    }
    // ── Multi-recipient variants ──
    // One personalized copy per extra officer, rendered through the same
    // pipeline (incl. the LSPD condensed override). Fail-closed: an extra
    // without a valid name blocks the save so nobody is silently skipped.
    let bbcodeVariants = null;
    const extraRows = Array.isArray(formValues.additionalRecipients)
      ? formValues.additionalRecipients.filter(r => r && String(r.officer || '').trim())
      : [];
    if (extraRows.length > 0) {
      const allRecipients = normalizeRecipients(formValues);
      const problems = validateRecipients(allRecipients);
      if (problems.length > 0) {
        showNotification('Check additional officers: ' + problems[0], 'error', 8000);
        return;
      }
      const primaryDept = formValues.department ?? formValues.requestingOfficerDepartment ?? '';
      bbcodeVariants = [];
      for (const r of allRecipients.slice(1)) {
        const dept = r.department || primaryDept;
        const variant = generateBBCodeFor({
          requestingOfficer: r.officer,
          department: dept,
          requestingOfficerDepartment: dept,
        });
        if (!variant?.bbcode) {
          showNotification(`Could not build the copy for ${r.officer} — save cancelled, nothing was sent.`, 'error', 8000);
          return;
        }
        bbcodeVariants.push({ officer: r.officer, department: typeof dept === 'object' ? (dept.value || dept.label || '') : String(dept || ''), bbCode: variant.bbcode, title: variant.finalTitle || title });
      }
    }
    const result = await saveReport(
      selectedForm, formValues, title, bbcode,
      {
        ...(editingDeployedReport ? { editDeployedReport: editingDeployedReport } : {}),
        ...(bbcodeVariants ? { bbcodeVariants } : {}),
      }
    );
    if (result.success) {
      clearFormBackups();
      if (editingDeployedReport) {
        setEditingDeployedReport(null);
        showNotification('Edit queued — the bot will update the forum post in place.', 'check-circle');
      } else {
        const isAutoDeploy = isDeployTracked && formConsent;
        if (isAutoDeploy) {
          setDeployCountdown({ endTime: Date.now() + 150000, label: title || selectedForm?.name || 'Report' });
        }
        const isManualDeploy = isDeployTracked && !formConsent;
        if (isManualDeploy) {
          const textToCopy = Array.isArray(bbcode) ? bbcode.join('\n\n[PART_BREAK]\n\n') : bbcode;
          navigator.clipboard.writeText(textToCopy).catch(() => {});
        }
        const deployStatus = isAutoDeploy
          ? 'Queued for auto-deploy'
          : (isManualDeploy ? 'Saved & BBCode copied (post manually)' : 'Saved (not deploy-tracked)');
        const reportLabel = title || selectedForm?.name || 'Report';
        showNotification(
          `${reportLabel} — ${deployStatus}`,
          isAutoDeploy ? 'cloud-upload-alt' : 'save',
          isAutoDeploy ? 8000 : 5000
        );
        // Short share link (`#/r/`), with a one-tap copy action.
        if (result.shareCode) {
          const shortUrl = buildShortReportUrl(result.shareCode);
          showNotification(`Report link ready — ${shortUrl}`, 'check-circle', 15000, {
            actions: [{
              label: 'Copy link',
              handler: () => {
                navigator.clipboard.writeText(shortUrl)
                  .then(() => showNotification('Link copied.', 'check-circle'))
                  .catch(() => showNotification('Copy failed — long-press the link above.', 'error'));
              },
            }],
          });
        }
      }
    } else {
      showNotification('Save failed: ' + (result.error || 'unknown error'), 'error');
    }
  };

  const restoreBackup = (entry) => {
    if (!selectedForm?.firebaseKey) return;
    try {
      setFormValues(prev => {
        const merged = { ...entry.data };
        CREDENTIAL_KEYS.forEach(k => { if (prev[k]) merged[k] = prev[k]; });
        return merged;
      });
      const next = formBackups.filter(b => b.id !== entry.id);
      persistBackups(selectedForm.firebaseKey, next);
      setFormBackups(next);
      setBackupMenuOpen(false);
      showNotification('Draft restored from backup.', 'check-circle');
    } catch { /* ignore */ }
  };

  const dismissBackups = () => {
    if (selectedForm?.firebaseKey) {
      try { localStorage.removeItem(BACKUPS_KEY_PREFIX + selectedForm.firebaseKey); } catch { /* ignore */ }
    }
    setFormBackups([]);
    setBackupMenuOpen(false);
  };

  const clearFormBackups = () => {
    if (selectedForm?.firebaseKey) {
      try { localStorage.removeItem(BACKUPS_KEY_PREFIX + selectedForm.firebaseKey); } catch { /* ignore */ }
    }
    setFormBackups([]);
    setBackupMenuOpen(false);
  };

  // ── Sync OAuth employee credentials into formValues ──
  useEffect(() => {
    if (!selectedForm || !isAuthenticated) return;

    const currentEmployeeType = selectedForm?.accessType === 'Coroner' ? 'coroner' : 'phmc';
    const employeeNameField = `${currentEmployeeType}Employee`;

    setFormValues(currentFormValues => {
      const currentFormEmployeeName = currentFormValues[employeeNameField];
      const currentFormRank = currentFormValues[`${currentEmployeeType}Rank`];
      const currentFormBadge = currentFormValues[`${currentEmployeeType}Badge`];

      const name = String(currentFormEmployeeName || '').trim();
      const rank = String(currentFormRank || '').trim();
      const badge = String(currentFormBadge || '').trim();

      // Single source of truth — same breadth as author resolution
      // (getCharacterData), roster match by id or name, badge = roster key.
      // Never overwrite a name the user deliberately typed when the resolved
      // value differs (e.g. a different employee on a shared report) — but DO
      // correct a wrong/stale badge/rank when the stored employee matches the
      // resolved roster record (the account-id-as-badge leak, e.g. 43132 -> 5573).
      const resolved = resolveEmployeeCredentials(user, {
        factionListData,
        cleanRank: cleanRankText,
      });
      if (!resolved.employeeName) return currentFormValues;

      const employeeMatches = !!name && name.toLowerCase() === String(resolved.employeeName).trim().toLowerCase();
      const badgeMismatch = employeeMatches && !!resolved.badge && !!badge && badge !== String(resolved.badge).trim();
      const rankMismatch = employeeMatches && !!resolved.rank && !!rank && rank !== String(resolved.rank).trim();

      const updates = {};
      if (!name) updates[`${currentEmployeeType}Employee`] = resolved.employeeName;
      if (!rank || rankMismatch) updates[`${currentEmployeeType}Rank`] = resolved.rank;
      if (!badge || badgeMismatch) updates[`${currentEmployeeType}Badge`] = resolved.badge;
      updates[`${currentEmployeeType}Discord`] = resolved.discord;
      updates[`${currentEmployeeType}PHNumber`] = resolved.phNumber;
      updates[`${currentEmployeeType}FirstName`] = resolved.firstName;
      updates[`${currentEmployeeType}LastName`] = resolved.lastName;

      if (Object.keys(updates).length > 0) {
        if (resolved.matchedBy === 'none') {
          console.warn('[CredentialSync] No roster match for', resolved.employeeName, '— rank/badge may be blank until roster syncs.');
        }
        if (badgeMismatch || rankMismatch) {
          console.warn(`[CredentialSync] Corrected stale credentials for ${resolved.employeeName} (matchedBy: ${resolved.matchedBy}) ${JSON.stringify({ badgeMismatch, rankMismatch, fromBadge: badge || null, toBadge: resolved.badge || null, fromRank: rank || null, toRank: resolved.rank || null })}`);
        }
        // Outcome breadcrumb (blanks-filled only; corrections already warn above).
        // Proves the auto-fill ran — previously a successful fill was silent,
        // making it impossible to tell from logs whether sync fired.
        const filledBlanks = [!name && 'employee', !rank && 'rank', !badge && 'badge'].filter(Boolean);
        if (filledBlanks.length > 0) {
          console.log(`[CredentialSync] Auto-filled ${filledBlanks.join('/')} for ${resolved.employeeName} (matchedBy: ${resolved.matchedBy}, roster: ${factionListData.length})`);
        }
        return { ...currentFormValues, ...updates };
      }
      return currentFormValues;
    });
  }, [user, isAuthenticated, selectedForm, factionListData, cleanRankText]);

  // ── Blank-credential refill watcher ──
  // Draft/report/progression loads can overwrite credentials AFTER
  // CredentialSync ran (it only watches user/form/roster, not formValues),
  // leaving blanks that surface later as save-time backfills. If all three
  // identity fields go blank while we can resolve, refill once per form.
  // The once-per-form guard means deliberate user clears are never fought:
  // refill once, then leave the fields alone.
  const credRefillDoneRef = useRef({});
  useEffect(() => {
    credRefillDoneRef.current = {};
  }, [selectedForm?.firebaseKey]);
  useEffect(() => {
    if (!selectedForm?.accessType || !isAuthenticated) return;
    const empType = selectedForm.accessType === 'Coroner' ? 'coroner' : 'phmc';
    const emp = String(formValues[`${empType}Employee`] || '').trim();
    const rank = String(formValues[`${empType}Rank`] || '').trim();
    const badge = String(formValues[`${empType}Badge`] || '').trim();
    if (emp || rank || badge) return;
    const formKey = selectedForm.firebaseKey;
    if (credRefillDoneRef.current[formKey]) return;
    const resolved = resolveEmployeeCredentials(user, {
      factionListData,
      cleanRank: cleanRankText,
    });
    if (!resolved.employeeName) return;
    credRefillDoneRef.current[formKey] = true;
    setFormValues(prev => ({
      ...prev,
      [`${empType}Employee`]: resolved.employeeName,
      ...(resolved.rank ? { [`${empType}Rank`]: resolved.rank } : {}),
      ...(resolved.badge ? { [`${empType}Badge`]: resolved.badge } : {}),
      ...(resolved.discord ? { [`${empType}Discord`]: resolved.discord } : {}),
      ...(resolved.phNumber ? { [`${empType}PHNumber`]: resolved.phNumber } : {}),
      ...(resolved.firstName ? { [`${empType}FirstName`]: resolved.firstName } : {}),
      ...(resolved.lastName ? { [`${empType}LastName`]: resolved.lastName } : {}),
    }));
    console.log(`[CredentialSync] Refilled blank credentials for ${resolved.employeeName} (matchedBy: ${resolved.matchedBy}, roster: ${factionListData.length})`);
  }, [formValues, selectedForm, isAuthenticated, user, factionListData, cleanRankText]);

  // Live UTC clock
  const fmtUtc = (d) => { const p = n => n.toString().padStart(2,'0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`; };
  const [currentUtcTime, setCurrentUtcTime] = useState(() => fmtUtc(new Date()));
  useEffect(() => { const id = setInterval(() => setCurrentUtcTime(fmtUtc(new Date())), 1000); return () => clearInterval(id); }, []);

  // ── Staging mode ──
  const [isStaging] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get('staging') === '1' || localStorage.getItem('phmc_staging') === 'true';
  });
  // Collapsible form sections (keyed "<formKey>:<sectionKey>").
  const [collapsedSections, setCollapsedSections] = useState(() => new Set());
  useEffect(() => { setCollapsedSections(new Set()); }, [selectedForm?.firebaseKey]);
  const toggleSection = useCallback((key) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);
  // ── Misc modals ──
  const [showAssignedAutopsies, setShowAssignedAutopsies] = useState(false);
  // ── Autopsy duty warning (LFM ruling — re-opened on every autopsy visit) ──
  const [showAutopsyWarning, setShowAutopsyWarning] = useState(false);
  // ── Book FAB: loaded autopsy case at-a-glance ──
  // caseInfo tracks the load source ({ entry, morgue }); cleared on form
  // clear / leaving the autopsy form so the FAB never shows a stale case.
  const [caseInfo, setCaseInfo] = useState(null);

  // Shared autopsy-form filler: used by the Assigned Autopsies modal AND
  // the #/load/:requestId deep link (autoLoad effect below).
  const fillAutopsyForm = useCallback((morgue, entry) => {
          setShowAssignedAutopsies(false);
          setCaseInfo({ entry: entry || null, morgue: morgue || null });
          const autopsyForm = formsData?.find(f => f.firebaseKey === 'autopsy');
          if (!autopsyForm) { showNotification('Autopsy form not found', 'warning'); return; }
          setSelectedForm(autopsyForm);
          clearBBCode();
          setActiveView('forms');
          // Clear previous case fields first
          const clearFields = ['decedentName','decedentOOC','Requester','sex','placeOfDeath','deathType',
            'dnaProfile','bacLevel','narcoticTraces','externalExamination','department',
            'anatomicSummaryListItems','casings','RadiologyResult','synopsis','causeDetail',
            'causeOfDeath','deathCausesListItems','dateTime','timeOfDeath','dateTimeOfDeath'];
          setFormValues(prev => {
            const cleared = { ...prev };
            clearFields.forEach(f => { cleared[f] = ''; });
            return cleared;
          });
          const updates = {};
          const p = entry?.parsed || {};
          // Extract IC name: "John Doe ((OOC))" -> "John Doe"
          const fullName = p.decedentName || morgue?.name || '';
          const icMatch = fullName.match(/^(.+?)\s*\(\(/);
          const icName = icMatch ? icMatch[1].trim() : fullName.replace(/\(\(.+?\)\)/g, '').trim() || fullName;
          // OOC: entry.oocName is authoritative, but a hand-written forum title
          // that omitted the ((OOC)) left it blank — recover it from the parsed
          // "Decedent Name" ((...)) so the filled form shows the real identity
          // (t=10364 / Case 538).
          updates.decedentName = icName;
          updates.decedentOOC = entry?.oocName || oocFromParsedName(p.decedentName) || '';
          if (p.requesterName) updates.Requester = p.requesterName;
          if (p.sex || morgue?.sex) updates.sex = p.sex || morgue.sex;
          if (p.placeOfDeath || morgue?.location) updates.placeOfDeath = p.placeOfDeath || morgue.location;
          if (morgue?.timeOfDeath) updates.dateTimeOfDeath = morgue.timeOfDeath;
          else if (morgue?.timeOfDeathISO) updates.dateTimeOfDeath = morgue.timeOfDeathISO;
          if (p.deathType) updates.deathType = (p.deathType || '').toUpperCase() === 'CK' ? 'CK' : 'PK';
          if (morgue?.dnaProfile) updates.dnaProfile = morgue.dnaProfile;
          if (morgue?.bac) updates.bacLevel = morgue.bac;
          if (morgue?.narcotics) updates.narcoticTraces = morgue.narcotics;
          // Build external examination from physical description
          if (morgue?.physicalDescription) {
            let extLines = '** The Morgue Technician provides a written description below of the Decedent ** ((This section is descriptive purposes only and is automatically generated from the Morgue Records ))\n\n';
            extLines += `Physical Description:\n${morgue.physicalDescription}\n\n`;
            if (morgue.tattoos && morgue.tattoos !== 'None' && morgue.tattoos !== 'Unknown') {
              extLines += `Tattoos/Marks:\n${morgue.tattoos}\n\n`;
            }
            if (morgue.estimatedAge && morgue.estimatedAge !== 'Unknown') {
              extLines += `Est. Age: ${morgue.estimatedAge}\n`;
            }
            updates.externalExamination = extLines.trim();
          }
          const deptMap = { LSPD: 'Los Santos Police Department', LSSD: 'Los Santos County Sheriffs Department', SADCR: 'San Andreas Department of Corrections and Rehabilitation' };
          if (entry?.faction) updates.department = deptMap[entry.faction] || entry.faction;
          if (Array.isArray(morgue?.findings)) {
            updates.anatomicSummaryListItems = morgue.findings.map(f => {
              const type = (f.type || '').trim();
              const part = (f.part || '').trim();
              const typeL = type.toLowerCase();
              const dist = f.dist ? f.dist.replace(/[^\d.]/g, '') : '';
              const distN = parseFloat(dist);
              const distR = !isNaN(distN) ? Math.floor(distN) : null;
              if (!typeL || typeL === 'blood loss' || typeL.includes('wound type') || part.includes('body part') || part === '-' || part === 'N/A') return null;
              if (typeL.includes('gunshot')) return `Gunshot Wound to ${part}${distR !== null ? `, estimated range ${distR}m` : ''}`;
              if (typeL.includes('blunt force trauma') || typeL.includes('stab wound')) return type.replace(/\b\w/g, c => c.toUpperCase()) + ' to ' + part;
              return type + ' to ' + part + (distR !== null ? ` (${distR}m)` : '');
            }).filter(Boolean);
          }
          const rawBullets = morgue?.bullets;
          const bulletsArr = rawBullets && typeof rawBullets === 'object'
            ? (Array.isArray(rawBullets) ? rawBullets : [rawBullets])
            : [];
          if (bulletsArr.length > 0) {
            updates.casings = bulletsArr.map(b => {
              const prefix = (b.type || '').toLowerCase().includes('gauge') ? 'Pellet' : 'Bullet';
              return `${prefix} found with striation marks - ${b.type || ''} #${b.id || ''}`;
            });
            updates.RadiologyResult = `${bulletsArr.length} projectiles/slugs were identified via fluoroscopy and recovered during the autopsy.`;
          }
          if (!morgue) {
            showNotification('Cannot load case — no morgue record found.', 'error');
            return;
          }
          setFormValues(prev => ({ ...prev, ...updates }));
          showNotification(`Loaded case #${morgue?.caseId} — ${updates.decedentName || 'Unknown'}`, 'success');
  }, [formsData, showNotification, clearBBCode]);

  // Deep-link auto-load (#/load/:requestId/:caseIdx?): fetch the assignment
  // entry, morgue-match it (simplified scoring — the modal keeps the full
  // date/location-weighted version), and fill the autopsy form. Runs once.
  const autoLoadDoneRef = useRef(false);
  useEffect(() => {
    if (!autoLoad?.requestId || autoLoadDoneRef.current) return;
    const autopsyForm = formsData?.find(f => f.firebaseKey === 'autopsy');
    if (!autopsyForm) return;
    autoLoadDoneRef.current = true;
    (async () => {
      try {
        const key = String(autoLoad.requestId);
        const snap = await get(ref(database, `autopsy-requested/${key}`));
        if (!snap.exists()) {
          showNotification('Case not found — it may be completed or removed.', 'error');
          return;
        }
        const v = snap.val() || {};
        const ci = autoLoad.caseIdx;
        let entry;
        if (ci !== null && ci !== undefined && ci !== '' && v.cases && v.cases[ci]) {
          const c = v.cases[ci];
          entry = {
            id: `${key}/cases/${ci}`, name: c.name || '?', oocName: c.oocName || '',
            faction: v.faction || '', assignedTo: c.assignedTo,
            topicUrl: v.topicUrl || '', caseUrl: c.caseUrl || v.caseUrl || '',
            detectedAt: v.detectedAt || '',
            auditState: c.auditState || (c.completedAt ? v.auditState : '') || '',
            audit: c.audit || (c.completedAt ? v.audit : null) || null,
            approvedAt: c.approvedAt || (c.completedAt ? v.approvedAt : null) || null,
            completedAt: c.completedAt || null,
            deployStatus: c.deployStatus || v.deployStatus || null,
            // Mass bodies carry their own DOD/TOD/location on cases/<i> —
            // v.parsed is the shared stub with decedent keys stripped.
            parsed: {
              ...(v.parsed || {}),
              decedentName: c.name && c.oocName ? `${c.name} ((${c.oocName}))` : (c.name || v.parsed?.decedentName || ''),
              sex: c.sex || v.parsed?.sex || '',
              ethnicity: c.ethnicity || v.parsed?.ethnicity || '',
              dateOfDeath: c.dateOfDeath || v.parsed?.dateOfDeath || '',
              timeOfDeath: c.timeOfDeath || v.parsed?.timeOfDeath || '',
              placeOfDeath: c.placeOfDeath || v.parsed?.placeOfDeath || '',
              deathType: c.deathType || v.parsed?.deathType || '',
            },
          };
        } else {
          entry = {
            id: key, name: v.name || '?', oocName: v.oocName || '',
            faction: v.faction || '', assignedTo: v.assignedTo,
            topicUrl: v.topicUrl || '', caseUrl: v.caseUrl || '',
            detectedAt: v.detectedAt || '', parsed: v.parsed || null,
            auditState: v.auditState || '',
            audit: v.audit || null,
            approvedAt: v.approvedAt || null,
            completedAt: v.completedAt || null,
            deployStatus: v.deployStatus || null,
          };
        }
        let bestMatch = null;
        try {
          // Full history: windowed/archive working sets must not gate matching.
          const result = await ensureFullMorgueRecords();
          const records = result?.records || (Array.isArray(result) ? result : Object.values(result || {}));
          // Same real-name-aware scoring as the Assigned Autopsies modal: the
          // OOC name is recovered from parsed.decedentName when the title
          // omitted it (t=10364 / Case 538), "Unknown" is never a match term,
          // and AM/PM times are compared in 24h.
          ({ bestMatch } = pickMorgueMatch(entry, records));
        } catch (morgueErr) {
          console.warn('[autoLoad] Morgue match failed:', morgueErr?.message || morgueErr);
        }
        fillAutopsyForm(bestMatch, entry);
      } catch (err) {
        console.error('[autoLoad] Failed to load case:', err);
        showNotification('Failed to load case.', 'error');
      }
    })();
  }, [autoLoad, formsData, ensureFullMorgueRecords, fillAutopsyForm, showNotification]);

  const [showCaseInfo, setShowCaseInfo] = useState(false);
  const [showConsentPrefs, setShowConsentPrefs] = useState(false);
  const [showMapModal, setShowMapModal] = useState(false);
  const [mapTargetField, setMapTargetField] = useState(null);
  const [isUploadingMapImage, setIsUploadingMapImage] = useState({});
  const [isUploading] = useState(false);
  const modalCloseTimer = useRef(null);

  // ── Deploy Countdown ──
  const [deployCountdown, setDeployCountdown] = useState(null); // { endTime: number, label: string }
  useEffect(() => {
    if (!deployCountdown) return;
    const interval = setInterval(() => {
      const remaining = deployCountdown.endTime - Date.now();
      if (remaining <= 0) { setDeployCountdown(null); clearInterval(interval); return; }
      setDeployCountdown(prev => prev ? { ...prev } : null);
    }, 1000);
    return () => clearInterval(interval);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deployCountdown intentionally omitted: the 1s interval ticks via shallow-copy setState, adding the object resets the timer on every tick; endTime is the only real input.
  }, [deployCountdown?.endTime]);

  // Leaving the autopsy form drops the loaded case (FAB falls back to View
  // Assignments). Loading a case sets selectedForm to autopsy, so no clear.
  useEffect(() => {
    if ((selectedForm?.firebaseKey || '') !== 'autopsy' && caseInfo) {
      setCaseInfo(null);
      setShowCaseInfo(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedForm?.firebaseKey]);

  // ── Pending Autopsies (bell dropdown) ──
  const [pendingAutopsies, setPendingAutopsies] = useState([]);
  const [showAutopsyBell, setShowAutopsyBell] = useState(false);
  const bellRef = useRef(null);
  const charSwitchRef = useRef(null);
  const charSwitchLogged = useRef(false);
  useEffect(() => {
    const isLocalHost = window.location.hostname === 'localhost';
    // Dev auth bypass has no Firebase user; RTDB listeners would fail permission
    // checks — keep the sidebar bell empty instead of erroring.
    if (isDevAuthBypassEnabled()) {
      setPendingAutopsies([]);
      return undefined;
    }
    // Three indexed feeds, merged by key: open work + submitted cases waiting on
    // a supervisor + cases returned to the ME. A case with completedAt set but
    // auditState changes_requested must still notify, which the old
    // completedAt-only query could not do.
    const streams = { open: new Map(), pending: new Map(), changes: new Map() };

    const build = (data, status) => {
      const map = new Map();
      if (!data) return map;
      Object.entries(data).forEach(([key, v]) => {
        if (!v || !v.assignedTo || !v.wasMatch) return;
        if (['skipped', 'cancelled', 'denied', 'dry_run'].includes(v.caseState)) return;
        const auditState = String(v.auditState || v.audit?.state || '').toLowerCase();
        if (status === 'open' && (v.completedAt || auditState)) return;
        if (status === 'pending' && auditState !== 'pending') return;
        if (status === 'changes' && auditState !== 'changes_requested') return;
        const detected = v.detectedAt ? new Date(v.detectedAt).getTime() : Date.now();
        map.set(key, {
          key,
          name: v.name || 'Unknown',
          oocName: v.oocName || '',
          assignedTo: v.assignedTo || 'Unassigned',
          hours: ((Date.now() - detected) / 3600000).toFixed(1),
          detectedAt: v.detectedAt,
          caseNum: v.caseNum || '',
          auditState,
          audit: v.audit || null,
        });
      });
      return map;
    };

    const publish = () => {
      const merged = new Map([...streams.open, ...streams.pending, ...streams.changes]);
      const list = [...merged.values()].sort((a, b) => {
        const rank = (x) => (x.auditState === 'changes_requested' ? 0 : (x.auditState === 'pending' ? 1 : 2));
        const r = rank(a) - rank(b);
        if (r !== 0) return r;
        return String(b.detectedAt || '').localeCompare(String(a.detectedAt || ''));
      });
      if (isLocalHost && list.length === 0) {
        list.push({
          key: 'dev-demo',
          name: 'Marcus Johnson',
          oocName: 'DevTest_Player',
          assignedTo: 'Dr. Alyson Frost',
          hours: '2.5',
          detectedAt: new Date(Date.now() - 9000000).toISOString(),
          caseNum: '',
          auditState: '',
          audit: null,
        });
      }
      setPendingAutopsies(list);
    };

    const subscribe = (status, q) => onValue(q, (snap) => {
      streams[status] = build(snap.val(), status);
      publish();
    });
    const unsubs = [
      subscribe('open', query(ref(database, 'autopsy-requested'), orderByChild('completedAt'), equalTo(null))),
      subscribe('pending', query(ref(database, 'autopsy-requested'), orderByChild('auditState'), equalTo('pending'))),
      subscribe('changes', query(ref(database, 'autopsy-requested'), orderByChild('auditState'), equalTo('changes_requested'))),
    ];
    return () => unsubs.forEach(unsub => unsub());
  }, []);

  // One toast per changes decision, for the ME it belongs to. Keyed by the
  // decision timestamp so a reload does not repeat it and a new round does.
  useEffect(() => {
    if (!isAuthenticated) return;
    const me = String(characterName || '').trim().toLowerCase();
    const changes = pendingAutopsies.filter((a) => a.auditState === 'changes_requested' && a.audit?.decidedAt);
    for (const a of changes.slice(0, 3)) {
      const assigned = String(a.assignedTo || '').toLowerCase();
      if (me && assigned && !assigned.includes(me) && !me.includes(assigned)) continue;
      const seenKey = `phmc-audit-toast:${a.key}:${a.audit.decidedAt}`;
      try {
        if (localStorage.getItem(seenKey)) continue;
        localStorage.setItem(seenKey, '1');
      } catch { /* private mode */ }
      const reason = String(a.audit.decisionNote || a.audit.reason || '').trim();
      const label = [a.caseNum ? `Case ${a.caseNum}` : '', `${a.name}${a.oocName ? ` ((${a.oocName}))` : ''}`].filter(Boolean).join(' - ');
      showNotification(`Changes requested on ${label}${reason ? ` - ${reason}` : ''}`, 'warning', 15000);
    }
  }, [pendingAutopsies, characterName, isAuthenticated, showNotification]);

  // Close bell dropdown on outside click
  useEffect(() => {
    if (!showAutopsyBell) return;
    const handler = (e) => { if (bellRef.current && !bellRef.current.contains(e.target)) setShowAutopsyBell(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showAutopsyBell]);

  // Close char switch dropdown on outside click
  useEffect(() => {
    if (!showCharSwitch) return;
    const handler = (e) => { if (charSwitchRef.current && !charSwitchRef.current.contains(e.target)) setShowCharSwitch(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showCharSwitch]);

  // ── Saved Reports ──
  const { savedReports, savedReportsTotal, isLoadingReports, loadUserSavedReports, loadMoreSavedReports, loadReportForUser } = useReportLoader();
  const { deleteReportForUser } = useReportActions();

  // ── Fix Deployed Report (Edit & Repost) ──
  const [editingDeployedReport, setEditingDeployedReport] = useState(null); // { key, label }
  const [showFixDeployedReport, setShowFixDeployedReport] = useState(false);

  // Wrapper to properly populate form fields when loading a saved report
  const handleLoadReport = useCallback((report, userId) => {
    return loadReportForUser(
      report, userId, false,
      setFormValues,
      selectedForm,
      setSelectedForm,
      () => formsData
    );
  }, [loadReportForUser, setFormValues, selectedForm, setSelectedForm, formsData]);

  // ── DEBUG - Fix Broken Deploys ──
  // Loads ANY employee's report (including autopsy) into its form and exposes
  // DEPLOY DEBUG REPORT, which queues an in-place edit of the existing forum
  // BBCode instead of posting a duplicate report.
  const [showDebugFixDeployed, setShowDebugFixDeployed] = useState(false);
  const [debugDeployedReport, setDebugDeployedReport] = useState(null); // { key, label, author, formId, deployUrl }
  const [debugDeploying, setDebugDeploying] = useState(false);

  const handleDebugLoadReport = useCallback(async (report, author) => {
    const res = await handleLoadReport(report, author);
    if (res && res.success === false) return false;
    setEditingDeployedReport(null);
    setDebugDeployedReport({
      key: report.key,
      label: report.originalKey || report.key,
      author,
      formId: report.formId || report.data?.formId || '',
      deployUrl: report.deployUrl || '',
      reportKey: report.key,
    });
    return true;
  }, [handleLoadReport]);

  const handleDebugDeploy = async () => {
    if (!debugDeployedReport) return;
    if (!selectedForm) {
      showNotification('No form selected.', 'error');
      return;
    }
    const genResult = generateBBCode();
    if (!genResult?.bbcode) {
      showNotification('Failed to generate BBCode. Check form fields.', 'error');
      return;
    }
    const bbcode = Array.isArray(genResult.bbcode) ? genResult.bbcode.join('\n\n[PART_BREAK]\n\n') : genResult.bbcode;
    const title = genResult.finalTitle;
    if (!window.confirm(`Edit the existing forum BBCode in place?\n\n${debugDeployedReport.author} — ${debugDeployedReport.label || debugDeployedReport.key}`)) return;
    setDebugDeploying(true);
    try {
      const result = await saveReport(selectedForm, formValues, title, bbcode, {
        debugDeployReport: {
          key: debugDeployedReport.key,
          label: debugDeployedReport.label,
          author: debugDeployedReport.author,
          formId: debugDeployedReport.formId,
          deployUrl: debugDeployedReport.deployUrl || '',
        },
      });
      if (result.success) {
        showNotification('DEBUG report queued — the bot will edit the existing forum BBCode in place.', 'check-circle', 10000);
        setDebugDeployedReport(null);
      } else {
        showNotification('DEBUG deploy failed: ' + (result.error || 'unknown error'), 'error');
      }
    } catch (err) {
      showNotification('DEBUG deploy failed: ' + (err?.message || err), 'error');
    } finally {
      setDebugDeploying(false);
    }
  };

  // ── Report Attachment (attach reports to coroner email, etc.) ──
  const {
    toggleSavedReports,
    showSavedReports,
    setShowSavedReports,
    handleReportSelectedForAttachment,
    preselectedEmployeeType,
    reportSelectionFilter,
    pendingReportAttachmentCallback,
    isAttachMode,
  } = useReportAttachment(
    loadReportForUser,
    formValues, setFormValues, selectedForm, showNotification, removeNotification, modalCloseTimer,
    validateMembership
  );

  const handleNavToggleSavedReports = useCallback(() => {
    let type = 'PHMC';
    if (selectedForm) {
      if (selectedForm.accessType === 'Coroner' || (selectedForm.primaryFor && selectedForm.primaryFor.includes('coroner'))) {
        type = 'Coroner';
      }
    }
    toggleSavedReports(null, type, null);
  }, [toggleSavedReports, selectedForm]);

  // Duplicate-check "View existing": open the author's saved-reports modal so
  // the possible duplicate can be inspected WITHOUT clobbering the in-progress
  // form (loading it into the form would wipe unsaved input — never do that here).
  useEffect(() => {
    const openSaved = async (e) => {
      const author = e?.detail?.author;
      if (!author) return;
      try {
        await loadUserSavedReports(author);
      } catch { /* list failure still shows the modal (possibly stale) */ }
      setShowSavedReports(true);
    };
    window.addEventListener('phmc-open-saved-report', openSaved);
    return () => window.removeEventListener('phmc-open-saved-report', openSaved);
  }, [loadUserSavedReports, setShowSavedReports]);

  const savedReportEmployeeOptions = useMemo(() => {
    if (!factionsData || !factionsData['364'] || !factionsData['364'].members) return [];
    const options = Object.entries(factionsData['364'].members).map(([id, m]) => ({
      value: m.characterName || m.name || id,
      label: m.characterName || m.name || id,
    }));
    return [{ label: 'PHMC Staff', options }];
  }, [factionsData]);

  const handleMapSelect = useCallback((locationData) => {
    if (mapTargetField && locationData) {
      console.log('[Prototype] Map selected:', locationData);
      const { name: formattedName, rawName, isFromMap } = locationData;
      if (isFromMap) {
        handleChange(`${mapTargetField}_isFromMap`, true);
        handleChange(`${mapTargetField}_display`, rawName || formattedName);
      }
      handleChange(mapTargetField, formattedName || rawName || '');
    }
    setShowMapModal(false);
    setMapTargetField(null);
  }, [mapTargetField, handleChange]);

  const navigateTo = (path) => {
    window.location.hash = `#${path}`;
  };

  // ── Collapsible sidebar categories ──
  const [collapsedCats, setCollapsedCats] = useState(new Set());
  const toggleCat = (name) => {
    setCollapsedCats(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  };

  const activeForm = useMemo(() => {
    if (!selectedForm || !MULTI_RECIPIENT_FORM_KEYS.includes(selectedForm.firebaseKey)) return selectedForm;
    if ((selectedForm.fields || []).some(f => f.name === 'additionalRecipients')) return selectedForm;
    const extraField = {
      id: 'field-additional-recipients',
      name: 'additionalRecipients',
      label: 'Additional Officers',
      type: 'multi_officer',
      layout: 'full',
    };
    const fields = [...(selectedForm.fields || [])];
    // Slot the editor directly after the primary officer block — not at the
    // bottom of the form. Matches the requesting_officer compound field, a
    // bare requestingOfficer input, the ReportRequested checkbox (whose
    // associated input carries the officer name), or the department select.
    const anchorIdx = fields.findIndex(f =>
      f.type === 'requesting_officer' || f.type === 'officer_info'
      || f.name === 'requestingOfficer'
      || f.associatedInputField?.name === 'requestingOfficer'
      || f.name === 'department' || f.name === 'requestingOfficerDepartment'
    );
    if (anchorIdx >= 0) fields.splice(anchorIdx + 1, 0, extraField);
    else fields.push(extraField);
    return { ...selectedForm, fields };
  }, [selectedForm]);

  // Template placeholders still empty — shared by the rail warning and the
  // desktop Preview & BBCode dialog.
  const missingTemplateFields = useMemo(() => {
    const tpl = String(activeForm?.template || '');
    const missing = (activeForm?.fields || [])
      .filter(f => tpl.includes(`{{${f.name}}}`))
      .filter(f => {
        const v = formValues[f.name];
        return v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
      })
      .map(f => f.label || f.name);
    if (tpl.includes('{{phmcSignature}}') && !String(formValues.phmcSignature || '').trim()) missing.push('Employee Signature');
    return missing;
  }, [activeForm, formValues]);
  const displayName = characterName || user?.username || 'Guest';
  // Rebuilt profile header (login-v2 cutover): affiliation-aware. Membership
  // pill + rank subline derive from PHMC faction data first, then the picked
  // character's stored affiliation (LSPD/LSSD/…), else Limited.
  const profileAffiliation = !isPhmcMember ? user?.affiliation : null;
  const profileRank = cleanRankText(factionData?.rank) || profileAffiliation?.rank || null;
  const profileDept = profileAffiliation?.dept ? String(profileAffiliation.dept).toUpperCase() : null;
  const profileSubline = profileRank
    ? (profileDept ? `${profileRank} · ${profileDept}` : profileRank)
    : (isAuthenticated ? (isPhmcMember ? 'PHMC Staff' : 'Non Employee') : 'Not signed in');
  const profileInitials = String(characterName || user?.username || '?').trim().split(/\s+/)
    .map((w) => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || '?';

  // Shared profile content: desktop top-bar popover + compact sheet Profile tab.
  const profilePanelContent = (
    <div className="panel-section active">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                    <div style={{
                      width: 44, height: 44, borderRadius: '50%', flexShrink: 0,
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 15, fontWeight: 800,
                      background: isAuthenticated && isPhmcMember ? 'var(--teal-dim)' : 'var(--bg-surface)',
                      color: isAuthenticated && isPhmcMember ? 'var(--teal)' : 'var(--text-faint)',
                      border: isAuthenticated && isPhmcMember ? '1px solid var(--teal)' : '1px solid var(--border-accent)',
                    }}>
                      {profileInitials}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{displayName}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{profileSubline}</div>
                    </div>
                    {isAuthenticated && (isPhmcMember
                      ? <span className="status-badge reviewed" style={{ flexShrink: 0 }}>Faction</span>
                      : profileDept
                        ? <span className="status-badge reviewed" style={{ flexShrink: 0 }}>{profileDept}</span>
                        : <span className="status-badge" style={{ flexShrink: 0 }}>Limited</span>)}
                  </div>
                  {isAuthenticated && (
                    <>
                      {identityRefreshStatus === 'refreshing' && (
                        <div className="patient-note" style={{ background: 'var(--teal-dim)', color: 'var(--teal)', border: '1px solid var(--teal)', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div style={{
                            width: 14, height: 14, borderRadius: '50%', flexShrink: 0,
                            border: '2px solid var(--teal-dim)', borderTopColor: 'var(--teal)',
                            animation: 'spin 0.8s linear infinite',
                          }} />
                          <span>
                            Welcome back {cleanRankText(factionData?.rank) ? `${cleanRankText(factionData?.rank)} ` : ''}{characterName || realUser?.username || 'Member'}, verifying your credentials&hellip;
                          </span>
                        </div>
                      )}
                      {!isPhmcMember && !factionData?.rank && (
                        <div className="patient-note" style={{ background: 'var(--amber-dim)', color: 'var(--amber)', border: '1px solid rgba(232,163,61,0.25)', marginBottom: 14 }}>
                          <span>ℹ️</span>
                          <span><strong>Non Employee</strong> — You have limited access. Morgue Records and public forms are available.</span>
                        </div>
                      )}
                      {credentialsLoading && (
                        <div className="field">
                          <label>Status</label>
                          <div style={{
                            display: 'flex', alignItems: 'center', gap: 8,
                            padding: '10px 12px', background: 'var(--bg-surface)', borderRadius: 8,
                            border: '1px solid var(--teal-dim)', fontSize: 13, color: 'var(--teal)',
                          }}>
                            <div style={{
                              width: 14, height: 14, borderRadius: '50%',
                              border: '2px solid var(--teal-dim)', borderTopColor: 'var(--teal)',
                              animation: 'spin 0.8s linear infinite',
                            }} />
                            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
                            Fetching credentials...
                          </div>
                        </div>
                      )}
                      {/* Switch / Sign Out row */}
                {debugDeployedReport && (
                  <div style={{
                    marginBottom: 8, padding: '7px 9px', borderRadius: 6, fontSize: 11.5,
                    background: 'var(--amber-dim)', border: '1px solid var(--amber)', color: 'var(--amber)',
                    display: 'flex', gap: 6, alignItems: 'center',
                  }}>
                    <i className="fas fa-bug" />
                    <span>
                      DEBUG report loaded: {debugDeployedReport.author} — {debugDeployedReport.label}
                    </span>
                    <button onClick={() => setDebugDeployedReport(null)} style={{ marginLeft: 'auto', background: 'transparent', border: 'none', color: 'var(--amber)', cursor: 'pointer', fontSize: 12 }} title="Cancel debug report">
                      ✕
                    </button>
                  </div>
                )}
                {editingDeployedReport && (
                  <div style={{
                    marginBottom: 8, padding: '7px 9px', borderRadius: 6, fontSize: 11.5,
                    background: 'var(--teal-dim)', border: '1px solid var(--teal)', color: 'var(--teal)',
                    display: 'flex', gap: 6, alignItems: 'center',
                  }}>
                    <i className="fas fa-pen" />
                    <span>
                      Editing deployed report{editingDeployedReport.label ? `: ${editingDeployedReport.label}` : ''} —
                      Save will queue an in-place forum edit (no duplicate).
                    </span>
                    <button onClick={() => setEditingDeployedReport(null)} style={{ marginLeft: 'auto', background: 'transparent', border: 'none', color: 'var(--teal)', cursor: 'pointer', fontSize: 12 }} title="Cancel edit">
                      ✕
                    </button>
                  </div>
                )}
                <div ref={charSwitchRef}>
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                        {canSwapCharacters && (
                          <div style={{ flex: 1 }}>
                            <button className="btn btn-ghost" style={{ width: '100%', justifyContent: 'center', fontSize: 12 }}
                              onClick={() => {
                                if (!charSwitchLogged.current) {
                                  charSwitchLogged.current = true;
                                  console.log('[CharSwitch] swappableCharacters:', JSON.parse(JSON.stringify(swappableCharacters)));
                                  console.log('[CharSwitch] factionData:', JSON.parse(JSON.stringify(factionData)));
                                  console.log('[CharSwitch] isPhmcMember:', isPhmcMember, 'characterName:', characterName);
                                }
                                setShowCharSwitch(prev => !prev);
                              }}>
                              <i className="fas fa-exchange-alt me-1" /> Switch
                            </button>
                          </div>
                        )}
                        <button className="btn btn-ghost" style={{ flex: canSwapCharacters ? 1 : undefined, width: canSwapCharacters ? undefined : '100%', justifyContent: 'center', fontSize: 12 }}
                          onClick={() => { logout().finally(() => window.location.reload()); }}>
                          <i className="fas fa-sign-out-alt me-1" /> Sign Out
                        </button>
                      </div>
                      {canSwapCharacters && showCharSwitch && (
                        <div style={{
                          marginTop: 8, background: 'var(--bg-elevated)', border: '1px solid var(--border-accent)',
                          borderRadius: 10, boxShadow: '0 12px 40px rgba(0,0,0,0.5)', overflow: 'hidden',
                        }}>
                          <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 0.5 }}>
                            Switch Character
                          </div>
                          {swappableCharacters.map(c => {
                            const isActive = String(c.id) === String(factionData?.characterId || factionData?.id);
                            const aff = (!c.isFactionMember && user?.affiliation && String(user.affiliation.characterId) === String(c.id)) ? user.affiliation : null;
                            const rowRank = c.rank || aff?.rank || null;
                            const rowDept = aff?.dept ? String(aff.dept).toUpperCase() : null;
                            const rowSub = rowRank ? `${c.id} · ${rowRank}` : `Character #${c.id}`;
                            const initials = String(c.characterName || '?').trim().split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || '?';
                            return (
                              <div key={c.id}
                                onClick={() => { swapCharacter(c); setShowCharSwitch(false); }}
                                style={{
                                  padding: '10px 12px', cursor: 'pointer',
                                  display: 'flex', alignItems: 'center', gap: 10,
                                  background: isActive ? 'var(--teal-dim)' : 'transparent',
                                  borderBottom: '1px solid var(--border)',
                                  transition: 'background 0.15s',
                                }}
                                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-surface)'}
                                onMouseLeave={e => e.currentTarget.style.background = isActive ? 'var(--teal-dim)' : 'transparent'}
                              >
                                <div style={{
                                  width: 28, height: 28, borderRadius: '50%',
                                  background: c.isFactionMember ? 'var(--teal-dim)' : 'var(--bg-surface)',
                                  color: c.isFactionMember ? 'var(--teal)' : 'var(--text-muted)',
                                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                                  fontSize: 12, fontWeight: 600, flexShrink: 0,
                                }}>
                                  {initials}
                                </div>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {c.characterName}
                                    {isActive && <span style={{ color: 'var(--teal)', marginLeft: 6 }}>✓</span>}
                                  </div>
                                  <div style={{ fontSize: 10.5, color: c.isFactionMember ? 'var(--teal)' : 'var(--text-faint)', marginTop: 2 }}>
                                    {rowSub}
                                  </div>
                                </div>
                                {c.isFactionMember
                                  ? <span style={{ fontSize: 11, fontWeight: 700, color: '#7ee2ae', border: '1px solid var(--teal)', borderRadius: 999, padding: '2px 10px', flexShrink: 0 }}>Faction</span>
                                  : rowDept
                                    ? <span style={{ fontSize: 11, fontWeight: 700, color: '#9ec5ff', border: '1px solid #2f81f7', borderRadius: 999, padding: '2px 10px', flexShrink: 0 }}>{rowDept}</span>
                                    : <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', border: '1px solid var(--border)', borderRadius: 999, padding: '2px 10px', flexShrink: 0 }}>Limited</span>}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      </div>
                      <button className="btn btn-ghost" style={{ width: '100%', justifyContent: 'center', fontSize: 12, marginTop: 8 }}
                        onClick={() => setShowConsentPrefs(true)} title="Auto-Deploy Preferences">
                        <i className="fas fa-toggle-on me-1" /> Deploy Consent
                      </button>
                    </>
                  )}
                  {isLocalhostDev && (
                    <div style={{ padding: '12px 0' }}>
                      <button className="btn btn-ghost" style={{ width: '100%', justifyContent: 'center', fontSize: 11, borderColor: 'var(--amber)', color: 'var(--amber)' }}
                        onClick={() => {
                          setDeployCountdown({ endTime: Date.now() + 150000, label: 'Test Report' });
                          // Multi-step progress notification — updates lines as each step completes
                          showNotification(
                            '[PK] John Doe ((DevTest)) 27/JUL/2026\n' +
                            '├ Queued for auto-deploy',
                            'cloud-upload-alt', 0, { key: 'deploy-progress' }
                          );
                          setTimeout(() => showNotification(
                            '[PK] John Doe ((DevTest)) 27/JUL/2026\n' +
                            '├ Queued for auto-deploy  ✅\n' +
                            '└ Deploying to Case Management...',
                            'spinner fa-spin', 0, { key: 'deploy-progress' }
                          ), 500);
                          setTimeout(() => showNotification(
                            '[PK] John Doe ((DevTest)) 27/JUL/2026\n' +
                            '├ Queued for auto-deploy  ✅\n' +
                            '├ Reply posted to #9837  ✅\n' +
                            '└ LSPD Crosspost...',
                            'spinner fa-spin', 0, { key: 'deploy-progress' }
                          ), 3000);
                          setTimeout(() => showNotification(
                            '[PK] John Doe ((DevTest)) 27/JUL/2026\n' +
                            '├ Queued for auto-deploy  ✅\n' +
                            '├ Reply posted to #9837  ✅\n' +
                            '└ LSPD Crosspost — Created topic #127703  ✅',
                            'check-circle', 6000, { key: 'deploy-progress' }
                          ), 5500);
                        }}>
                        <i className="fas fa-vial me-1" /> Test Notification Flow
                      </button>
                    </div>
                  )}
                  {authChecking && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '30px 0' }}>
                      <div style={{ width: 32, height: 32, borderRadius: '50%', border: '3px solid var(--border)', borderTopColor: 'var(--teal)', animation: 'spin 0.8s linear infinite' }} />
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{authLoading ? 'Signing in...' : 'Checking authentication...'}</div>
                    </div>
                  )}
                  {!isAuthenticated && !authChecking && (
                    <>
                      {(authLoading || authStalled) ? (
                        <div className="patient-note" style={{ background: 'var(--amber-dim)', color: 'var(--amber)', border: '1px solid rgba(232,163,61,0.25)' }}>
                          <span>⏳</span>
                          <span>Restoring your session — sign-in is disabled until it finishes.</span>
                        </div>
                      ) : (
                        <div className="patient-note" style={{ background: 'var(--amber-dim)', color: 'var(--amber)', border: '1px solid rgba(232,163,61,0.25)' }}>
                          <span>⚠️</span>
                          <span>Not signed in — some forms may be hidden.</span>
                        </div>
                      )}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
                        <button className="btn btn-primary" style={{ justifyContent: 'center', width: '100%' }}
                          disabled={authLoading || authStalled}
                          onClick={() => setShowLoginDialog(true)}>
                          <i className="fas fa-sign-in-alt me-1" /> Login
                        </button>
                      </div>
                    </>
                  )}
    </div>
  );
  // Shared Misc content: desktop quiet rail + compact sheet Misc tab.
  const miscPanelContent = (
    <>
                  <div className="misc-group-label">Reports &amp; fixes</div>
                  <div className="misc-item reports"
                    onClick={() => { closeMobilePanel(); handleNavToggleSavedReports(); }}>
                    <div className="misc-icon"><i className="fas fa-save" /></div>
                    <div><div className="misc-title">Saved Reports</div><div className="misc-sub">Load, attach, or delete drafts</div></div>
                    <div className="arrow">›</div>
                  </div>
                  <div className="misc-item fix-deployed"
                    onClick={() => { closeMobilePanel(); setShowFixDeployedReport(true); }}>
                    <div className="misc-icon"><i className="fas fa-pen" /></div>
                    <div><div className="misc-title">Fix Deployed Report</div><div className="misc-sub">Edit a posted report in place</div></div>
                    <div className="arrow">›</div>
                  </div>
                  <div className="misc-item debug-fix-deployed"
                    onClick={() => { closeMobilePanel(); setShowDebugFixDeployed(true); }}>
                    <div className="misc-icon" style={{ background: 'var(--amber-dim)', color: 'var(--amber)' }}><i className="fas fa-bug" /></div>
                    <div><div className="misc-title">DEBUG - Fix Broken Deploys</div><div className="misc-sub">Load any report and edit BBCode in place</div></div>
                    <div className="arrow">›</div>
                  </div>
                  {selectedForm?.firebaseKey === 'autopsy' && (
                    <>
                      <div className="misc-group-label">Tools</div>
                      <div className="misc-item autopsy"
                        onClick={() => { closeMobilePanel(); setShowAssignedAutopsies(true); }}>
                        <div className="misc-icon"><i className="fas fa-microscope" /></div>
                        <div><div className="misc-title">Assigned Autopsies</div><div className="misc-sub">Open your case queue</div></div>
                        <div className="arrow">›</div>
                      </div>
                    </>
                  )}
                  <div className="misc-group-label">Guides</div>
                  <div className="misc-item guide"
                    onClick={() => { closeMobilePanel(); setShowCoronersGuide(true); }}>
                    <div className="misc-icon"><i className="fas fa-book-open" /></div>
                    <div><div className="misc-title">Coroners Reports Guide</div><div className="misc-sub">Scene handling &amp; paperwork basics</div></div>
                    <div className="arrow">›</div>
                  </div>
                  {isPhmcMember && (
                    <>
                      <div className="misc-group-label">Administration</div>
                      <div className="misc-item admin"
                        onClick={() => { closeMobilePanel(); navigateTo('/admin'); }}>
                        <div className="misc-icon"><i className="fas fa-shield-alt" /></div>
                        <div><div className="misc-title">Admin Panel</div><div className="misc-sub">User management, form config</div></div>
                        <div className="arrow">›</div>
                      </div>
                    </>
                  )}

    </>
  );

  return (
    <div className={`app${sidebarCollapsed ? ' sidebar-collapsed' : ''}${mobileNavOpen ? ' mobile-nav-open' : ''}${mobilePanelOpen ? ' mobile-panel-open' : ''}${selectedForm ? ' has-mobile-dock' : ''}${debugDeployedReport ? ' has-debug-report' : ''}`}>

      {/* ═══ MOBILE NAV BACKDROP ═══ */}
      {(mobileNavOpen || mobilePanelOpen) && (
        <div className="mobile-backdrop" role="presentation" onClick={closeMobileOverlays} />
      )}

      {/* ═══ LEFT SIDEBAR ═══ */}
      <div className="sidebar" aria-label="Forms navigation">
        <div className="sidebar-head">
          <div className="brand-row">
          <div className="brand">
            <div className="brand-mark">
<img src={phmcLogo} alt="PHMC" style={{ width: 22, height: 22, objectFit: 'contain' }} />            </div>
            <div className="brand-text">
              <div className="t1">PHMC Tools</div>
              <div className="t2">{isAuthenticated ? characterName || 'Authenticated' : 'Not signed in'}</div>
            </div>
          </div>
          <button
            className="icon-btn sidebar-collapse-btn"
            onClick={toggleSidebar}
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
          >
            <i className="fas fa-chevron-left" />
          </button>
          <button
            type="button"
            className="icon-btn mobile-drawer-close"
            onClick={() => setMobileNavOpen(false)}
            title="Close menu"
            aria-label="Close forms menu"
          >
            <i className="fas fa-times" />
          </button>
          </div>
          <div className="search-box">
            <input ref={searchRef} type="text" placeholder="Search forms…" value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)} />
          </div>
        </div>
        <div className="form-tree">
          {!basicMode && (
            <>
              <div className={`cat${!collapsedCats.has('LEO Access') ? ' open' : ''}`}>
                <div className="cat-head" onClick={() => toggleCat('LEO Access')}><span>LEO Access</span><span className="chev">▶</span></div>
                <div className="cat-items">
                  <div onClick={() => { setActiveView('morgue'); setSelectedForm(null); setFormValues({}); setMobileNavOpen(false); }}
                    className={`form-item${activeView === 'morgue' ? ' active' : ''}`}>
                    <span className="dot" />Morgue Records
                  </div>
                  <div onClick={() => { setActiveView('leo'); setSelectedForm(null); setFormValues({}); setMobileNavOpen(false); }}
                    className={`form-item${activeView === 'leo' ? ' active' : ''}`}>
                    <span className="dot" />LEO Reports
                  </div>
                  {canViewCasings && (
                    <div onClick={() => { setActiveView('casings'); setSelectedForm(null); setFormValues({}); setMobileNavOpen(false); }}
                      className={`form-item${activeView === 'casings' ? ' active' : ''}`}
                      title="PHMC staff only">
                      <span className="dot" />Forensic Medicine Lab - Casings
                    </div>
                  )}
                </div>
              </div>

              {isPhmcMember && (
              <div className={`cat${!collapsedCats.has('Administration') ? ' open' : ''}`}>
                <div className="cat-head" onClick={() => toggleCat('Administration')}><span>Administration</span><span className="chev">▶</span></div>
                <div className="cat-items">
                  <div onClick={() => { setMobileNavOpen(false); navigateTo('/admin'); }} className="form-item">
                    Admin Panel
                  </div>
                </div>
              </div>
              )}
            </>
          )}
          {Object.entries(groupedForms).map(([cat, forms]) => (
            <div key={cat} className={`cat${!collapsedCats.has(cat) ? ' open' : ''}`}>
              <div className="cat-head" onClick={() => toggleCat(cat)}><span>{cat}</span><span className="chev">▶</span></div>
              <div className="cat-items">
                {forms.map(form => (
                  <div key={form.firebaseKey}
                    onClick={() => { setSelectedForm(form); setFormValues(prev => {
                      // Preserve live OAuth credentials across form switches so
                      // the restore effect can merge them back (Fix E).
                      const keep = {};
                      CREDENTIAL_KEYS.forEach(k => { if (prev[k]) keep[k] = prev[k]; });
                      return keep;
                    }); clearBBCode(); setActiveView('forms'); setMobileNavOpen(false); }}
                    className={`form-item${selectedForm?.firebaseKey === form.firebaseKey ? ' active' : ''}`}>
                    <span className="dot" />{form.name}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ═══ MAIN WRAPPER ═══ */}
      <div className="main-wrap">

        {/* ═══ TOP BAR ═══ */}
        <div className="topbar">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            onClick={openMobileNav}
            title="Forms menu"
            aria-label="Open forms menu"
            aria-expanded={mobileNavOpen}
          >
            <i className="fas fa-bars" />
          </button>
          <button
            className="icon-btn sidebar-toggle"
            onClick={toggleSidebar}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
          >
            <i className={`fas ${sidebarCollapsed ? 'fa-chevron-right' : 'fa-chevron-left'}`} />
          </button>
          <div className="topbar-title">
            <h1>{activeView === 'casings' ? 'Forensic Medicine Lab - Casings' : activeView === 'morgue' ? 'Morgue Records' : activeView === 'leo' ? 'LEO Reports' : activeForm?.name || 'No Form Selected'}</h1>
            {activeView === 'casings' ? <span className="case-tag">PHMC Staff</span> : activeView === 'morgue' ? <span className="case-tag">Database</span> : activeView === 'leo' ? <span className="case-tag">Law Enforcement</span> : activeForm && <span className="case-tag">{activeForm.accessType || 'General'}</span>}
          </div>
          <div className="topbar-center">
            <ServiceStatusTicker />
          </div>
          <div className="topbar-actions">
            <span className="led" title={isAuthenticated ? 'Connected' : 'Offline'} style={{
              width: 9, height: 9, borderRadius: '50%', flexShrink: 0,
              background: isAuthenticated ? 'var(--teal)' : 'var(--amber)',
              boxShadow: isAuthenticated ? '0 0 6px var(--teal)' : '0 0 6px var(--amber)',
            }} />

            <TimeDisplay compact className="desktop-time" />
            <TimeDisplay short />
            {isMedicalExaminer && (
            <div ref={bellRef} style={{ position: 'relative' }}>
              <button type="button" className="icon-btn" title="Pending Autopsies" aria-label="Pending Autopsies" aria-expanded={showAutopsyBell} onClick={() => { setProfilePopoverOpen(false); setShowAutopsyBell(p => !p); }} style={{ position: 'relative' }}>
                <i className="fas fa-bell" />
                {pendingAutopsies.length > 0 && (
                  <span style={{
                    position: 'absolute', top: -4, right: -4, minWidth: 16, height: 16,
                    borderRadius: 8, background: 'var(--danger)', color: '#fff',
                    fontSize: 9, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    padding: '0 4px', lineHeight: 1,
                  }}>{pendingAutopsies.length}</span>
                )}
              </button>
              {showAutopsyBell && (
                <div className="autopsy-bell-popover" style={{
                  position: 'absolute', top: '100%', right: 0, marginTop: 6, zIndex: 1100,
                  width: 'min(360px, calc(100vw - 24px))', background: 'var(--bg-elevated)', border: '1px solid var(--border-accent)',
                  borderRadius: 10, boxShadow: '0 12px 40px rgba(0,0,0,0.5)', overflow: 'hidden',
                }}>
                  <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border)', fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: 0.5, textTransform: 'uppercase' }}>
                    Pending Autopsies ({pendingAutopsies.length})
                  </div>
                  {pendingAutopsies.length === 0 ? (
                    <div style={{ padding: '20px 14px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-faint)' }}>
                      No outstanding autopsies.
                    </div>
                  ) : (
                    <div style={{ maxHeight: 320, overflow: 'auto' }}>
                      {pendingAutopsies.map(a => (
                        <div key={a.key} onClick={() => { setShowAssignedAutopsies(true); setShowAutopsyBell(false); }}
                          style={{
                            padding: '11px 14px', borderBottom: '1px solid var(--border)', cursor: 'pointer',
                            transition: 'background 0.15s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-surface)'}
                          onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                        >
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                            {a.caseNum ? <span style={{ color: 'var(--text-muted)', fontWeight: 500 }}>Case {a.caseNum} - </span> : null}
                            {a.name}{a.oocName ? <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> (({a.oocName}))</span> : ''}
                          </div>
                          {a.auditState === 'changes_requested' ? (
                            <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--danger)', lineHeight: 1.4 }}>
                              <strong>CHANGES NEEDED</strong>
                              {a.audit?.decisionNote || a.audit?.reason ? ` - ${a.audit.decisionNote || a.audit.reason}` : ''}
                              <div style={{ color: 'var(--text-faint)', fontSize: 10.5, marginTop: 2 }}>{a.assignedTo}</div>
                            </div>
                          ) : a.auditState === 'pending' ? (
                            <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--amber)' }}>
                              <i className="fas fa-hourglass-half" style={{ marginRight: 4 }} />AWAITING SUPERVISOR AUDIT
                              <div style={{ color: 'var(--text-faint)', fontSize: 10.5, marginTop: 2 }}>{a.assignedTo}</div>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                              <span style={{ fontSize: 11, color: 'var(--teal)', fontFamily: 'var(--mono)' }}>
                                <i className="fas fa-user-md" style={{ marginRight: 4, fontSize: 10 }} />{a.assignedTo}
                              </span>
                              <span style={{ fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
                                <i className="fas fa-clock" style={{ marginRight: 3 }} />{a.hours}h
                              </span>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ padding: '10px 14px', borderTop: '1px solid var(--border)', textAlign: 'center' }}>
                    <span style={{ fontSize: 11, color: 'var(--teal)', cursor: 'pointer' }}
                      onClick={() => { setShowAssignedAutopsies(true); setShowAutopsyBell(false); }}>
                      View All Assigned Autopsies →
                    </span>
                  </div>
                </div>
              )}
            </div>
            )}
            <div className="topbar-profile-wrap" ref={profileWrapRef}>
              <button
                type="button"
                className={`mobile-profile-btn${debugDeployedReport ? ' has-debug' : ''}${profilePopoverOpen ? ' is-open' : ''}`}
                onClick={() => {
                  if (isCompactLayout) {
                    setProfilePopoverOpen(false);
                    setShowAutopsyBell(false);
                    openMobilePanel('profile');
                  } else {
                    setShowAutopsyBell(false);
                    setProfilePopoverOpen(prev => !prev);
                  }
                }}
                title="Profile & account"
                aria-label="Profile and account"
                aria-haspopup="dialog"
                aria-expanded={isCompactLayout ? mobilePanelOpen : profilePopoverOpen}
              >
                {profileInitials}
              </button>
              {!isCompactLayout && profilePopoverOpen && (
                <div className="profile-popover" role="dialog" aria-label="Profile and account">
                  {profilePanelContent}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ═══ CONTEXT BANNER (debug / in-place edit, all sizes) ═══ */}
        {selectedForm && (debugDeployedReport || editingDeployedReport) && (
          <div className={`mobile-context-banner${debugDeployedReport ? ' debug' : ' edit'}`} role="status">
            <i className={`fas ${debugDeployedReport ? 'fa-bug' : 'fa-pen'}`} />
            <span className="mobile-context-text">
              {debugDeployedReport ? (
                <><strong>DEBUG report loaded</strong> — {debugDeployedReport.author} · {debugDeployedReport.label}</>
              ) : (
                <><strong>Editing deployed report</strong>{editingDeployedReport.label ? ` — ${editingDeployedReport.label}` : ''} · Save queues an in-place edit.</>
              )}
            </span>
            <button
              type="button"
              className="mobile-context-cancel"
              onClick={() => {
                if (debugDeployedReport) setDebugDeployedReport(null);
                else setEditingDeployedReport(null);
              }}
              aria-label={debugDeployedReport ? 'Cancel debug report' : 'Cancel edit'}
              title="Cancel"
            >
              <i className="fas fa-times" />
            </button>
          </div>
        )}

        {/* ═══ CONTENT ROW ═══ */}
        <div className="content-row">

          {/* ─── MAIN CONTENT ─── */}
          <div className="main-content" key={activeView === 'casings' ? 'casings' : activeView === 'morgue' ? 'morgue' : activeView === 'leo' ? 'leo' : activeForm?.firebaseKey || 'empty'}>
            {activeView === 'casings' ? (
              canViewCasings ? (
                <CasingsDirectory
                  records={morgueRecords || []}
                  isLoading={morgueLoading || isLoadingData}
                  morgueScope={morgueScope}
                  ensureFullMorgueRecords={ensureFullMorgueRecords}
                  isAuthenticated={isAuthenticated}
                  developerAccess={isMaintainer}
                />
              ) : null
            ) : activeView === 'leo' ? (
              <div className="pmc pmc-embed">
                <LeoView
                  leo={leo}
                  isAuthenticated={isAuthenticated}
                  viewerName={displayName}
                  onBackToRecords={() => { setActiveView('morgue'); setSelectedForm(null); setFormValues({}); }}
                  recordsLabel="Morgue Records"
                />
              </div>
            ) : activeView === 'morgue' ? (
              <MorgueBrowser records={morgueRecords || []} isLoading={morgueLoading || isLoadingData} loadRecords={loadMorgueRecords} showNotification={showNotification} morgueScope={morgueScope}
                isAuthenticated={isAuthenticated} characterName={characterName} user={realUser} accessLevel={realAccessLevel} />
            ) : activeForm ? (
              <>
                <div className="doc-header">
                  <div className="doc-eyebrow">{activeForm.category || 'Form'} / {activeForm.name}</div>
                  <h2>{activeForm.name}</h2>
                  {activeForm.formDescription && (
                    <div className="doc-desc">
                      <i className="fas fa-info-circle" style={{ marginTop: 1 }} />
                      <span>{activeForm.formDescription}</span>
                    </div>
                  )}
                  {isStaging && (
                    <div style={{
                      marginTop: 10, padding: '8px 12px', borderRadius: 7,
                      background: 'var(--amber-dim)', border: '1px solid var(--amber)',
                      color: 'var(--amber)', fontSize: 12, display: 'flex', gap: 8, alignItems: 'center',
                    }}>
                      <i className="fas fa-flask" />
                      <span><strong>Staging Mode</strong> — Forms loaded from <code style={{ fontFamily: 'var(--mono)' }}>forms_staging</code></span>
                    </div>
                  )}
                  {activeForm.firebaseKey === 'autopsy' && (
                    <AuditStatusChip record={caseInfo?.entry} showReason style={{ marginTop: 10 }} />
                  )}
                </div>
                <div className="doc-body">
                  {formBackups.length > 0 && selectedForm && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14, padding: '8px 12px', background: 'var(--bg-elevated)', border: '1px solid var(--amber)', borderRadius: 8 }}>
                      <i className="fas fa-history" style={{ color: 'var(--amber)' }} />
                      <span style={{ fontSize: 12, color: 'var(--text)', flex: 1, minWidth: 0 }}>
                        {formBackups.length} cleared draft{formBackups.length !== 1 ? 's' : ''} backed up (auto-delete after 48h) — restore to recover your work (incl. pasted images).
                      </span>
                      <div style={{ position: 'relative' }}>
                        <button className="btn btn-primary" style={{ fontSize: 12, padding: '6px 14px', whiteSpace: 'nowrap' }} onClick={() => setBackupMenuOpen(o => !o)}>
                          <i className="fas fa-undo me-1" />Restore progress
                          <i className={`fas fa-chevron-${backupMenuOpen ? 'up' : 'down'}`} style={{ marginLeft: 6, fontSize: 9 }} />
                        </button>
                        {backupMenuOpen && (
                          <div style={{ position: 'absolute', right: 0, top: 'calc(100% + 4px)', minWidth: 280, maxHeight: formBackups.length > 4 ? 280 : 'none', overflowY: formBackups.length > 4 ? 'auto' : 'visible', background: 'var(--bg-elevated)', border: '1px solid var(--border-accent)', borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,0.5)', zIndex: 60 }}>
                            {formBackups.map((b, i) => (
                              <button key={b.id} onClick={() => restoreBackup(b)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, width: '100%', padding: '8px 12px', background: 'transparent', border: 'none', borderBottom: i < formBackups.length - 1 ? '1px solid var(--border)' : 'none', cursor: 'pointer', textAlign: 'left' }}>
                                <span style={{ fontSize: 12, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 }}>
                                  <i className="fas fa-undo me-1" style={{ color: 'var(--amber)', fontSize: 10 }} />
                                  {summarizeDraft(b.data)}
                                </span>
                                <span style={{ fontSize: 10, color: 'var(--text-faint)', fontFamily: 'var(--mono)' }}>
                                  <i className="fas fa-clock me-1" style={{ fontSize: 9 }} />Cleared {formatClearTime(b.ts)}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <button className="btn btn-ghost" style={{ fontSize: 12, padding: '6px 10px', whiteSpace: 'nowrap' }} onClick={dismissBackups}>
                        Dismiss
                      </button>
                    </div>
                  )}
                  {(() => {
                    const visibleFields = (activeForm.fields || []).filter(f => evaluateFieldVisibility(f, formValues));
                    const groups = groupFieldsIntoSections(visibleFields);
                    const hasSectionHeaders = groups.some(g => g.header);
                    const sectionCountTypes = fillableTypes.includes('image') ? fillableTypes : [...fillableTypes, 'image'];
                    const renderField = (field, idx) => (
                      <div key={field.id || field.name || `f-${idx}`} className={!field.layout || field.layout === 'full' ? 'full' : ''} style={{ display: 'contents' }}>
                        <PrototypeFieldRenderer field={field} value={formValues[field.name]} onChange={val => handleChange(field.name, val)} allValues={formValues} onFieldChange={handleChange}
                          factionsData={factionsData}
                          morgueRecords={morgueRecords}
                          isLoadingData={isLoadingData}
                          loadMorgueRecords={loadMorgueRecords}
                          showNotification={showNotification}
                          currentUtcTime={currentUtcTime}
                          finalSelectOptions={finalSelectOptions}
                          agencyDataStore={agencyDataStore}
                          setShowMapModal={setShowMapModal}
                          setMapTargetField={setMapTargetField}
                          isUploadingMapImage={isUploadingMapImage}
                          isUploading={isUploading}
                          toggleSavedReports={toggleSavedReports}
                          openImagePreview={openImagePreview}
                        />
                      </div>
                    );
                    if (!hasSectionHeaders) {
                      return (
                        <div className="field-grid">
                          {groups.flatMap((g, gi) => g.fields.map((f, fi) => renderField(f, `${gi}-${fi}`)))}
                        </div>
                      );
                    }
                    let sectionNumber = 0;
                    return groups.map((group) => {
                      if (!group.header) {
                        return (
                          <div key={group.key} className="field-grid">
                            {group.fields.map((f, fi) => renderField(f, fi))}
                          </div>
                        );
                      }
                      sectionNumber += 1;
                      const storageKey = `${activeForm.firebaseKey || 'form'}:${group.key}`;
                      const collapsed = collapsedSections.has(storageKey);
                      const total = countSectionFields(group.fields, sectionCountTypes);
                      const filled = group.fields.filter(f => {
                        if (!f?.name || !sectionCountTypes.includes(f.type) || f.type === 'checkbox' || f.type === 'body_tampered') return false;
                        const v = formValues[f.name];
                        if (Array.isArray(v)) return v.some(x => x !== '' && x != null);
                        if (typeof v === 'object' && v !== null) return Object.values(v).some(Boolean);
                        return !!(v && String(v).trim());
                      }).length;
                      const complete = total > 0 && filled === total;
                      const summary = collapsed ? summarizeSection(group.fields, formValues) : '';
                      const iconClass = group.header.icon ? String(group.header.icon).replace(/^fas\s+/, '') : '';
                      return (
                        <section key={group.key} className={`form-section-card${collapsed ? ' collapsed' : ''}${complete ? ' complete' : ''}`}>
                          <button type="button" className="form-section-head" aria-expanded={!collapsed} onClick={() => toggleSection(storageKey)}>
                            <span className="form-section-num">{complete ? <i className="fas fa-check" style={{ fontSize: 10 }} /> : sectionNumber}</span>
                            {iconClass && <i className={`fas ${iconClass} form-section-ico`} />}
                            <span className="form-section-title">{group.header.label}</span>
                            {total > 0 && <span className="form-section-meta">{filled}/{total}</span>}
                            <i className="fas fa-chevron-down form-section-chev" />
                          </button>
                          {collapsed ? (
                            summary ? <div className="form-section-summary">{summary}</div> : null
                          ) : (
                            <div className="form-section-body">
                              <div className="field-grid">
                                {group.fields.map((f, fi) => renderField(f, fi))}
                              </div>
                            </div>
                          )}
                        </section>
                      );
                    });
                  })()}
                </div>
                <footer className="form-footer" aria-label="Form actions">
                  <div className="form-footer-progress">
                    <div className="form-footer-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>
                    <span className="form-footer-pct">{filledFields}/{totalFields} · {pct}%</span>
                  </div>
                  <div className="form-footer-actions">
                    {debugDeployedReport ? (
                      <>
                        <button type="button" className="btn btn-ghost form-footer-btn" onClick={() => setDebugDeployedReport(null)}>
                          <i className="fas fa-times me-1" /> Cancel
                        </button>
                        <button type="button" className="btn form-footer-btn form-footer-debug" onClick={handleDebugDeploy} disabled={debugDeploying}
                          title={`Deploy debug report edit for ${debugDeployedReport.author} — ${debugDeployedReport.label}`}>
                          <i className={`fas ${debugDeploying ? 'fa-spinner fa-spin' : 'fa-bug'} me-1`} />
                          {debugDeploying ? 'Deploying…' : 'Deploy Debug Report'}
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn btn-ghost form-footer-btn" onClick={handleClearForm} title="Clear form (draft is backed up)">
                          <i className="fas fa-trash-alt me-1" /> Clear
                        </button>
                        {(selectedForm?.firebaseKey || '') === 'autopsy' && !showAssignedAutopsies && !showCaseInfo && (
                          <button type="button" className="btn btn-ghost form-footer-btn form-footer-teal"
                            onClick={() => { caseInfo ? setShowCaseInfo(true) : setShowAssignedAutopsies(true); }}>
                            <i className="fas fa-book me-1" /> {caseInfo ? 'View Case Info' : 'View Assignments'}
                          </button>
                        )}
                        {!basicMode && (
                          <button type="button" className="btn btn-primary form-footer-btn" onClick={handleSaveAndQueue} title="Save & Queue">
                            <i className={`fas ${editingDeployedReport ? 'fa-pen' : (isDeployTracked && !formConsent ? 'fa-copy' : 'fa-cloud-upload-alt')} me-1`} />
                            {editingDeployedReport ? 'Save Edit' : (isDeployTracked && !formConsent ? 'Save & Copy' : 'Save & Queue')}
                          </button>
                        )}
                        {basicMode && (
                          <button type="button" className="btn btn-primary form-footer-btn" onClick={() => {
                            generateBBCode();
                            if (isCompactLayout) { openMobilePanel('preview'); showNotification('BBCode generated!', 'success'); }
                            else setDesktopPreviewOpen(true);
                          }}>
                            <i className="fas fa-code me-1" /> Preview BBCode
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </footer>
              </>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: 1, color: 'var(--text-muted)', gap: 16 }}>
                <i className="fas fa-file-medical" style={{ fontSize: 48, opacity: 0.3 }} />
                <p style={{ fontSize: 15, margin: 0 }}>Select a form to get started</p>
              </div>
            )}
          </div>

          {/* ─── RIGHT PANEL ─── */}
          <div className={`right-panel${panelCollapsedNow ? ' collapsed' : ''}`} data-mobile-view={mobilePanelView || undefined}>
              <div className="mobile-sheet-head">
                <span className="mobile-sheet-title">
                  {mobilePanelView === 'preview'
                    ? (<><i className="fas fa-code" /> Preview &amp; BBCode</>)
                    : activeMiscTab === 'misc' && !basicMode
                      ? (<><i className="fas fa-cogs" /> Profile &amp; Tools</>)
                      : (<><i className="fas fa-user-circle" /> {basicMode ? 'PHMC Forms' : 'Profile'}</>)}
                </span>
                <button type="button" className="icon-btn mobile-sheet-close" onClick={closeMobilePanel} aria-label="Close panel" title="Close">
                  <i className="fas fa-times" />
                </button>
              </div>
              <div className="panel-card">
                {basicMode ? (
                  <div className="panel-section active">
                    <div className="id-badge">
                      <div className="id-avatar" style={{ background: 'var(--bg-surface)', color: 'var(--text-faint)', border: '1px solid var(--border-accent)' }}>
                        <i className="fas fa-file-alt" />
                      </div>
                      <div>
                        <div className="id-name">PHMC Forms</div>
                        <div className="id-role">Basic Mode — Generate Forms</div>
                      </div>
                    </div>
                    <div className="patient-note" style={{ background: 'var(--bg-surface)', color: 'var(--text-faint)', border: '1px solid var(--border)', marginTop: 14 }}>
                      <span>ℹ️</span>
                      <span>Select a form, fill it out, and use <strong>Preview</strong> to generate the BBCode. Sign-in is not required.</span>
                    </div>
                  </div>
                ) : panelCollapsedNow ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 10 }}>
                  <div className="panel-icon-row" title="Profile" onClick={() => { selectPanelTab('profile'); setPanelCollapsed(false); }}>
                    <i className="fas fa-user-circle" /> Profile
                  </div>
                  <div className="panel-icon-row" title="Misc" onClick={() => { selectPanelTab('misc'); setPanelCollapsed(false); }}>
                    <i className="fas fa-cogs" /> Misc
                  </div>
                  <div className="panel-icon-row" title="Expand" onClick={() => setPanelCollapsed(false)}>
                    <i className="fas fa-expand" /> Expand
                  </div>
                </div>
                ) : (
                  <>
                <div className="panel-tabs" role="tablist" aria-label="Profile and tools">
                  <button type="button" role="tab" aria-selected={activeMiscTab === 'profile'} onClick={() => selectPanelTab('profile')}
                    className={`panel-tab${activeMiscTab === 'profile' ? ' active' : ''}`}>
                    <i className="fas fa-user-circle" /> Profile
                  </button>
                  <button type="button" role="tab" aria-selected={activeMiscTab === 'misc'} onClick={() => selectPanelTab('misc')}
                    className={`panel-tab${activeMiscTab === 'misc' ? ' active' : ''}`}>
                    <i className="fas fa-cogs" /> Misc
                  </button>
                  <button type="button" onClick={() => setPanelCollapsed(true)}
                    className="panel-tab panel-collapse-btn" title="Collapse panel" aria-label="Collapse panel">
                    <i className="fas fa-chevron-right" />
                  </button>
                </div>

              {isCompactLayout && activeMiscTab === 'profile' && profilePanelContent}

              {(!isCompactLayout || activeMiscTab === 'misc') && (
                <div className="panel-section active">
                  {miscPanelContent}
                </div>
              )}
                  </>
                )}
            </div>

            {!panelCollapsedNow && (
            <div className="panel-card bbcode-card" style={{ overflow: 'visible' }}>
              <div className="bbcode-panel">
                {/* Status at a glance (replaces the essay hint box below). */}
                {isDeployTracked && !panelCollapsedNow && (
                  <div className={`bbcode-status-row ${formConsent ? 'auto' : 'manual'}`}>
                    <i className={`fas ${formConsent ? 'fa-robot' : 'fa-hand-pointer'}`} />
                    <span className="bbcode-status-copy">
                      <strong>{formConsent ? 'Auto-deploy on' : 'Manual mode'}</strong>
                      <span className="bbcode-status-text">
                        {formConsent ? 'Save & Queue does everything' : 'save, copy, post yourself'}
                      </span>
                    </span>
                  </div>
                )}
                {bbcodeToolsVisible && !panelCollapsedNow && (
                <button
                  type="button"
                  className={`bbcode-banner ${generatedTitle ? 'success' : ''}`}
                  style={{
                    width: '100%', textAlign: 'left', fontFamily: 'inherit',
                    ...(!generatedTitle ? { border: '1px solid var(--border)', background: 'var(--bg-surface)', color: 'var(--text-faint)', cursor: 'default' } : { cursor: 'pointer' }),
                  }}
                  onClick={() => {
                    if (generatedTitle) {
                      navigator.clipboard.writeText(generatedTitle);
                      showNotification('Title copied!', 'check-circle');
                    }
                  }}
                  title={generatedTitle ? 'Click to copy title' : ''}>
                  <i className="fas fa-code" /> {generatedTitle || 'Generated BBCode will appear here'}
                  {generatedTitle && <i className="fas fa-copy" style={{ marginLeft: 'auto', fontSize: 11, opacity: 0.6 }} />}
                </button>
                )}
                {bbcodeToolsVisible && showBBCode && missingTemplateFields.length > 0 && (
                  <div className="bbcode-missing-note">
                    <i className="fas fa-exclamation-triangle me-1" />Missing: <strong>{missingTemplateFields.join(' · ')}</strong>
                  </div>
                )}
                {!panelCollapsedNow && (
                <pre className="bbcode-pre" style={{ maxHeight: showBBCode ? '220px' : 'none' }}>
                  {showBBCode && generatedBBCode
                    ? generatedBBCode
                    : 'Select a form, fill it out, and click "Generate BBCode" to preview it here.'}
                </pre>
                )}
                {/* Save lives in the floating action row (bottom-right, next to
                    Clear) — no duplicate primary here. Panel keeps preview/copy. */}
                <div className="bbcode-actions">
                  {bbcodeToolsVisible && (
                  <button type="button" className="btn btn-ghost bbcode-preview-btn" onClick={() => {
                    generateBBCode();
                    if (!isCompactLayout) setDesktopPreviewOpen(true);
                    else showNotification('BBCode generated!', 'success');
                  }}>
                    <i className="fas fa-code me-1" /> {!isCompactLayout ? 'Preview' : (generatedBBCode ? 'Regenerate' : 'Preview')}
                  </button>
                  )}
                  {bbcodeToolsVisible && generatedBBCode && !(isDeployTracked && !formConsent) && (
                  <button type="button" className="btn btn-ghost bbcode-copy-btn"
                    onClick={() => navigator.clipboard.writeText(generatedBBCode).then(() => showNotification('BBCode copied!', 'success'))}>
                    <i className="fas fa-copy me-1" /> Copy BBCode
                  </button>
                  )}
                </div>
                {!basicMode && (
                <>
                {(showManualPostGuide && (isCoronerEmail || isCoronerOrMassFatal)) && (
                  <details open style={{ marginTop: 8, padding: '7px 9px', borderRadius: 6, background: 'var(--bg-surface)', border: '1px solid var(--amber)', color: 'var(--text-muted)', fontSize: 10.5, lineHeight: 1.5 }}>
                    <summary style={{ cursor: 'pointer', fontWeight: 700, color: 'var(--text)', fontSize: 11 }}>
                      ✉ Post manually <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>— auto-deploy is off</span>
                    </summary>
                    {showManualPostGuide && isCoronerEmail && (
                    <div style={{ marginTop: 6 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {displayFactions.map((code) => {
                        const agency = findAgency(code);
                        const iconSrc = agency?.logo;
                        const name = agency?.fullName || code;
                        const portal = isPortalAgency(code);
                        const href = portal ? (portalLoginUrl(code) || agency?.url || '#') : (agency?.url || '#');
                        return (
                          <a key={code} href={href} target="_blank" rel="noopener noreferrer"
                            title={portal ? `${name} — open the Community Portal (OAuth, no forum login needed)` : `${name} — open PM compose`}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 9px 4px 4px', borderRadius: 14, background: 'var(--bg-surface)', border: '1px solid var(--border)', textDecoration: 'none' }}>
                            {iconSrc ? (
                              <img src={iconSrc} alt={code} style={{ width: 22, height: 22, borderRadius: '50%', objectFit: 'contain', flexShrink: 0 }} />
                            ) : (
                              <i className="fas fa-building" style={{ fontSize: 12, color: 'var(--text-muted)', width: 22, textAlign: 'center' }} />
                            )}
                            <span style={{ fontSize: 10.5, color: 'var(--text)', fontWeight: 600 }}>{code}</span>
                          </a>
                        );
                      })}
                    </div>
                    {displayFactions.some((code) => !isPortalAgency(code)) ? (
                    <details style={{ marginTop: 6 }}>
                      <summary style={{ cursor: 'pointer', fontSize: 10.5, color: 'var(--teal)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <i className="fas fa-key" /> Credentials
                      </summary>
                      <div style={{ marginTop: 5, padding: '5px 7px', borderRadius: 6, background: 'var(--bg-elevated)', fontSize: 10.5, lineHeight: 1.7 }}>
                        {displayFactions.filter((code) => !isPortalAgency(code)).map((code) => {
                          const c = credsForFaction(code);
                          const name = findAgency(code)?.fullName || code;
                          return (
                            <div key={code} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '2px 0' }}>
                              <span style={{ color: 'var(--text)', fontWeight: 700 }}>{name}</span>
                              {c ? (
                                <span style={{ color: 'var(--text-muted)', fontFamily: 'var(--mono)', fontSize: 10 }}>{c.username} / {c.password}</span>
                              ) : (
                                <span style={{ color: 'var(--amber)', fontSize: 10, textAlign: 'right' }}>No credentials found, please contact Fr0styDev</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ width: '100%', marginTop: 6, fontSize: 11.5, justifyContent: 'center', borderColor: 'var(--teal)', color: 'var(--teal)' }}
                      onClick={() => setGuideOpen(true)}
                      title="Step-by-step: how LSPD coroner emails work now"
                    >
                      <i className="fas fa-envelope-open-text me-1" /> How do LSPD emails work now?
                    </button>
                    </div>
                    )}
                    {showManualPostGuide && isCoronerOrMassFatal && !panelCollapsedNow && (
                    <a href="https://phmc.gta.world/posting.php?mode=post&f=267" target="_blank" rel="noopener noreferrer"
                      style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, padding: '7px 9px', borderRadius: 8, background: 'var(--bg-surface)', border: '1px solid var(--teal)', color: 'var(--teal)', textDecoration: 'none', fontSize: 11.5, fontWeight: 600 }}>
                      {phmcAgency?.logo ? (
                        <img src={phmcAgency.logo} alt="PHMC" style={{ width: 20, height: 20, borderRadius: 4, objectFit: 'contain' }} />
                      ) : (
                        <i className="fas fa-plus-square" />
                      )}
                      Post to PHMC Forum (f=267)
                    </a>
                    )}
                  </details>
                )}
                {isCoronerEmail && !showManualPostGuide && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ width: '100%', marginTop: 6, fontSize: 12, justifyContent: 'center', borderColor: 'var(--teal)', color: 'var(--teal)' }}
                    onClick={() => setGuideOpen(true)}
                    title="Step-by-step: how LSPD coroner emails work now"
                  >
                    <i className="fas fa-envelope-open-text me-1" /> How do LSPD emails work now?
                  </button>
                )}
                {deployCountdown && (() => {
                  const remaining = Math.max(0, deployCountdown.endTime - Date.now());
                  const mins = Math.floor(remaining / 60000);
                  const secs = Math.floor((remaining % 60000) / 1000);
                  const pct = (remaining / 150000) * 100;
                  return (
                    <div style={{ marginTop: 10, padding: '10px 12px', borderRadius: 8, background: 'var(--teal-dim)', border: '1px solid rgba(99,102,241,0.25)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--teal)' }}>
                          <i className="fas fa-clock me-1" /> Auto-deploy in {mins}:{secs.toString().padStart(2, '0')}
                        </span>
                        <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>Save & re-queue to reset</span>
                      </div>
                      <div style={{ width: '100%', height: 4, borderRadius: 2, background: 'var(--bg-surface)', overflow: 'hidden' }}>
                        <div style={{ width: `${pct}%`, height: '100%', borderRadius: 2, background: 'var(--teal)', transition: 'width 1s linear' }} />
                      </div>
                    </div>
                  );
                })()}
                </>
                )}
              </div>
            </div>
            )}
          </div>
        </div>
      </div>

      {/* ─── Desktop Preview & BBCode dialog (>=1200px rail trigger) ─── */}
      {desktopPreviewOpen && !isCompactLayout && (
        <div className="modal-overlay open preview-dialog-overlay" role="presentation" onClick={() => setDesktopPreviewOpen(false)} style={{ display: 'flex', zIndex: 1150 }}>
          <div className="modal-box preview-dialog-modal" role="dialog" aria-modal="true" aria-labelledby="preview-dialog-title" onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <h3 id="preview-dialog-title"><i className="fas fa-code" style={{ color: 'var(--teal)' }} /> Preview &amp; BBCode</h3>
              <button type="button" className="modal-close" onClick={() => setDesktopPreviewOpen(false)} aria-label="Close preview">✕</button>
            </div>
            <div className="modal-body">
              {isDeployTracked && (
                <div className={`bbcode-status-row ${formConsent ? 'auto' : 'manual'}`}>
                  <i className={`fas ${formConsent ? 'fa-robot' : 'fa-hand-pointer'}`} />
                  <span className="bbcode-status-copy">
                    <strong>{formConsent ? 'Auto-deploy on' : 'Manual mode'}</strong>
                    <span className="bbcode-status-text">{formConsent ? 'Save & Queue does everything' : 'save, copy, post yourself'}</span>
                  </span>
                </div>
              )}
              {bbcodeToolsVisible && (
                <div className="preview-dialog-title-row">
                  <span className="preview-dialog-label">Generated title</span>
                  <div className="preview-dialog-title">
                    <strong>{generatedTitle || 'Generated BBCode will appear here'}</strong>
                    {generatedTitle && (
                      <button type="button" className="icon-btn preview-dialog-copy" title="Copy title" aria-label="Copy generated title"
                        onClick={() => { navigator.clipboard.writeText(generatedTitle); showNotification('Title copied!', 'check-circle'); }}>
                        <i className="fas fa-copy" />
                      </button>
                    )}
                  </div>
                </div>
              )}
              {bbcodeToolsVisible && showBBCode && missingTemplateFields.length > 0 && (
                <div className="bbcode-missing-note">
                  <i className="fas fa-exclamation-triangle me-1" />Missing: <strong>{missingTemplateFields.join(' · ')}</strong>
                </div>
              )}
              <pre className="bbcode-pre preview-dialog-pre">
                {showBBCode && generatedBBCode
                  ? generatedBBCode
                  : 'Select a form, fill it out, and click "Preview" to generate the BBCode.'}
              </pre>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={() => setDesktopPreviewOpen(false)}>Close</button>
              {bbcodeToolsVisible && (
                <button type="button" className="btn btn-ghost" onClick={() => { generateBBCode(); showNotification('BBCode generated!', 'success'); }}>
                  <i className="fas fa-code me-1" /> Regenerate
                </button>
              )}
              {bbcodeToolsVisible && generatedBBCode && !(isDeployTracked && !formConsent) && (
                <button type="button" className="btn btn-primary" onClick={() => navigator.clipboard.writeText(generatedBBCode).then(() => showNotification('BBCode copied!', 'success'))}>
                  <i className="fas fa-copy me-1" /> Copy BBCode
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {/* ─── Modals ─── */}
      {/* ─── Mobile bottom action dock (<=900px): replaces the floating row/FAB ─── */}
      {selectedForm && (
        <div className="mobile-action-dock" role="region" aria-label="Form actions">
          <div className="mobile-dock-progress-row">
            <div className="mobile-dock-progress" aria-hidden="true">
              <span style={{ width: `${pct}%` }} />
            </div>
            <span className="mobile-dock-progress-label">{filledFields}/{totalFields} · {pct}%</span>
          </div>
          <div className="mobile-dock-actions">
            {debugDeployedReport ? (
              <>
                <button type="button" className="btn btn-ghost mobile-dock-secondary" onClick={() => setDebugDeployedReport(null)} title="Cancel debug report">
                  <i className="fas fa-times me-1" /> Cancel
                </button>
                <button type="button" className="btn btn-ghost mobile-dock-secondary" onClick={() => openMobilePanel('preview')} title="Preview BBCode">
                  <i className="fas fa-code me-1" /> Preview
                </button>
                <button
                  type="button"
                  className="btn mobile-dock-primary mobile-dock-debug"
                  onClick={handleDebugDeploy}
                  disabled={debugDeploying}
                  title={`Deploy debug report edit for ${debugDeployedReport.author} — ${debugDeployedReport.label}`}
                >
                  <i className={`fas ${debugDeploying ? 'fa-spinner fa-spin' : 'fa-bug'} me-1`} />
                  {debugDeploying ? 'Deploying…' : 'Deploy Debug Report'}
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn btn-ghost mobile-dock-secondary" onClick={handleClearForm} title="Clear form (draft is backed up)">
                  <i className="fas fa-trash-alt me-1" /> Clear
                </button>
                <button
                  type="button"
                  className={`btn ${basicMode ? 'btn-primary mobile-dock-primary' : 'btn-ghost mobile-dock-secondary'}`}
                  onClick={() => openMobilePanel('preview')}
                  title="Preview and BBCode"
                >
                  <i className="fas fa-code me-1" /> Preview
                </button>
                {!basicMode && (selectedForm?.firebaseKey || '') === 'autopsy' && !showAssignedAutopsies && !showCaseInfo && (
                  <button
                    type="button"
                    className="btn btn-ghost mobile-dock-icon"
                    onClick={() => { caseInfo ? setShowCaseInfo(true) : setShowAssignedAutopsies(true); }}
                    title={caseInfo ? 'View Case Info' : 'View Assignments'}
                    aria-label={caseInfo ? 'View Case Info' : 'View Assignments'}
                  >
                    <i className="fas fa-book" />
                  </button>
                )}
                {!basicMode && (
                  <button type="button" className="btn btn-primary mobile-dock-primary" onClick={handleSaveAndQueue} title="Save & Queue">
                    <i className={`fas ${editingDeployedReport ? 'fa-pen' : (isDeployTracked && !formConsent ? 'fa-copy' : 'fa-cloud-upload-alt')} me-1`} />
                    {editingDeployedReport ? 'Save Edit' : (isDeployTracked && !formConsent ? 'Save & Copy' : 'Save & Queue')}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {showCaseInfo && caseInfo && (() => {
        const w = caseInfo.entry || {};
        const m = caseInfo.morgue || {};
        const p = w.parsed || {};
        const rows = [
          ['Decedent', [w.name, w.oocName ? `((${w.oocName}))` : ''].filter(Boolean).join(' ') || '—'],
          ['Case', w.caseTitle || (w.caseNum ? `Case #${w.caseNum}` : '—')],
          ['Assigned To', w.assignedTo || '—'],
          ['Requester', p.requesterName || '—'],
          ['DOD / TOD', [p.dateOfDeath || w.dateOfDeath, p.timeOfDeath || w.timeOfDeath].filter(Boolean).join(' ') || '—'],
          ['Location', p.placeOfDeath || w.placeOfDeath || '—'],
          ['Faction', w.faction || '—'],
          ['Morgue Record', m.caseId ? `${m.name || ''} (#${m.caseId})` : '—'],
        ];
        const synopsis = p.synopsis || w.synopsis || '';
        return (
          <div onClick={() => setShowCaseInfo(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1040, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
            <div onClick={e => e.stopPropagation()} style={{ width: '100%', maxWidth: 480, background: 'var(--bg-elevated)', border: '1px solid var(--border-accent)', borderRadius: 14, boxShadow: '0 24px 80px rgba(0,0,0,0.6)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
                <i className="fas fa-book" style={{ color: 'var(--teal)', fontSize: 16 }} />
                <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)', flex: 1 }}>Case Info</div>
                <button onClick={() => setShowCaseInfo(false)} style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 16 }} title="Close">✕</button>
              </div>
              <div style={{ padding: '6px 16px 12px', display: 'flex', flexDirection: 'column' }}>
                <AuditStatusChip record={w} showReason style={{ margin: '8px 0 4px' }} />
                {rows.map(([label, value]) => (
                  <div key={label} style={{ display: 'flex', gap: 10, padding: '7px 0', borderBottom: '1px solid var(--border)', fontSize: 12.5 }}>
                    <div style={{ width: 110, flexShrink: 0, color: 'var(--text-muted)', fontWeight: 600 }}>{label}</div>
                    <div style={{ color: 'var(--text)', wordBreak: 'break-word' }}>{value}</div>
                  </div>
                ))}
                {synopsis ? (
                  <div style={{ display: 'flex', gap: 10, padding: '7px 0', borderBottom: '1px solid var(--border)', fontSize: 12.5 }}>
                    <div style={{ width: 110, flexShrink: 0, color: 'var(--text-muted)', fontWeight: 600 }}>Synopsis</div>
                    <div style={{ color: 'var(--text)', wordBreak: 'break-word', maxHeight: 120, overflowY: 'auto' }}>{synopsis}</div>
                  </div>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 8, padding: 16, borderTop: '1px solid var(--border)' }}>
                {w.caseUrl && (
                  <a href={w.caseUrl} target="_blank" rel="noopener noreferrer" className="btn btn-ghost" style={{ flex: 1, justifyContent: 'center', fontSize: 12, textDecoration: 'none' }}>
                    <i className="fas fa-external-link-alt me-1" /> Case Thread
                  </a>
                )}
                <button className="btn btn-ghost" style={{ flex: 1, justifyContent: 'center', fontSize: 12 }} onClick={() => { setShowCaseInfo(false); setShowAssignedAutopsies(true); }}>
                  <i className="fas fa-microscope me-1" /> View Assignments
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      <AssignedAutopsiesModal
        show={showAssignedAutopsies}
        onClose={() => setShowAssignedAutopsies(false)}
        factionsData={factionsData}
        loadMorgueRecords={loadMorgueRecords}
        ensureFullMorgueRecords={ensureFullMorgueRecords}
        onLoadCase={fillAutopsyForm}
      />
      <SavedReportsModal
        show={showSavedReports}
        onHide={() => setShowSavedReports(false)}
        employeeOptions={savedReportEmployeeOptions}
        showNotification={showNotification}
        loadReport={handleLoadReport}
        loadReportForUser={loadReportForUser}
        deleteReportForUser={deleteReportForUser}
        onEmployeeSelect={loadUserSavedReports}
        reportsForSelectedUser={savedReports}
        reportsTotalCount={savedReportsTotal}
        onLoadMoreReports={loadMoreSavedReports}
        isLoadingReports={isLoadingReports}
        isAttachMode={isAttachMode}
        currentPhmcEmployee={characterName}
        currentCoronerEmployee={formValues.coronerEmployee}
        preselectedEmployeeType={preselectedEmployeeType}
        reportSelectionFilter={reportSelectionFilter}
        handleReportSelectedForAttachment={handleReportSelectedForAttachment}
        pendingReportAttachmentCallback={pendingReportAttachmentCallback.current}
      />
      <FixDeployedReportModal
        show={showFixDeployedReport}
        onHide={() => setShowFixDeployedReport(false)}
        reports={savedReports}
        isLoadingReports={isLoadingReports}
        currentUserId={characterName}
        onLoadReports={loadUserSavedReports}
        loadReport={handleLoadReport}
        onEditReport={(meta) => { setDebugDeployedReport(null); setEditingDeployedReport(meta); }}
      />
      <DebugFixDeployedModal
        show={showDebugFixDeployed}
        onHide={() => setShowDebugFixDeployed(false)}
        employeeOptions={savedReportEmployeeOptions}
        currentPhmcEmployee={characterName}
        currentCoronerEmployee={formValues.coronerEmployee}
        loadReports={loadUserSavedReports}
        onLoadReport={handleDebugLoadReport}
        showNotification={showNotification}
      />
      {/* ─── Sign In Dialog (login-v2 cutover: one button, no role toggle) ─── */}
      {showLoginDialog && (
        <div className="modal-overlay open" onClick={() => setShowLoginDialog(false)} style={{ display: 'flex', zIndex: 1100 }}>
          <div className="modal-box" onClick={e => e.stopPropagation()} style={{ maxWidth: 360, textAlign: 'center' }}>
            <div className="modal-head">
              <h3><i className="fas fa-sign-in-alt" style={{ color: 'var(--teal)' }} /> Sign In</h3>
              <button className="modal-close" onClick={() => setShowLoginDialog(false)} aria-label="Close">✕</button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 16, lineHeight: 1.5 }}>
                One sign-in for everything — pick your character after the GTA World login.
                Access is set by the character you pick.
              </p>
              <button className="btn btn-primary" style={{ justifyContent: 'center', width: '100%' }}
                onClick={goToLogin}>
                <i className="fas fa-sign-in-alt me-1" /> Login with GTA World
              </button>
              <p style={{ fontSize: 11.5, color: 'var(--text-faint)', marginTop: 12, marginBottom: 0 }}>
                PHMC staff, LEO and non-staff all sign in here.
              </p>
            </div>
          </div>
        </div>
      )}
      {/* ─── Consent Preferences ─── */}
      {showConsentPrefs && (
        <div className="modal-overlay open" onClick={() => setShowConsentPrefs(false)} style={{ display: 'flex', zIndex: 1100 }}>
          <div className="modal-box" onClick={e => e.stopPropagation()} style={{ maxWidth: 480 }}>
            <div className="modal-head">
              <h3><i className="fas fa-toggle-on" style={{ color: 'var(--teal)' }} /> Auto-Deploy Preferences</h3>
              <button className="modal-close" onClick={() => setShowConsentPrefs(false)} aria-label="Close">✕</button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 16, lineHeight: 1.5 }}>
                Toggle which form types automatically deploy to the forum when saved.
              </p>
              {Object.entries(FORM_SECTIONS).map(([section, formIds]) => (
                <div key={section} style={{ marginBottom: 16 }}>
                  <div style={{
                    fontFamily: 'var(--mono)', fontSize: 10.5, color: 'var(--text-faint)',
                    textTransform: 'uppercase', letterSpacing: 1.2, marginBottom: 8,
                  }}>{section}</div>
                  {formIds.map(fid => (
                    <div key={fid} style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      padding: '8px 10px', borderRadius: 7, marginBottom: 4,
                      background: 'var(--bg-surface)',
                    }}>
                      <span style={{ fontSize: 13, color: 'var(--text)' }}>{FORM_LABELS[fid] || fid}</span>
                      <label style={{
                        position: 'relative', width: 36, height: 20, cursor: 'pointer',
                      }}>
                        <input type="checkbox" checked={consent[fid] !== false}
                          onChange={() => setConsent(fid, consent[fid] === false)}
                          style={{ display: 'none' }} />
                        <span style={{
                          position: 'absolute', inset: 0, borderRadius: 10,
                          background: consent[fid] !== false ? 'var(--teal)' : 'var(--border)',
                          transition: 'background 0.2s',
                        }}>
                          <span style={{
                            position: 'absolute', top: 2, left: consent[fid] !== false ? 18 : 2,
                            width: 16, height: 16, borderRadius: '50%', background: '#fff',
                            transition: 'left 0.2s',
                          }} />
                        </span>
                      </label>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div className="modal-foot">
              <button className="btn btn-primary" onClick={() => {
                setShowConsentPrefs(false);
                showNotification('Deploy preferences saved!', 'check-circle');
              }}>Done</button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Map Modal ─── */}
      <MapModal
        show={showMapModal}
        onHide={() => { setShowMapModal(false); setMapTargetField(null); }}
        onSelect={handleMapSelect}
        mapTargetField={mapTargetField}
        setIsUploadingMapImage={setIsUploadingMapImage}
        selectedForm={selectedForm}
      />

      {/* ─── LSPD Portal Guide (one-time staff tutorial) ─── */}
      <LspdGuideModal open={guideOpen} onClose={closeGuide} />

      {/* ─── Coroners Reports Guide (draft POC) ─── */}
      <CoronersReportsGuideModal
        show={showCoronersGuide}
        onClose={() => setShowCoronersGuide(false)}
      />

      {/* ─── Autopsy duty warning (LFM ruling — shows EVERY time) ─── */}
      <AutopsyDutyWarningModal
        show={showAutopsyWarning && formKey === 'autopsy'}
        onAcknowledge={() => setShowAutopsyWarning(false)}
      />

    </div>
  );
};

export default NewUIPrototype;
