import { onCall } from "firebase-functions/v2/https";
import * as functions from "firebase-functions";
import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { sendWebhook } from "../utils/helpers.js";

initializeApp();

const MORGUE_API_URL = process.env.MORGUE_API_URL || 'https://api.frosty-dev.uk';
const MORGUE_API_KEY = process.env.MORGUE_API_KEY;

// P0 (c) cost plan: per-UID token bucket (best-effort, per instance). 10 calls
// per rolling 60s; over that → resource-exhausted, fail-closed, no retry.
const RATE_WINDOW_MS = 60000;
const RATE_MAX_CALLS = 10;
const rateBuckets = new Map(); // uid -> number[] (epoch ms of recent calls)
function checkWebhookRateLimit(uid) {
  const now = Date.now();
  const calls = (rateBuckets.get(uid) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (calls.length >= RATE_MAX_CALLS) {
    rateBuckets.set(uid, calls);
    return false;
  }
  calls.push(now);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  rateBuckets.set(uid, calls);
  return true;
}

// Fixed webhook types deliver bot-natively: type -> morgue-api channel key.
// (morgue-api owns the key->channel-ID allowlist; unknown keys are rejected
// there too.) Custom per-agency entries (webhookId path below) still resolve
// legacy webhook URLs until the admin UI migrates to channel IDs.
const CHANNEL_MAP = {
  admin:   "admin",
  auth:    "auth",
  forms:   "forms",
  error:   "error",
  coroner: "coroner",
  morgue_search: "admin",
  phmc:    "phmc",
  dev:     "dev",
};

/**
 * Failure-path only: GET the webhook URL to check whether Discord reports it
 * as deleted (404 + code 10015). Never throws; false = unknown/other failure.
 * (Legacy webhookId path only — fixed types no longer touch Discord.)
 */
async function isWebhookDeleted(url) {
  try {
    const res = await fetch(url, { method: "GET" });
    if (res.status !== 404) return false;
    const body = await res.text().catch(() => "");
    return body.includes("10015") || body.includes("Unknown Webhook");
  } catch {
    return false;
  }
}

export const sendWebhookProxy = onCall({
  region: "europe-west2",
  memory: "256MiB",
  cors: [
    'https://gtaw-forms.github.io',
    'https://phmc-tools.gta.world',
    'http://localhost:3000'
  ],
  secrets: ["PHMC_CONFIG"]
}, async (request) => {
  // Trace ID joins the client breadcrumb to this invocation's server logs.
  // The client sends one (see triggerWebhookProxy); fallback keeps old
  // callers working.
  const traceId = String(request.data?.traceId || "").slice(0, 40)
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // P0 (c) cost plan: this proxy was anonymously postable and unthrottled.
  // All callers (web app, logging pipeline) run authed — fail closed otherwise.
  if (!request.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }
  if (!checkWebhookRateLimit(request.auth.uid)) {
    throw new functions.https.HttpsError(
      "resource-exhausted",
      "Webhook rate limit exceeded. Try again in a minute."
    );
  }

  const { webhookType, payload, webhookId } = request.data;

  if (!webhookType || !payload) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "webhookType and payload are required."
    );
  }

  // ── Legacy custom-webhook path (RTDB webhooks/<id> = { url }) ──
  // Deprecated: pending admin-UI migration to channel IDs. Still served so
  // the WebhookManager test buttons keep working until then.
  if (webhookId) {
    const snapshot = await getDatabase().ref(`webhooks/${webhookId}`).get();
    if (!snapshot.exists()) {
      throw new functions.https.HttpsError(
        "not-found",
        `Webhook not found: ${webhookId}`
      );
    }
    const url = snapshot.val()?.url;
    if (!url) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        `Webhook '${webhookId}' has no URL stored at webhooks/${webhookId} — add its url field.`
      );
    }
    console.log(
      `[sendWebhookProxy:${traceId}] Dispatching ${webhookType} webhook (legacy custom: ${webhookId}) | Auth: ${!!request.auth} | UID: ${request.auth?.uid || "none"}`
    );
    try {
      const result = await sendWebhook(payload, url);
      if (!result) {
        if (await isWebhookDeleted(url)) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            `Discord webhook '${webhookId}' no longer exists (Unknown Webhook) — it was deleted or rotated.`,
            { traceId, stage: "legacy" }
          );
        }
        throw new Error("sendWebhook returned false");
      }
      return { success: true, webhookType, traceId };
    } catch (error) {
      console.error(`[sendWebhookProxy:${traceId}] Failed to send ${webhookType} webhook:`, error);
      if (error instanceof functions.https.HttpsError) throw error;
      throw new functions.https.HttpsError(
        "internal",
        `Failed to forward webhook: ${error.message}`,
        { traceId, stage: "legacy" }
      );
    }
  }

  // ── Bot-native path (fixed types) ──
  const channelKey = CHANNEL_MAP[webhookType];  if (!channelKey) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      `Unknown webhook type: ${webhookType}`
    );
  }
  if (!MORGUE_API_KEY) {
    console.error(`[sendWebhookProxy:${traceId}] MORGUE_API_KEY is not set — cannot reach notify transport.`);
    throw new functions.https.HttpsError(
      "internal",
      "Server configuration error.",
      { traceId, stage: "config" }
    );
  }

  console.log(
    `[sendWebhookProxy:${traceId}] Dispatching ${webhookType} via bot (channel: ${channelKey}) | Auth: ${!!request.auth} | UID: ${request.auth?.uid || "none"}`
  );

  try {
    const res = await fetch(`${MORGUE_API_URL}/api/notify`, {
      method: "POST",
      headers: { "x-api-key": MORGUE_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: channelKey,
        content: payload.content,
        embeds: payload.embeds,
      }),
      // P0 (c) cost plan: 5s (was 15s) — observability posts are fire-and-forget.
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[sendWebhookProxy:${traceId}] Notify transport returned ${res.status}: ${text.slice(0, 300)}`);
      if (res.status === 400) {
        throw new functions.https.HttpsError("invalid-argument", "Bad notify payload.", { traceId, stage: "notify", status: 400 });
      }
      if (res.status === 429) {
        throw new functions.https.HttpsError("resource-exhausted", "Bot notify transport rate-limited. Try again in a minute.", { traceId, stage: "notify", status: 429 });
      }
      throw new functions.https.HttpsError("internal", "Bot notify transport failed.", { traceId, stage: "notify", status: res.status });
    }
    return { success: true, webhookType, traceId };
  } catch (error) {
    if (error instanceof functions.https.HttpsError) throw error;
    const timedOut = error?.name === "AbortError" || error?.name === "TimeoutError" || /aborted|timeout/i.test(error?.message || "");
    console.error(`[sendWebhookProxy:${traceId}] Failed to send ${webhookType} via bot:`, error);
    if (timedOut) {
      throw new functions.https.HttpsError("deadline-exceeded", "Bot notify transport timed out after 5s.", { traceId, stage: "notify", timeoutMs: 5000 });
    }
    throw new functions.https.HttpsError(
      "unavailable",
      `Bot notify transport unreachable: ${error.message}`,
      { traceId, stage: "notify" }
    );
  }
});

/**
 * logClientError — archive a client global-error-handler event to the VPS
 * JSONL error log (reviewable history to complement the Discord alert).
 * Auth-gated + per-UID rate-limited like the proxy; never throws anything
 * the client must act on (observability is fire-and-forget client-side).
 */
export const logClientError = onCall({
  region: "europe-west2",
  memory: "256MiB",
  cors: [
    'https://gtaw-forms.github.io',
    'https://phmc-tools.gta.world',
    'http://localhost:3000'
  ],
}, async (request) => {
  if (!request.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
  }
  if (!checkWebhookRateLimit(request.auth.uid)) {
    throw new functions.https.HttpsError("resource-exhausted", "Error-log rate limit exceeded. Try again in a minute.");
  }
  if (!MORGUE_API_KEY) {
    throw new functions.https.HttpsError("internal", "Server configuration error.");
  }
  const b = request.data || {};
  if (!b || typeof b.message !== 'string' || !b.message.trim()) {
    throw new functions.https.HttpsError("invalid-argument", "message is required.");
  }
  try {
    const res = await fetch(`${MORGUE_API_URL}/api/error-log`, {
      method: "POST",
      headers: { "x-api-key": MORGUE_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: b.message,
        stack: b.stack,
        userIdentity: b.userIdentity,
        context: b.context,
        url: b.url,
        formType: b.formType,
        build: b.build,
        userAgent: b.userAgent,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[logClientError] Archive transport returned ${res.status}: ${text.slice(0, 200)}`);
      throw new functions.https.HttpsError("internal", "Error archive transport failed.", { status: res.status });
    }
    return { success: true };
  } catch (error) {
    if (error instanceof functions.https.HttpsError) throw error;
    console.error('[logClientError] Archive transport unreachable:', error?.message || error);
    throw new functions.https.HttpsError("unavailable", "Error archive transport unreachable.");
  }
});

