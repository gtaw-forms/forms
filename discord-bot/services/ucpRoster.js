/**
 * ucpRoster.js — fetch the PHMC faction roster from the new UCP on the VPS.
 *
 * The Cloud Function used to fetch ucp.gta.world directly with cookies stored
 * in RTDB (factions/364/ucp_auth_state). Those cookies expire, and after the
 * 2026-11 UCP overhaul the login is passkey-based, so the credential-bound
 * fetch belongs here, where the bot's UCP session and passkey live.
 *
 * - Normal path: one HTTPS GET with the saved storageState cookies.
 * - If the session is dead (redirect to /login or no roster), it performs a
 *   passkey login with the enrolled credential and retries once.
 * - Cached in memory for 10 minutes so a manual sync spam doesn't log in each
 *   time.
 */
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'fs';

const STATE_PATH = '/root/.phmc-ucp-state.json';
const CRED_PATH = '/root/.phmc-ucp-passkey.json';
const ROSTER_URL = 'https://ucp.gta.world/en/factions/364?members_direction=desc&members_page=1&members_per_page=1000&members_sort=rank&tab=members';
const CACHE_MS = 10 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let cache = { at: 0, data: null };

/** Pull the Inertia page object out of a rendered UCP page. */
export function extractInertiaPage(html) {
  const m = String(html || '').match(/<script[^>]*\bdata-page\b[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function stateCookies() {
  try {
    const state = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return (state.cookies || []).filter((c) => c && c.name && String(c.domain || '').includes('gta.world'));
  } catch { return []; }
}

function saveState(cookies) {
  // Merge into the existing storageState shape so anything else stored stays.
  let state = { cookies: [], origins: [] };
  try { state = JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fresh */ }
  state.cookies = cookies && cookies.length ? cookies : state.cookies;
  writeFileSync(STATE_PATH, JSON.stringify(state));
  try { chmodSync(STATE_PATH, 0o600); } catch { /* ignore */ }
}

async function fetchWithCookies() {
  const cookies = stateCookies();
  if (cookies.length === 0) return { ok: false, reason: 'no saved UCP cookies' };
  const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  let res;
  try {
    res = await fetch(ROSTER_URL, {
      headers: { Cookie: header, 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-GB,en;q=0.9' },
      redirect: 'follow'
    });
  } catch (e) {
    return { ok: false, reason: `fetch failed: ${e.message}` };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: `HTTP ${res.status}` };
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  if (/\/login(?:$|[?#])/i.test(res.url || '')) return { ok: false, reason: 'redirected to /login' };
  const html = await res.text();
  const page = extractInertiaPage(html);
  if (!page || page.component === 'auth/login') return { ok: false, reason: 'login page returned' };
  const roster = page?.props?.roster;
  if (!Array.isArray(roster) || roster.length === 0) return { ok: false, reason: 'roster missing from page' };
  return {
    ok: true,
    page,
    roster,
    memberCount: page?.props?.faction?.memberCount ?? null,
    rosterTable: page?.props?.rosterTable ?? null
  };
}

/** Passkey login: re-establish the UCP session with the enrolled credential. */
async function passkeyLogin() {
  if (!existsSync(CRED_PATH)) return { ok: false, reason: 'no enrolled passkey credential on the VPS' };
  const cred = JSON.parse(readFileSync(CRED_PATH, 'utf8'));
  const c = (cred.credentials || [])[0];
  if (!c) return { ok: false, reason: 'credential file has no credentials' };

  let pw = null;
  for (const spec of ['playwright', 'playwright-core']) {
    try { pw = await import(spec); break; } catch { /* next */ }
  }
  if (!pw) return { ok: false, reason: 'playwright unavailable' };

  const browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const ctx = await browser.newContext({ locale: 'en-GB', viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    const client = await ctx.newCDPSession(page);
    await client.send('WebAuthn.enable');
    const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
    });
    await client.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: c.credentialId,
        isResidentCredential: c.isResidentCredential,
        rpId: c.rpId,
        privateKey: c.privateKey,
        userHandle: c.userHandle,
        signCount: c.signCount || 0
      }
    });

    await page.goto('https://ucp.gta.world/en/login', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForSelector('input[type=password]', { timeout: 30000 });
    const clicked = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => /passkey/i.test(x.innerText || ''));
      if (!b) return false;
      b.click();
      return true;
    });
    if (!clicked) return { ok: false, reason: 'passkey button not found' };
    await page.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(4000);
    if (!/\/dashboard/.test(page.url())) return { ok: false, reason: `passkey login landed on ${page.url().slice(0, 80)}` };

    const state = await ctx.storageState();
    saveState(state.cookies);
    return { ok: true };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * @param {{force?: boolean}} opts
 * @returns {Promise<{ok:true, fetchedAt:string, memberCount:number|null, rosterTable:object|null, roster:Array, cached:boolean}>}
 */
export async function getFactionRoster({ force = false } = {}) {
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.data, cached: true };
  }

  let attempt = await fetchWithCookies();
  let loggedIn = false;
  if (!attempt.ok) {
    console.warn(`[UCP-ROSTER] Session unusable (${attempt.reason}) — attempting passkey login`);
    const login = await passkeyLogin().catch((e) => ({ ok: false, reason: e.message }));
    if (!login.ok) throw new Error(`UCP session expired and passkey login failed: ${login.reason}`);
    loggedIn = true;
    attempt = await fetchWithCookies();
  }
  if (!attempt.ok) throw new Error(`UCP roster fetch failed: ${attempt.reason}`);

  const data = {
    ok: true,
    fetchedAt: new Date().toISOString(),
    memberCount: attempt.memberCount,
    rosterTable: attempt.rosterTable,
    roster: attempt.roster,
    cached: false,
    loggedIn
  };
  cache = { at: Date.now(), data };
  return data;
}

export const UCP_ROSTER_URL = ROSTER_URL;
