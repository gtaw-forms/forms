import { sentryVitePlugin } from "@sentry/vite-plugin";
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

let gitSha = 'unknown';
try {
  gitSha = execSync('git rev-parse --short=7 HEAD').toString().trim();
} catch (e) {
  console.warn('[vite] Could not determine git commit SHA:', e.message);
}

// ── Localhost morgue dev path ─────────────────────────────────────────────
// The production path is the getMorgueRecords Cloud Function, which requires a
// signed-in Firebase user and only allows listed browser origins. Localhost
// dev often runs unsigned-in, so the dev server proxies /dev-morgue to the VPS
// morgue-api over Tailscale instead, injecting the read key SERVER-SIDE. The
// key never reaches the browser and nothing in production is loosened.
//
// Key resolution order: PHMC_MORGUE_API_KEY (root .env), then the first key in
// discord-bot/.env's MORGUE_API_KEYS (gitignored). No key = proxy disabled.
function readBotMorgueKey() {
  try {
    const p = resolve(process.cwd(), 'discord-bot/.env');
    if (!existsSync(p)) return '';
    const text = readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith('MORGUE_API_KEYS='));
    if (!line) return '';
    const raw = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '');
    return raw.split(',')[0].trim();
  } catch {
    return '';
  }
}

// ── Localhost auth-bypass data proxy (dev server only) ────────────────────
// The `?dev=1` / VITE_DEV_BYPASS_AUTH=1 bypass skips the login wall, but without
// a Firebase user the RTDB root read (`auth != null`) fails. This middleware
// reads a small whitelist of read-only nodes with the local admin key so the
// bypass session gets real forms / select options / rosters. It only runs in
// the Vite dev server (never in a build) and only binds localhost.
const DEV_RTDB_ROOTS = new Set(['forms', 'forms_staging', 'selectOptions', 'factions', 'agencies', 'lscc', 'verified_admins', 'appMetadata']);
function devRtdbProxy() {
  let dbPromise = null;
  const getDb = () => {
    if (!dbPromise) {
      dbPromise = (async () => {
        const keyPath = resolve(process.cwd(), 'firebase-admin-key.json');
        if (!existsSync(keyPath)) throw new Error('firebase-admin-key.json not found — dev RTDB proxy unavailable');
        const req = createRequire(resolve(process.cwd(), 'functions/package.json'));
        const { initializeApp, cert, getApps } = req('firebase-admin/app');
        const { getDatabase } = req('firebase-admin/database');
        const key = JSON.parse(readFileSync(keyPath, 'utf8'));
        const app = getApps().find((a) => a.name === 'dev-rtdb-proxy')
          || initializeApp({
            credential: cert(key),
            databaseURL: 'https://gtaw-forms-default-rtdb.europe-west1.firebasedatabase.app',
          }, 'dev-rtdb-proxy');
        return getDatabase(app);
      })();
    }
    return dbPromise;
  };
  return {
    name: 'phmc-dev-rtdb-proxy',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url || '';
        if (!url.startsWith('/dev-rtdb/')) return next();
        try {
          const nodePath = decodeURIComponent(url.slice('/dev-rtdb/'.length).split('?')[0]).replace(/^\/+|\/+$/g, '');
          const root = nodePath.split('/')[0];
          if (!nodePath || !DEV_RTDB_ROOTS.has(root) || !/^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_-]+)*$/.test(nodePath)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Path not allowed' }));
            return;
          }
          const db = await getDb();
          const snap = await db.ref(nodePath).once('value');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(snap.exists() ? snap.val() : null));
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err?.message || 'dev RTDB proxy failed' }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const devMorgueKey = String(env.PHMC_MORGUE_API_KEY || '').trim() || readBotMorgueKey();
  const devMorgueTarget = String(env.PHMC_MORGUE_DEV_URL || 'http://100.84.161.69:3001').trim();
  if (devMorgueKey) {
    // Target only — never log the key.
    console.log(`[vite] morgue dev proxy: /dev-morgue -> ${devMorgueTarget}/api/morgue`);
  } else {
    console.warn('[vite] morgue dev proxy disabled: no PHMC_MORGUE_API_KEY / MORGUE_API_KEYS found');
  }

  return {
    base: '/forms/',
    define: {
      __GIT_SHA__: JSON.stringify(gitSha),
    },
    plugins: [react(), sentryVitePlugin({
      org: "phmc-gtaw",
      project: "javascript-react"
    }), devRtdbProxy()],
    build: {
      outDir: 'build',
      sourcemap: 'hidden',
      // Split slow-moving vendor code out of the entry chunk: the 1.3MB
      // single-file entry re-parsed on every cold boot (and re-downloaded on
      // every deploy since its hash changes with app code). Vendor chunks keep
      // stable hashes across deploys so repeat visits only fetch what changed.
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom', 'react-router-dom'],
            'vendor-firebase': ['firebase/app', 'firebase/auth', 'firebase/database', 'firebase/functions', 'firebase/analytics'],
            'vendor-sentry': ['@sentry/react'],
            'vendor-ui': ['react-bootstrap', 'bootstrap', 'react-select', 'react-dropzone', '@dnd-kit/core', '@dnd-kit/sortable', 'react-leaflet', 'leaflet', 'dom-to-image'],
          },
        },
      },
    },
    optimizeDeps: {
      include: [],
    },
    server: {
      // 3000 collides with AdGuard Home's web UI (127.0.0.1:3000 on this desktop),
      // so `localhost:3000` intermittently resolved to AdGuard and returned 401.
      port: 5173,
      open: true,
      ...(devMorgueKey ? {
        proxy: {
          '/dev-morgue': {
            target: devMorgueTarget,
            changeOrigin: true,
            secure: false,
            rewrite: () => '/api/morgue',
            headers: { 'x-api-key': devMorgueKey },
          },
          // Developer-only LSPD officer lookup in the dev-bypass casings view.
          '/dev-lspd-roster': {
            target: devMorgueTarget,
            changeOrigin: true,
            secure: false,
            rewrite: () => '/api/roster/lspd',
            headers: { 'x-api-key': devMorgueKey },
          },
        },
      } : {}),
    }
  };
});
