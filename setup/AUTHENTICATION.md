# Authentication

Two sign-in methods: **GTA World OAuth** (primary, role-based) and
**Email/Password** (fallback). Auth is handled by Firebase Auth + a Cloud
Function that talks to the GTA World UCP.

```
User clicks "Login"
   │
   ▼
Web app → https://ucp.gta.world/oauth/authorize
   (client_id = your public GTAW Client ID, redirect_uri = your callback)
   │  user approves
   ▼
Redirect back to  <your-origin>/#/auth/gta/callback  (hash route)
   │  with a ?code=
   ▼
processGtaWorldAuth (Cloud Function) exchanges the code at
   https://ucp.gta.world/oauth/token  using GTAWORLD_CLIENT_ID + _SECRET
   ▼
validateGtaWorldToken → links the session to Firebase Auth
   ▼
App loads your character/faction/rank and applies access rules
```

---

## 1. Create a GTA World API application

1. Go to the **GTA World developer portal** (UCP) and create an application.
2. Note your **Client ID** (public) and **Client Secret** (private — keep it
   server-side).

## 2. Configure the OAuth credentials

Both values go into the **`PHMC_CONFIG`** Cloud Secret (same secret as the
Discord webhook URLs — see `CONFIGURATION.md`):

```json
{
  "GTAWORLD_CLIENT_ID": "your-public-client-id",
  "GTAWORLD_CLIENT_SECRET": "your-private-client-secret",
  "...": "existing keys (webhooks, etc.)"
}
```

Set it with:

```bash
cd functions
firebase functions:secrets:set PHMC_CONFIG
```

- The **Client ID** is also returned to the web app by `getPublicConfig` (the
  browser only ever sees the ID, never the secret).
- If either credential is missing, `processGtaWorldAuth` throws
  `Server OAuth misconfiguration` — check `PHMC_CONFIG`.

## 3. Register the redirect URI

Register the callback in your GTAW application's redirect-URI allowlist. The
app builds it from `window.location.origin` + `/#/auth/gta/callback`:

| Environment | Redirect URI |
|---|---|
| Production (gh-pages) | `https://<your-host>/forms/#/auth/gta/callback` |
| Local dev | `http://localhost:3000/#/auth/gta/callback` |

> The `#` matters — it is a hash route, not a server path. Register the exact
> string (with the hash) or the provider will reject the redirect
> (`invalid redirect_uri`).

## 4. Enable Firebase Authentication

1. Firebase Console → Authentication → Sign-in method.
2. Enable **Email/Password** (the fallback login).
3. GTA World OAuth has no native Firebase provider — it arrives through the
   Cloud Function and links a Firebase auth session.

## 5. Role-based access

After auth, the app resolves your **character + faction + rank** from the
OAuth payload and the faction roster (`factions/<id>/members`):

- **Faction members** get the employee identity used in reports
  (`phmcEmployee` / `coronerEmployee`, resolved to `Rank Name (SN: Badge)`).
- **Access type** (`forms/<key>.accessType`) gates which forms are visible
  (PHMC staff vs Coroner vs guest-visible).
- Non-employees / guests see a restricted set (some forms are hidden).

> The roster record key is the **character id** — always match on the roster
> key, never a stored `characterId` field (a UCP **account** id can leak in and
> break credential resolution, e.g. Sarah Bell's `50230` is her account id, her
> character is `156863`).

## 6. UCP user payload (JSON shape)

`processGtaWorldAuth` (`functions/src/auth/index.js:267-330`) fetches
`GET https://ucp.gta.world/api/user` with the OAuth Bearer token. The body is
`{ user: {...} }` or the object itself (`finalUser = userData.user || userData`).
Field semantics (wrong assumptions here have caused real bugs):

| Field | Meaning |
|---|---|
| `user.id` | **UCP account id, NOT a character id** (e.g. Sarah Bell's `50230` is her account; her character is `156863`) |
| `user.username` | UCP account name |
| `user.character[]` (or `user.characters[]`) | One entry per GTAW character: `{ id, memberid, firstname, lastname, name?, active? }`. `id` is *usually* the character id but is sometimes the account id or a stale id (e.g. Alyson Frost: OAuth `43132` vs roster `5573`). `memberid` is the account id. Entries may nest one level (`entry.character \|\| entry`) and flag the active char via `active` / `isActive` / `is_active` / `selected` |
| `user.role.role_id` | GTAW staff role name (`Admin`, `Moderator`, …) or absent — never key off it for faction data |
| `user.activeCharacter` | Optional active-character shortcut |

The function enriches this before returning it to the client: `isFactionMember`,
`faction: { characterId (= roster KEY), characterName, rank, scriptRank }`,
`permissions[]`, `accessLevel`, `allFactionCharacters[]`. Roster matching
(`resolveRosterCharacter`, `functions/src/auth/index.js:106-121`) tries
`members[character.id]` first, then falls back to an exact case-insensitive
name match — **the roster key is the source of truth**, never a stored id.

Existing login dumps: the full raw body is posted (truncated to 3900 chars for
Discord's 4096 limit) as `GTAW OAuth Raw Data Trace` via `DISCORD_WEBHOOK_FUNCTIONS`
(`functions/src/auth/index.js:282-302`); the client posts the structured
`GTAW User Login` embed via webhook-proxy type `auth`
(`src/services/gtaWorldAuth.js:111-200`). Since 2026-12-01 the raw body is also
persisted per login at `loginTraces/<ucpAccountId>/<pushKey>` =
`{ at, username, userData }`, keeping the 5 most recent traces per account
(`functions/src/auth/index.js`, `// 6b`), and the `GTAW User Login` embed
carries the trace path in its `Full JSON` field (fresh logins only — session
restores have no new trace). Neither is persisted to RTDB —
`verified_admins/<id>.lastLogin` (elevated users only) is the sole stored
login timestamp.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Server OAuth misconfiguration` | `GTAWORLD_CLIENT_ID`/`_SECRET` missing from `PHMC_CONFIG` |
| Redirect rejected (`invalid redirect_uri`) | The exact hash callback isn't allowlisted in your GTAW app |
| Login succeeds but faction/rank blank | Roster lookup missed — check `factions/<id>/members/<charId>` + OAuth character id |
| Email login works, OAuth doesn't | Firebase Email/Password enabled but OAuth config incomplete (steps 2–3) |