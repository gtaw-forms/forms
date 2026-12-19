import { useCallback } from 'react';
import { database } from '../firebase';
import { ref, set, get, update } from 'firebase/database';

// Serialize for console/Sentry breadcrumbs (which render object args as
// "[object Object]", losing the values). Primitives-only log lines stay readable.
const jstr = (obj) => {
    try { return JSON.stringify(obj); } catch { return '[unserializable]'; }
};
import { triggerSaveSavedReport } from '../services/firebaseFunctions';
import { triggerListSavedReports } from '../services/firebaseFunctions';
import { findDuplicateCandidate } from '../utils/duplicateCheck';
import { ensureShareCode } from '../utils/shareCodes';
import { buildShortReportUrl } from '../components/report-share/shareLink';
import * as Sentry from "@sentry/react";
import { getCharacterName, getCharacterID, resolveEmployeeCredentials, getOAuthShapeFlags } from '../utils/identityUtils';
import { cleanRankText, comprehensiveSanitize } from '../utils/textUtils';
import { useNotification } from '../contexts/NotificationContext';
import { reportLogicalError } from '../utils/logging';
import { useAuth } from '../contexts/AuthContext';
import { checkConsentDirect } from './useConsent';
import { getAppBuildId } from '../utils/buildVersion';
import { normalizeRecipients } from '../utils/recipients';

// Staff-credentialed forms stay hard-gated to faction members (they stamp
// employee credentials and feed the deploy queue). Everything else is public:
// non-members save as standard reports that never auto-deploy. Unknown form
// (fail-closed) counts as restricted.
const RESTRICTED_ACCESS_TYPES = new Set(['PHMC', 'Coroner', 'Mental Health']);
const isRestrictedForm = (form) =>
    !form || RESTRICTED_ACCESS_TYPES.has(form?.accessType) || form?.firebaseKey === 'death_record';

const isLocalHost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

// Duplicate matching lives in utils/duplicateCheck (pure, unit-tested).

const deployTrackedForms = ['coroner-report', 'coroner_email', 'death_record', 'autopsy', 'mass-ftality-test'];

export function getReportBasePath(formFirebaseKey, botDeployOptedIn = false) {
  if (deployTrackedForms.includes(formFirebaseKey)) {
    if (isLocalHost) return 'dev-reports'; // Dev sandbox — no auth needed
    if (botDeployOptedIn) return 'scheduledReports';
  }
  return 'newSavedReports';
}

export function getBBCodeBasePath(formFirebaseKey, botDeployOptedIn = false) {
  if (deployTrackedForms.includes(formFirebaseKey)) {
    if (isLocalHost) return 'dev-reports-bbcode'; // Dev sandbox (separate from report data)
    if (botDeployOptedIn) return 'scheduledReportsBBCode';
  }
  return 'newSavedReportBBCode';
}

const parseCaseNumber = (url) => {
    if (!url) return '';
    const match = url.match(/\d+$/);
    return match ? match[0] : '';
};

// Recursive helper to ensure no 'undefined' values are sent to Firebase
const sanitizeForFirebase = (obj) => {
    if (obj === null || typeof obj !== 'object') {
        return obj === undefined ? null : obj;
    }

    if (Array.isArray(obj)) {
        return obj.map(item => sanitizeForFirebase(item));
    }

    const sanitized = {};
    Object.keys(obj).forEach(key => {
        const value = obj[key];
        if (value !== undefined) {
            sanitized[key] = sanitizeForFirebase(value);
        } else {
            sanitized[key] = null; // Convert undefined to null
        }
    });
    return sanitized;
};

// Function to format date to MM/DD/YYYY
const formatToNorthAmericanDate = (isoDateTime) => {
    if (!isoDateTime) return 'NO_DATE';
    try {
        const date = new Date(isoDateTime);
        // Ensure date is valid
        if (isNaN(date.getTime())) {
            // Try to parse YYYY-MM-DD if ISO string also has time
            const parts = isoDateTime.split('T')[0].split('-');
            if (parts.length === 3) {
                 const year = parseInt(parts[0], 10);
                 const month = parseInt(parts[1], 10) - 1; // Month is 0-indexed
                 const day = parseInt(parts[2], 10);
                 const reconsDate = new Date(year, month, day);
                 if (!isNaN(reconsDate.getTime())) {
                    return `${(reconsDate.getMonth() + 1).toString().padStart(2, '0')}/${reconsDate.getDate().toString().padStart(2, '0')}/${reconsDate.getFullYear()}`;
                 }
            }
            return isoDateTime; // Return original if cannot parse
        }
        const month = (date.getMonth() + 1).toString().padStart(2, '0');
        const day = date.getDate().toString().padStart(2, '0');
        const year = date.getFullYear();
        return `${month}/${day}/${year}`;
    } catch (e) {
        console.error("Error formatting date for title:", e);
        return isoDateTime; // Fallback to original
    }
};

// Function to format date to MMM-DD-YYYY
const formatToMMM_DD_YYYY = (isoDateTime) => {
    if (!isoDateTime) return 'NO_DATE';
    try {
        // Handle date-only strings by splitting at 'T' and taking the date part.
        const dateString = isoDateTime.split('T')[0];
        const date = new Date(dateString);

        if (isNaN(date.getTime())) {
            const parts = dateString.split('-');
            if (parts.length === 3) {
                 const year = parseInt(parts[0], 10);
                 const month = parseInt(parts[1], 10) - 1; // Month is 0-indexed
                 const day = parseInt(parts[2], 10);
                 const reconsDate = new Date(year, month, day);
                 if (!isNaN(reconsDate.getTime())) {
                    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
                    return `${monthNames[reconsDate.getMonth()]}-${reconsDate.getDate().toString().padStart(2, '0')}-${reconsDate.getFullYear()}`;
                 }
            }
            return isoDateTime;
        }
        const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const month = monthNames[date.getMonth()];
        const day = date.getDate().toString().padStart(2, '0');
        const year = date.getFullYear();
        return `${month}-${day}-${year}`;
    } catch (e) {
        console.error("Error formatting date for title (MMM-DD-YYYY):", e);
        return isoDateTime;
    }
};

import { useGtaWorldAuthContext } from '../contexts/GtaWorldAuthContext';
import { triggerWebhookProxy } from '../services/firebaseFunctions';

export const useFormSaver = (gtaWorldUser, isGtaAuthenticated, rosterData = {}) => {
    const { showNotification, removeNotification } = useNotification();
    const { isFactionMember } = useGtaWorldAuthContext();
    const { user: authUser } = useAuth();
    const firebaseUid = authUser?.uid || null;
    const { factionListData = [], resolvedCredentials = null } = rosterData;

    const validateMembership = useCallback((form = null) => {
        // --- LOCALHOST DEVELOPMENT BYPASS ---
        // Allow saving reports on localhost even if faction membership cannot be verified.
        if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
            console.log('[useFormSaver] 🛠️ Localhost detected: Bypassing strict faction membership validation.');
            return true;
        }

        if (isFactionMember) return true;
        // Reduced permissions (not a block): public forms still save — they
        // just never enter the deploy queue (consent is forced off below),
        // so nothing reaches the forums or the bot. Only staff-credentialed
        // forms stay hard-gated.
        if (!isRestrictedForm(form)) return true;

        showNotification('ACCESS DENIED: This form is restricted to PHMC faction members. Public forms remain available.', 'error', 10000);
        return false;
    }, [isFactionMember, showNotification]);

    const saveReport = useCallback(async (selectedForm, formValues, title, bbCode, options = {}) => {
        // validate user's faction membership
        if (!validateMembership(selectedForm)) {
            return { success: false, error: 'Membership validation failed.' };
        }

        if (!selectedForm || !formValues || !bbCode) {
            const missingFields = [];
            if (!selectedForm) missingFields.push('selectedForm');
            if (!formValues) missingFields.push('formValues');
            if (!bbCode) missingFields.push('bbCode');
            if (!title && selectedForm?.category !== 'PHMC Staff') missingFields.push('title');
            if (missingFields.length > 0) {
                console.error('[DEBUG useFormSaver] Save failed due to missing required data:', missingFields.join(', '));
                if (!options.silent) {
                    showNotification('Missing data required to save the report.', 'error');
                }
                return { success: false, error: 'Missing data.' };
            }
        }

        let finalTitle = title;
        if (selectedForm.firebaseKey === 'coroner-report') {
            if (formValues.decedentName && formValues.decedentOOC && formValues.dateTime) {
                const formattedDate = formatToNorthAmericanDate(formValues.dateTime);
                const deathType = (formValues.typeOfDeath || 'PK').toUpperCase();
                finalTitle = `[${deathType}] ${formValues.decedentName} ((${formValues.decedentOOC})) ${formattedDate}`;
            } else {
                console.warn("Could not generate standardized Coroner Report title due to missing decedentName, decedentOOC or dateTime. Using default title.");
            }
        } else if (selectedForm.firebaseKey === 'mass-ftality-test') { // Handle Mass Fatality Report
            const decedents = Array.isArray(formValues.decedents) ? formValues.decedents : [];
            const label = (selectedForm.name || '').toLowerCase().includes('multi')
                ? 'Multi Fatality Report'
                : 'Mass Fatality Report';
            // Group decedents by display name: CKs show real (OOC) name, PKs show character name
            const nameGroups = {};
            for (const dec of decedents) {
                const isCK = dec?.typeOfDeath?.toUpperCase() === 'CK';
                const displayName = isCK && dec?.decedentOOC
                    ? dec.decedentOOC.trim()
                    : (dec?.decedentName || 'Unknown').trim();
                nameGroups[displayName] = (nameGroups[displayName] || 0) + 1;
            }
            // Format: "John Doe (x2), Kelly Clarkson"
            const nameParts = Object.entries(nameGroups).map(([name, count]) =>
                count > 1 ? `${name} (x${count})` : name
            );
            const nameSummary = nameParts.join(', ');
            // Find the best date from any decedent that has one, or fall back to form level
            const anyDecWithDate = decedents.find(d => d.dateOfDeath);
            const dateSource = anyDecWithDate?.dateOfDeath || formValues.dateTime;
            const formattedMFDate = formatToNorthAmericanDate(dateSource);
            finalTitle = `[${label}] ${nameSummary} - ${formattedMFDate}`;
        } else if (selectedForm.firebaseKey === 'coroner_email' && !title) {
            // Only use fallback when saved without BBCode generation (title is empty)
            const reqOfficer = formValues.requestingOfficer || formValues.requesting_officer || '';
            const dept = (typeof formValues.department === 'object' ? (formValues.department.label || formValues.department.value) : formValues.department) || '';
            if (reqOfficer && dept) {
                finalTitle = `Coroner Email - ${reqOfficer} (${dept})`;
            } else if (reqOfficer) {
                finalTitle = `Coroner Email - ${reqOfficer}`;
            } else {
                finalTitle = 'Coroner Email';
            }
        } else if (selectedForm.firebaseKey === 'death_record') { // Handle Death Record title
            const decedentName = formValues.decedentName || 'UNKNOWN';
            const decedentOOC = formValues.decedentOOC || 'N/A';
            const year = new Date().getFullYear();
            const caseNum = parseCaseNumber(formValues.deathReportPostId) || parseCaseNumber(formValues.caseNumber) || 'UNKNOWN';
            const formattedDateOfDeath = formatToMMM_DD_YYYY(formValues.dateOfDeath || formValues.formattedDateOfDeath);

            finalTitle = `[CASE #${year}-${caseNum}] ${decedentName} ((${decedentOOC})) | ${formattedDateOfDeath}`;
        }

        let currentAuthor = getCharacterName(gtaWorldUser);

        // Localhost override — use dev identity so OAuth names don't leak into prod data or Discord webhooks
        if (isLocalHost) {
            currentAuthor = 'GTAW Dev';
        }
        
        // --- EMERGENCY FALLBACK FOR authorName ---
        // Catch cases where OAuth is active but name sync is incomplete ('GTAW User')
        // We look for explicit employee names in formValues as a fallback truth.
        if (currentAuthor === 'GTAW User' || !currentAuthor) {
            const possibleAuthorFields = [
                'coronerEmployee', 'phmcEmployee', 'employeeName', 'staffName',
                'doctorName', 'examinerName', 'officerName'
            ];
            
            let foundFallback = null;
            for (const field of possibleAuthorFields) {
                if (formValues[field] && typeof formValues[field] === 'string' && formValues[field].trim().length > 3) {
                    foundFallback = formValues[field].trim();
                    break;
                }
            }
            
            // Second level fallback: First + Last name combination
            if (!foundFallback) {
                const firstName = formValues.coronerFirstName || formValues.phmcFirstName || formValues.firstName;
                const lastName = formValues.coronerLastName || formValues.phmcLastName || formValues.lastName;
                if (firstName && lastName) {
                    foundFallback = `${firstName} ${lastName}`.trim();
                }
            }

            if (foundFallback) {
                console.warn(`[useFormSaver] 🕵️ Author fallback triggered: Using "${foundFallback}" from form fields instead of "${currentAuthor || 'null'}".`);
                
                // Track this rare event via the Error Handler for debugging
                reportLogicalError("Author Name Fallback Triggered", "OAuth data was incomplete (GTAW User), using form values as fallback truth.", {
                    originalAuthor: currentAuthor || 'null',
                    fallbackName: foundFallback,
                    formId: selectedForm?.firebaseKey,
                    gtaWorldUser: gtaWorldUser ? {
                        username: gtaWorldUser.username,
                        id: gtaWorldUser.id,
                        hasFaction: !!gtaWorldUser.faction,
                        characterName: gtaWorldUser.characterName
                    } : 'null',
                    formValuesKeys: Object.keys(formValues)
                });

                currentAuthor = foundFallback;
            }
        }

        if (!currentAuthor || currentAuthor === 'GTAW User') {
            const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
            
            if (isLocalhost) {
                currentAuthor = currentAuthor || 'GTAW Dev';
                console.log(`[useFormSaver] 🛠️ Localhost detected: Allowing author "${currentAuthor}" for development.`);
            } else {
                if (!options.silent) {
                    showNotification('Cannot determine report author. Please ensure you are signed in and your name is correctly filled on the form.', 'error');
                }
                return { success: false, error: 'Cannot determine report author.' };
            }
        }

        const sanitizedAuthorId = comprehensiveSanitize(currentAuthor);
        const sanitizedKey = finalTitle.trim().replace(/[.#$[/ \]]+/g, '_') + '_' + Date.now();

        // ── Fix C: never persist blank employee identity ──
        // If the form's employee fields are empty but we have OAuth data,
        // resolve them from the roster right before saving. A saved report
        // with blank coronerEmployee/Rank/Badge is what shipped blanks to the
        // forum (Xavier Bogdanovic case). Resolution is authoritative at save
        // time (fresh from gtaWorldUser + factionListData), not dependent on
        // the async auto-fill effect having flushed into formValues.
        const dataToSave = { ...formValues };
        // Stale-vs-current build diagnostics: stamp which client bundle produced
        // this report so we can detect users on outdated builds.
        dataToSave.appBuild = getAppBuildId();
        if (gtaWorldUser && isGtaAuthenticated && selectedForm?.accessType) {
            const empType = selectedForm.accessType === 'Coroner' ? 'coroner' : 'phmc';
            const preEmployee = String(dataToSave[`${empType}Employee`] || '').trim();
            const preRank = String(dataToSave[`${empType}Rank`] || '').trim();
            const preBadge = String(dataToSave[`${empType}Badge`] || '').trim();
            const needsEmployee = !preEmployee;
            const needsRank = !preRank;
            const needsBadge = !preBadge;
            // Always resolve at save time (authoritative) so a WRONG/stale badge
            // already on the form is corrected — not just blanks filled. The
            // roster key is the only valid badge; a stale account id (e.g. 43132)
            // must be replaced with the roster key (e.g. 5573) when the stored
            // employee name matches the resolved roster record.
            const currentName = getCharacterName(gtaWorldUser);
            const usedMemo = !!(resolvedCredentials && resolvedCredentials.employeeName === currentName);
            const resolved = usedMemo
                ? resolvedCredentials
                : resolveEmployeeCredentials(gtaWorldUser, {
                    factionListData,
                    cleanRank: cleanRankText,
                });
            const employeeMatches = !!preEmployee && String(resolved?.employeeName || '').trim().toLowerCase() === preEmployee.toLowerCase();
            const badgeMismatch = employeeMatches && !!resolved?.badge && !!preBadge && preBadge !== String(resolved.badge).trim();
            const rankMismatch = employeeMatches && !!resolved?.rank && !!preRank && preRank !== String(resolved.rank).trim();
            if (needsEmployee || needsRank || needsBadge || badgeMismatch || rankMismatch) {
                const missingFields = [
                    needsEmployee && 'employee',
                    needsRank && 'rank',
                    needsBadge && 'badge',
                ].filter(Boolean);
                const oauthShape = getOAuthShapeFlags(gtaWorldUser);
                const diagBase = {
                    formId: selectedForm.firebaseKey,
                    formName: selectedForm.name || null,
                    reportKey: sanitizedKey,
                    reportAuthor: currentAuthor || null,
                    decedentName: dataToSave.decedentName || dataToSave.patientName || null,
                    accessType: selectedForm.accessType || null,
                    employeeType: empType,
                    source: 'useFormSaver',
                    uiPath: resolvedCredentials != null ? 'ui-new' : 'legacy-or-no-memo',
                    missingFields,
                    formValuesBefore: {
                        employee: preEmployee || null,
                        rank: preRank || null,
                        badge: preBadge || null,
                    },
                    matchedBy: resolved.matchedBy,
                    employeeName: resolved.employeeName || null,
                    oauthCharacterId: resolved.oauthCharacterId || null,
                    rosterKey: resolved.rosterKey || null,
                    rosterCount: factionListData.length,
                    hasRoster: factionListData.length > 0,
                    ...oauthShape,
                    resolvedFromMemo: usedMemo,
                    memoPresent: !!resolvedCredentials,
                    corrected: { badge: badgeMismatch, rank: rankMismatch },
                };
                if (resolved.employeeName) {
                    if (needsEmployee) dataToSave[`${empType}Employee`] = resolved.employeeName;
                    if (needsRank || rankMismatch) dataToSave[`${empType}Rank`] = resolved.rank;
                    if (needsBadge || badgeMismatch) dataToSave[`${empType}Badge`] = resolved.badge;
                    dataToSave[`${empType}Discord`] = resolved.discord;
                    dataToSave[`${empType}PHNumber`] = resolved.phNumber;
                    dataToSave[`${empType}FirstName`] = resolved.firstName;
                    dataToSave[`${empType}LastName`] = resolved.lastName;
                    console.warn(`[useFormSaver] Fix C credential merge applied for ${resolved.employeeName} (matchedBy: ${resolved.matchedBy}) ${jstr({ missingFields, corrected: { badge: badgeMismatch, rank: rankMismatch }, appBuild: dataToSave.appBuild || null })}`);
                    reportLogicalError("CredentialFallbackApplied", "Save-time credential backfill from OAuth/roster", {
                        ...diagBase,
                        savedEmployee: dataToSave[`${empType}Employee`] || null,
                        savedRank: dataToSave[`${empType}Rank`] || null,
                        savedBadge: dataToSave[`${empType}Badge`] || null,
                        stillMissing: [
                            !String(dataToSave[`${empType}Employee`] || '').trim() && 'employee',
                            !String(dataToSave[`${empType}Rank`] || '').trim() && 'rank',
                            !String(dataToSave[`${empType}Badge`] || '').trim() && 'badge',
                        ].filter(Boolean),
                    });
                } else {
                    console.warn(`[useFormSaver] Credential backfill needed but resolver returned no employeeName ${jstr({ formId: diagBase.formId, matchedBy: diagBase.matchedBy, rosterCount: diagBase.rosterCount, hasRoster: diagBase.hasRoster })}`);
                    reportLogicalError("CredentialFallbackFailed", "Save-time credential backfill could not resolve employee from OAuth/roster", {
                        ...diagBase,
                        savedEmployee: dataToSave[`${empType}Employee`] || null,
                        savedRank: dataToSave[`${empType}Rank`] || null,
                        savedBadge: dataToSave[`${empType}Badge`] || null,
                        stillMissing: missingFields,
                    });
                }
            }
        }

        // ── Multi-recipient normalization ──
        // Canonicalize additionalRecipients at save time (trim, drop empties,
        // dedupe vs the primary, cap at 4 extras). The editor already enforces
        // this, but restores/migrations can carry stale shapes.
        if (Array.isArray(dataToSave.additionalRecipients)) {
            dataToSave.additionalRecipients = normalizeRecipients({
                requestingOfficer: formValues.requestingOfficer ?? formValues.requesting_officer ?? formValues.officerName ?? '',
                department: formValues.department ?? formValues.requestingOfficerDepartment ?? '',
                additionalRecipients: dataToSave.additionalRecipients,
            }).slice(1);
            if (dataToSave.additionalRecipients.length === 0) delete dataToSave.additionalRecipients;
        }

        // ── Edit & Repost / DEBUG Fix Broken Deploys: apply changes to an
        // already-deployed report in place ──
        // The ME/supervisor fixed the form after a deploy; instead of
        // enqueueing a fresh deploy, write the updated data + BBCode and queue a
        // `reportEdits` request that the bot worker applies to the original
        // forum post (no duplicate post). `author` targets the original
        // employee's scheduledReports record when a supervisor edits someone
        // else's report via the debug menu.
        const editTarget = options.debugDeployReport || options.editDeployedReport;
        if (editTarget) {
            const editAuthor = comprehensiveSanitize(editTarget.author || sanitizedAuthorId);
            const editKey = editTarget.key;
            if (!editKey) {
                return { success: false, error: 'Missing edit report key.' };
            }
            const isDebug = !!options.debugDeployReport;
            if (isDebug) {
                // RTDB rules only let a user write their OWN scheduledReports/
                // reportEdits namespace. Cross-author debug edits therefore
                // travel in the request payload under the signed-in user's
                // reportEdits path; the bot applies them to targetAuthor/targetKey.
                const queueAuthor = sanitizedAuthorId;
                const queueKey = editAuthor !== queueAuthor ? `${editAuthor}__${editKey}` : editKey;
                await set(ref(database, `reportEdits/${queueAuthor}/${queueKey}`), {
                    status: 'requested',
                    debug: true,
                    targetAuthor: editAuthor,
                    targetKey: editKey,
                    originalKey: finalTitle,
                    formId: selectedForm?.firebaseKey || editTarget.formId || '',
                    data: sanitizeForFirebase(dataToSave),
                    bbCode,
                    ...(editTarget.deployUrl ? { deployUrl: editTarget.deployUrl } : {}),
                    requestedAt: new Date().toISOString(),
                    requestedBy: gtaWorldUser?.username || currentAuthor || 'unknown',
                    debugBy: currentAuthor || '',
                });
                console.warn(`[useFormSaver] DEBUG deploy queued under ${queueAuthor}/${queueKey} -> target ${editAuthor}/${editKey}`);
                return { success: true, editQueued: true, message: 'DEBUG edit requested' };
            }
            await update(ref(database, `scheduledReports/${editAuthor}/${editKey}`), {
                data: sanitizeForFirebase(dataToSave),
                originalKey: finalTitle,
                ...(selectedForm?.firebaseKey || editTarget.formId
                    ? { formId: editTarget.formId || selectedForm.firebaseKey }
                    : {}),
                updatedAt: Date.now(),
                deployMessage: 'Edit queued — the bot will update the forum post in place.',
            });
            await set(ref(database, `scheduledReportsBBCode/${editAuthor}/${editKey}`), {
                bbCode,
                ...(options.bbcodeVariants ? { variants: sanitizeForFirebase(options.bbcodeVariants) } : {}),
                updatedAt: Date.now(),
            });
            await set(ref(database, `reportEdits/${editAuthor}/${editKey}`), {
                status: 'requested',
                requestedAt: new Date().toISOString(),
                requestedBy: gtaWorldUser?.username || currentAuthor || 'unknown',
            });
            console.warn(`[useFormSaver] Edit & Repost queued for ${editAuthor}/${editKey}`);
            return { success: true, editQueued: true, message: 'Edit requested' };
        }

        const reportDataToSave = {
            formId: selectedForm.firebaseKey,
            formName: selectedForm.name,
            data: sanitizeForFirebase(dataToSave),
            timestamp: Date.now(),
            originalKey: finalTitle,
            authorName: currentAuthor,
            legacy: false,
            ...(deployTrackedForms.includes(selectedForm.firebaseKey) && { hasdeployed: false }),
            ...(isLocalHost && { _devMode: true }),
        };

        // Add GTAW Auth data if available
        if (isGtaAuthenticated && gtaWorldUser) {
            reportDataToSave.gtawUsername = gtaWorldUser.username;
            reportDataToSave.gtawCharacterId = getCharacterID(gtaWorldUser);
            reportDataToSave.gtawCharacterName = getCharacterName(gtaWorldUser);
            reportDataToSave.gtawSyncTimestamp = new Date().toISOString();
        }

        // Add Coroner Report specific metadata
        if (selectedForm.firebaseKey === 'coroner-report') {
            reportDataToSave.isCK = formValues.typeOfDeath === 'CK';
            reportDataToSave.processed = !!formValues.processed;
        }

        // ── Pre-save validation: ensure BBCode matches the form ──
        // Catches cases where the user switched forms without re-generating BBCode.
        if (deployTrackedForms.includes(selectedForm.firebaseKey)) {
            const formLabel = selectedForm.name || '';
            const formIdLabel = selectedForm.firebaseKey || '';
            // Check that the finalTitle at least references the form type, not a completely different form
            const titleLower = finalTitle.toLowerCase();
            const mismatch = (
                (formIdLabel === 'coroner_email' && titleLower.includes('mass fatality')) ||
                (formIdLabel === 'coroner_email' && titleLower.includes('multi fatality')) ||
                (formIdLabel === 'coroner-report' && titleLower.includes('coroner email'))
            );
            if (mismatch) {
                const msg = `Title "${finalTitle}" doesn't match form "${formLabel}". Please generate BBCode first.`;
                console.warn(`[useFormSaver] ⚠️ ${msg}`);
                if (!options.silent) {
                    showNotification(msg, 'error', 8000);
                }
                return { success: false, error: 'Title/form mismatch' };
            }
        }

        // Determine deploy path and consent for this form type
        const isDeployTracked = deployTrackedForms.includes(selectedForm.firebaseKey);
        const storedConsent = isDeployTracked
            ? await checkConsentDirect(firebaseUid, selectedForm.firebaseKey)
            : false;
        // Reduced permissions: non-members never enter the deploy queue, even
        // with a stale opt-in on file — their saves stay standard reports.
        // (Localhost keeps full behavior so deploy flows stay testable.)
        const hasConsent = storedConsent && (isLocalHost || isFactionMember);
        const consentDowngraded = storedConsent && !isLocalHost && !isFactionMember;

        const reportBasePath = getReportBasePath(selectedForm.firebaseKey, hasConsent);
        const bbCodeBasePath = getBBCodeBasePath(selectedForm.firebaseKey, hasConsent);
        const reportPath = `${reportBasePath}/${sanitizedAuthorId}/${sanitizedKey}`;
        const bbCodePath = `${bbCodeBasePath}/${sanitizedAuthorId}/${sanitizedKey}`;

        // ── Duplicate-report check (Tier 1: photo-URL overlap OR metadata triple) ──
        // Warn-never-block: skipped for edits (intentional re-saves) and silent
        // flows (no user present to answer). Fail-open: list failure saves normally.
        // Matching lives in utils/duplicateCheck (pure, unit-tested).
        if (!options.editDeployedReport && !options.silent) {
            let dupMatch = null;
            try {
                const dupList = await triggerListSavedReports({ author: sanitizedAuthorId, limit: 10 });
                const candidates = Array.isArray(dupList?.reports) ? dupList.reports : [];
                dupMatch = findDuplicateCandidate(
                    { formId: selectedForm.firebaseKey, key: sanitizedKey, data: reportDataToSave?.data },
                    candidates
                );
            } catch (dupErr) {
                console.warn('[useFormSaver] Duplicate check unavailable, saving normally:', dupErr?.message || dupErr);
                dupMatch = null;
            }
            if (dupMatch) {
                const when = dupMatch.timestamp
                    ? new Date(dupMatch.timestamp).toLocaleString()
                    : 'recently';
                const proceed = await new Promise((resolve) => {
                    showNotification(
                        `Possible duplicate of "${String(dupMatch.title).slice(0, 80)}" (saved ${when}, ${dupMatch.reason}).`,
                        'warning',
                        0,
                        { actions: [
                            { label: 'Save anyway', handler: (id) => { removeNotification(id); resolve(true); } },
                            { label: 'View existing', handler: () => {
                                window.dispatchEvent(new CustomEvent('phmc-open-saved-report', {
                                    detail: { author: sanitizedAuthorId, key: dupMatch.key },
                                }));
                            } },
                            { label: 'Cancel', handler: (id) => { removeNotification(id); resolve(false); } },
                        ] }
                    );
                });
                if (!proceed) {
                    showNotification('Save cancelled — possible duplicate kept as draft in the form.', 'info');
                    return { success: false, error: 'cancelled-duplicate' };
                }
                reportDataToSave.duplicateOverrideOf = dupMatch.key;
            }
        }

        try {
            const isVpsReport = !isLocalHost && reportBasePath === 'newSavedReports';
            let promises;
            if (isVpsReport) {
                // Normal saved reports now live in morgue-api. Deployment-tracked
                // reports remain in scheduledReports for the bot queue.
                promises = [triggerSaveSavedReport({
                    author: sanitizedAuthorId,
                    key: sanitizedKey,
                    report: reportDataToSave,
                    bbCode,
                })];
            } else {
                const reportRef = ref(database, reportPath);
                const bbCodeRef = ref(database, bbCodePath);
                promises = [set(reportRef, reportDataToSave)];
                if (bbCodeBasePath === 'scheduledReportsBBCode' || bbCodeBasePath === 'dev-reports-bbcode') {
                    // Multi-recipient variants ride alongside the base BBCode —
                    // one personalized copy per extra officer, rendered at save.
                    promises.push(set(bbCodeRef, {
                        bbCode,
                        ...(options.bbcodeVariants ? { variants: sanitizeForFirebase(options.bbcodeVariants) } : {}),
                    }));
                } else {
                    // Legacy BBCode proxy retired (3b-11): unified report+BBCode
                    // save covers this path (localhost dev for non-deploy forms).
                    // Fail closed with a user-visible error.
                    promises.push(
                        triggerSaveSavedReport({ author: sanitizedAuthorId, key: sanitizedKey, report: reportDataToSave, bbCode }).catch((bbCodeError) => {
                            const msg = `BBCode save failed (${bbCodeError?.message || 'VPS store unavailable'}). Report NOT saved — please retry.`;
                            if (!options.silent) showNotification(msg, 'error', 8000);
                            throw new Error(msg);
                        })
                    );
                }
            }

            if (selectedForm.firebaseKey === 'coroner-report' && reportDataToSave.isCK && !reportDataToSave.processed) {
                 const ckRef = ref(database, `unprocessedCKs/${sanitizedKey}`);
                 promises.push(set(ckRef, {
                    reportPath: reportPath,
                    authorId: sanitizedAuthorId,
                    reportKey: sanitizedKey,
                    decedentName: formValues.decedentName || 'Unknown',
                    decedentOOC: formValues.decedentOOC || 'Unknown',
                    dateOfDeath: formValues.dateTime || new Date().toISOString(),
                    timestamp: Date.now()
                 }));
            }

            // Handle Mass Fatality CKs
            const isMassFatality = selectedForm.firebaseKey === 'mass-ftality-test' || 
                                 selectedForm.id === 'mass-fatality' || 
                                 selectedForm.name?.toLowerCase().includes('mass fatality');

            if (isMassFatality && Array.isArray(formValues.decedents)) {
                formValues.decedents.forEach((dec, index) => {
                    if (dec.typeOfDeath === 'CK' && !dec.processed) {
                        const ckRef = ref(database, `unprocessedCKs/${sanitizedKey}_${index}`);
                        promises.push(set(ckRef, {
                            reportPath: reportPath,
                            authorId: sanitizedAuthorId,
                            reportKey: sanitizedKey,
                            decedentIndex: index,
                            decedentName: dec.decedentName || 'Unknown',
                            decedentOOC: dec.decedentOOC || 'Unknown',
                            dateOfDeath: dec.pronouncedTimeOfDeath || formValues.dateTime || new Date().toISOString(),
                            timestamp: Date.now(),
                            isMassFatality: true
                        }));
                    }
                });
            }

            await Promise.all(promises);

            // Short share code for `#/r/` links — assigned once, best-effort
            // and never fatal: a missing code only means the embed + result
            // fall back to long links.
            let shareCode = null;
            try {
                shareCode = await ensureShareCode({
                    author: sanitizedAuthorId, key: sanitizedKey,
                    formId: selectedForm?.firebaseKey || '',
                    // The saver owns this report, so the author-scoped reverse
                    // index accepts a direct write — skip the callable.
                    preferLocal: true,
                });
            } catch { /* index unavailable — long links still work */ }

            // Deployment-tracked reports stay in scheduledReports for the bot
            // queue — but the migration UI's live records/LEO feeds read the
            // VPS saved-report store. Mirror the canonical record there too,
            // otherwise a queued save is invisible to every other user (and to
            // the author's own feed) until someone manually migrates it. The
            // VPS write bumps appMetadata/reportsDataVersion, which refreshes
            // other clients' IndexedDB feed caches. Best-effort: the queue
            // entry is authoritative for deployment, so never fail the save.
            if (!isLocalHost && reportBasePath === 'scheduledReports') {
                triggerSaveSavedReport({
                    author: sanitizedAuthorId,
                    key: sanitizedKey,
                    report: reportDataToSave,
                    bbCode,
                }).catch((mirrorError) => {
                    console.warn(`[useFormSaver] VPS live-record mirror failed: ${mirrorError?.message || mirrorError}`);
                });
            }

            if (!options.silent) {
                showNotification(`Report "${finalTitle}" saved successfully!`, 'save');
                if (consentDowngraded) {
                    showNotification('Saved as a standard report — auto-deploy is for faction members.', 'info');
                }
            }

            // ── Post-save credential verification (background, non-blocking) ──
            // Optimistic UX: the user already has success. This re-resolves
            // credentials FRESH (bypassing the memo) against the roster and
            // self-heals the saved report if blanks/stale values slipped
            // through. Silent unless it corrects something. Never throws.
            const verifySavedCredentials = async () => {
                try {
                    if (!gtaWorldUser || !isGtaAuthenticated || !selectedForm?.accessType) return;
                    const vEmpType = selectedForm.accessType === 'Coroner' ? 'coroner' : 'phmc';
                    const savedEmp = String(dataToSave[`${vEmpType}Employee`] || '').trim();
                    const savedRank = String(dataToSave[`${vEmpType}Rank`] || '').trim();
                    const savedBadge = String(dataToSave[`${vEmpType}Badge`] || '').trim();

                    // Fresh resolve (bypass memo) against in-memory roster — zero extra reads.
                    let roster = Array.isArray(factionListData) ? factionListData : [];
                    let fresh = resolveEmployeeCredentials(gtaWorldUser, { factionListData: roster, cleanRank: cleanRankText });
                    let rosterRefreshed = false;
                    // Roster missing + saved creds incomplete → one-time roster
                    // re-read, then re-resolve. Single RTDB read, only when needed.
                    if (roster.length === 0 && (!savedEmp || !savedRank || !savedBadge)) {
                        try {
                            const snap = await get(ref(database, 'factions/364/members'));
                            const members = snap.val() || {};
                            roster = Object.entries(members).map(([charId, m]) => ({
                                ...(m || {}),
                                characterId: m?.characterId || charId,
                                _rosterKey: charId,
                                name: m?.characterName || m?.name || 'Unknown',
                                rank: m?.rank || '',
                            }));
                            rosterRefreshed = true;
                            fresh = resolveEmployeeCredentials(gtaWorldUser, { factionListData: roster, cleanRank: cleanRankText });
                        } catch (e) {
                            console.warn(`[useFormSaver] Verify roster re-read failed: ${e?.message || e}`);
                        }
                    }

                    const vBase = {
                        formId: selectedForm.firebaseKey,
                        reportKey: sanitizedKey,
                        matchedBy: fresh?.matchedBy || 'none',
                        rosterSize: roster.length,
                        rosterRefreshed,
                        appBuild: dataToSave.appBuild || null,
                    };

                    if (!fresh?.employeeName) {
                        Sentry.addBreadcrumb?.({ category: 'verify', message: 'Verify skipped — unresolvable', level: 'info', data: vBase });
                        return;
                    }

                    // Same rules as Fix C: fill blanks; correct rank/badge only
                    // when the saved employee matches the resolved user (never
                    // overwrite a deliberately different name on shared reports).
                    const empMatch = !!savedEmp && savedEmp.toLowerCase() === String(fresh.employeeName).trim().toLowerCase();
                    const needEmp = !savedEmp;
                    const needRank = !savedRank || (empMatch && !!fresh.rank && savedRank !== String(fresh.rank).trim());
                    const needBadge = !savedBadge || (empMatch && !!fresh.badge && savedBadge !== String(fresh.badge).trim());

                    if (!needEmp && !needRank && !needBadge) {
                        Sentry.addBreadcrumb?.({ category: 'verify', message: 'Credentials verified OK', level: 'info', data: { ...vBase, employee: savedEmp } });
                        console.log(`[useFormSaver] Verify OK for ${fresh.employeeName} (matchedBy: ${fresh.matchedBy}) ${jstr({ rosterSize: roster.length })}`);
                        return;
                    }

                    // Self-heal: patch the saved report (RTDB paths only — the
                    // VPS payload was already corrected pre-send, so nothing to
                    // patch there).
                    const patch = {};
                    if (needEmp) patch[`${vEmpType}Employee`] = fresh.employeeName;
                    if (needRank && fresh.rank) patch[`${vEmpType}Rank`] = fresh.rank;
                    if (needBadge && fresh.badge) patch[`${vEmpType}Badge`] = fresh.badge;
                    if (Object.keys(patch).length > 0 && !isVpsReport) {
                        await update(ref(database, `${reportPath}/data`), patch);
                    }
                    Sentry.addBreadcrumb?.({
                        category: 'verify',
                        message: 'Credentials corrected post-save',
                        level: 'warning',
                        data: { ...vBase, corrected: Object.keys(patch), before: { employee: savedEmp || null, rank: savedRank || null, badge: savedBadge || null } },
                    });
                    console.warn(`[useFormSaver] Verify corrected post-save for ${fresh.employeeName} ${jstr({ corrected: Object.keys(patch), before: { employee: savedEmp || null, rank: savedRank || null, badge: savedBadge || null } })}`);
                    if (!options.silent) {
                        showNotification('Employee credentials verified and updated.', 'check-circle');
                    }
                } catch (err) {
                    console.warn(`[useFormSaver] Post-save credential verification skipped: ${err?.message || err}`);
                }
            };
            verifySavedCredentials().catch(() => {});

            // Webhook Logging
            try {
                const webhookPayload = {
                    author: currentAuthor,
                    reportKey: sanitizedKey,
                    originalKey: finalTitle,
                    formId: selectedForm.firebaseKey,
                    formName: selectedForm.name,
                    hasGtawData: !!(isGtaAuthenticated && gtaWorldUser),
                };

                if (isGtaAuthenticated && gtaWorldUser) {
                    webhookPayload.gtawUsername = gtaWorldUser.username;
                    webhookPayload.gtawCharacterId = getCharacterID(gtaWorldUser);
                    webhookPayload.gtawCharacterName = getCharacterName(gtaWorldUser);
                }

                // Include Requesting Officer if it's a Coroner Report and one was requested
                if (selectedForm.firebaseKey === 'coroner-report' && (formValues.ReportRequested === true || formValues.ReportRequested === 'true')) {
                    webhookPayload.requestingOfficer = formValues['Requesting Officer'] || formValues.requestingOfficer || 'N/A';
                    
                    const deptVal = formValues.department;
                    webhookPayload.department = (typeof deptVal === 'object' && deptVal !== null) ? (deptVal.label || deptVal.value) : deptVal;
                }

                const isDeathRecord = selectedForm.firebaseKey === 'death_record';
                const shortUrl = shareCode ? buildShortReportUrl(shareCode) : '';
                const discordPayload = {
                    embeds: [{
                        title: isDeathRecord ? '💀 Death Record Saved (CK)' : 'Report Saved',
                        description: isDeathRecord 
                            ? `**A CK report has been posted, review and upload the Death Record to PHMC Forums.**\nSaved by **${webhookPayload.author}**.`
                            : `A new report has been saved by **${webhookPayload.author}**.`,
                        color: isDeathRecord ? 15548997 : 5814783,
                        fields: [
                            { name: 'Author', value: webhookPayload.author, inline: true },
                            { name: 'Form Name', value: webhookPayload.formName, inline: true },
                            { name: 'Report Title', value: `\`${webhookPayload.originalKey}\``, inline: false },
                            ...(shortUrl ? [{ name: 'Report Link', value: shortUrl, inline: false }] : []),
                        ],
                        timestamp: new Date().toISOString(),
                        footer: {
                            text: `FormID: ${webhookPayload.formId}${shareCode ? ` · r/${shareCode}` : ''} | Build: ${getAppBuildId() || 'unknown'}`
                        }
                    }]
                };

                if (webhookPayload.hasGtawData) {
                    discordPayload.embeds[0].fields.push(
                        { name: 'GTAW Identity', value: `${webhookPayload.gtawUsername} · ${webhookPayload.gtawCharacterName} (${webhookPayload.gtawCharacterId})`, inline: true },
                    );
                }
                if (webhookPayload.requestingOfficer) {
                    discordPayload.embeds[0].fields.push({ name: 'Requesting Officer', value: webhookPayload.requestingOfficer, inline: true });
                }
                if (webhookPayload.department) {
                    discordPayload.embeds[0].fields.push({ name: 'Department', value: webhookPayload.department, inline: true });
                }
                // Multi-recipient: surface the extra officers on the save
                // notice so it's obvious the report fans out beyond primary.
                const savedExtras = normalizeRecipients(formValues).slice(1);
                if (savedExtras.length > 0) {
                    discordPayload.embeds[0].fields.push({
                        name: `Additional Officers (${savedExtras.length})`,
                        value: savedExtras.map((r) => r.department ? `${r.officer} (${r.department})` : r.officer).join(', ').slice(0, 1000),
                        inline: false,
                    });
                }

                triggerWebhookProxy('forms', discordPayload).catch(error => {
                    console.error("Error sending webhook to Discord:", error);
                    Sentry.captureException(error, { extra: { context: 'saveReport - Discord Webhook' } });
                });
            } catch (err) {
                console.error("Fatal error constructing or sending Discord webhook.", err);
                Sentry.captureException(err, { extra: { context: 'saveReport - Webhook' } });
            }

            // ── Body Tampered incident logging ──
            // P1 (c) cost plan: previously one alert webhook PER ticked field.
            // Now a single collapsed alert listing all ticked fields (1 invocation).
            try {
                const bodyTamperedFields = (selectedForm.fields || []).filter(f => f.type === 'body_tampered' && formValues[f.name]);
                if (bodyTamperedFields.length > 0) {
                    // Requesting officer details (if present) so the alert identifies who requested the report
                    const reqOfficer = formValues['Requesting Officer'] || formValues.requestingOfficer || '';
                    const reqDeptVal = formValues.department || formValues.requestingOfficerDepartment;
                    const reqDept = (typeof reqDeptVal === 'object' && reqDeptVal !== null) ? (reqDeptVal.label || reqDeptVal.value) : reqDeptVal;
                    const tamperedLines = bodyTamperedFields.map((btField) => {
                        const btReasonKey = btField.associatedInputField?.name || `${btField.name || 'bodyTampered'}Reason`;
                        const btReason = formValues[btReasonKey] || 'No reason provided';
                        return `• ${btField.name}: ${btReason}`;
                    }).join('\n').slice(0, 900);
                    const btFields = [
                        { name: 'Report Title', value: `\`${finalTitle}\``, inline: false },
                        { name: 'Submitter', value: currentAuthor, inline: true },
                        { name: 'Body Tampered', value: `Yes (${bodyTamperedFields.length})`, inline: true },
                        { name: 'Fields / Reasons', value: tamperedLines || 'n/a', inline: false },
                    ];
                    if (reqOfficer) {
                        btFields.push({ name: 'Requesting Officer', value: reqOfficer, inline: true });
                        if (reqDept) btFields.push({ name: 'Requesting Department', value: reqDept, inline: true });
                    }
                    const btPayload = {
                        embeds: [{
                            title: 'Body Tampered Alert',
                            description: 'A report has been saved with the **Body Tampered** flag set.',
                            color: 0xE5566B,
                            fields: btFields,
                            timestamp: new Date().toISOString(),
                            footer: { text: `FormID: ${selectedForm.firebaseKey} | ReportKey: ${sanitizedKey}` }
                        }]
                    };
                    triggerWebhookProxy('forms', btPayload).catch(error => {
                        console.error("Error sending Body Tampered webhook to Discord:", error);
                        Sentry.captureException(error, { extra: { context: 'saveReport - Body Tampered Webhook' } });
                    });
                }
            } catch (err) {
                console.error("Fatal error constructing or sending Body Tampered webhook.", err);
                Sentry.captureException(err, { extra: { context: 'saveReport - Body Tampered Webhook' } });
            }

            return { success: true, reportKey: sanitizedKey, authorId: sanitizedAuthorId, reportPath, originalKey: finalTitle, shareCode };

        } catch (error) {
            console.error("Error saving new report to Firebase:", error);
            Sentry.captureException(error, {
                extra: {
                    context: 'useFormSaver - saveReport',
                    formId: selectedForm?.firebaseKey,
                    formName: selectedForm?.name,
                    reportPath: `${reportBasePath}/${sanitizedAuthorId}/${sanitizedKey}`,
                    firebaseUid,
                    hasConsent,
                    isDeployTracked,
                    isLocalHost,
                    userAgent: navigator.userAgent,
                },
            });
            // Fire Discord webhook for save failures (Sentry is returning 404).
            // SECURITY: route via the server-side proxy — never put a webhook
            // URL in browser code (VITE_ vars bake into the public bundle).
            try {
                await triggerWebhookProxy('dev', {
                    embeds: [{
                        title: 'Report Save Failed',
                        description: `**Form:** ${selectedForm?.name || 'Unknown'}\n**Error:** ${error.message || 'Unknown'}\n**Code:** ${error.code || 'N/A'}`,
                        color: 0xdc3545,
                        timestamp: new Date().toISOString(),
                    }],
                });
            } catch (err) { console.warn('[WARN] useFormSaver: failure webhook not delivered, user already notified', err); }
            if (!options.silent) {
                showNotification('Something went wrong while saving the report.', 'error');
            }
            return { success: false, error: error.message };
        }
    }, [gtaWorldUser, isGtaAuthenticated, showNotification, removeNotification, factionListData, resolvedCredentials, firebaseUid, validateMembership, isFactionMember]);

    return { saveReport, validateMembership };
};
