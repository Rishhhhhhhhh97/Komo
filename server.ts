import express from "express";
import http from "http";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import os from "os";
import { Server as SocketIOServer } from "socket.io";
import { createServer as createViteServer } from "vite";
import * as webpushNs from "web-push";
import dotenv from "dotenv";
import {
  initMediasoupSfu,
  registerSfuSocketHandlers,
  cleanupSfuSocket,
  getSfuStatus,
} from "./server/mediasoupSfu";

const webpush: typeof webpushNs = (webpushNs as any).default || webpushNs;

dotenv.config();

type StoredDoc = Record<string, any> & {
  _parent?: string;
  _key?: string;
  _val?: any;
  _updatedAt?: number;
};

const DATA_DIR = path.join(process.cwd(), "data");
const DB_FILE = path.join(DATA_DIR, "komo_db.json");
const WAL_FILE = path.join(DATA_DIR, "komo_wal.ndjson");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const LATEST_BACKUP_FILE = path.join(BACKUP_DIR, "komo_db_latest.json");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");

const MIRROR_DIR = process.env.KOMO_MIRROR_DIR
  ? path.resolve(process.env.KOMO_MIRROR_DIR)
  : path.join(os.homedir(), ".komo_persist");
const MIRROR_DB_FILE = path.join(MIRROR_DIR, "komo_db.json");
const MIRROR_WAL_FILE = path.join(MIRROR_DIR, "komo_wal.ndjson");
const MIRROR_UPLOADS_DIR = path.join(MIRROR_DIR, "uploads");

const DEFAULT_NS = "wechat_clone_base_v2";

const store = new Map<string, StoredDoc>();
const parentIndex = new Map<string, Set<string>>();

let saveTimer: NodeJS.Timeout | null = null;
let isSaving = false;
let saveQueued = false;
let lastWalCompactedCount = 0;

// ===== FCM HTTP v1 Push Notification Engine (Zero Legacy Server Keys) =====
interface FcmTokenEntry {
  token: string;
  platform: string;
  source: string;
  userAgent?: string;
  updatedAt: number;
}

interface PendingPushItem {
  id: string;
  kind: "call" | "video_call" | "group_call" | "message" | "call_cancelled";
  title: string;
  body: string;
  callId?: string;
  roomId?: string;
  groupId?: string;
  fromId?: string;
  fromName?: string;
  isVideo?: boolean;
  ts: number;
  data?: Record<string, string>;
}

interface ServiceAccountCreds {
  project_id?: string;
  client_email: string;
  private_key: string;
}

const pendingPushQueue = new Map<string, PendingPushItem[]>();
const PENDING_PUSH_TTL_MS = 120_000;
const MAX_PENDING_PER_USER = 20;
const MAX_TOKENS_PER_USER = 10;

let cachedFcmAccessToken = "";
let cachedFcmAccessTokenExpiry = 0;
let cachedServiceAccount: ServiceAccountCreds | null | undefined = undefined;

function getFcmProjectId(): string {
  const fromEnv = String(process.env.FCM_PROJECT_ID || "").trim();
  if (fromEnv) return fromEnv;
  const sa = loadFcmServiceAccount();
  if (sa?.project_id) return sa.project_id;
  try {
    const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (cfg?.projectId) return String(cfg.projectId);
    }
  } catch {}
  return "cool-link-p6tp2";
}

function loadFcmServiceAccount(): ServiceAccountCreds | null {
  if (cachedServiceAccount !== undefined) return cachedServiceAccount;
  try {
    const inlineJson = String(process.env.FCM_SERVICE_ACCOUNT_JSON || "").trim();
    if (inlineJson) {
      const parsed = JSON.parse(inlineJson);
      if (parsed?.client_email && parsed?.private_key) {
        cachedServiceAccount = {
          project_id: parsed.project_id ? String(parsed.project_id) : undefined,
          client_email: String(parsed.client_email),
          private_key: String(parsed.private_key).replace(/\\n/g, "\n"),
        };
        return cachedServiceAccount;
      }
    }
    const credPath = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim();
    if (credPath && fs.existsSync(credPath)) {
      const parsed = JSON.parse(fs.readFileSync(credPath, "utf8"));
      if (parsed?.client_email && parsed?.private_key) {
        cachedServiceAccount = {
          project_id: parsed.project_id ? String(parsed.project_id) : undefined,
          client_email: String(parsed.client_email),
          private_key: String(parsed.private_key).replace(/\\n/g, "\n"),
        };
        return cachedServiceAccount;
      }
    }
  } catch (err) {
    console.warn("[FCM] Invalid service account credentials:", err instanceof Error ? err.message : String(err));
  }
  cachedServiceAccount = null;
  return null;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getFcmAccessToken(): Promise<string | null> {
  const sa = loadFcmServiceAccount();
  if (!sa) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedFcmAccessToken && cachedFcmAccessTokenExpiry - 120 > nowSec) {
    return cachedFcmAccessToken;
  }
  try {
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64UrlEncode(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const unsigned = `${header}.${claims}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    const signature = base64UrlEncode(signer.sign(sa.private_key));
    const assertion = `${unsigned}.${signature}`;

    const resp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      console.warn("[FCM] OAuth2 token exchange failed:", resp.status, txt.slice(0, 200));
      return null;
    }
    const json = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return null;
    cachedFcmAccessToken = json.access_token;
    cachedFcmAccessTokenExpiry = nowSec + Number(json.expires_in || 3600);
    return cachedFcmAccessToken;
  } catch (err) {
    console.warn("[FCM] OAuth2 token error:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

function getUserFcmTokens(userId: string): FcmTokenEntry[] {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) return [];
  const doc = store.get(`komo_fcm_tokens|${uid}`);
  const list = Array.isArray(doc?.tokens) ? doc.tokens : [];
  return list.filter((t: any) => t && typeof t.token === "string" && t.token.length >= 20);
}

function saveUserFcmTokens(userId: string, tokens: FcmTokenEntry[]) {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) return;
  const trimmed = tokens
    .filter((t) => t && typeof t.token === "string" && t.token.length >= 20)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_TOKENS_PER_USER);
  store.set(`komo_fcm_tokens|${uid}`, {
    _parent: "komo_fcm_tokens",
    _key: uid,
    tokens: trimmed,
    _updatedAt: Date.now(),
  });
  scheduleSave(false);
}

function enqueuePendingPush(userId: string, item: Omit<PendingPushItem, "id" | "ts">) {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) return;
  const now = Date.now();
  const prev = (pendingPushQueue.get(uid) || []).filter((e) => now - e.ts < PENDING_PUSH_TTL_MS);
  prev.push({
    ...item,
    id: `${now}-${crypto.randomBytes(4).toString("hex")}`,
    ts: now,
  });
  pendingPushQueue.set(uid, prev.slice(-MAX_PENDING_PER_USER));
}

// ===== Zero-Config Auto-VAPID Web Push (RFC 8291/8292) =====
// Works out of the box on Chrome, Edge, Android PWA, Firefox & iOS 16.4+ with ZERO Firebase Console keys!
interface WebPushSubscriptionEntry {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
  platform: string;
  updatedAt: number;
}

const VAPID_KEYS_FILE = path.join(DATA_DIR, "komo_vapid_keys.json");
const MIRROR_VAPID_KEYS_FILE = path.join(MIRROR_DIR, "komo_vapid_keys.json");
let cachedVapidKeys: { publicKey: string; privateKey: string } | null = null;

function ensureAutoVapidKeys(): { publicKey: string; privateKey: string } | null {
  if (cachedVapidKeys) return cachedVapidKeys;

  // 1. Optional env override
  const envPub = String(process.env.WEBPUSH_PUBLIC_KEY || "").trim();
  const envPriv = String(process.env.WEBPUSH_PRIVATE_KEY || "").trim();
  if (envPub && envPriv) {
    try {
      webpush.setVapidDetails("mailto:push@komochat.tech", envPub, envPriv);
      cachedVapidKeys = { publicKey: envPub, privateKey: envPriv };
      return cachedVapidKeys;
    } catch {}
  }

  // 2. Load existing auto-generated key pair (survives restarts & redeploys)
  for (const filePath of [VAPID_KEYS_FILE, MIRROR_VAPID_KEYS_FILE]) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed?.publicKey && parsed?.privateKey) {
          webpush.setVapidDetails("mailto:push@komochat.tech", parsed.publicKey, parsed.privateKey);
          cachedVapidKeys = { publicKey: String(parsed.publicKey), privateKey: String(parsed.privateKey) };
          return cachedVapidKeys;
        }
      }
    } catch {}
  }

  // 3. Auto-generate fresh P-256 VAPID key pair and persist securely (gitignored data/)
  try {
    const generated = webpush.generateVAPIDKeys();
    const payload = JSON.stringify(generated, null, 2);
    ensureDir(DATA_DIR);
    fs.writeFileSync(VAPID_KEYS_FILE, payload, { encoding: "utf8", mode: 0o600 });
    if (ensureDir(MIRROR_DIR)) {
      try {
        fs.writeFileSync(MIRROR_VAPID_KEYS_FILE, payload, { encoding: "utf8", mode: 0o600 });
      } catch {}
    }
    webpush.setVapidDetails("mailto:push@komochat.tech", generated.publicKey, generated.privateKey);
    cachedVapidKeys = generated;
    console.log("[WebPush] Auto-generated persistent VAPID keys (zero manual setup required).");
    return cachedVapidKeys;
  } catch (err) {
    console.warn("[WebPush] Could not initialize VAPID keys:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

function getUserWebPushSubs(userId: string): WebPushSubscriptionEntry[] {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) return [];
  const doc = store.get(`komo_webpush_subs|${uid}`);
  const list = Array.isArray(doc?.subs) ? doc.subs : [];
  return list.filter(
    (s: any) =>
      s &&
      typeof s.endpoint === "string" &&
      s.endpoint.startsWith("https://") &&
      s.keys &&
      typeof s.keys.p256dh === "string" &&
      typeof s.keys.auth === "string"
  );
}

function saveUserWebPushSubs(userId: string, subs: WebPushSubscriptionEntry[]) {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) return;
  const trimmed = subs
    .filter((s) => s && typeof s.endpoint === "string" && s.endpoint.startsWith("https://"))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_TOKENS_PER_USER);
  store.set(`komo_webpush_subs|${uid}`, {
    _parent: "komo_webpush_subs",
    _key: uid,
    subs: trimmed,
    _updatedAt: Date.now(),
  });
  scheduleSave(false);
}

async function sendWebPushToUser(
  userId: string,
  payload: {
    kind: "call" | "video_call" | "group_call" | "message" | "call_cancelled";
    title: string;
    body: string;
    callId?: string;
    roomId?: string;
    groupId?: string;
    fromId?: string;
    fromName?: string;
    isVideo?: boolean;
    icon?: string;
    clickUrl: string;
    explicitSubscription?: WebPushSubscriptionEntry;
  }
): Promise<{ sent: number; failed: number; ready: boolean }> {
  const keys = ensureAutoVapidKeys();
  if (!keys) return { sent: 0, failed: 0, ready: false };

  const stored = getUserWebPushSubs(userId);
  const targets = payload.explicitSubscription ? [payload.explicitSubscription] : stored;
  if (targets.length === 0) return { sent: 0, failed: 0, ready: true };

  const isCall = payload.kind === "call" || payload.kind === "video_call" || payload.kind === "group_call";
  const bodyJson = JSON.stringify({
    kind: payload.kind,
    title: payload.title,
    body: payload.body,
    callId: payload.callId || "",
    roomId: payload.roomId || "",
    groupId: payload.groupId || "",
    fromId: payload.fromId || "",
    fromName: payload.fromName || payload.title || "Kōmō",
    isVideo: Boolean(payload.isVideo),
    icon: payload.icon || "/pwa-192x192.png",
    url: payload.clickUrl,
    ts: Date.now(),
  });

  let sent = 0;
  let failed = 0;
  const deadEndpoints = new Set<string>();

  await Promise.all(
    targets.map(async (sub) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            expirationTime: sub.expirationTime ?? null,
            keys: {
              p256dh: sub.keys.p256dh,
              auth: sub.keys.auth,
            },
          },
          bodyJson,
          {
            TTL: isCall ? 45 : payload.kind === "call_cancelled" ? 30 : 3600,
            urgency: isCall || payload.kind === "call_cancelled" ? "high" : "normal",
          }
        );
        sent += 1;
      } catch (err: any) {
        failed += 1;
        const status = Number(err?.statusCode || 0);
        if (status === 404 || status === 410) {
          deadEndpoints.add(sub.endpoint);
        } else {
          console.warn("[WebPush] Send error:", status || err?.message || String(err));
        }
      }
    })
  );

  if (deadEndpoints.size > 0 && !payload.explicitSubscription) {
    saveUserWebPushSubs(
      userId,
      stored.filter((s) => !deadEndpoints.has(s.endpoint))
    );
  }
  return { sent, failed, ready: true };
}

const ONESIGNAL_VOICE_CALL_CHANNEL_ID = "d2e2c264-4e4c-4084-8fca-e19b5969de52";
const ONESIGNAL_VIDEO_CALL_CHANNEL_ID = "78ab956f-a390-4f5c-a917-d89754a3048c";
const ONESIGNAL_MESSAGES_CHANNEL_ID = "komo_messages_default";
const oneSignalCallNotifications = new Map<string, Array<{ id: string; userId: string; ts: number }>>();
const cancelledOneSignalCallIds = new Map<string, number>();
const sentMissedCallNotifIds = new Map<string, number>();
const ONESIGNAL_CALL_TTL_MS = 10 * 60 * 1000;

function getOneSignalConfig() {
  const apiKey = String(process.env.ONESIGNAL_REST_API_KEY || "").trim();
  const appId = String(process.env.ONESIGNAL_APP_ID || "699c1640-1fe5-4912-b74f-5f7117bb3cf9").trim();
  const isV2Key = apiKey.startsWith("os_v2_");
  const authHeader = apiKey ? (isV2Key ? `Key ${apiKey}` : `Basic ${apiKey}`) : "";
  const fallbackAuthHeader = apiKey ? (isV2Key ? `Basic ${apiKey}` : `Key ${apiKey}`) : "";
  return { apiKey, appId, authHeader, fallbackAuthHeader, configured: Boolean(apiKey && appId) };
}

async function fetchOneSignalWithAuthFallback(
  url: string,
  init: { method: "POST" | "DELETE"; body?: string },
  cfg: ReturnType<typeof getOneSignalConfig>
): Promise<Response> {
  const baseHeaders: Record<string, string> = {
    Authorization: cfg.authHeader,
  };
  if (init.body !== undefined) {
    baseHeaders["Content-Type"] = "application/json; charset=utf-8";
  }
  let r = await fetch(url, {
    method: init.method,
    headers: baseHeaders,
    body: init.body,
  });
  if ((r.status === 401 || r.status === 403) && cfg.fallbackAuthHeader && cfg.fallbackAuthHeader !== cfg.authHeader) {
    console.log(`[OneSignal] ${init.method} returned ${r.status}, retrying with fallback Authorization scheme`);
    const retryHeaders: Record<string, string> = {
      Authorization: cfg.fallbackAuthHeader,
    };
    if (init.body !== undefined) {
      retryHeaders["Content-Type"] = "application/json; charset=utf-8";
    }
    r = await fetch(url, {
      method: init.method,
      headers: retryHeaders,
      body: init.body,
    });
  }
  return r;
}

function toOpaqueOneSignalExternalId(userId: string): string {
  const uid = String(userId || "").trim();
  if (!uid) return "";
  return "k_" + crypto.createHash("sha256").update(`komo_os_v1:${uid}`).digest("hex").slice(0, 32);
}

function buildOneSignalExternalIds(userId: string): string[] {
  const uid = String(userId || "").trim();
  const opaqueId = toOpaqueOneSignalExternalId(uid);
  const ids: string[] = [];
  if (opaqueId) ids.push(opaqueId);
  if (uid && uid.length >= 3 && uid !== opaqueId) ids.push(uid);
  return ids;
}

function sanitizeOneSignalAvatar(raw: string | undefined, baseOrigin: string): string {
  const s = String(raw || "").trim();
  if (!s || s.startsWith("data:") || s.length > 2048) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("/")) return `${baseOrigin}${s}`;
  return "";
}

function pruneOneSignalCallTracking() {
  const now = Date.now();
  for (const [k, list] of oneSignalCallNotifications.entries()) {
    const fresh = list.filter((e) => now - e.ts < ONESIGNAL_CALL_TTL_MS);
    if (fresh.length) oneSignalCallNotifications.set(k, fresh);
    else oneSignalCallNotifications.delete(k);
  }
  for (const [k, ts] of cancelledOneSignalCallIds.entries()) {
    if (now - ts > ONESIGNAL_CALL_TTL_MS) cancelledOneSignalCallIds.delete(k);
  }
  for (const [k, ts] of sentMissedCallNotifIds.entries()) {
    if (now - ts > ONESIGNAL_CALL_TTL_MS) sentMissedCallNotifIds.delete(k);
  }
}

async function deleteOneSignalNotificationById(notificationId: string): Promise<boolean> {
  const cfg = getOneSignalConfig();
  const cleanId = String(notificationId || "").trim();
  if (!cfg.configured || !cleanId) return false;
  try {
    const url = `https://api.onesignal.com/notifications/${encodeURIComponent(cleanId)}?app_id=${encodeURIComponent(cfg.appId)}`;
    const r = await fetchOneSignalWithAuthFallback(url, { method: "DELETE" }, cfg);
    const resText = await r.text().catch(() => "");
    console.log("[OneSignal] DELETE notification", { notificationId: cleanId, status: r.status, body: resText.slice(0, 300) });
    if (!r.ok && r.status !== 404) {
      console.warn("[OneSignal] Cancel rejected:", r.status, resText.slice(0, 160));
    }
    return r.ok;
  } catch (err) {
    console.warn("[OneSignal] Cancel network error:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function cancelOneSignalCallNotifications(callId?: string): Promise<number> {
  const callKey = String(callId || "").trim();
  if (!callKey) return 0;
  pruneOneSignalCallTracking();
  cancelledOneSignalCallIds.set(callKey, Date.now());
  const tracked = oneSignalCallNotifications.get(callKey) || [];
  oneSignalCallNotifications.delete(callKey);
  if (tracked.length === 0) {
    console.log("[OneSignal] Cancel call: no tracked notificationId for callId", callKey);
    return 0;
  }
  const results = await Promise.all(tracked.map((e) => deleteOneSignalNotificationById(e.id)));
  return results.filter(Boolean).length;
}

async function sendOneSignalCallEndedPush(userId: string, callId?: string): Promise<void> {
  const cfg = getOneSignalConfig();
  const externalIds = buildOneSignalExternalIds(userId);
  const callKey = String(callId || "").trim();
  if (!cfg.configured || externalIds.length === 0 || !callKey) return;
  const endedPayload: Record<string, any> = {
    app_id: cfg.appId,
    target_channel: "push",
    include_aliases: { external_id: externalIds },
    content_available: true,
    priority: 10,
    ttl: 30,
    data: {
      type: "call_ended",
      callId: callKey,
      call_id: callKey,
    },
  };
  try {
    const r = await fetchOneSignalWithAuthFallback(
      "https://api.onesignal.com/notifications",
      { method: "POST", body: JSON.stringify(endedPayload) },
      cfg
    );
    const resJson = (await r.json().catch(() => null)) as { id?: string; recipients?: number; errors?: unknown } | null;
    console.log("[OneSignal] POST call_ended", {
      external_id: externalIds,
      callId: callKey,
      status: r.status,
      id: resJson?.id,
      recipients: resJson?.recipients,
      errors: resJson?.errors,
    });
    if (!r.ok) {
      console.warn("[OneSignal] Call ended silent push rejected:", r.status, JSON.stringify(resJson || {}));
    }
  } catch (err) {
    console.warn("[OneSignal] Call ended silent push error:", err instanceof Error ? err.message : String(err));
  }
}

async function sendMissedCallOneSignalNotification(
  userId: string,
  info: { callId: string; fromId?: string; fromName?: string; isVideo?: boolean }
): Promise<void> {
  const uid = String(userId || "").trim();
  const callId = String(info.callId || "").trim();
  if (!uid || !callId) return;
  pruneOneSignalCallTracking();
  if (sentMissedCallNotifIds.has(callId)) return;
  sentMissedCallNotifIds.set(callId, Date.now());

  // 1. Primary cancellation: DELETE ringing notification by ID, then send silent call_ended push so Android stops ringing immediately.
  await cancelOneSignalCallNotifications(callId);
  await sendOneSignalCallEndedPush(uid, callId);

  // 2. Send a separate standard Missed Call notification on the messages channel.
  const cfg = getOneSignalConfig();
  const externalIds = buildOneSignalExternalIds(uid);
  if (!cfg.configured || externalIds.length === 0) return;
  const baseOrigin = String(process.env.APP_URL || "https://komochat.tech").replace(/\/+$/, "");
  const isVideo = Boolean(info.isVideo);
  const missedPayload: Record<string, any> = {
    app_id: cfg.appId,
    target_channel: "push",
    include_aliases: { external_id: externalIds },
    android_channel_id: ONESIGNAL_MESSAGES_CHANNEL_ID,
    priority: 10,
    collapse_id: `missed_${callId}`,
    headings: { en: isVideo ? "Missed Video Call" : "Missed Voice Call" },
    contents: {
      en: isVideo
        ? `You missed a video call${info.fromName ? ` from ${info.fromName}` : " on Kōmō"}`
        : `You missed a voice call${info.fromName ? ` from ${info.fromName}` : " on Kōmō"}`,
    },
    url: `${baseOrigin}/`,
    data: {
      type: "missed_call",
      kind: "missed_call",
      call_id: callId,
      callId,
      callerName: String(info.fromName || "Contact").trim(),
      isVideo,
    },
  };

  try {
    const r = await fetchOneSignalWithAuthFallback(
      "https://api.onesignal.com/notifications",
      { method: "POST", body: JSON.stringify(missedPayload) },
      cfg
    );
    const resJson = (await r.json().catch(() => null)) as { id?: string; recipients?: number; errors?: unknown } | null;
    console.log("[OneSignal] POST missed_call", {
      external_id: externalIds,
      callId,
      status: r.status,
      id: resJson?.id,
      recipients: resJson?.recipients,
      errors: resJson?.errors,
    });
    if (!r.ok) {
      console.warn("[OneSignal] Missed call send rejected:", r.status, JSON.stringify(resJson || {}));
    }
  } catch (err) {
    console.warn("[OneSignal] Missed call send error:", err instanceof Error ? err.message : String(err));
  }
}

async function sendOneSignalToUser(
  userId: string,
  payload: {
    kind: "call" | "video_call" | "group_call" | "message" | "call_cancelled";
    title: string;
    body: string;
    callId?: string;
    roomId?: string;
    groupId?: string;
    chatId?: string;
    fromId?: string;
    fromName?: string;
    callerAvatar?: string;
    isVideo?: boolean;
    clickUrl: string;
  }
): Promise<{ sent: number; configured: boolean; notificationId?: string }> {
  const cfg = getOneSignalConfig();
  const callKey = String(payload.callId || payload.roomId || "").trim();
  if (payload.kind === "call_cancelled") {
    if (callKey) {
      await cancelOneSignalCallNotifications(callKey);
      await sendOneSignalCallEndedPush(userId, callKey);
    }
    return { sent: 0, configured: cfg.configured };
  }
  if (!cfg.configured) {
    console.warn("[OneSignal] Skipped send: ONESIGNAL_REST_API_KEY is not set in server env.");
    return { sent: 0, configured: false };
  }

  const isCall = payload.kind === "call" || payload.kind === "video_call" || payload.kind === "group_call";
  const isVideo = payload.kind === "video_call" || Boolean(payload.isVideo);

  if (isCall && callKey && cancelledOneSignalCallIds.has(callKey)) {
    return { sent: 0, configured: true };
  }

  const externalIds = buildOneSignalExternalIds(userId);
  if (externalIds.length === 0) {
    console.warn("[OneSignal] Skipped send: empty external_id for userId:", userId);
    return { sent: 0, configured: cfg.configured };
  }

  const baseOrigin = String(process.env.APP_URL || "https://komochat.tech").replace(/\/+$/, "");
  const safeCallerName = String(payload.fromName || payload.title || "Komo User").trim().slice(0, 64);
  const safeCallerAvatar = sanitizeOneSignalAvatar(payload.callerAvatar, baseOrigin);
  const callType = isVideo ? "video_call" : "voice_call";
  const chatId = String(payload.chatId || payload.groupId || payload.fromId || "").trim();
  const channelId = isCall
    ? (isVideo ? ONESIGNAL_VIDEO_CALL_CHANNEL_ID : ONESIGNAL_VOICE_CALL_CHANNEL_ID)
    : ONESIGNAL_MESSAGES_CHANNEL_ID;

  const safeHeading = isCall
    ? safeCallerName
    : (safeCallerName || "New Message");
  const safeContent = isCall
    ? (isVideo ? "Incoming Video Call..." : "Incoming Voice Call...")
    : (String(payload.body || "").trim().slice(0, 160) || "You have a new message on Komo");

  const callOpenUrl = `${baseOrigin}/?openCall=${encodeURIComponent(callKey || "active")}&isVideo=${isVideo ? "1" : "0"}`;
  const oneSignalPayload: Record<string, any> = {
    app_id: cfg.appId,
    target_channel: "push",
    include_aliases: { external_id: externalIds },
    priority: 10,
    headings: { en: safeHeading },
    contents: { en: safeContent },
    url: isCall ? callOpenUrl : `${baseOrigin}/`,
    chrome_web_icon: safeCallerAvatar || `${baseOrigin}/pwa-192x192.png?v=2`,
    chrome_web_badge: `${baseOrigin}/pwa-192x192.png?v=2`,
    data: isCall
      ? {
          type: callType,
          kind: payload.kind,
          callerName: safeCallerName,
          callerAvatar: safeCallerAvatar,
          callId: callKey,
          call_id: callKey,
          roomId: String(payload.roomId || ""),
          fromId: String(payload.fromId || ""),
          isVideo,
          sound: "strict.mp3",
        }
      : {
          type: "message",
          kind: "message",
          senderName: safeCallerName,
          chatId,
          fromId: String(payload.fromId || ""),
          fromName: safeCallerName,
          sound: "slipping.mp3",
        },
  };

  if (isCall) {
    oneSignalPayload.android_channel_id = channelId;
  } else {
    oneSignalPayload.existing_android_channel_id = ONESIGNAL_MESSAGES_CHANNEL_ID;
  }

  if (safeCallerAvatar) {
    oneSignalPayload.large_icon = safeCallerAvatar;
  }

  if (isCall) {
    oneSignalPayload.ttl = 60;
    oneSignalPayload.android_visibility = 1;
    oneSignalPayload.android_sound = "strict";
    if (callKey) {
      oneSignalPayload.collapse_id = callKey;
      const safeTopic = callKey.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
      if (safeTopic) oneSignalPayload.web_push_topic = safeTopic;
    }
    oneSignalPayload.web_buttons = [
      { id: "accept", text: isVideo ? "Answer Video" : "Answer", url: `${callOpenUrl}&callAction=accept` },
      { id: "decline", text: "Decline", url: `${callOpenUrl}&callAction=decline` },
    ];
    oneSignalPayload.buttons = [
      { id: "accept", text: isVideo ? "Answer Video" : "Answer" },
      { id: "decline", text: "Decline" },
    ];
  }

  try {
    const r = await fetchOneSignalWithAuthFallback(
      "https://api.onesignal.com/notifications",
      { method: "POST", body: JSON.stringify(oneSignalPayload) },
      cfg
    );
    const resJson = (await r.json().catch(() => null)) as { id?: string; recipients?: number; errors?: unknown } | null;
    console.log("[OneSignal] POST notification", {
      kind: payload.kind,
      external_id: externalIds,
      android_channel_id: channelId,
      status: r.status,
      id: resJson?.id,
      recipients: resJson?.recipients,
      errors: resJson?.errors,
    });
    if (r.ok) {
      if (resJson?.errors) {
        console.warn("[OneSignal] Response returned errors:", JSON.stringify(resJson.errors));
      }
      const notificationId = resJson?.id ? String(resJson.id).trim() : "";
      const recipients = typeof resJson?.recipients === "number" ? resJson.recipients : (notificationId ? 1 : 0);
      if (isCall && callKey && notificationId) {
        if (cancelledOneSignalCallIds.has(callKey)) {
          // Call was already answered/declined/cancelled while POST was in flight — delete immediately.
          void deleteOneSignalNotificationById(notificationId);
          return { sent: 0, configured: true };
        }
        pruneOneSignalCallTracking();
        const existing = oneSignalCallNotifications.get(callKey) || [];
        existing.push({ id: notificationId, userId, ts: Date.now() });
        oneSignalCallNotifications.set(callKey, existing);
      }
      return { sent: recipients > 0 ? recipients : 0, configured: true, notificationId: notificationId || undefined };
    }
    console.warn("[OneSignal] Send rejected:", r.status, JSON.stringify(resJson || {}));
    return { sent: 0, configured: true };
  } catch (err) {
    console.warn("[OneSignal] Send network error:", err instanceof Error ? err.message : String(err));
    return { sent: 0, configured: true };
  }
}

async function sendFcmV1ToUser(
  userId: string,
  payload: {
    kind: "call" | "video_call" | "group_call" | "message" | "call_cancelled";
    title: string;
    body: string;
    callId?: string;
    roomId?: string;
    groupId?: string;
    chatId?: string;
    fromId?: string;
    fromName?: string;
    callerAvatar?: string;
    isVideo?: boolean;
    icon?: string;
    explicitToken?: string;
    explicitSubscription?: WebPushSubscriptionEntry;
    extraData?: Record<string, string>;
  }
): Promise<{
  ok: boolean;
  sent: number;
  failed: number;
  webPushSent: number;
  webPushReady: boolean;
  httpV1Configured: boolean;
  queued: boolean;
  oneSignalConfigured: boolean;
  oneSignalSent: number;
  oneSignalNotificationId?: string;
}> {
  const uid = String(userId || "").trim().slice(0, 64);
  if (!uid) {
    return {
      ok: false,
      sent: 0,
      failed: 0,
      webPushSent: 0,
      webPushReady: Boolean(ensureAutoVapidKeys()),
      httpV1Configured: Boolean(loadFcmServiceAccount()),
      queued: false,
      oneSignalConfigured: false,
      oneSignalSent: 0,
      oneSignalNotificationId: undefined,
    };
  }

  const isCall = payload.kind === "call" || payload.kind === "video_call" || payload.kind === "group_call";
  const isVideo = payload.kind === "video_call" || Boolean(payload.isVideo);
  const isCancel = payload.kind === "call_cancelled";

  // Hard-block message notification requests if recipient has muted this sender or group!
  if (payload.kind === "message") {
    const muteCandidates = [
      payload.fromId,
      payload.groupId,
      payload.chatId && payload.chatId !== uid ? payload.chatId : undefined,
    ].filter(Boolean) as string[];
    if (muteCandidates.length > 0 && isChatMutedForUser(DEFAULT_NS, uid, muteCandidates)) {
      return {
        ok: true,
        sent: 0,
        failed: 0,
        webPushSent: 0,
        webPushReady: Boolean(ensureAutoVapidKeys()),
        httpV1Configured: Boolean(loadFcmServiceAccount()),
        queued: false,
        oneSignalConfigured: Boolean(process.env.ONESIGNAL_REST_API_KEY),
        oneSignalSent: 0,
        oneSignalNotificationId: undefined,
      };
    }
  }

  const clickUrl = isCall
    ? `/?openCall=${encodeURIComponent(payload.callId || payload.roomId || "active")}&isVideo=${isVideo ? "1" : "0"}${payload.roomId ? `&roomId=${encodeURIComponent(payload.roomId)}` : ""}`
    : payload.fromId
      ? `/?openChat=${encodeURIComponent(payload.fromId)}&senderName=${encodeURIComponent(payload.fromName || payload.title || "Chat")}`
      : "/";

  // 1. Always queue for WebView / reconnect polling fallback
  enqueuePendingPush(uid, {
    kind: payload.kind,
    title: payload.title,
    body: payload.body,
    callId: payload.callId,
    roomId: payload.roomId,
    groupId: payload.groupId,
    fromId: payload.fromId,
    fromName: payload.fromName,
    isVideo,
    data: payload.extraData,
  });

  // 2. Send Web Push and OneSignal in parallel
  const [wpRes, osRes] = await Promise.all([
    sendWebPushToUser(uid, {
      kind: payload.kind,
      title: payload.title,
      body: payload.body,
      callId: payload.callId,
      roomId: payload.roomId,
      groupId: payload.groupId,
      fromId: payload.fromId,
      fromName: payload.fromName,
      isVideo,
      icon: payload.icon,
      clickUrl,
      explicitSubscription: payload.explicitSubscription,
    }),
    sendOneSignalToUser(uid, {
      kind: payload.kind,
      title: payload.title,
      body: payload.body,
      callId: payload.callId,
      roomId: payload.roomId,
      groupId: payload.groupId,
      chatId: payload.chatId,
      fromId: payload.fromId,
      fromName: payload.fromName,
      callerAvatar: payload.callerAvatar || payload.icon,
      isVideo,
      clickUrl,
    }),
  ]);

  // 3. Optional FCM HTTP v1 fallback (only runs if a Firebase Service Account is configured)
  const accessToken = await getFcmAccessToken();
  if (!accessToken) {
    return {
      ok: true,
      sent: wpRes.sent + osRes.sent,
      failed: wpRes.failed,
      webPushSent: wpRes.sent,
      webPushReady: wpRes.ready,
      httpV1Configured: false,
      queued: true,
      oneSignalConfigured: osRes.configured,
      oneSignalSent: osRes.sent,
      oneSignalNotificationId: osRes.notificationId,
    };
  }

  const storedEntries = getUserFcmTokens(uid);
  const targets = payload.explicitToken
    ? [String(payload.explicitToken).trim()]
    : storedEntries.map((t) => t.token);

  if (targets.length === 0) {
    return {
      ok: true,
      sent: wpRes.sent + osRes.sent,
      failed: wpRes.failed,
      webPushSent: wpRes.sent,
      webPushReady: wpRes.ready,
      httpV1Configured: true,
      queued: true,
      oneSignalConfigured: osRes.configured,
      oneSignalSent: osRes.sent,
      oneSignalNotificationId: osRes.notificationId,
    };
  }

  const projectId = getFcmProjectId();
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;

  const dataMap: Record<string, string> = {
    kind: payload.kind,
    title: String(payload.title || "Kōmō").slice(0, 100),
    body: String(payload.body || "").slice(0, 200),
    callId: String(payload.callId || ""),
    roomId: String(payload.roomId || ""),
    groupId: String(payload.groupId || ""),
    fromId: String(payload.fromId || ""),
    fromName: String(payload.fromName || payload.title || "Kōmō").slice(0, 60),
    isVideo: isVideo ? "true" : "false",
    icon: String(payload.icon || "/pwa-192x192.png"),
    clickUrl,
    ...(payload.extraData || {}),
  };

  let sent = 0;
  let failed = 0;
  const deadTokens = new Set<string>();

  await Promise.all(
    targets.map(async (deviceToken) => {
      const messageBody: Record<string, any> = {
        message: {
          token: deviceToken,
          data: dataMap,
          android: {
            priority: "HIGH",
            ttl: isCall ? "30s" : "3600s",
          },
          webpush: {
            headers: {
              Urgency: isCall ? "high" : "normal",
              TTL: isCall ? "30" : "3600",
            },
            fcm_options: {
              link: clickUrl,
            },
          },
        },
      };

      // Attach notification block for non-cancel alerts so killed Android APKs & browsers still display it
      if (!isCancel) {
        const tag = isCall
          ? `komo-call-${payload.callId || payload.roomId || "active"}`
          : `komo-msg-${payload.fromId || "chat"}`;
        messageBody.message.notification = {
          title: payload.title,
          body: payload.body,
        };
        messageBody.message.android.notification = {
          channel_id: isCall ? "komo_calls" : "komo_messages",
          sound: "default",
          default_vibrate_timings: false,
          vibrate_timings: isCall ? ["0.5s", "0.22s", "0.5s", "0.22s", "0.5s"] : ["0.18s", "0.08s", "0.18s"],
          notification_priority: isCall ? "PRIORITY_MAX" : "PRIORITY_HIGH",
          visibility: "PUBLIC",
          tag,
        };
        messageBody.message.webpush.notification = {
          title: payload.title,
          body: payload.body,
          icon: "/pwa-192x192.png",
          badge: "/pwa-192x192.png",
          tag,
          renotify: true,
          requireInteraction: isCall,
          vibrate: isCall ? [500, 220, 500, 220, 500, 220, 500] : [180, 80, 180],
          actions: isCall
            ? [
                { action: "accept", title: isVideo ? "Answer Video" : "Answer" },
                { action: "decline", title: "Decline" },
              ]
            : [{ action: "open", title: "Reply" }],
        };
      }

      try {
        const r = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(messageBody),
        });
        if (r.ok) {
          sent += 1;
        } else {
          failed += 1;
          const errText = await r.text().catch(() => "");
          if (/UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/i.test(errText)) {
            deadTokens.add(deviceToken);
          }
          console.warn("[FCM] Send rejected:", r.status, errText.slice(0, 180));
        }
      } catch (err) {
        failed += 1;
        console.warn("[FCM] Send network error:", err instanceof Error ? err.message : String(err));
      }
    })
  );

  if (deadTokens.size > 0 && !payload.explicitToken) {
    saveUserFcmTokens(
      uid,
      storedEntries.filter((e) => !deadTokens.has(e.token))
    );
  }

  return {
    ok: true,
    sent: wpRes.sent + osRes.sent + sent,
    failed: wpRes.failed + failed,
    webPushSent: wpRes.sent,
    webPushReady: wpRes.ready,
    httpV1Configured: true,
    queued: true,
    oneSignalConfigured: osRes.configured,
    oneSignalSent: osRes.sent,
    oneSignalNotificationId: osRes.notificationId,
  };
}

function ensureDir(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return true;
  } catch {
    return false;
  }
}

function indexDoc(id: string, doc: StoredDoc) {
  if (doc && typeof doc._parent === "string" && doc._parent.length > 0) {
    let children = parentIndex.get(doc._parent);
    if (!children) {
      children = new Set();
      parentIndex.set(doc._parent, children);
    }
    children.add(id);
  }
}

function unindexDoc(id: string, prev?: StoredDoc) {
  if (prev && typeof prev._parent === "string" && prev._parent.length > 0) {
    const children = parentIndex.get(prev._parent);
    if (children) {
      children.delete(id);
      if (children.size === 0) parentIndex.delete(prev._parent);
    }
  }
}

function isProtectedEntityId(id: string): boolean {
  return (
    id.includes("_users|") ||
    id.includes("_registry|") ||
    id.includes("_groups|") ||
    id.includes("_dp_store|") ||
    id.includes("_aliases|") ||
    id.includes("_muted_chats|") ||
    id.includes("_chat_clears|") ||
    id.includes("_email_to_user|") ||
    id.includes("_phone_to_user|") ||
    id.includes("_enterprise_requests|") ||
    id.startsWith("komo_admin_links|") ||
    id.startsWith("komo_files|")
  );
}

function isVolatileKey(id: string): boolean {
  return (
    id.includes("_status|") ||
    id.includes("_typing|") ||
    id.includes("_typing_") ||
    id.includes("_call_sig_") ||
    id.includes("_call_signals_") ||
    id.includes("_call_ice_") ||
    id.includes("_call_inbox_")
  );
}

function isCriticalKey(id: string): boolean {
  return (
    id.includes("_users|") ||
    id.includes("_registry|") ||
    id.includes("_bans|") ||
    id.includes("_aliases|") ||
    id.includes("_muted_chats|") ||
    id.includes("_chat_clears|") ||
    id.includes("_email_to_user|") ||
    id.includes("_phone_to_user|") ||
    id.includes("_appeals|") ||
    id.includes("_enterprise_requests|") ||
    id.includes("_groups|") ||
    id.includes("_group_requests|") ||
    id.startsWith("komo_admin_links|") ||
    id.startsWith("komo_files|")
  );
}

function mergeDocRecord(id: string, doc: StoredDoc) {
  if (!doc || typeof doc !== "object") return false;
  const existing = store.get(id);
  const exTs = Number(existing?._updatedAt || 0);
  const inTs = Number(doc._updatedAt || 0);
  if (!existing || inTs >= exTs) {
    const merged: StoredDoc = { ...doc };
    if (
      existing?.verifiedBlueTick === true &&
      merged.verifiedBlueTick !== true &&
      (id.includes("_users|") || id.includes("_groups|"))
    ) {
      merged.verifiedBlueTick = true;
      merged.blueTickStatus = "approved";
      merged.enterpriseName = merged.enterpriseName || existing.enterpriseName || "";
      merged.enterpriseCategory = merged.enterpriseCategory || existing.enterpriseCategory || "";
      merged.verifiedAt = merged.verifiedAt || existing.verifiedAt;
    }
    // Honor explicit DP clears when newer, otherwise prevent stale SVG placeholders from overwriting real DPs
    const existingDpTs = Number(existing?.dpUpdatedAt || exTs || 0);
    const incomingDpTs = Number(merged.dpUpdatedAt || inTs || 0);
    if (merged.dpCleared === true && incomingDpTs >= existingDpTs) {
      // Allow explicit clear
    } else if (
      existing?.dpCleared === true &&
      existingDpTs > incomingDpTs &&
      typeof merged.dp === "string" &&
      merged.dp.startsWith("data:image/svg+xml")
    ) {
      merged.dpCleared = true;
      merged.dp = existing.dp;
      merged.dpUpdatedAt = existingDpTs;
    } else if (
      typeof existing?.dp === "string" &&
      existing.dp.startsWith("data:image/jpeg") &&
      typeof merged.dp === "string" &&
      merged.dp.startsWith("data:image/svg+xml")
    ) {
      merged.dp = existing.dp;
      if (existing.dpUpdatedAt && !merged.dpUpdatedAt) merged.dpUpdatedAt = existing.dpUpdatedAt;
    }
    if (existing) unindexDoc(id, existing);
    store.set(id, merged);
    indexDoc(id, merged);
    return true;
  }
  return false;
}

function appendWalEntry(entry: { op: "put" | "del"; id: string; doc?: StoredDoc; ts: number }) {
  const line = JSON.stringify(entry) + "\n";
  try {
    ensureDir(DATA_DIR);
    fs.appendFileSync(WAL_FILE, line, "utf8");
  } catch (err) {
    console.warn("[KomoDB WAL] Primary WAL append failed:", err);
  }
  try {
    if (ensureDir(MIRROR_DIR)) {
      fs.appendFileSync(MIRROR_WAL_FILE, line, "utf8");
    }
  } catch {
    // Best-effort mirror
  }
}

function replayWalFile(walPath: string): number {
  let replayed = 0;
  try {
    if (!fs.existsSync(walPath)) return 0;
    const content = fs.readFileSync(walPath, "utf8");
    if (!content) return 0;
    const lines = content.split("\n");
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (!entry || typeof entry.id !== "string") continue;
        if (entry.op === "del") {
          const prev = store.get(entry.id);
          if (prev) {
            unindexDoc(entry.id, prev);
            store.delete(entry.id);
            replayed++;
          }
        } else if (entry.op === "put" && entry.doc && typeof entry.doc === "object") {
          if (mergeDocRecord(entry.id, entry.doc)) replayed++;
        }
      } catch {
        // Ignore truncated last line on sudden crash
      }
    }
  } catch (err) {
    console.warn("[KomoDB WAL] Replay warning for", walPath, err);
  }
  return replayed;
}

function repairIncompleteUsers(): number {
  let repaired = 0;
  const dpStoreEntries: Array<{ ns: string; sid: string; dp: string; ts: number }> = [];
  const regByUserKey = new Map<string, string>();

  for (const [id, doc] of store.entries()) {
    if (!doc || typeof doc !== "object") continue;
    const dpIdx = id.indexOf("_dp_store|");
    if (dpIdx > 0 && typeof doc.dp === "string" && doc.dp.length > 32) {
      const ns = id.slice(0, dpIdx);
      const sid = doc._key || id.slice(dpIdx + "_dp_store|".length);
      dpStoreEntries.push({ ns, sid, dp: doc.dp, ts: Number(doc.ts || doc._updatedAt || 0) });
    }
    const regIdx = id.indexOf("_registry|");
    if (regIdx > 0) {
      const ns = id.slice(0, regIdx);
      const sid = doc._key || id.slice(regIdx + "_registry|".length);
      const val = Object.prototype.hasOwnProperty.call(doc, "_val") ? String(doc._val || "") : "";
      if (val) regByUserKey.set(`${ns}|${val}`, sid);
    }
  }

  for (const [id, doc] of Array.from(store.entries())) {
    const uIdx = id.indexOf("_users|");
    if (uIdx <= 0 || !doc || typeof doc !== "object") continue;
    const ns = id.slice(0, uIdx);
    const key = doc._key || id.slice(uIdx + "_users|".length);
    let dirty = false;

    if (!doc.username || typeof doc.username !== "string") {
      doc.username = key.includes("__") ? key.split("__")[0] : key;
      dirty = true;
    }
    if (!doc.userKey) {
      doc.userKey = key;
      dirty = true;
    }
    if (!doc.shortId) {
      let recoveredSid = regByUserKey.get(`${ns}|${key}`) || "";
      if (!recoveredSid && typeof doc.dp === "string" && doc.dp.length > 32) {
        const dpMatch = dpStoreEntries.find((d) => d.ns === ns && d.dp === doc.dp);
        if (dpMatch) recoveredSid = dpMatch.sid;
      }
      if (!recoveredSid) {
        recoveredSid =
          "r_" + crypto.createHash("md5").update(`${ns}:${key}`).digest("hex").slice(0, 8);
      }
      doc.shortId = recoveredSid;
      dirty = true;
    }

    if (typeof doc.contacts === "undefined") {
      doc.contacts = "[]";
      dirty = true;
    }
    if (typeof doc.socials === "undefined") {
      doc.socials = '{"instagram":"","twitter":""}';
      dirty = true;
    }
    if (typeof doc.blocked === "undefined") {
      doc.blocked = "[]";
      dirty = true;
    }
    if (typeof doc.deleted === "undefined") {
      doc.deleted = "[]";
      dirty = true;
    }

    if (dirty) {
      doc._parent = `${ns}_users`;
      doc._key = key;
      doc._updatedAt = doc._updatedAt || Date.now();
      store.set(id, doc);
      indexDoc(id, doc);
      repaired++;
    }

    // Ensure registry always points shortId -> userKey
    const regId = `${ns}_registry|${doc.shortId}`;
    const existingReg = store.get(regId);
    const existingRegVal = existingReg && Object.prototype.hasOwnProperty.call(existingReg, "_val") ? existingReg._val : null;
    if (!existingReg || existingRegVal !== key) {
      const regDoc: StoredDoc = {
        _val: key,
        _parent: `${ns}_registry`,
        _key: doc.shortId,
        _updatedAt: Date.now(),
      };
      store.set(regId, regDoc);
      indexDoc(regId, regDoc);
      repaired++;
    }
  }

  if (repaired > 0) {
    console.log(`[KomoDB] Repaired/re-indexed ${repaired} partial or legacy user record(s).`);
  }
  return repaired;
}

function loadSnapshotFile(filePath: string): number {
  try {
    if (!fs.existsSync(filePath)) return 0;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Record<string, StoredDoc>;
    let count = 0;
    for (const [id, doc] of Object.entries(parsed)) {
      if (doc && typeof doc === "object") {
        if (mergeDocRecord(id, doc)) count++;
      }
    }
    return count;
  } catch (err) {
    console.warn("[KomoDB] Snapshot read warning for", filePath, err);
    return 0;
  }
}

function loadDatabase() {
  ensureDir(DATA_DIR);
  ensureDir(BACKUP_DIR);
  ensureDir(UPLOADS_DIR);
  ensureDir(MIRROR_DIR);
  ensureDir(MIRROR_UPLOADS_DIR);

  // Merge all valid snapshot sources (primary disk, rolling backup, persistent mirror) so zero records can vanish
  const candidates = [DB_FILE, LATEST_BACKUP_FILE, MIRROR_DB_FILE]
    .filter((f) => fs.existsSync(f))
    .map((f) => ({ file: f, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);

  for (const c of candidates) {
    loadSnapshotFile(c.file);
  }

  const replayedPrimary = replayWalFile(WAL_FILE);
  const replayedMirror = replayWalFile(MIRROR_WAL_FILE);
  const repaired = repairIncompleteUsers();

  console.log(
    `[KomoDB] Ready with ${store.size} records (WAL +${replayedPrimary + replayedMirror}, repaired ${repaired}).`
  );

  if (
    replayedPrimary > 0 ||
    replayedMirror > 0 ||
    repaired > 0 ||
    (store.size > 0 && (!fs.existsSync(DB_FILE) || !fs.existsSync(MIRROR_DB_FILE)))
  ) {
    flushDatabaseNow();
  }
}

function atomicWriteJson(targetFile: string, content: string) {
  const dir = path.dirname(targetFile);
  ensureDir(dir);
  const tmpFile = targetFile + ".tmp";
  fs.writeFileSync(tmpFile, content, "utf8");
  fs.renameSync(tmpFile, targetFile);
}

function flushDatabaseNow() {
  if (isSaving) {
    saveQueued = true;
    return;
  }
  isSaving = true;
  try {
    ensureDir(DATA_DIR);
    ensureDir(BACKUP_DIR);
    const obj: Record<string, StoredDoc> = {};
    for (const [k, v] of store.entries()) {
      obj[k] = v;
    }
    const serialized = JSON.stringify(obj);

    // Safety guard: never wipe non-empty backup with an empty snapshot
    if (store.size === 0 && fs.existsSync(LATEST_BACKUP_FILE)) {
      const prevSize = fs.statSync(LATEST_BACKUP_FILE).size;
      if (prevSize > 16) {
        console.warn("[KomoDB] Prevented accidental empty flush over existing backup.");
        return;
      }
    }

    atomicWriteJson(DB_FILE, serialized);
    atomicWriteJson(LATEST_BACKUP_FILE, serialized);
    try {
      if (ensureDir(MIRROR_DIR)) {
        atomicWriteJson(MIRROR_DB_FILE, serialized);
      }
    } catch {
      // Best-effort mirror
    }

    // Safely truncate WAL files after full atomic snapshots are confirmed on disk
    try {
      if (fs.existsSync(WAL_FILE)) fs.writeFileSync(WAL_FILE, "", "utf8");
      if (fs.existsSync(MIRROR_WAL_FILE)) fs.writeFileSync(MIRROR_WAL_FILE, "", "utf8");
      lastWalCompactedCount = store.size;
    } catch {
      // Ignore WAL truncate errors
    }
  } catch (err) {
    console.error("[KomoDB] Failed to persist database:", err);
  } finally {
    isSaving = false;
    if (saveQueued) {
      saveQueued = false;
      scheduleSave();
    }
  }
}

function scheduleSave(immediate = false) {
  if (immediate) {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    flushDatabaseNow();
    return;
  }
  if (saveTimer) return;
  // Batch non-critical full JSON flushes (WAL already logs mutations immediately) to minimize CPU & disk pressure under scale
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushDatabaseNow();
  }, 2500);
}

// ===== Pure Persistent Disk + WAL + Mirror Engine (Zero External Quota Limits) =====
let lastFlushedAt = Date.now();

function unwrapDoc(doc: StoredDoc | undefined): any {
  if (!doc) return undefined;
  if (Object.prototype.hasOwnProperty.call(doc, "_val")) {
    return doc._val;
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k === "_parent" || k === "_key" || k === "_updatedAt") continue;
    clean[k] = v;
  }
  return clean;
}

function getKeyFromId(id: string, doc?: StoredDoc): string {
  if (doc && typeof doc._key === "string" && doc._key.length > 0) return doc._key;
  const parts = id.split("|");
  return parts[parts.length - 1] || id;
}

function sanitizePath(rawPath: unknown): string[] | null {
  if (!Array.isArray(rawPath) || rawPath.length === 0 || rawPath.length > 12) return null;
  const clean: string[] = [];
  for (const seg of rawPath) {
    if (typeof seg !== "string") return null;
    const s = seg.trim();
    if (!s || s.length > 512) return null;
    clean.push(s);
  }
  return clean;
}

function sanitizeId(rawId: unknown): string | null {
  if (typeof rawId !== "string") return null;
  const id = rawId.trim();
  if (!id || id.length > 2048) return null;
  return id;
}

function applyPut(
  io: SocketIOServer,
  pathArr: string[],
  rawData: any
): { id: string; value: any; key: string; parent?: string } {
  const id = pathArr.join("|");
  const parent = pathArr.length > 1 ? pathArr.slice(0, -1).join("|") : undefined;
  const key = pathArr[pathArr.length - 1];
  const prev = store.get(id);

  const isExplicitDelete = Boolean(rawData && typeof rawData === "object" && rawData._explicitDelete === true);

  if (rawData === null || rawData === undefined || isExplicitDelete) {
    // Hard safety guard: never delete protected records or persisted chat history accidentally unless explicitly requested
    const isProtectedMsg = id.includes("_chat_private_") || id.includes("_chat_group_");
    if ((rawData === null || rawData === undefined) && (isProtectedEntityId(id) || isProtectedMsg)) {
      console.warn("[KomoDB] Blocked accidental null wipe of protected entity:", id);
      return { id, value: unwrapDoc(prev), key, parent };
    }
    if (prev) {
      unindexDoc(id, prev);
      store.delete(id);
      if (!isVolatileKey(id)) {
        appendWalEntry({ op: "del", id, ts: Date.now() });
      }
      scheduleSave(true);
    }
    io.to(`doc:${id}`).emit("db:doc", { id, data: null });
    if (parent) {
      io.to(`map:${parent}`).emit("db:mapChange", { parent, key, id, data: null });
    }
    return { id, value: null, key, parent };
  }

  let nextDoc: StoredDoc;
  if (typeof rawData !== "object" || Array.isArray(rawData)) {
    nextDoc = { _val: rawData };
  } else {
    const base = prev && !Object.prototype.hasOwnProperty.call(prev, "_val") ? { ...prev } : {};
    const adminRevoke = rawData._adminRevoke === true;
    const incoming = { ...rawData };
    delete incoming._adminRevoke;
    delete incoming._explicitDelete;
    nextDoc = { ...base, ...incoming };
    delete nextDoc._val;

    // Permanent Blue Tick Lock
    const isVerifiableEntity = id.includes("_users|") || id.includes("_groups|");
    if (isVerifiableEntity && prev?.verifiedBlueTick === true && nextDoc.verifiedBlueTick !== true && !adminRevoke) {
      nextDoc.verifiedBlueTick = true;
      nextDoc.blueTickStatus = "approved";
      if (!nextDoc.enterpriseName && prev.enterpriseName) nextDoc.enterpriseName = prev.enterpriseName;
      if (!nextDoc.enterpriseCategory && prev.enterpriseCategory) nextDoc.enterpriseCategory = prev.enterpriseCategory;
      if (!nextDoc.verifiedAt && prev.verifiedAt) nextDoc.verifiedAt = prev.verifiedAt;
    }

    // Prevent stale sent_pending from overwriting an auto-accepted official connection
    if (id.includes("_inbox_") && prev?.autoAccepted === true && prev?.status === "accepted" && incoming.status === "sent_pending") {
      nextDoc.status = "accepted";
      nextDoc.autoAccepted = true;
    }

    // Preserve identity & handle intentional DP clears vs stale SVG fallbacks
    if (id.includes("_users|")) {
      if (!nextDoc.username && prev?.username) nextDoc.username = prev.username;
      if (!nextDoc.shortId && prev?.shortId) nextDoc.shortId = prev.shortId;
      if (!nextDoc.userKey) nextDoc.userKey = prev?.userKey || key;
      if (!nextDoc.pin && prev?.pin) nextDoc.pin = prev.pin;
      const incomingDp = typeof incoming.dp === "string" ? incoming.dp : "";
      if (incoming.dpCleared === true) {
        nextDoc.dpCleared = true;
        nextDoc.dpUpdatedAt = Number(incoming.dpUpdatedAt || Date.now());
      } else if (incomingDp && !incomingDp.startsWith("data:image/svg+xml") && incomingDp.length > 32) {
        nextDoc.dpCleared = false;
        nextDoc.dpUpdatedAt = Number(incoming.dpUpdatedAt || Date.now());
      } else if (
        prev?.dp &&
        typeof prev.dp === "string" &&
        !prev.dp.startsWith("data:image/svg+xml") &&
        incomingDp.startsWith("data:image/svg+xml") &&
        incoming.dpCleared !== true
      ) {
        nextDoc.dp = prev.dp;
      }
    }
  }

  if (parent) {
    nextDoc._parent = parent;
    nextDoc._key = key;
  }
  nextDoc._updatedAt = Date.now();

  if (prev) unindexDoc(id, prev);
  store.set(id, nextDoc);
  indexDoc(id, nextDoc);

  const isCritical = isCriticalKey(id);
  const volatile = isVolatileKey(id);
  if (!volatile) {
    appendWalEntry({ op: "put", id, doc: nextDoc, ts: nextDoc._updatedAt });
    scheduleSave(isCritical);
  }

  const unwrapped = unwrapDoc(nextDoc);
  io.to(`doc:${id}`).emit("db:doc", { id, data: unwrapped });
  if (parent) {
    io.to(`map:${parent}`).emit("db:mapChange", { parent, key, id, data: unwrapped });
  }
  return { id, value: unwrapped, key, parent };
}

function listChildren(parentId: string, maxItems = 1000, sinceTs = 0): Array<{ key: string; data: any }> {
  const children = parentIndex.get(parentId);
  if (!children || children.size === 0) return [];
  const cap = Math.max(1, Math.min(Number(maxItems) || 1000, 5000));
  const since = Math.max(0, Number(sinceTs) || 0);
  const isChatRoom = parentId.includes("_chat_");

  if (since > 0) {
    const delta: Array<{ key: string; data: any; ts: number }> = [];
    for (const childId of children) {
      const doc = store.get(childId);
      if (!doc) continue;
      const docTs = Number(doc._updatedAt || doc.ts || 0);
      if (docTs <= since) continue;
      delta.push({
        key: getKeyFromId(childId, doc),
        data: unwrapDoc(doc),
        ts: docTs,
      });
    }
    if (isChatRoom && delta.length > cap) {
      delta.sort((a, b) => Number(a.data?.ts || a.ts || 0) - Number(b.data?.ts || b.ts || 0));
      return delta.slice(-cap).map(({ key, data }) => ({ key, data }));
    }
    return delta.slice(0, cap).map(({ key, data }) => ({ key, data }));
  }

  if (isChatRoom && children.size > cap) {
    const allMsgs: Array<{ key: string; data: any; ts: number }> = [];
    for (const childId of children) {
      const doc = store.get(childId);
      if (!doc) continue;
      allMsgs.push({
        key: getKeyFromId(childId, doc),
        data: unwrapDoc(doc),
        ts: Number(doc.ts || doc._updatedAt || 0),
      });
    }
    allMsgs.sort((a, b) => a.ts - b.ts);
    return allMsgs.slice(-cap).map(({ key, data }) => ({ key, data }));
  }

  const out: Array<{ key: string; data: any }> = [];
  for (const childId of children) {
    const doc = store.get(childId);
    if (!doc) continue;
    out.push({
      key: getKeyFromId(childId, doc),
      data: unwrapDoc(doc),
    });
    if (out.length >= cap) break;
  }
  return out;
}

function checkUserBanned(ns: string, uLower: string, userKey?: string, shortId?: string): { banned: boolean; banTarget: string } {
  const checks = [uLower, userKey, shortId].filter((v): v is string => typeof v === "string" && v.length > 0);
  for (const target of checks) {
    const doc = store.get(`${ns}_bans|${target}`);
    const val = doc ? unwrapDoc(doc) : false;
    if (val === true) return { banned: true, banTarget: target };
  }
  return { banned: false, banTarget: "" };
}

function parseJsonArr(val: any): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x || "").trim()).filter(Boolean);
  if (typeof val === "string") {
    try {
      const p = JSON.parse(val || "[]");
      return Array.isArray(p) ? p.map((x) => String(x || "").trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function getDirBytes(dirPath: string): number {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch {}
      } else if (ent.isDirectory()) {
        total += getDirBytes(full);
      }
    }
  } catch {}
  return total;
}

function getDiskSpaceStats(targetDir: string): { freeDiskBytes: number; totalDiskBytes: number } {
  try {
    const fn = (fs as any).statfsSync;
    if (typeof fn === "function") {
      const st = fn.call(fs, fs.existsSync(targetDir) ? targetDir : process.cwd());
      const bsize = Number(st?.bsize || 0);
      const bavail = Number(st?.bavail ?? st?.bfree ?? 0);
      const blocks = Number(st?.blocks || 0);
      if (bsize > 0 && blocks > 0) {
        return {
          freeDiskBytes: Math.max(0, bavail * bsize),
          totalDiskBytes: Math.max(0, blocks * bsize),
        };
      }
    }
  } catch {}
  return { freeDiskBytes: 0, totalDiskBytes: 0 };
}

function parseFriendlyDeviceLabel(userAgent: string): string {
  const ua = String(userAgent || "");
  if (!ua) return "Unknown Device";
  let device = "Desktop";
  if (/Lenovo|TB-X|TB30|M10/i.test(ua)) device = "Lenovo Tab";
  else if (/iPad/i.test(ua)) device = "iPad";
  else if (/iPhone/i.test(ua)) device = "iPhone";
  else if (/OnePlus/i.test(ua)) device = "OnePlus Phone";
  else if (/Samsung|SM-/i.test(ua)) device = "Samsung Phone";
  else if (/Pixel/i.test(ua)) device = "Pixel Phone";
  else if (/Android/i.test(ua)) device = /Mobile/i.test(ua) ? "Android Phone" : "Android Tablet";
  else if (/Windows/i.test(ua)) device = "Windows PC";
  else if (/Macintosh|Mac OS X/i.test(ua)) device = "Mac";
  else if (/Linux/i.test(ua)) device = "Linux PC";

  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Chrome\/|CriOS\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  return `${device} · ${browser}`;
}

function findUserDocByShortId(ns: string, sid: string): { key: string; doc: StoredDoc; fullId: string } | null {
  if (!sid) return null;
  const regDoc = store.get(`${ns}_registry|${sid}`);
  const regKey = regDoc ? String(unwrapDoc(regDoc) || "") : "";
  if (regKey) {
    const direct = store.get(`${ns}_users|${regKey}`);
    if (direct && typeof direct === "object" && !direct._explicitDelete) {
      return { key: regKey, doc: direct, fullId: `${ns}_users|${regKey}` };
    }
  }
  const prefix = `${ns}_users|`;
  for (const [id, doc] of store.entries()) {
    if (!id.startsWith(prefix) || !doc || typeof doc !== "object" || doc._explicitDelete) continue;
    const key = id.slice(prefix.length);
    if (String(doc.shortId || key) === sid || key === sid) {
      return { key, doc, fullId: id };
    }
  }
  return null;
}

function parseJsonObj(val: any): Record<string, any> {
  if (val && typeof val === "object" && !Array.isArray(val)) return { ...val };
  if (typeof val === "string") {
    try {
      const p = JSON.parse(val || "{}");
      return p && typeof p === "object" && !Array.isArray(p) ? p : {};
    } catch {
      return {};
    }
  }
  return {};
}

function getMergedAliasesForUser(ns: string, shortId: string, userDoc?: StoredDoc): Record<string, string> {
  const fromUser = parseJsonObj(userDoc?.aliases);
  const aliasRec = store.get(`${ns}_aliases|${shortId}`);
  const fromStore = parseJsonObj(aliasRec ? unwrapDoc(aliasRec) : null);
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...fromUser, ...fromStore })) {
    const sk = String(k || "").trim();
    const sv = typeof v === "string" ? v.trim() : "";
    if (sk && sv) merged[sk] = sv;
  }
  return merged;
}

function getMutedChatsMapForUser(ns: string, shortId: string, userDoc?: StoredDoc): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const uDoc = userDoc || findUserDocByShortId(ns, shortId)?.doc;
  const fromUserArr = parseJsonArr(uDoc?.mutedChats);
  for (const id of fromUserArr) {
    const s = String(id || "").trim();
    if (s) out[s] = true;
  }
  const rec = store.get(`${ns}_muted_chats|${shortId}`);
  const fromStore = parseJsonObj(rec ? unwrapDoc(rec) : null);
  for (const [k, v] of Object.entries(fromStore)) {
    const sk = String(k || "").trim();
    if (!sk || sk.startsWith("_")) continue;
    if (v === true || v === "true" || v === 1) out[sk] = true;
    else if (v === false || v === "false" || v === 0) out[sk] = false;
  }
  return out;
}

function getMutedChatsForUser(ns: string, shortId: string, userDoc?: StoredDoc): string[] {
  const map = getMutedChatsMapForUser(ns, shortId, userDoc);
  return Object.keys(map).filter((k) => map[k] === true);
}

function isChatMutedForUser(ns: string, userId: string, candidateIds: Array<string | undefined>): boolean {
  if (!userId) return false;
  const map = getMutedChatsMapForUser(ns, userId);
  for (const cid of candidateIds) {
    const s = String(cid || "").trim();
    if (s && map[s] === true) return true;
  }
  return false;
}

function getChatClearRecord(ns: string, parent: string): Record<string, number> {
  const rec = store.get(`${ns}_chat_clears|${parent}`);
  const raw = parseJsonObj(rec ? unwrapDoc(rec) : null);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const ts = Number(v || 0);
    if (k && Number.isFinite(ts) && ts > 0) out[k] = ts;
  }
  return out;
}

function getRoomClearCutoff(ns: string, parent: string, shortId: string): number {
  if (!shortId || !parent) return 0;
  const rec = getChatClearRecord(ns, parent);
  return Number(rec[shortId] || 0);
}

function performMutualContactDelete(io: SocketIOServer, ns: string, actorSid: string, targetSid: string): { ok: boolean } {
  if (!actorSid || !targetSid || actorSid === targetSid) return { ok: false };
  const actorEntry = findUserDocByShortId(ns, actorSid);
  const targetEntry = findUserDocByShortId(ns, targetSid);
  const now = Date.now();

  if (actorEntry) {
    const aContacts = parseJsonArr(actorEntry.doc.contacts).filter((id) => id !== targetSid);
    const aBlocked = parseJsonArr(actorEntry.doc.blocked).filter((id) => id !== targetSid);
    const aDeleted = Array.from(new Set([...parseJsonArr(actorEntry.doc.deleted), targetSid]));
    applyPut(io, [`${ns}_users`, actorEntry.key], {
      contacts: JSON.stringify(aContacts),
      blocked: JSON.stringify(aBlocked),
      deleted: JSON.stringify(aDeleted),
    });
  }
  if (targetEntry) {
    const tContacts = parseJsonArr(targetEntry.doc.contacts).filter((id) => id !== actorSid);
    const tDeleted = Array.from(new Set([...parseJsonArr(targetEntry.doc.deleted), actorSid]));
    applyPut(io, [`${ns}_users`, targetEntry.key], {
      contacts: JSON.stringify(tContacts),
      deleted: JSON.stringify(tDeleted),
    });
  }

  applyPut(io, [`${ns}_inbox_${actorSid}`, targetSid], { status: "deleted", deletedBy: actorSid, timestamp: now });
  applyPut(io, [`${ns}_inbox_${targetSid}`, actorSid], { status: "deleted", deletedBy: actorSid, timestamp: now });

  io.emit("contact_deleted", { actorId: actorSid, targetId: targetSid, mutual: true, ts: now });
  return { ok: true };
}

function isContactOrPrivileged(ns: string, requesterSid: string, targetSid: string, targetDoc: StoredDoc): boolean {
  if (!requesterSid) return false;
  if (requesterSid === targetSid) return true;
  if (requesterSid === "official" || requesterSid.toLowerCase() === "admin") return true;
  const reqEntry = findUserDocByShortId(ns, requesterSid);
  if (reqEntry && (reqEntry.doc.isOfficialSystemAccount || reqEntry.doc.isAdmin)) return true;
  const targetContacts = new Set(parseJsonArr(targetDoc?.contacts));
  if (targetContacts.has(requesterSid)) return true;
  if (reqEntry) {
    const reqContacts = new Set(parseJsonArr(reqEntry.doc?.contacts));
    if (reqContacts.has(targetSid)) return true;
  }
  return false;
}

function collectDeduplicatedUsers(nsFilter?: string): Array<{
  ns: string;
  userKey: string;
  shortId: string;
  doc: StoredDoc;
}> {
  const bestByKey = new Map<string, { ns: string; userKey: string; shortId: string; doc: StoredDoc; score: number }>();
  for (const [id, doc] of store.entries()) {
    const uIdx = id.indexOf("_users|");
    if (uIdx <= 0 || !doc || typeof doc !== "object") continue;
    const ns = id.slice(0, uIdx);
    if (nsFilter && ns !== nsFilter) continue;
    if (doc._explicitDelete === true || doc.deleted === true) continue;
    const userKey = id.slice(uIdx + "_users|".length).trim();
    if (!userKey) continue;
    const rawUsername = String(doc.username || "").trim();
    const rawShortId = String(doc.shortId || "").trim();
    // Skip empty stub records that have neither username nor shortId nor PIN
    if (!rawUsername && !rawShortId && !doc.pin) continue;
    const sid = rawShortId || userKey;
    const dedupId = `${ns}::${sid.toLowerCase()}`;

    const contactsLen = parseJsonArr(doc.contacts).length;
    const score =
      (doc.isOfficialSystemAccount ? 100000 : 0) +
      (doc.verifiedBlueTick ? 10000 : 0) +
      (doc.pin ? 5000 : 0) +
      (rawShortId ? 1000 : 0) +
      (typeof doc.dp === "string" && doc.dp.length > 32 && !doc.dp.startsWith("data:image/svg+xml") ? 200 : 0) +
      Math.min(contactsLen * 10, 500) +
      (userKey === rawShortId ? 0 : 1);

    const existing = bestByKey.get(dedupId);
    if (!existing) {
      bestByKey.set(dedupId, { ns, userKey, shortId: sid, doc, score });
    } else {
      const existingTs = Number(existing.doc._updatedAt || existing.doc.createdAt || 0);
      const nextTs = Number(doc._updatedAt || doc.createdAt || 0);
      if (score > existing.score || (score === existing.score && nextTs > existingTs)) {
        bestByKey.set(dedupId, { ns, userKey, shortId: sid, doc, score });
      }
    }
  }
  return Array.from(bestByKey.values()).map(({ ns, userKey, shortId, doc }) => ({ ns, userKey, shortId, doc }));
}

function getOfficialAccountCreds() {
  const username = String(process.env.KOMO_OFFICIAL_USER || "komo_official").trim().toLowerCase();
  const password = String(process.env.KOMO_OFFICIAL_PASS || "Komo@Official#9472");
  const pinHash = crypto.createHash("sha256").update(password).digest("hex");
  return { username, password, pinHash, shortId: "official" };
}

function seedOfficialAccount(io?: SocketIOServer) {
  const { username, pinHash, shortId } = getOfficialAccountCreds();
  const userPath = `${DEFAULT_NS}_users|${username}`;
  const existing = store.get(userPath);
  const now = Date.now();
  const officialAvatar = `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#10b981"/><stop offset="1" stop-color="#047857"/></linearGradient></defs><rect width="128" height="128" rx="64" fill="url(#g)"/><text x="64" y="76" font-family="Arial,sans-serif" font-weight="800" font-size="48" fill="#ffffff" text-anchor="middle">K</text><circle cx="96" cy="96" r="18" fill="#0ea5e9" stroke="#ffffff" stroke-width="4"/><polyline points="88,96 94,102 105,90" fill="none" stroke="#ffffff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  )}`;
  const doc: StoredDoc = {
    ...(existing && typeof existing === "object" ? existing : {}),
    username,
    userKey: username,
    shortId,
    pin: existing?.pin || pinHash,
    dp: existing?.dp && !String(existing.dp).startsWith("data:image/svg+xml") ? existing.dp : officialAvatar,
    bio: existing?.bio || "Official Kōmō Chat account. Friend requests sent from this account are automatically accepted.",
    accountType: "enterprise",
    enterpriseName: "Kōmō Official",
    enterpriseCategory: "Official",
    verifiedBlueTick: true,
    blueTickStatus: "approved",
    verifiedAt: existing?.verifiedAt || now,
    autoAcceptOutboundRequests: true,
    isOfficialSystemAccount: true,
    isPrivate: false,
    createdAt: existing?.createdAt || now,
    _parent: `${DEFAULT_NS}_users`,
    _key: username,
    _updatedAt: now,
  };
  if (existing) unindexDoc(userPath, existing);
  store.set(userPath, doc);
  indexDoc(userPath, doc);
  const regPath = `${DEFAULT_NS}_registry|${shortId}`;
  const regDoc: StoredDoc = { _val: username, _parent: `${DEFAULT_NS}_registry`, _key: shortId, _updatedAt: now };
  const prevReg = store.get(regPath);
  if (prevReg) unindexDoc(regPath, prevReg);
  store.set(regPath, regDoc);
  indexDoc(regPath, regDoc);
  if (!existing) {
    appendWalEntry({ op: "put", id: userPath, doc, ts: now });
    appendWalEntry({ op: "put", id: regPath, doc: regDoc, ts: now });
    scheduleSave(true);
    console.log(`[KomoDB] Seeded official auto-accept account: @${username} (shortId: ${shortId})`);
  }
  if (io) {
    io.to(`doc:${userPath}`).emit("db:doc", { id: userPath, data: unwrapDoc(doc) });
  }
}

function autoAcceptOfficialRequestIfNeeded(io: SocketIOServer, pathArr: string[], rawData: any): boolean {
  try {
    if (!Array.isArray(pathArr) || pathArr.length !== 2) return false;
    if (!rawData || typeof rawData !== "object" || rawData.status !== "pending") return false;
    const parent = pathArr[0];
    const inboxIdx = parent.indexOf("_inbox_");
    if (inboxIdx <= 0) return false;
    const ns = parent.slice(0, inboxIdx);
    const targetSid = parent.slice(inboxIdx + "_inbox_".length);
    const senderSid = pathArr[1];
    if (!targetSid || !senderSid || targetSid === senderSid) return false;

    const senderEntry = findUserDocByShortId(ns, senderSid);
    if (!senderEntry || senderEntry.doc.autoAcceptOutboundRequests !== true) return false;
    const targetEntry = findUserDocByShortId(ns, targetSid);
    if (!targetEntry) return false;

    const now = Date.now();
    const senderContacts = new Set(parseJsonArr(senderEntry.doc.contacts));
    const targetContacts = new Set(parseJsonArr(targetEntry.doc.contacts));
    senderContacts.add(targetSid);
    targetContacts.add(senderSid);

    const senderDeleted = parseJsonArr(senderEntry.doc.deleted).filter((id) => id !== targetSid);
    const targetDeleted = parseJsonArr(targetEntry.doc.deleted).filter((id) => id !== senderSid);

    applyPut(io, [`${ns}_users`, senderEntry.key], {
      contacts: JSON.stringify(Array.from(senderContacts)),
      deleted: JSON.stringify(senderDeleted),
    });
    applyPut(io, [`${ns}_users`, targetEntry.key], {
      contacts: JSON.stringify(Array.from(targetContacts)),
      deleted: JSON.stringify(targetDeleted),
    });

    applyPut(io, [`${ns}_inbox_${targetSid}`, senderSid], {
      status: "accepted",
      timestamp: now,
      autoAccepted: true,
      username: senderEntry.doc.username || senderSid,
      dp: senderEntry.doc.dp || "",
      verifiedBlueTick: Boolean(senderEntry.doc.verifiedBlueTick),
      enterpriseName: senderEntry.doc.enterpriseName || "",
    });
    applyPut(io, [`${ns}_inbox_${senderSid}`, targetSid], {
      status: "accepted",
      timestamp: now,
      autoAccepted: true,
      username: targetEntry.doc.username || targetSid,
      dp: targetEntry.doc.dp || "",
      verifiedBlueTick: Boolean(targetEntry.doc.verifiedBlueTick),
      enterpriseName: targetEntry.doc.enterpriseName || "",
    });
    return true;
  } catch (err) {
    console.warn("[KomoDB] autoAcceptOfficialRequestIfNeeded error:", err);
    return false;
  }
}

async function startServer() {
  loadDatabase();
  seedOfficialAccount();
  lastFlushedAt = Date.now();

  // Ephemeral RAM-only device login tracker (NEVER persisted to disk or WAL)
  const recentDeviceLogins: Array<{
    id: string;
    username: string;
    shortId: string;
    device: string;
    ip: string;
    loggedInAt: number;
  }> = [];

  function recordEphemeralDeviceLogin(req: express.Request, username: string, shortId: string) {
    try {
      const ua = String(req.headers["user-agent"] || "");
      const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      const ipRaw = fwd || req.socket.remoteAddress || "";
      const ipMasked = ipRaw ? ipRaw.replace(/(\.\d+)$/, ".***").replace(/^::ffff:/, "") : "unknown";
      recentDeviceLogins.unshift({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        username,
        shortId,
        device: parseFriendlyDeviceLabel(ua),
        ip: ipMasked,
        loggedInAt: Date.now(),
      });
      if (recentDeviceLogins.length > 40) recentDeviceLogins.length = 40;
    } catch {}
  }

  const app = express();
  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST", "PUT", "DELETE"] },
    maxHttpBufferSize: 25 * 1024 * 1024,
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  const PORT = Number(process.env.PORT) || 3000;
  // Boot Mediasoup SFU worker when mediasoup + ANNOUNCED_IP are present (falls back cleanly to P2P otherwise)
  void initMediasoupSfu();
  // High-efficiency Brotli + gzip compression for API JSON & static text assets
  app.use((req, res, next) => {
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    const wantsBr = acceptEnc.includes("br");
    const wantsGzip = acceptEnc.includes("gzip");
    if (!wantsBr && !wantsGzip) return next();

    const encodePayload = (buf: Buffer, done: (enc: string, out: Buffer) => void, fail: () => void) => {
      if (wantsBr && typeof zlib.brotliCompress === "function") {
        zlib.brotliCompress(
          buf,
          { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
          (err, out) => {
            if (!err && out) return done("br", out);
            if (wantsGzip) {
              zlib.gzip(buf, (gzErr, gzOut) => {
                if (!gzErr && gzOut) return done("gzip", gzOut);
                fail();
              });
            } else {
              fail();
            }
          }
        );
      } else if (wantsGzip) {
        zlib.gzip(buf, (err, out) => {
          if (!err && out) return done("gzip", out);
          fail();
        });
      } else {
        fail();
      }
    };

    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      try {
        if (res.headersSent || res.getHeader("Content-Encoding")) return origJson(body);
        const raw = JSON.stringify(body);
        if (!raw || raw.length < 1024) {
          return origJson(body);
        }
        encodePayload(
          Buffer.from(raw, "utf8"),
          (enc, compressed) => {
            if (res.headersSent) return;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Content-Encoding", enc);
            res.setHeader("Vary", "Accept-Encoding");
            res.send(compressed);
          },
          () => {
            if (!res.headersSent) origJson(body);
          }
        );
        return res;
      } catch {
        return origJson(body);
      }
    }) as any;

    const isCompressiblePath =
      req.method === "GET" &&
      (req.path === "/" ||
        /\.(?:html|js|mjs|cjs|css|svg|json|webmanifest|txt|xml)$/i.test(req.path));
    if (isCompressiblePath) {
      const origSend = res.send.bind(res);
      const chunks: Buffer[] = [];
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);

      const shouldSkipCompression = () => {
        if (res.headersSent || res.getHeader("Content-Encoding")) return true;
        const ct = String(res.getHeader("Content-Type") || "");
        if (ct && !/(?:text\/|javascript|json|svg\+xml|manifest)/i.test(ct)) return true;
        return false;
      };

      res.send = ((body?: any) => {
        if (shouldSkipCompression() || body == null) return origSend(body);
        const buf = Buffer.isBuffer(body)
          ? body
          : typeof body === "string"
            ? Buffer.from(body, "utf8")
            : null;
        if (!buf || buf.length < 1024) return origSend(body);
        encodePayload(
          buf,
          (enc, compressed) => {
            if (res.headersSent) return;
            res.setHeader("Content-Encoding", enc);
            res.setHeader("Vary", "Accept-Encoding");
            res.removeHeader("Content-Length");
            origSend(compressed);
          },
          () => {
            if (!res.headersSent) origSend(body);
          }
        );
        return res;
      }) as any;

      res.write = ((chunk: any, enc?: any, cb?: any) => {
        if (shouldSkipCompression()) return origWrite(chunk, enc, cb);
        if (chunk != null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? (enc as BufferEncoding) : "utf8"));
        }
        if (typeof enc === "function") enc();
        else if (typeof cb === "function") cb();
        return true;
      }) as any;

      res.end = ((chunk?: any, enc?: any, cb?: any) => {
        if (shouldSkipCompression() && chunks.length === 0) return origEnd(chunk, enc, cb);
        if (chunk != null && typeof chunk !== "function") {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? (enc as BufferEncoding) : "utf8"));
        }
        const callback = typeof chunk === "function" ? chunk : typeof enc === "function" ? enc : cb;
        const full = Buffer.concat(chunks);
        if (full.length < 1024 || res.getHeader("Content-Encoding")) {
          res.write = origWrite;
          res.end = origEnd;
          return origEnd(full, callback);
        }
        encodePayload(
          full,
          (encoding, compressed) => {
            res.write = origWrite;
            res.end = origEnd;
            if (res.headersSent) return;
            res.setHeader("Content-Encoding", encoding);
            res.setHeader("Vary", "Accept-Encoding");
            res.removeHeader("Content-Length");
            origEnd(compressed, callback);
          },
          () => {
            res.write = origWrite;
            res.end = origEnd;
            if (!res.headersSent) origEnd(full, callback);
          }
        );
        return res;
      }) as any;
    }

    next();
  });
  app.use(express.json({ limit: "25mb" }));

  const persistAndExit = () => {
    flushDatabaseNow();
    process.exit(0);
  };
  process.on("SIGINT", persistAndExit);
  process.on("SIGTERM", persistAndExit);

  type MeetParticipant = {
    socketId: string;
    peerId: string;
    name: string;
    dp: string;
    verifiedBlueTick: boolean;
    enterpriseName: string;
    isHost: boolean;
    muted: boolean;
    videoOff: boolean;
    screenSharing: boolean;
    onHold: boolean;
    speaking: boolean;
    joinedAt: number;
  };
  const meetRooms = new Map<string, Map<string, MeetParticipant>>();
  const socketToMeetRoom = new Map<string, string>();
  const socketToRtcCall = new Map<string, string>();
  const rtcSignalBuffer = new Map<string, { ts: number; items: Array<{ fromSocketId: string; signal: any }> }>();
  const RTC_BUFFER_TTL_MS = 90_000;
  function pruneRtcSignalBuffer() {
    const now = Date.now();
    for (const [k, v] of rtcSignalBuffer.entries()) {
      if (now - v.ts > RTC_BUFFER_TTL_MS) rtcSignalBuffer.delete(k);
    }
  }
  const userIdToSockets = new Map<string, Set<string>>();
  const activeCallUsers = new Map<string, { callId: string; mode: "audio" | "video" | "conference"; socketId: string; ts: number }>();
  const ringingCalls = new Map<
    string,
    { toId: string; fromId: string; fromName: string; isVideo: boolean; callerSocketId: string; ts: number }
  >();
  const endedCallIds = new Map<string, number>();
  const CALL_ENDED_TTL_MS = 10 * 60 * 1000;
  function pruneEndedCalls() {
    const now = Date.now();
    for (const [k, ts] of endedCallIds.entries()) {
      if (now - ts > CALL_ENDED_TTL_MS) endedCallIds.delete(k);
    }
    for (const [k, v] of ringingCalls.entries()) {
      if (now - v.ts > 90 * 1000) ringingCalls.delete(k);
    }
  }
  const socketToUserId = new Map<string, string>();

  function emitToUser(shortId: string, event: string, payload: any) {
    const cleanId = String(shortId || "").trim();
    if (!cleanId) return 0;
    const set = userIdToSockets.get(cleanId);
    if (!set || set.size === 0) return 0;
    let count = 0;
    for (const sid of set) {
      io.to(sid).emit(event, payload);
      count++;
    }
    return count;
  }

  function normalizeRoomId(raw: any): string {
    return String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 48);
  }

  function leaveMeetRoom(socketId: string) {
    const roomId = socketToMeetRoom.get(socketId);
    if (!roomId) return;
    socketToMeetRoom.delete(socketId);
    const room = meetRooms.get(roomId);
    if (!room) return;
    const p = room.get(socketId);
    room.delete(socketId);
    if (room.size === 0) {
      meetRooms.delete(roomId);
    }
    if (p) {
      io.to(`meet:${roomId}`).emit("meet:peer-left", {
        roomId,
        socketId,
        peerId: p.peerId,
        participantCount: room.size,
      });
    }
  }

  io.on("connection", (socket) => {
    registerSfuSocketHandlers(io, socket);
    socket.on("db:sub", (payload: { id?: string }) => {
      const id = sanitizeId(payload?.id);
      if (!id) return;
      socket.join(`doc:${id}`);
      const doc = store.get(id);
      socket.emit("db:doc", { id, data: unwrapDoc(doc) });
    });

    socket.on("db:unsub", (payload: { id?: string }) => {
      const id = sanitizeId(payload?.id);
      if (!id) return;
      socket.leave(`doc:${id}`);
    });

    socket.on("db:subMap", (payload: { parent?: string; limit?: number; since?: number }) => {
      const parent = sanitizeId(payload?.parent);
      if (!parent) return;
      socket.join(`map:${parent}`);
      const sinceTs = Number(payload?.since || 0);
      const defaultCap = parent.includes("_chat_") ? 160 : 1000;
      const items = listChildren(parent, payload?.limit || defaultCap, sinceTs);
      socket.emit("db:mapSnapshot", { parent, items, since: sinceTs, serverTs: Date.now() });
    });

    socket.on("db:unsubMap", (payload: { parent?: string }) => {
      const parent = sanitizeId(payload?.parent);
      if (!parent) return;
      socket.leave(`map:${parent}`);
    });

    socket.on("db:put", (payload: { path?: string[]; data?: any }, ack?: (res: any) => void) => {
      try {
        const pathArr = sanitizePath(payload?.path);
        if (!pathArr) {
          if (typeof ack === "function") ack({ ok: false, error: "Invalid path" });
          return;
        }
        const res = applyPut(io, pathArr, payload?.data);
        if (typeof ack === "function") ack({ ok: true, id: res.id, key: res.key });
      } catch (err: any) {
        if (typeof ack === "function") ack({ ok: false, error: err?.message || "Write error" });
      }
    });

    socket.on("db:set", (payload: { path?: string[]; data?: any }, ack?: (res: any) => void) => {
      try {
        const pathArr = sanitizePath(payload?.path);
        if (!pathArr) {
          if (typeof ack === "function") ack({ ok: false, error: "Invalid path" });
          return;
        }
        const rand = Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
        const res = applyPut(io, [...pathArr, rand], payload?.data);
        if (typeof ack === "function") ack({ ok: true, id: res.id, key: res.key });
      } catch (err: any) {
        if (typeof ack === "function") ack({ ok: false, error: err?.message || "Write error" });
      }
    });

    // ===== User Socket Presence Registry (Equal Priority for ALL Users) =====
    socket.on("user:register", (payload: { shortId?: string }) => {
      const uid = String(payload?.shortId || "").trim().slice(0, 64);
      if (!uid) return;
      const prev = socketToUserId.get(socket.id);
      if (prev && prev !== uid) {
        const prevSet = userIdToSockets.get(prev);
        if (prevSet) {
          prevSet.delete(socket.id);
          if (prevSet.size === 0) userIdToSockets.delete(prev);
        }
      }
      socketToUserId.set(socket.id, uid);
      let set = userIdToSockets.get(uid);
      if (!set) {
        set = new Set();
        userIdToSockets.set(uid, set);
      }
      set.add(socket.id);
      socket.join(`user:${uid}`);
    });

    // ===== Direct Zero-Bloat Instant 1-on-1 Call Invite Relay (Bypasses Huge Base64 DP Bottlenecks) =====
    socket.on("call:invite", (payload: any, ack?: (res: any) => void) => {
      const toId = String(payload?.toId || "").trim().slice(0, 64);
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!toId || !callId || !payload?.offer) {
        if (typeof ack === "function") ack({ ok: false });
        return;
      }
      // Keep DP lightweight for instant socket signaling; receiver resolves full DP from cache
      const rawDp = typeof payload?.fromDp === "string" && payload.fromDp.length < 4096 ? payload.fromDp : "";
      const isVideoCall = payload?.callType === "video";
      const callerId = String(payload?.fromId || "").trim().slice(0, 64);
      const callerName = String(payload?.fromName || "Contact").trim().slice(0, 48);
      // ===== "On Another Call" / Busy Detection (Voice + Video + Conference) =====
      const calleeBusy = activeCallUsers.get(toId);
      const isFreshBusy = calleeBusy && Date.now() - calleeBusy.ts < 4 * 60 * 60 * 1000 && calleeBusy.callId !== callId;
      if (isFreshBusy && calleeBusy) {
        if (callerId) {
          emitToUser(callerId, "call:busy", {
            callId,
            toId,
            mode: calleeBusy.mode,
            ts: Date.now(),
          });
        }
        socket.emit("call:busy", {
          callId,
          toId,
          mode: calleeBusy.mode,
          ts: Date.now(),
        });
        if (typeof ack === "function") ack({ ok: true, delivered: 0, busy: true, mode: calleeBusy.mode });
        return;
      }

      pruneEndedCalls();
      if (endedCallIds.has(callId)) {
        if (typeof ack === "function") ack({ ok: false, delivered: 0, cancelled: true });
        return;
      }
      ringingCalls.set(callId, {
        toId,
        fromId: callerId,
        fromName: callerName,
        isVideo: isVideoCall,
        callerSocketId: socket.id,
        ts: Date.now(),
      });

      const delivered = emitToUser(toId, "call:incoming", {
        callId,
        callType: isVideoCall ? "video" : "audio",
        transport: payload?.transport === "p2p" ? "p2p" : payload?.transport === "sfu" ? "sfu" : undefined,
        fromId: callerId,
        fromName: callerName,
        fromDp: rawDp,
        fromVerified: Boolean(payload?.fromVerified),
        fromEnterprise: String(payload?.fromEnterprise || "").trim().slice(0, 60),
        offer: String(payload.offer),
        ts: Date.now(),
      });
      // Fire high-priority push wake-up (async, never blocks Socket.IO signaling!)
      void sendFcmV1ToUser(toId, {
        kind: isVideoCall ? "video_call" : "call",
        title: isVideoCall ? `${callerName} · Video Call` : `${callerName} · Voice Call`,
        body: isVideoCall ? "Incoming HD video call on Komo" : "Incoming HD voice call on Komo",
        callId,
        fromId: callerId,
        fromName: callerName,
        callerAvatar: rawDp,
        isVideo: isVideoCall,
      }).catch(() => {});
      if (typeof ack === "function") ack({ ok: true, delivered, busy: false });
    });

    socket.on("call:verify", (payload: { callId?: string }, ack?: (res: any) => void) => {
      pruneEndedCalls();
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!callId) {
        if (typeof ack === "function") ack({ live: false, cancelled: true });
        return;
      }
      const isCancelled = endedCallIds.has(callId);
      const isRinging = ringingCalls.has(callId);
      if (typeof ack === "function") ack({ live: !isCancelled && isRinging, cancelled: isCancelled });
    });

    socket.on("call:state", (payload: { shortId?: string; active?: boolean; mode?: string; callId?: string }) => {
      const uid = String(payload?.shortId || socketToUserId.get(socket.id) || "").trim().slice(0, 64);
      if (!uid) return;
      const cid = String(payload?.callId || "").trim().slice(0, 128);
      if (payload?.active) {
        const mode: "audio" | "video" | "conference" =
          payload.mode === "video" ? "video" : payload.mode === "conference" ? "conference" : "audio";
        activeCallUsers.set(uid, {
          callId: cid || "active",
          mode,
          socketId: socket.id,
          ts: Date.now(),
        });
        if (cid && cid !== "active") {
          // Only cancel the incoming call push when the CALLEE answers — never when the caller sets active=true.
          if (ringingCalls.get(cid)?.toId === uid) {
            ringingCalls.delete(cid);
            void cancelOneSignalCallNotifications(cid);
          }
        }
      } else {
        const cur = activeCallUsers.get(uid);
        if (!cur || cur.socketId === socket.id || !cid || cur.callId === cid) {
          activeCallUsers.delete(uid);
        }
        if (cid && cid !== "active") {
          ringingCalls.delete(cid);
          endedCallIds.set(cid, Date.now());
          void cancelOneSignalCallNotifications(cid);
        }
      }
    });

    socket.on("call:busy-reply", (payload: { toId?: string; callId?: string; mode?: string }) => {
      const toId = String(payload?.toId || "").trim().slice(0, 64);
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!toId || !callId) return;
      ringingCalls.delete(callId);
      endedCallIds.set(callId, Date.now());
      void cancelOneSignalCallNotifications(callId);
      const mode: "audio" | "video" | "conference" =
        payload?.mode === "video" ? "video" : payload?.mode === "conference" ? "conference" : "audio";
      emitToUser(toId, "call:busy", { callId, toId: socketToUserId.get(socket.id) || "", mode, ts: Date.now() });
    });

    socket.on("call:cancel", (payload: { toId?: string; callId?: string }) => {
      const toId = String(payload?.toId || "").trim().slice(0, 64);
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      const wasRinging = callId ? ringingCalls.get(callId) : undefined;
      if (callId) {
        ringingCalls.delete(callId);
        endedCallIds.set(callId, Date.now());
      }
      if (toId && callId) {
        emitToUser(toId, "call:cancelled", { callId });
        if (wasRinging) {
          void sendMissedCallOneSignalNotification(toId, {
            callId,
            fromId: wasRinging.fromId,
            fromName: wasRinging.fromName,
            isVideo: wasRinging.isVideo,
          }).catch(() => {});
        } else {
          void cancelOneSignalCallNotifications(callId);
        }
        void sendFcmV1ToUser(toId, {
          kind: "call_cancelled",
          title: wasRinging ? (wasRinging.isVideo ? "Missed Video Call" : "Missed Voice Call") : "Call Ended",
          body: wasRinging
            ? `${wasRinging.isVideo ? "Missed video call" : "Missed voice call"} from ${wasRinging.fromName || "Someone"}`
            : "Call ended",
          callId,
        }).catch(() => {});
      }
    });

    // ===== Direct WhatsApp-Style Group Call Broadcast ("Group Talk") =====
    socket.on("group:start-call", (payload: any, ack?: (res: any) => void) => {
      const ns = String(payload?.ns || "komo").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "komo";
      const groupId = String(payload?.groupId || "").trim().slice(0, 64);
      const callerId = String(payload?.callerId || socketToUserId.get(socket.id) || "").trim().slice(0, 64);
      const mode = payload?.mode === "video" ? "video" : "audio";
      if (!groupId || !callerId) {
        if (typeof ack === "function") ack({ ok: false, error: "Invalid group call request" });
        return;
      }
      const roomId = normalizeRoomId(`grpcall_${groupId}`);
      const gDoc = store.get(`${ns}_groups|${groupId}`);
      let memberIds: string[] = [];
      if (gDoc && gDoc.members) {
        if (Array.isArray(gDoc.members)) {
          memberIds = gDoc.members.map((m: any) => String(m || "").trim()).filter(Boolean);
        } else if (typeof gDoc.members === "string") {
          try {
            const parsed = JSON.parse(gDoc.members);
            if (Array.isArray(parsed)) memberIds = parsed.map((m: any) => String(m || "").trim()).filter(Boolean);
          } catch {}
        }
      }
      if (Array.isArray(payload?.memberIds)) {
        for (const m of payload.memberIds) {
          const idStr = String(m || "").trim();
          if (idStr && !memberIds.includes(idStr)) memberIds.push(idStr);
        }
      }
      const groupName = String(payload?.groupName || (gDoc && gDoc.name) || "Group Call").trim().slice(0, 60);
      const callerName = String(payload?.callerName || "Member").trim().slice(0, 48);
      const callerDp = typeof payload?.callerDp === "string" && payload.callerDp.length < 4096 ? payload.callerDp : "";
      const ringPayload = {
        groupId,
        groupName,
        roomId,
        mode,
        callerId,
        callerName,
        callerDp,
        ts: Date.now(),
      };
      let notified = 0;
      const seen = new Set<string>();
      for (const mId of memberIds) {
        if (!mId || mId === callerId || seen.has(mId)) continue;
        seen.add(mId);
        notified += emitToUser(mId, "group:incoming-call", ringPayload);
        void sendFcmV1ToUser(mId, {
          kind: "group_call",
          title: `${groupName} · ${mode === "video" ? "Group Video Call" : "Group Call"}`,
          body: `${callerName} started a ${mode} call`,
          roomId,
          groupId,
          fromId: callerId,
          fromName: callerName,
          callerAvatar: callerDp,
          isVideo: mode === "video",
        }).catch(() => {});
      }
      if (typeof ack === "function") ack({ ok: true, roomId, notified });
    });

    socket.on("group:call-dismiss", (payload: { groupId?: string; roomId?: string }) => {
      const roomId = normalizeRoomId(payload?.roomId || (payload?.groupId ? `grpcall_${payload.groupId}` : ""));
      if (!roomId) return;
      io.emit("group:call-ended", { roomId, groupId: String(payload?.groupId || "") });
    });

    // ===== Direct 1-on-1 Low-Latency WebRTC Signaling Relay (with Early ICE Buffering) =====
    socket.on("webrtc:join", (payload: { callId?: string; role?: string }) => {
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!callId) return;
      pruneRtcSignalBuffer();
      const prev = socketToRtcCall.get(socket.id);
      if (prev && prev !== callId) {
        socket.leave(`rtc:${prev}`);
      }
      socket.join(`rtc:${callId}`);
      socketToRtcCall.set(socket.id, callId);
      // Replay any early ICE candidates or offers sent before this peer joined the room
      const buf = rtcSignalBuffer.get(callId);
      if (buf && buf.items.length > 0) {
        for (const item of buf.items) {
          if (item.fromSocketId !== socket.id) {
            socket.emit("webrtc:signal", {
              callId,
              fromSocketId: item.fromSocketId,
              signal: item.signal,
            });
          }
        }
      }
      socket.to(`rtc:${callId}`).emit("webrtc:peer-ready", {
        callId,
        fromSocketId: socket.id,
        role: payload?.role || "",
      });
    });

    socket.on("webrtc:signal", (payload: { callId?: string; signal?: any }) => {
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!callId || !payload?.signal) return;
      const sig = payload.signal;
      if (sig.type === "answer") {
        ringingCalls.delete(callId);
        void cancelOneSignalCallNotifications(callId);
      } else if (sig.type === "ended" || sig.type === "declined") {
        ringingCalls.delete(callId);
        endedCallIds.set(callId, Date.now());
        rtcSignalBuffer.delete(callId);
        void cancelOneSignalCallNotifications(callId);
      }
      if (sig.type === "ice" || sig.type === "offer" || sig.type === "answer") {
        pruneRtcSignalBuffer();
        let buf = rtcSignalBuffer.get(callId);
        if (!buf) {
          buf = { ts: Date.now(), items: [] };
          rtcSignalBuffer.set(callId, buf);
        }
        buf.ts = Date.now();
        if (buf.items.length >= 60) {
          const dropIdx = buf.items.findIndex((it) => it.signal?.type === "ice");
          if (dropIdx >= 0) buf.items.splice(dropIdx, 1);
          else buf.items.shift();
        }
        buf.items.push({ fromSocketId: socket.id, signal: sig });
      }
      socket.to(`rtc:${callId}`).emit("webrtc:signal", {
        callId,
        fromSocketId: socket.id,
        signal: sig,
      });
    });

    socket.on("webrtc:leave", (payload: { callId?: string }) => {
      const callId = String(payload?.callId || socketToRtcCall.get(socket.id) || "").trim().slice(0, 128);
      if (!callId) return;
      socket.leave(`rtc:${callId}`);
      if (socketToRtcCall.get(socket.id) === callId) socketToRtcCall.delete(socket.id);
      socket.to(`rtc:${callId}`).emit("webrtc:peer-left", { callId, fromSocketId: socket.id });
    });

    // ===== Multi-User Voice Call Link Room Signaling =====
    socket.on("meet:join", (payload: any, ack?: (res: any) => void) => {
      const roomId = normalizeRoomId(payload?.roomId);
      if (!roomId || roomId.length < 3) {
        if (typeof ack === "function") ack({ ok: false, error: "Invalid room ID" });
        return;
      }
      const prevRoom = socketToMeetRoom.get(socket.id);
      if (prevRoom && prevRoom !== roomId) {
        socket.leave(`meet:${prevRoom}`);
        leaveMeetRoom(socket.id);
      }

      let room = meetRooms.get(roomId);
      if (!room) {
        room = new Map();
        meetRooms.set(roomId, room);
      }

      const rawName = String(payload?.name || "Guest").trim().slice(0, 40);
      const doc = store.get(`komo_meet_rooms|${roomId}`);
      const hostId = doc && typeof doc.hostId === "string" ? doc.hostId : "";
      const incomingPeerId = String(payload?.peerId || socket.id).trim().slice(0, 64);
      const hasExistingHost = Array.from(room.values()).some((mp) => mp.isHost);
      const isHost =
        Boolean(payload?.isHost) ||
        (Boolean(hostId) && incomingPeerId === hostId) ||
        (!hostId && room.size === 0 && !hasExistingHost) ||
        (!hasExistingHost && room.size === 0);

      const participant: MeetParticipant = {
        socketId: socket.id,
        peerId: incomingPeerId,
        name: rawName || "Guest",
        dp: typeof payload?.dp === "string" && payload.dp.length < 180000 ? payload.dp : "",
        verifiedBlueTick: Boolean(payload?.verifiedBlueTick),
        enterpriseName: String(payload?.enterpriseName || "").trim().slice(0, 60),
        isHost,
        muted: Boolean(payload?.muted),
        videoOff: payload?.videoOff !== undefined ? Boolean(payload.videoOff) : true,
        screenSharing: Boolean(payload?.screenSharing),
        onHold: Boolean(payload?.onHold),
        speaking: false,
        joinedAt: Date.now(),
      };

      room.set(socket.id, participant);
      socketToMeetRoom.set(socket.id, roomId);
      socket.join(`meet:${roomId}`);

      const participants = Array.from(room.values());
      const roomMeta = doc ? unwrapDoc(doc) : {
        roomId,
        title: "Voice Meeting",
        hostName: participant.name,
        hostId: "",
        hostVerified: participant.verifiedBlueTick,
        hostEnterprise: participant.enterpriseName,
        createdAt: Date.now(),
      };

      socket.emit("meet:state", {
        roomId,
        room: roomMeta,
        selfSocketId: socket.id,
        participants,
      });

      socket.to(`meet:${roomId}`).emit("meet:peer-joined", {
        roomId,
        participant,
        participantCount: participants.length,
      });

      if (typeof ack === "function") {
        ack({ ok: true, roomId, selfSocketId: socket.id, participantCount: participants.length });
      }
    });

    socket.on("meet:signal", (payload: any) => {
      const roomId = normalizeRoomId(payload?.roomId);
      const toSocketId = String(payload?.toSocketId || "");
      if (!roomId || !toSocketId || !payload?.signal) return;
      const senderRoom = socketToMeetRoom.get(socket.id);
      const targetRoom = socketToMeetRoom.get(toSocketId);
      if (senderRoom !== roomId || targetRoom !== roomId) return;
      io.to(toSocketId).emit("meet:signal", {
        roomId,
        fromSocketId: socket.id,
        signal: payload.signal,
      });
    });

    socket.on("meet:update", (payload: any) => {
      const roomId = socketToMeetRoom.get(socket.id);
      if (!roomId) return;
      const room = meetRooms.get(roomId);
      const p = room?.get(socket.id);
      if (!p) return;
      if (typeof payload?.muted === "boolean") p.muted = payload.muted;
      if (typeof payload?.videoOff === "boolean") p.videoOff = payload.videoOff;
      if (typeof payload?.screenSharing === "boolean") p.screenSharing = payload.screenSharing;
      if (typeof payload?.onHold === "boolean") p.onHold = payload.onHold;
      if (typeof payload?.speaking === "boolean") p.speaking = payload.speaking && !p.muted && !p.onHold;
      io.to(`meet:${roomId}`).emit("meet:peer-updated", {
        roomId,
        socketId: socket.id,
        isHost: p.isHost,
        muted: p.muted,
        videoOff: p.videoOff,
        screenSharing: p.screenSharing,
        onHold: p.onHold,
        speaking: p.speaking,
      });
    });

    socket.on("meet:host-action", (payload: any, ack?: (res: any) => void) => {
      const roomId = socketToMeetRoom.get(socket.id);
      if (!roomId) {
        if (typeof ack === "function") ack({ ok: false, error: "Not in a room" });
        return;
      }
      const room = meetRooms.get(roomId);
      const requester = room?.get(socket.id);
      if (!room || !requester || !requester.isHost) {
        if (typeof ack === "function") ack({ ok: false, error: "Host permission required" });
        return;
      }
      const action = String(payload?.action || "");
      const targetSocketId = String(payload?.targetSocketId || "");

      if (action === "mute-all") {
        room.forEach((mp, sid) => {
          if (sid === socket.id) return;
          mp.muted = true;
          mp.speaking = false;
          io.to(sid).emit("meet:force-muted", { roomId, byHost: requester.name });
          io.to(`meet:${roomId}`).emit("meet:peer-updated", {
            roomId,
            socketId: sid,
            isHost: mp.isHost,
            muted: true,
            videoOff: mp.videoOff,
            screenSharing: mp.screenSharing,
            onHold: mp.onHold,
            speaking: false,
          });
        });
        if (typeof ack === "function") ack({ ok: true });
      } else if (action === "mute-one" && targetSocketId && targetSocketId !== socket.id) {
        const target = room.get(targetSocketId);
        if (!target) {
          if (typeof ack === "function") ack({ ok: false, error: "Participant not found" });
          return;
        }
        target.muted = true;
        target.speaking = false;
        io.to(targetSocketId).emit("meet:force-muted", { roomId, byHost: requester.name });
        io.to(`meet:${roomId}`).emit("meet:peer-updated", {
          roomId,
          socketId: targetSocketId,
          isHost: target.isHost,
          muted: true,
          videoOff: target.videoOff,
          screenSharing: target.screenSharing,
          onHold: target.onHold,
          speaking: false,
        });
        if (typeof ack === "function") ack({ ok: true });
      } else if (action === "stop-video-one" && targetSocketId && targetSocketId !== socket.id) {
        const target = room.get(targetSocketId);
        if (!target) {
          if (typeof ack === "function") ack({ ok: false, error: "Participant not found" });
          return;
        }
        target.videoOff = true;
        io.to(targetSocketId).emit("meet:force-video-off", { roomId, byHost: requester.name });
        io.to(`meet:${roomId}`).emit("meet:peer-updated", {
          roomId,
          socketId: targetSocketId,
          isHost: target.isHost,
          muted: target.muted,
          videoOff: true,
          screenSharing: target.screenSharing,
          onHold: target.onHold,
          speaking: target.speaking,
        });
        if (typeof ack === "function") ack({ ok: true });
      } else if (action === "kick" && targetSocketId && targetSocketId !== socket.id) {
        const target = room.get(targetSocketId);
        if (!target) {
          if (typeof ack === "function") ack({ ok: false, error: "Participant not found" });
          return;
        }
        io.to(targetSocketId).emit("meet:kicked", { roomId, byHost: requester.name });
        const targetSock = io.sockets.sockets.get(targetSocketId);
        if (targetSock) targetSock.leave(`meet:${roomId}`);
        leaveMeetRoom(targetSocketId);
        if (typeof ack === "function") ack({ ok: true });
      } else if (action === "end-room") {
        io.to(`meet:${roomId}`).emit("meet:room-ended", { roomId, byHost: requester.name });
        const allIds = Array.from(room.keys());
        for (const sid of allIds) {
          const sObj = io.sockets.sockets.get(sid);
          if (sObj) sObj.leave(`meet:${roomId}`);
          socketToMeetRoom.delete(sid);
        }
        meetRooms.delete(roomId);
        if (typeof ack === "function") ack({ ok: true });
      } else {
        if (typeof ack === "function") ack({ ok: false, error: "Unsupported host action" });
      }
    });

    socket.on("meet:leave", () => {
      const roomId = socketToMeetRoom.get(socket.id);
      if (roomId) {
        socket.leave(`meet:${roomId}`);
        leaveMeetRoom(socket.id);
      }
    });

    socket.on("disconnect", () => {
      cleanupSfuSocket(socket.id, io);
      leaveMeetRoom(socket.id);
      const uid = socketToUserId.get(socket.id);
      if (uid) {
        socketToUserId.delete(socket.id);
        const busy = activeCallUsers.get(uid);
        if (busy && busy.socketId === socket.id) {
          activeCallUsers.delete(uid);
        }
        const set = userIdToSockets.get(uid);
        if (set) {
          set.delete(socket.id);
          if (set.size === 0) userIdToSockets.delete(uid);
        }
      }
      const rtcCallId = socketToRtcCall.get(socket.id);
      if (rtcCallId) {
        socketToRtcCall.delete(socket.id);
        socket.to(`rtc:${rtcCallId}`).emit("webrtc:peer-left", { callId: rtcCallId, fromSocketId: socket.id });
      }
      // Auto-cancel ringing calls if the caller's socket disappears unexpectedly (3s grace for quick reconnects)
      const disconnectedSid = socket.id;
      for (const [cid, info] of ringingCalls.entries()) {
        if (info.callerSocketId === disconnectedSid) {
          setTimeout(() => {
            const cur = ringingCalls.get(cid);
            if (!cur || cur.callerSocketId !== disconnectedSid) return;
            // If caller didn't reconnect under a new socket, cancel the ghost ring!
            const callerStillOnline = userIdToSockets.get(cur.fromId)?.size || 0;
            if (callerStillOnline === 0) {
              ringingCalls.delete(cid);
              endedCallIds.set(cid, Date.now());
              emitToUser(cur.toId, "call:cancelled", { callId: cid });
              void sendMissedCallOneSignalNotification(cur.toId, {
                callId: cid,
                fromId: cur.fromId,
                fromName: cur.fromName,
                isVideo: cur.isVideo,
              }).catch(() => {});
              void sendFcmV1ToUser(cur.toId, {
                kind: "call_cancelled",
                title: cur.isVideo ? "Missed Video Call" : "Missed Voice Call",
                body: `${cur.isVideo ? "Missed video call" : "Missed voice call"} from ${cur.fromName || "Someone"}`,
                callId: cid,
              }).catch(() => {});
            }
          }, 3000);
        }
      }
    });
  });

  // ===== Permanent Document & File Vault API (All File Types, Fast Raw Binary + Safe Inline Preview) =====
  const EXT_MIME_MAP: Record<string, string> = {
    pdf: "application/pdf",
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    log: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    tsv: "text/tab-separated-values; charset=utf-8",
    json: "application/json; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    yaml: "text/plain; charset=utf-8",
    yml: "text/plain; charset=utf-8",
    ini: "text/plain; charset=utf-8",
    env: "text/plain; charset=utf-8",
    js: "text/plain; charset=utf-8",
    mjs: "text/plain; charset=utf-8",
    ts: "text/plain; charset=utf-8",
    tsx: "text/plain; charset=utf-8",
    jsx: "text/plain; charset=utf-8",
    py: "text/plain; charset=utf-8",
    java: "text/plain; charset=utf-8",
    c: "text/plain; charset=utf-8",
    cpp: "text/plain; charset=utf-8",
    h: "text/plain; charset=utf-8",
    go: "text/plain; charset=utf-8",
    rs: "text/plain; charset=utf-8",
    sh: "text/plain; charset=utf-8",
    sql: "text/plain; charset=utf-8",
    css: "text/plain; charset=utf-8",
    html: "text/html",
    htm: "text/html",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    avif: "image/avif",
    ico: "image/x-icon",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    opus: "audio/opus",
    flac: "audio/flac",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    mkv: "video/x-matroska",
    "3gp": "video/3gpp",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    rtf: "application/rtf",
    odt: "application/vnd.oasis.opendocument.text",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odp: "application/vnd.oasis.opendocument.presentation",
    zip: "application/zip",
    rar: "application/vnd.rar",
    "7z": "application/x-7z-compressed",
    tar: "application/x-tar",
    gz: "application/gzip",
    apk: "application/vnd.android.package-archive",
    epub: "application/epub+zip",
  };

  function inferMimeFromName(fileName: string, rawMime: string): string {
    const cleanRaw = String(rawMime || "").split(";")[0].trim().toLowerCase();
    const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() || "" : "";
    const mapped = ext ? EXT_MIME_MAP[ext] : "";
    if (!cleanRaw || cleanRaw === "application/octet-stream" || cleanRaw === "binary/octet-stream") {
      return mapped || "application/octet-stream";
    }
    return cleanRaw;
  }

  function isActiveScriptMime(mime: string): boolean {
    const base = mime.split(";")[0].trim().toLowerCase();
    return (
      base === "text/html" ||
      base === "application/xhtml+xml" ||
      base === "image/svg+xml" ||
      base === "application/javascript" ||
      base === "text/javascript" ||
      base === "application/x-javascript" ||
      base === "text/xml" ||
      base === "application/xml"
    );
  }

  function saveUploadedFileRecord(
    ioInst: any,
    buf: Buffer,
    name: string,
    mime: string,
    senderId: string,
    chatId: string
  ) {
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    ensureDir(UPLOADS_DIR);
    fs.writeFileSync(path.join(UPLOADS_DIR, fileId), buf);
    try {
      if (ensureDir(MIRROR_UPLOADS_DIR)) {
        fs.writeFileSync(path.join(MIRROR_UPLOADS_DIR, fileId), buf);
      }
    } catch {
      // best-effort mirror
    }
    const meta = {
      fileId,
      name,
      mime,
      size: buf.length,
      senderId,
      chatId,
      createdAt: Date.now(),
    };
    applyPut(ioInst, ["komo_files", fileId], meta);
    const url = `/api/files/${encodeURIComponent(fileId)}`;
    return {
      ok: true,
      fileId,
      url,
      previewUrl: `${url}?inline=1`,
      name,
      mime,
      size: buf.length,
    };
  }

  const MAX_DOC_BYTES = 25 * 1024 * 1024;

  // Fast raw binary upload (zero base64 overhead, accepts every file type up to 25MB)
  app.post(
    "/api/files/raw",
    express.raw({ type: () => true, limit: "25mb" }),
    (req, res) => {
      try {
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (!buf.length || buf.length > MAX_DOC_BYTES) {
          return res.status(400).json({ ok: false, error: "File must be between 1B and 25MB" });
        }
        const rawName = String(req.query.name || req.headers["x-file-name"] || "document");
        let decodedName = rawName;
        try {
          decodedName = decodeURIComponent(rawName);
        } catch {
          // keep raw
        }
        const name = decodedName.trim().slice(0, 180) || "document";
        const mime = inferMimeFromName(name, String(req.query.mime || req.headers["x-file-mime"] || req.headers["content-type"] || ""));
        const senderId = String(req.query.senderId || req.headers["x-sender-id"] || "").trim().slice(0, 64);
        const chatId = String(req.query.chatId || req.headers["x-chat-id"] || "").trim().slice(0, 96);
        return res.json(saveUploadedFileRecord(io, buf, name, mime, senderId, chatId));
      } catch (err: any) {
        return res.status(500).json({ ok: false, error: err?.message || "Upload failed" });
      }
    }
  );

  // Legacy base64 JSON upload (kept compatible, raised to 25MB)
  app.post("/api/files", (req, res) => {
    try {
      const name = String(req.body?.name || "document").trim().slice(0, 180) || "document";
      const mime = inferMimeFromName(name, String(req.body?.mime || "application/octet-stream"));
      const senderId = String(req.body?.senderId || "").trim().slice(0, 64);
      const chatId = String(req.body?.chatId || "").trim().slice(0, 96);
      const rawB64 = String(req.body?.dataBase64 || "");
      if (!rawB64) {
        return res.status(400).json({ ok: false, error: "File data required" });
      }
      const cleanB64 = rawB64.includes(",") ? rawB64.split(",").pop() || "" : rawB64;
      const buf = Buffer.from(cleanB64, "base64");
      if (!buf.length || buf.length > MAX_DOC_BYTES) {
        return res.status(400).json({ ok: false, error: "File must be between 1B and 25MB" });
      }
      return res.json(saveUploadedFileRecord(io, buf, name, mime, senderId, chatId));
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Upload failed" });
    }
  });

  app.get("/api/files/:id", (req, res) => {
    const fileId = String(req.params.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!fileId) return res.status(400).json({ ok: false, error: "Invalid file id" });

    const primaryPath = path.join(UPLOADS_DIR, fileId);
    const mirrorPath = path.join(MIRROR_UPLOADS_DIR, fileId);
    let targetPath = "";
    if (fs.existsSync(primaryPath)) {
      targetPath = primaryPath;
    } else if (fs.existsSync(mirrorPath)) {
      targetPath = mirrorPath;
      try {
        ensureDir(UPLOADS_DIR);
        fs.copyFileSync(mirrorPath, primaryPath);
      } catch {}
    }
    if (!targetPath) {
      return res.status(404).json({ ok: false, error: "File not found" });
    }

    const meta = store.get(`komo_files|${fileId}`);
    const fileName = String(meta?.name || fileId).replace(/["\r\n]/g, "_");
    const inferredMime = inferMimeFromName(fileName, String(meta?.mime || "application/octet-stream"));
    const inline = req.query.inline === "1";

    // Prevent stored XSS if an uploaded HTML/SVG/JS/XML file is opened inline
    const responseMime = inline && isActiveScriptMime(inferredMime)
      ? "text/plain; charset=utf-8"
      : inferredMime;

    res.setHeader("Content-Type", responseMime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader(
      "Content-Disposition",
      `${inline ? "inline" : "attachment"}; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    return res.sendFile(targetPath);
  });

  // Raw binary video upload endpoint for Video Statuses (no base64 bloat, up to 30MB)
  const ALLOWED_STATUS_VIDEO_MIMES = new Set([
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/ogg",
    "video/x-m4v",
    "video/3gpp",
  ]);
  app.post(
    "/api/status/upload-video",
    express.raw({ type: ["video/*", "application/octet-stream"], limit: "30mb" }),
    (req, res) => {
      try {
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (!buf.length || buf.length > 30 * 1024 * 1024) {
          return res.status(400).json({ ok: false, error: "Video must be between 1B and 30MB" });
        }
        const rawMime = String(req.query.mime || req.headers["content-type"] || "video/mp4")
          .split(";")[0]
          .trim()
          .toLowerCase();
        const mime = ALLOWED_STATUS_VIDEO_MIMES.has(rawMime) ? rawMime : "video/mp4";
        const name = String(req.query.name || "status-video.mp4").trim().slice(0, 120) || "status-video.mp4";
        const senderId = String(req.query.senderId || "").trim().slice(0, 64);

        const fileId = `sv_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
        ensureDir(UPLOADS_DIR);
        fs.writeFileSync(path.join(UPLOADS_DIR, fileId), buf);
        try {
          if (ensureDir(MIRROR_UPLOADS_DIR)) {
            fs.writeFileSync(path.join(MIRROR_UPLOADS_DIR, fileId), buf);
          }
        } catch {
          // best-effort mirror
        }

        const meta = {
          fileId,
          name,
          mime,
          size: buf.length,
          senderId,
          chatId: "status",
          createdAt: Date.now(),
        };
        applyPut(io, ["komo_files", fileId], meta);

        return res.json({
          ok: true,
          fileId,
          url: `/api/files/${encodeURIComponent(fileId)}?inline=1`,
          name,
          mime,
          size: buf.length,
        });
      } catch (err: any) {
        return res.status(500).json({ ok: false, error: err?.message || "Video upload failed" });
      }
    }
  );

  // ===== Username Auth (Supports Duplicate Usernames & PINless Legacy Recovery) =====
  app.post("/api/auth/login-username", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const rawUsername = String(req.body?.username || "").trim().toLowerCase();
      const pinHash = String(req.body?.pinHash || "").trim();
      const requestedShortId = String(req.body?.shortId || "").trim();

      if (!rawUsername) {
        return res.status(400).json({ ok: false, error: "Username required" });
      }

      const topBan = checkUserBanned(ns, rawUsername);
      if (topBan.banned) {
        return res.json({ ok: false, banned: true, banUser: topBan.banTarget });
      }

      const prefix = `${ns}_users|`;
      const matches: Array<{ key: string; doc: StoredDoc }> = [];
      for (const [id, doc] of store.entries()) {
        if (!id.startsWith(prefix) || !doc || typeof doc !== "object") continue;
        const key = id.slice(prefix.length);
        const docU = String(doc.username || "").trim().toLowerCase();
        if (docU === rawUsername || (!docU && key === rawUsername)) {
          matches.push({ key, doc });
        }
      }

      if (matches.length === 0) {
        return res.json({ ok: false, notFound: true });
      }

      const scoped = requestedShortId
        ? matches.filter((m) => m.doc.shortId === requestedShortId || m.key === requestedShortId)
        : matches;
      const pool = scoped.length > 0 ? scoped : matches;

      // Exact PIN matches first
      const pinMatches = pool.filter((m) => Boolean(m.doc.pin) && m.doc.pin === pinHash);
      if (pinMatches.length === 1) {
        const picked = pinMatches[0];
        const b = checkUserBanned(ns, rawUsername, picked.key, picked.doc.shortId);
        if (b.banned) {
          return res.json({ ok: false, banned: true, banUser: b.banTarget });
        }
        recordEphemeralDeviceLogin(req, String(picked.doc.username || rawUsername), String(picked.doc.shortId || picked.key));
        return res.json({
          ok: true,
          userKey: picked.key,
          user: { ...unwrapDoc(picked.doc), userKey: picked.key },
        });
      }

      if (pinMatches.length > 1) {
        return res.json({
          ok: true,
          multiple: true,
          accounts: pinMatches.map((m) => ({
            userKey: m.key,
            username: m.doc.username || rawUsername,
            shortId: m.doc.shortId || "",
            dp: typeof m.doc.dp === "string" ? m.doc.dp : "",
            enterpriseName: m.doc.enterpriseName || "",
            verifiedBlueTick: !!m.doc.verifiedBlueTick,
            createdAt: Number(m.doc.createdAt || m.doc._updatedAt || 0),
          })),
        });
      }

      // Legacy / partial account without PIN (e.g. rishabh) -> allow immediate one-time PIN setup
      const pinless = pool.find((m) => !m.doc.pin);
      if (pinless) {
        const b = checkUserBanned(ns, rawUsername, pinless.key, pinless.doc.shortId);
        if (b.banned) {
          return res.json({ ok: false, banned: true, banUser: b.banTarget });
        }
        return res.json({
          ok: true,
          needsPinSetup: true,
          userKey: pinless.key,
          user: { ...unwrapDoc(pinless.doc), userKey: pinless.key },
        });
      }

      return res.json({ ok: false, wrongPassword: true });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Login failed" });
    }
  });

  app.post("/api/auth/set-pin", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const userKey = String(req.body?.userKey || "").trim();
      const shortId = String(req.body?.shortId || "").trim();
      const newPinHash = String(req.body?.newPinHash || "").trim();
      if (!userKey || !newPinHash) {
        return res.status(400).json({ ok: false, error: "userKey and PIN required" });
      }
      const doc = store.get(`${ns}_users|${userKey}`);
      if (!doc || typeof doc !== "object") {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }
      if (shortId && doc.shortId && doc.shortId !== shortId) {
        return res.status(403).json({ ok: false, error: "Account mismatch" });
      }
      if (doc.pin) {
        return res.status(409).json({ ok: false, error: "PIN already configured for this account" });
      }
      const updated = applyPut(io, [`${ns}_users`, userKey], {
        pin: newPinHash,
        userKey,
        recoveredAt: Date.now(),
      });
      if (doc.shortId) {
        applyPut(io, [`${ns}_registry`, String(doc.shortId)], userKey);
      }
      return res.json({
        ok: true,
        userKey,
        user: { ...updated.value, userKey },
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to set PIN" });
    }
  });

  // ===== Fast Server-Side Profile Photo Endpoint =====
  app.get("/api/dp/:shortId", (req, res) => {
    try {
      const sid = String(req.params.shortId || "").trim();
      const ns = String(req.query.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      if (!sid) return res.status(400).end();
      const userEntry = findUserDocByShortId(ns, sid);
      const dpRec = store.get(`${ns}_dp_store|${sid}`);
      const doc = userEntry?.doc;
      const userDpTs = Number(doc?.dpUpdatedAt || doc?._updatedAt || 0);
      const recDpTs = Number(dpRec?.ts || dpRec?._updatedAt || 0);
      const isCleared = doc?.dpCleared === true && userDpTs >= recDpTs;
      const dpVal = isCleared
        ? ""
        : (typeof doc?.dp === "string" && doc.dp.length > 32 && !doc.dp.startsWith("data:image/svg+xml"))
          ? doc.dp
          : (dpRec && !dpRec.cleared && typeof dpRec.dp === "string" ? dpRec.dp : (typeof doc?.dp === "string" ? doc.dp : ""));

      if (dpVal && (dpVal.startsWith("http://") || dpVal.startsWith("https://") || dpVal.startsWith("/uploads/"))) {
        res.setHeader("Cache-Control", "public, max-age=300");
        return res.redirect(302, dpVal);
      }
      if (dpVal && dpVal.startsWith("data:image/")) {
        const commaIdx = dpVal.indexOf(",");
        if (commaIdx > 0) {
          const meta = dpVal.slice(5, commaIdx);
          const mime = meta.split(";")[0] || "image/png";
          const isBase64 = meta.includes(";base64");
          const rawBody = dpVal.slice(commaIdx + 1);
          const buf = isBase64 ? Buffer.from(rawBody, "base64") : Buffer.from(decodeURIComponent(rawBody), "utf8");
          res.setHeader("Content-Type", mime);
          res.setHeader("Cache-Control", "public, max-age=300");
          return res.send(buf);
        }
      }
      const label = String(doc?.username || sid).charAt(0).toUpperCase() || "K";
      const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="48" fill="#d1fae5"/><text x="48" y="60" font-family="Arial,sans-serif" font-weight="700" font-size="38" fill="#047857" text-anchor="middle">${label.replace(/[<>&"']/g, "")}</text></svg>`;
      res.setHeader("Content-Type", "image/svg+xml");
      res.setHeader("Cache-Control", "public, max-age=120");
      return res.send(fallbackSvg);
    } catch {
      return res.status(404).end();
    }
  });

  // Strict case-insensitive @rishabh Admin authorization middleware
  function resolveAdminIdentity(req: express.Request): { ok: boolean; username: string; shortId: string } {
    const hdrUser = String(req.headers["x-komo-username"] || "").trim();
    const hdrSid = String(req.headers["x-komo-shortid"] || "").trim();
    const qUser = String(req.query.adminUsername || req.body?.adminUsername || "").trim();
    const qSid = String(req.query.adminShortId || req.body?.adminShortId || "").trim();
    const claimedUser = hdrUser || qUser;
    const claimedSid = hdrSid || qSid;
    const ns = String(req.query.ns || req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;

    let resolvedUsername = "";
    const resolvedSid = claimedSid;

    if (claimedSid) {
      const reg = store.get(`${ns}_registry|${claimedSid}`);
      const regKey = reg ? String(unwrapDoc(reg) || "") : "";
      let userDoc = regKey ? store.get(`${ns}_users|${regKey}`) : undefined;
      if (!userDoc) {
        for (const [id, doc] of store.entries()) {
          if (id.includes("_users|") && doc && String(doc.shortId || "").trim() === claimedSid) {
            userDoc = doc;
            break;
          }
        }
      }
      if (userDoc) {
        resolvedUsername = String(unwrapDoc(userDoc)?.username || "").trim();
      }
    }

    const userMatches = !claimedUser || claimedUser.toLowerCase() === resolvedUsername.toLowerCase();
    const ok = Boolean(claimedSid && resolvedUsername.toLowerCase() === "rishabh" && userMatches);
    return { ok, username: resolvedUsername, shortId: resolvedSid };
  }

  function requireRishabhAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
    const check = resolveAdminIdentity(req);
    if (!check.ok) {
      return res.status(403).json({
        ok: false,
        error: "Forbidden: Admin Console access is restricted to @rishabh.",
      });
    }
    (req as any).komoAdmin = check;
    return next();
  }

  // ===== Ephemeral RAM-Only Device Login Log (NEVER saved in DB) =====
  app.get("/api/admin/device-logins", requireRishabhAdmin, (_req, res) => {
    return res.json({
      ok: true,
      ephemeralRamOnly: true,
      logins: recentDeviceLogins,
    });
  });

  // ===== Admin Broadcast Official Notice =====
  app.post("/api/admin/broadcast", requireRishabhAdmin, (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const text = String(req.body?.message || req.body?.text || "").trim().slice(0, 1200);
      if (!text) return res.status(400).json({ ok: false, error: "Broadcast message cannot be empty" });
      const { username: offUser, shortId: offSid } = getOfficialAccountCreds();
      const now = Date.now();
      const msgKey = now.toString(36) + Math.random().toString(36).slice(2, 8);
      const msgPayload = {
        sender: offUser,
        senderId: offSid,
        text: `📢 ${text}`,
        type: "text",
        timestamp: now,
        ts: now,
        verifiedBlueTick: true,
        enterpriseName: "Kōmō Official",
        isOfficialBroadcast: true,
      };
      applyPut(io, [`${ns}_chat_community`, msgKey], msgPayload);
      io.emit("admin:broadcast", { text, timestamp: now, sender: "Kōmō Official" });
      return res.json({ ok: true, id: msgKey, message: msgPayload });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Broadcast failed" });
    }
  });

  // ===== Authoritative Admin Users & Permanent Admin Link API =====
  app.get("/api/admin/users", requireRishabhAdmin, (req, res) => {
    try {
      const nsFilter = String(req.query.ns || "").trim();
      const dedupedAll = collectDeduplicatedUsers(nsFilter || undefined);
      const listSource = dedupedAll.length > 0 || !nsFilter ? dedupedAll : collectDeduplicatedUsers();
      const users = listSource.map(({ ns, userKey, shortId: sid, doc }) => {
        const uname = String(doc.username || userKey);
        const dpRec = store.get(`${ns}_dp_store|${sid}`);
        const userDpTs = Number(doc.dpUpdatedAt || doc._updatedAt || 0);
        const recDpTs = Number(dpRec?.ts || dpRec?._updatedAt || 0);
        const isCleared = doc.dpCleared === true && userDpTs >= recDpTs;
        const dp = isCleared
          ? ""
          : (typeof doc.dp === "string" && doc.dp.length > 32 && !doc.dp.startsWith("data:image/svg+xml"))
            ? doc.dp
            : (dpRec && !dpRec.cleared && typeof dpRec.dp === "string" ? dpRec.dp : (doc.dp || ""));
        const banCheck = checkUserBanned(ns, uname.toLowerCase(), userKey, sid);
        const linkDoc = store.get(`komo_admin_links|${sid}`);
        const statusDoc = store.get(`${ns}_status|${sid}`);
        const lastSeenTs = statusDoc ? Number(unwrapDoc(statusDoc) || 0) : 0;
        const devDoc = store.get(`${ns}_user_device|${sid}`);
        const devRaw = devDoc ? unwrapDoc(devDoc) : null;
        const lastDevice = String(
          doc.lastDevice || (devRaw && typeof devRaw === "object" ? devRaw.device : devRaw) || ""
        ).toLowerCase();

        return {
          ...unwrapDoc(doc),
          ns,
          userKey,
          username: uname,
          shortId: sid,
          dp,
          dpCleared: isCleared,
          hasPin: Boolean(doc.pin),
          isBanned: banCheck.banned,
          isAdminLinked: Boolean(linkDoc && linkDoc.linked !== false),
          isPrivate: Boolean(doc.isPrivate),
          isOfficialSystemAccount: Boolean(doc.isOfficialSystemAccount),
          lastSeenTs,
          lastDevice: lastDevice === "phone" || lastDevice === "tablet" || lastDevice === "pc" ? lastDevice : "",
        };
      });
      users.sort((a, b) => Number(b.createdAt || b._updatedAt || 0) - Number(a.createdAt || a._updatedAt || 0));
      return res.json({ ok: true, users, count: users.length });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Admin user list failed" });
    }
  });

  app.get("/api/admin/graph", requireRishabhAdmin, (req, res) => {
    try {
      const ns = String(req.query.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;

      const safeParseArr = (val: any): string[] => {
        if (Array.isArray(val)) return val.map((x) => String(x || "").trim()).filter(Boolean);
        if (typeof val === "string") {
          try {
            const p = JSON.parse(val || "[]");
            return Array.isArray(p) ? p.map((x) => String(x || "").trim()).filter(Boolean) : [];
          } catch {
            return [];
          }
        }
        return [];
      };

      const userMap = new Map<string, any>();
      const aliasToSid = new Map<string, string>();
      const deduped = collectDeduplicatedUsers(ns);

      for (const { userKey, shortId: sid, doc: rawDoc } of deduped) {
        const doc = unwrapDoc(rawDoc);
        if (!doc || doc._explicitDelete) continue;
        const uname = String(doc.username || userKey);
        const dpRec = store.get(`${ns}_dp_store|${sid}`);
        const userDpTs = Number(doc.dpUpdatedAt || rawDoc._updatedAt || 0);
        const recDpTs = Number(dpRec?.ts || dpRec?._updatedAt || 0);
        const isCleared = doc.dpCleared === true && userDpTs >= recDpTs;
        const dp = isCleared
          ? ""
          : (typeof doc.dp === "string" && doc.dp.length > 32 && !doc.dp.startsWith("data:image/svg+xml"))
            ? doc.dp
            : (dpRec && !dpRec.cleared && typeof dpRec.dp === "string" ? dpRec.dp : (doc.dp || ""));

        const banCheck = checkUserBanned(ns, uname.toLowerCase(), userKey, sid);
        const rawContacts = safeParseArr(doc.contacts);
        const deletedSet = new Set<string>(safeParseArr(doc.deleted));

        userMap.set(sid, {
          shortId: sid,
          userKey,
          username: uname,
          dp,
          isBanned: banCheck.banned,
          verifiedBlueTick: Boolean(doc.verifiedBlueTick),
          enterpriseName: doc.enterpriseName || "",
          enterpriseCategory: doc.enterpriseCategory || "",
          accountType: doc.accountType || "personal",
          contacts: new Set<string>(rawContacts.filter((c: string) => !deletedSet.has(c))),
          deleted: deletedSet,
          groups: [] as string[],
        });
        aliasToSid.set(sid, sid);
        aliasToSid.set(sid.toLowerCase(), sid);
        aliasToSid.set(userKey, sid);
        aliasToSid.set(userKey.toLowerCase(), sid);
        if (uname) aliasToSid.set(uname.toLowerCase(), sid);
      }

      // Normalize contact aliases & recover mutual accepted/auto_add inbox connections
      for (const [sid, uEntry] of userMap.entries()) {
        const normalized = new Set<string>();
        for (const c of Array.from(uEntry.contacts as Set<string>)) {
          const resolved = aliasToSid.get(c) || aliasToSid.get(c.toLowerCase()) || c;
          if (resolved !== sid && userMap.has(resolved) && !uEntry.deleted.has(resolved)) {
            normalized.add(resolved);
          }
        }
        uEntry.contacts = normalized;

        const inboxChildren = parentIndex.get(`${ns}_inbox_${sid}`);
        if (inboxChildren) {
          for (const childId of inboxChildren) {
            const idoc = store.get(childId);
            if (!idoc || typeof idoc !== "object") continue;
            const rawPeer = getKeyFromId(childId, idoc);
            const peerSid = aliasToSid.get(rawPeer) || aliasToSid.get(rawPeer.toLowerCase()) || rawPeer;
            const data = unwrapDoc(idoc);
            if (!data || data._explicitDelete) continue;
            if ((data.status === "accepted" || data.status === "auto_add") && peerSid !== sid && userMap.has(peerSid)) {
              uEntry.contacts.add(peerSid);
            }
          }
        }
      }

      // Enforce symmetric bidirectional friend edges so tree never misses connections
      for (const [sid, uEntry] of userMap.entries()) {
        for (const peerSid of Array.from(uEntry.contacts as Set<string>)) {
          const peer = userMap.get(peerSid);
          if (peer && !peer.deleted.has(sid)) {
            peer.contacts.add(sid);
          }
        }
      }

      // Collect groups
      const groupsList: any[] = [];
      const groupChildren = parentIndex.get(`${ns}_groups`);
      if (groupChildren) {
        for (const gidFull of groupChildren) {
          const gdoc = store.get(gidFull);
          if (!gdoc || typeof gdoc !== "object") continue;
          const gid = getKeyFromId(gidFull, gdoc);
          const gData = unwrapDoc(gdoc);
          if (!gData || gData._explicitDelete) continue;
          const members: string[] = safeParseArr(gData.members);
          groupsList.push({
            id: gid,
            name: gData.name || gData.title || `Group ${gid.slice(0, 5)}`,
            avatar: gData.avatar || gData.dp || "",
            members,
            creator: gData.creator || "",
          });
          for (const msid of members) {
            if (userMap.has(msid)) {
              userMap.get(msid).groups.push(gid);
            }
          }
        }
      }

      // Form nodes and links
      const nodes: any[] = [];
      const links: any[] = [];
      const users: any[] = [];
      const linkDedup = new Set<string>();

      for (const [sid, u] of userMap.entries()) {
        const contactArr = Array.from(u.contacts as Set<string>);
        users.push({
          shortId: sid,
          userKey: u.userKey,
          username: u.username,
          dp: u.dp,
          isBanned: u.isBanned,
          verifiedBlueTick: u.verifiedBlueTick,
          enterpriseName: u.enterpriseName,
          accountType: u.accountType,
          contactIds: contactArr,
          groupIds: u.groups,
        });

        nodes.push({
          id: sid,
          label: u.username,
          type: "user",
          dp: u.dp,
          isBanned: u.isBanned,
          verifiedBlueTick: u.verifiedBlueTick,
          enterpriseName: u.enterpriseName,
        });

        for (const peerSid of contactArr) {
          if (!userMap.has(peerSid)) continue;
          const linkKey = [sid, peerSid].sort().join("<->");
          if (!linkDedup.has(linkKey)) {
            linkDedup.add(linkKey);
            links.push({
              source: sid,
              target: peerSid,
              type: "friend",
            });
          }
        }
      }

      for (const g of groupsList) {
        nodes.push({
          id: "grp_" + g.id,
          realId: g.id,
          label: g.name,
          type: "group",
          avatar: g.avatar,
          memberCount: g.members.length,
        });
        for (const msid of g.members) {
          if (userMap.has(msid)) {
            links.push({
              source: msid,
              target: "grp_" + g.id,
              type: "membership",
            });
          }
        }
      }

      return res.json({ ok: true, users, groups: groupsList, nodes, links });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Admin graph failed" });
    }
  });

  app.get("/api/admin/link", requireRishabhAdmin, (req, res) => {
    const sid = String(req.query.shortId || "").trim();
    if (!sid) {
      const links: any[] = [];
      for (const [id, doc] of store.entries()) {
        if (id.startsWith("komo_admin_links|") && doc && doc.linked !== false) {
          links.push(unwrapDoc(doc));
        }
      }
      return res.json({ ok: true, links });
    }
    const doc = store.get(`komo_admin_links|${sid}`);
    return res.json({
      ok: true,
      linked: Boolean(doc && doc.linked !== false),
      record: doc ? unwrapDoc(doc) : null,
    });
  });

  app.post("/api/admin/link", requireRishabhAdmin, (req, res) => {
    try {
      const shortId = String(req.body?.shortId || "").trim().slice(0, 64);
      const username = String(req.body?.username || "").trim().slice(0, 64);
      const userKey = String(req.body?.userKey || username).trim().slice(0, 96);
      if (!shortId || !username) {
        return res.status(400).json({ ok: false, error: "shortId and username required" });
      }
      const record = {
        shortId,
        username,
        userKey,
        linked: true,
        linkedAt: Date.now(),
      };
      applyPut(io, ["komo_admin_links", shortId], record);
      return res.json({ ok: true, linked: true, record });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Could not link admin account" });
    }
  });

  app.delete("/api/admin/link", requireRishabhAdmin, (req, res) => {
    const shortId = String(req.query.shortId || req.body?.shortId || "").trim().slice(0, 64);
    if (!shortId) return res.status(400).json({ ok: false, error: "shortId required" });
    applyPut(io, ["komo_admin_links", shortId], { _explicitDelete: true });
    return res.json({ ok: true, linked: false });
  });

  // ===== Global App Feature Flags (Admin Console Controlled — Drops defaults OFF) =====
  const readAppFlags = () => {
    const raw = store.get("komo_app_flags|global");
    const doc = raw ? unwrapDoc(raw) : null;
    return {
      dropsEnabled: Boolean(doc && doc.dropsEnabled === true),
      updatedAt: Number(doc?.updatedAt || 0),
      updatedBy: String(doc?.updatedBy || ""),
    };
  };

  app.get("/api/app-flags", (_req, res) => {
    return res.json({ ok: true, ...readAppFlags() });
  });

  app.post("/api/admin/app-flags", requireRishabhAdmin, (req, res) => {
    try {
      const current = readAppFlags();
      const next = {
        dropsEnabled: typeof req.body?.dropsEnabled === "boolean" ? req.body.dropsEnabled : current.dropsEnabled,
        updatedAt: Date.now(),
        updatedBy: String(req.body?.updatedBy || "admin").trim().slice(0, 64),
      };
      applyPut(io, ["komo_app_flags", "global"], next);
      io.emit("app:flags", next);
      return res.json({ ok: true, ...next });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Could not update app flags" });
    }
  });

  // ===== Shareable Call Link Room REST API =====
  app.post("/api/meet/create", (req, res) => {
    try {
      const rawTitle = String(req.body?.title || "Group Voice Call").trim().slice(0, 60);
      const hostName = String(req.body?.hostName || "Host").trim().slice(0, 40);
      const hostId = String(req.body?.hostId || "").trim().slice(0, 48);
      const hostDp = typeof req.body?.hostDp === "string" && req.body.hostDp.length < 180000 ? req.body.hostDp : "";
      const hostVerified = Boolean(req.body?.hostVerified);
      const hostEnterprise = String(req.body?.hostEnterprise || "").trim().slice(0, 60);

      let roomId = "";
      for (let i = 0; i < 6; i++) {
        const candidate = crypto.randomBytes(6).toString("base64url").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase();
        if (candidate.length >= 6 && !store.has(`komo_meet_rooms|${candidate}`)) {
          roomId = candidate;
          break;
        }
      }
      if (!roomId) {
        roomId = Date.now().toString(36).slice(-8);
      }

      const roomRecord = {
        roomId,
        title: rawTitle || "Group Voice Call",
        hostName: hostName || "Host",
        hostId,
        hostDp,
        hostVerified,
        hostEnterprise,
        createdAt: Date.now(),
        active: true,
      };
      applyPut(io, ["komo_meet_rooms", roomId], roomRecord);
      return res.json({ ok: true, room: roomRecord });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to create call link" });
    }
  });

  app.get("/api/meet/list/mine", (req, res) => {
    const hostId = String(req.query.hostId || "").trim();
    if (!hostId) return res.json({ ok: true, rooms: [] });
    const list: any[] = [];
    for (const [id, doc] of store.entries()) {
      if (!id.startsWith("komo_meet_rooms|") || !doc || typeof doc !== "object") continue;
      if (doc.hostId !== hostId) continue;
      const room = meetRooms.get(doc.roomId);
      list.push({
        roomId: doc.roomId,
        title: doc.title || "Group Voice Call",
        hostName: doc.hostName || "Host",
        hostVerified: Boolean(doc.hostVerified),
        hostEnterprise: doc.hostEnterprise || "",
        createdAt: doc.createdAt || 0,
        participantCount: room ? room.size : 0,
      });
    }
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, rooms: list.slice(0, 12) });
  });

  // ===== Push Notification Routes (Zero-Config Auto-VAPID Web Push + Optional FCM HTTP v1) =====
  app.get("/api/push/config", (_req, res) => {
    const vapidKeys = ensureAutoVapidKeys();
    const fcmVapidKey = String(process.env.FCM_VAPID_KEY || process.env.VITE_FIREBASE_VAPID_KEY || "").trim();
    const httpV1Configured = Boolean(loadFcmServiceAccount());
    const osCfg = getOneSignalConfig();
    return res.json({
      ok: true,
      webPushReady: Boolean(vapidKeys?.publicKey),
      webPushPublicKey: vapidKeys?.publicKey || "",
      oneSignalConfigured: osCfg.configured,
      vapidKey: fcmVapidKey,
      httpV1Configured,
      projectId: getFcmProjectId(),
    });
  });

  app.post("/api/push/register-webpush", (req, res) => {
    const userId = String(req.body?.userId || "").trim().slice(0, 64);
    const sub = req.body?.subscription;
    const endpoint = String(sub?.endpoint || "").trim();
    const p256dh = String(sub?.keys?.p256dh || "").trim();
    const auth = String(sub?.keys?.auth || "").trim();
    const platform = String(req.body?.platform || "web").trim().slice(0, 32);
    if (!userId || !endpoint.startsWith("https://") || !p256dh || !auth) {
      return res.status(400).json({ ok: false, error: "Valid userId and Web Push subscription are required." });
    }
    const existing = getUserWebPushSubs(userId).filter((s) => s.endpoint !== endpoint);
    existing.unshift({
      endpoint,
      expirationTime: typeof sub?.expirationTime === "number" ? sub.expirationTime : null,
      keys: { p256dh, auth },
      platform,
      updatedAt: Date.now(),
    });
    saveUserWebPushSubs(userId, existing);
    return res.json({ ok: true, count: Math.min(existing.length, MAX_TOKENS_PER_USER) });
  });

  app.delete("/api/push/unregister-webpush", (req, res) => {
    const userId = String(req.body?.userId || req.query?.userId || "").trim().slice(0, 64);
    const endpoint = String(req.body?.endpoint || req.query?.endpoint || "").trim();
    if (!userId || !endpoint) {
      return res.status(400).json({ ok: false, error: "userId and endpoint are required." });
    }
    const next = getUserWebPushSubs(userId).filter((s) => s.endpoint !== endpoint);
    saveUserWebPushSubs(userId, next);
    return res.json({ ok: true, count: next.length });
  });

  app.post("/api/push/register-token", (req, res) => {
    const userId = String(req.body?.userId || "").trim().slice(0, 64);
    const token = String(req.body?.token || "").trim().slice(0, 512);
    const platform = String(req.body?.platform || "web").trim().slice(0, 32);
    const source = String(req.body?.source || "fcm-web").trim().slice(0, 32);
    const userAgent = String(req.body?.userAgent || "").trim().slice(0, 180);
    if (!userId || token.length < 20) {
      return res.status(400).json({ ok: false, error: "Valid userId and FCM token are required." });
    }
    const existing = getUserFcmTokens(userId).filter((e) => e.token !== token);
    existing.unshift({ token, platform, source, userAgent, updatedAt: Date.now() });
    saveUserFcmTokens(userId, existing);
    return res.json({ ok: true, count: Math.min(existing.length, MAX_TOKENS_PER_USER) });
  });

  app.delete("/api/push/unregister-token", (req, res) => {
    const userId = String(req.body?.userId || req.query?.userId || "").trim().slice(0, 64);
    const token = String(req.body?.token || req.query?.token || "").trim().slice(0, 512);
    if (!userId || !token) {
      return res.status(400).json({ ok: false, error: "userId and token are required." });
    }
    const next = getUserFcmTokens(userId).filter((e) => e.token !== token);
    saveUserFcmTokens(userId, next);
    return res.json({ ok: true, count: next.length });
  });

  app.get("/api/push/pending", (req, res) => {
    const userId = String(req.query?.userId || "").trim().slice(0, 64);
    const since = Number(req.query?.since || 0) || 0;
    if (!userId) return res.status(400).json({ ok: false, events: [] });
    const now = Date.now();
    const fresh = (pendingPushQueue.get(userId) || []).filter((e) => now - e.ts < PENDING_PUSH_TTL_MS);
    pendingPushQueue.set(userId, fresh);
    const events = fresh.filter((e) => e.ts > since);
    return res.json({ ok: true, events, serverTime: now });
  });

  app.post("/api/push/send", async (req, res) => {
    const toId = String(req.body?.toId || "").trim().slice(0, 64);
    const kindRaw = String(req.body?.kind || "message").toLowerCase();
    const kind: "call" | "video_call" | "group_call" | "message" | "call_cancelled" =
      kindRaw === "video_call"
        ? "video_call"
        : kindRaw === "group_call"
          ? "group_call"
          : kindRaw === "call"
            ? "call"
            : kindRaw === "call_cancelled"
              ? "call_cancelled"
              : "message";
    const title = String(req.body?.title || "Kōmō").trim().slice(0, 100);
    const body = String(req.body?.body || "New activity").trim().slice(0, 200);
    if (!toId) return res.status(400).json({ ok: false, error: "toId is required." });
    const result = await sendFcmV1ToUser(toId, {
      kind,
      title,
      body,
      callId: req.body?.callId ? String(req.body.callId).slice(0, 128) : undefined,
      roomId: req.body?.roomId ? String(req.body.roomId).slice(0, 128) : undefined,
      groupId: req.body?.groupId ? String(req.body.groupId).slice(0, 64) : undefined,
      chatId: req.body?.chatId ? String(req.body.chatId).slice(0, 128) : undefined,
      fromId: req.body?.fromId ? String(req.body.fromId).slice(0, 64) : undefined,
      fromName: req.body?.senderName
        ? String(req.body.senderName).slice(0, 60)
        : req.body?.callerName
          ? String(req.body.callerName).slice(0, 60)
          : req.body?.fromName
            ? String(req.body.fromName).slice(0, 60)
            : undefined,
      callerAvatar: req.body?.callerAvatar ? String(req.body.callerAvatar).slice(0, 2048) : undefined,
      isVideo: Boolean(req.body?.isVideo || kind === "video_call"),
    });
    return res.json(result);
  });

  app.post("/api/push/test", async (req, res) => {
    const userId = String(req.body?.userId || "").trim().slice(0, 64);
    const isCall = req.body?.kind === "call";
    const explicitToken = req.body?.token ? String(req.body.token).trim().slice(0, 512) : undefined;
    const rawSub = req.body?.subscription;
    const explicitSubscription: WebPushSubscriptionEntry | undefined =
      rawSub &&
      typeof rawSub.endpoint === "string" &&
      rawSub.endpoint.startsWith("https://") &&
      rawSub.keys?.p256dh &&
      rawSub.keys?.auth
        ? {
            endpoint: String(rawSub.endpoint),
            expirationTime: typeof rawSub.expirationTime === "number" ? rawSub.expirationTime : null,
            keys: { p256dh: String(rawSub.keys.p256dh), auth: String(rawSub.keys.auth) },
            platform: "web",
            updatedAt: Date.now(),
          }
        : undefined;
    if (!userId) return res.status(400).json({ ok: false, error: "userId is required." });
    const result = await sendFcmV1ToUser(userId, {
      kind: isCall ? "video_call" : "message",
      title: isCall ? "Kōmō Test Video Call" : "Kōmō Test Notification",
      body: isCall
        ? "Tap Answer or Decline to test live call alerts."
        : "Live background push notification is working!",
      callId: isCall ? `test-${Date.now()}` : undefined,
      fromId: userId,
      fromName: "Kōmō Test",
      isVideo: isCall,
      explicitToken,
      explicitSubscription,
    });
    return res.json(result);
  });

  app.get("/api/sfu-status", (_req, res) => {
    return res.json(getSfuStatus());
  });

  app.get("/api/rtc-config", (req, res) => {
    const iceServers: any[] = [];
    let selfHostedTurn = false;
    let turnHostUsed: string | null = null;

    // 1. Self-Hosted Coturn with dynamic HMAC-SHA1 time-limited credentials (preferred — 100% hosted on your VPS!)
    const turnSecret = String(process.env.TURN_SECRET || "").trim();
    const configuredHost = String(process.env.TURN_HOST || "").trim();
    if (turnSecret && configuredHost) {
      const ttlSeconds = 24 * 60 * 60;
      const unixExpiry = Math.floor(Date.now() / 1000) + ttlSeconds;
      const username = `${unixExpiry}:komo`;
      const credential = crypto.createHmac("sha1", turnSecret).update(username).digest("base64");
      const host = configuredHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
      const ports = [
        `turn:${host}:3478?transport=udp`,
        `turn:${host}:3478?transport=tcp`,
        `turn:${host}:443?transport=tcp`,
        `turns:${host}:5349?transport=tcp`,
      ];
      iceServers.push({ urls: `stun:${host}:3478` });
      iceServers.push({ urls: ports, username, credential });
      selfHostedTurn = true;
      turnHostUsed = host;
    }

    // 2. Explicit static TURN_URL / TURN_USER / TURN_CRED override
    if (process.env.TURN_URL) {
      iceServers.push({
        urls: process.env.TURN_URL.split(",").map((s) => s.trim()).filter(Boolean),
        username: process.env.TURN_USER || "",
        credential: process.env.TURN_CRED || "",
      });
      selfHostedTurn = true;
      if (!turnHostUsed) turnHostUsed = "custom";
    }

    // 3. Global low-latency STUN servers (helps fast direct P2P when both peers allow UDP)
    iceServers.push(
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.relay.metered.ca:80" }
    );

    // 4. Backup public TURN relay (only as fallback behind your own self-hosted TURN server)
    if (!selfHostedTurn || process.env.TURN_ALLOW_FALLBACK === "1") {
      iceServers.push({
        urls: [
          "turn:global.relay.metered.ca:80",
          "turn:global.relay.metered.ca:80?transport=tcp",
          "turn:global.relay.metered.ca:443",
          "turns:global.relay.metered.ca:443?transport=tcp",
        ],
        username: "openrelayproject",
        credential: "openrelayproject",
      });
    }

    return res.json({
      ok: true,
      selfHostedTurn,
      turnHost: turnHostUsed,
      iceServers,
      iceCandidatePoolSize: 10,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    });
  });

  app.get("/api/meet/:roomId", (req, res) => {
    const roomId = normalizeRoomId(req.params.roomId);
    if (!roomId || roomId.length < 3) {
      return res.status(400).json({ ok: false, error: "Invalid call link" });
    }
    const doc = store.get(`komo_meet_rooms|${roomId}`);
    const liveRoom = meetRooms.get(roomId);
    const liveList = liveRoom
      ? Array.from(liveRoom.values()).map((p) => ({
          name: p.name,
          isHost: p.isHost,
          verifiedBlueTick: p.verifiedBlueTick,
          muted: p.muted,
          onHold: p.onHold,
        }))
      : [];
    if (!doc && liveList.length === 0) {
      return res.json({
        ok: true,
        exists: false,
        room: {
          roomId,
          title: "Voice Call Room",
          hostName: "Kōmō Host",
          hostId: "",
          hostVerified: false,
          hostEnterprise: "",
          createdAt: Date.now(),
        },
        participantCount: liveList.length,
        participants: liveList,
      });
    }
    const meta = doc ? unwrapDoc(doc) : null;
    return res.json({
      ok: true,
      exists: Boolean(meta),
      room: meta || {
        roomId,
        title: "Voice Call Room",
        hostName: liveList[0]?.name || "Kōmō Host",
        hostId: "",
        hostVerified: false,
        hostEnterprise: "",
        createdAt: Date.now(),
      },
      participantCount: liveList.length,
      participants: liveList,
    });
  });

  app.get("/api/db/health", (_req, res) => {
    const usersCount = collectDeduplicatedUsers().length;
    let groupsCount = 0;
    let filesCount = 0;
    let adminLinksCount = 0;
    for (const [id, doc] of store.entries()) {
      if (id.includes("_groups|") && doc && !doc._explicitDelete) groupsCount++;
      else if (id.startsWith("komo_files|")) filesCount++;
      else if (id.startsWith("komo_admin_links|")) adminLinksCount++;
    }
    let diskBytes = 0;
    try {
      if (fs.existsSync(DB_FILE)) diskBytes = fs.statSync(DB_FILE).size;
    } catch {}
    const uploadsBytes = getDirBytes(UPLOADS_DIR);
    const { freeDiskBytes, totalDiskBytes } = getDiskSpaceStats(DATA_DIR);
    res.json({
      ok: true,
      engine: "komo-server-disk+wal+mirror",
      count: store.size,
      usersCount,
      groupsCount,
      filesCount,
      adminLinksCount,
      mirrorActive: fs.existsSync(MIRROR_DB_FILE),
      mirrorDir: MIRROR_DIR,
      walActive: fs.existsSync(WAL_FILE),
      lastWalCompactedCount,
      diskBytes,
      uploadsBytes,
      freeDiskBytes,
      totalDiskBytes,
      serverHost: os.hostname(),
      recentLoginsCount: recentDeviceLogins.length,
      lastFlushedAt,
    });
  });

  app.post("/api/admin/refresh-vault", requireRishabhAdmin, (_req, res) => {
    try {
      repairIncompleteUsers();
      flushDatabaseNow();
      lastFlushedAt = Date.now();
      const totalUsers = collectDeduplicatedUsers().length;
      let totalGroups = 0;
      for (const [id, doc] of store.entries()) {
        if (id.includes("_groups|") && doc && !doc._explicitDelete) totalGroups++;
      }
      return res.json({
        ok: true,
        totalUsers,
        totalGroups,
        count: store.size,
        mirrorActive: fs.existsSync(MIRROR_DB_FILE),
        savedAt: lastFlushedAt,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Vault refresh failed" });
    }
  });

  app.post("/api/db/flush", (_req, res) => {
    repairIncompleteUsers();
    flushDatabaseNow();
    lastFlushedAt = Date.now();
    res.json({
      ok: true,
      mirrorActive: fs.existsSync(MIRROR_DB_FILE),
      count: store.size,
      savedAt: lastFlushedAt,
    });
  });

  app.get("/api/db/export", (_req, res) => {
    try {
      const snapshot: Record<string, StoredDoc> = {};
      for (const [id, doc] of store.entries()) {
        if (isVolatileKey(id)) continue;
        snapshot[id] = doc;
      }
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="komo-backup-${new Date().toISOString().slice(0, 10)}.json"`);
      return res.send(JSON.stringify({ version: 2, exportedAt: Date.now(), count: Object.keys(snapshot).length, data: snapshot }));
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Export failed" });
    }
  });

  // ===== Personal User Backup Export & Safe Restore (Scoped to Single User) =====
  app.get("/api/db/my-backup", (req, res) => {
    try {
      const ns = String(req.query.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = String(req.query.shortId || "").trim();
      if (!shortId) return res.status(400).json({ ok: false, error: "shortId required" });

      const userEntry = findUserDocByShortId(ns, shortId);
      if (!userEntry) return res.status(404).json({ ok: false, error: "Account not found" });

      const snapshot: Record<string, StoredDoc> = {};
      snapshot[userEntry.fullId] = userEntry.doc;
      const regId = `${ns}_registry|${shortId}`;
      if (store.has(regId)) snapshot[regId] = store.get(regId)!;
      const dpId = `${ns}_dp_store|${shortId}`;
      if (store.has(dpId)) snapshot[dpId] = store.get(dpId)!;

      // User's inbox
      const inboxPrefix = `${ns}_inbox_${shortId}|`;
      for (const [id, doc] of store.entries()) {
        if (id.startsWith(inboxPrefix)) snapshot[id] = doc;
      }

      // User's private chats (rooms containing their shortId)
      const privPrefix = `${ns}_chat_private_`;
      const myToken = shortId;
      for (const [id, doc] of store.entries()) {
        if (id.startsWith(privPrefix)) {
          const roomPart = id.slice(privPrefix.length).split("|")[0] || "";
          const parts = roomPart.split("_");
          if (parts.includes(myToken)) snapshot[id] = doc;
        }
      }

      // Groups user belongs to
      const groupPrefix = `${ns}_groups|`;
      const myGroupIds = new Set<string>();
      for (const [id, doc] of store.entries()) {
        if (!id.startsWith(groupPrefix) || !doc) continue;
        const members = parseJsonArr(doc.members);
        if (members.includes(shortId)) {
          snapshot[id] = doc;
          myGroupIds.add(id.slice(groupPrefix.length));
        }
      }

      const safeName = String(userEntry.doc.username || shortId).replace(/[^a-zA-Z0-9_-]/g, "");
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="komo-my-backup-${safeName}-${new Date().toISOString().slice(0, 10)}.json"`);
      return res.send(JSON.stringify({
        version: 2,
        scope: "personal",
        shortId,
        ns,
        exportedAt: Date.now(),
        count: Object.keys(snapshot).length,
        groupsIncluded: myGroupIds.size,
        data: snapshot,
      }));
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Personal backup failed" });
    }
  });

  app.post("/api/db/restore-my-backup", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = String(req.body?.shortId || "").trim();
      const backupObj = req.body?.backup || req.body;
      const payload = backupObj?.data && typeof backupObj.data === "object" ? backupObj.data : null;
      if (!shortId || !payload) {
        return res.status(400).json({ ok: false, error: "Invalid personal backup file" });
      }
      if (backupObj.scope === "personal" && backupObj.shortId && backupObj.shortId !== shortId) {
        return res.status(403).json({ ok: false, error: "This backup belongs to a different account" });
      }

      let restored = 0;
      for (const [id, doc] of Object.entries(payload as Record<string, any>)) {
        if (!doc || typeof doc !== "object" || id.startsWith("_")) continue;
        // Strict scope: only restore records tied to this user's own account, inbox, private rooms, or groups
        const allowed =
          id.startsWith(`${ns}_users|`) ||
          id === `${ns}_registry|${shortId}` ||
          id === `${ns}_dp_store|${shortId}` ||
          id.startsWith(`${ns}_inbox_${shortId}|`) ||
          (id.startsWith(`${ns}_chat_private_`) && (id.slice(`${ns}_chat_private_`.length).split("|")[0] || "").split("_").includes(shortId)) ||
          id.startsWith(`${ns}_groups|`);
        if (!allowed) continue;
        if (id.startsWith(`${ns}_users|`) && doc.shortId && doc.shortId !== shortId) continue;
        if (mergeDocRecord(id, doc)) restored++;
      }
      repairIncompleteUsers();
      if (restored > 0) {
        flushDatabaseNow();
        lastFlushedAt = Date.now();
      }
      return res.json({ ok: true, restored, shortId });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Personal restore failed" });
    }
  });

  app.post("/api/db/import", (req, res) => {
    try {
      const payload = req.body?.data && typeof req.body.data === "object" ? req.body.data : req.body;
      if (!payload || typeof payload !== "object") {
        return res.status(400).json({ ok: false, error: "Invalid backup JSON" });
      }
      let restored = 0;
      for (const [id, doc] of Object.entries(payload as Record<string, any>)) {
        if (!doc || typeof doc !== "object" || id.startsWith("_")) continue;
        if (mergeDocRecord(id, doc)) restored++;
      }
      repairIncompleteUsers();
      if (restored > 0) {
        flushDatabaseNow();
        lastFlushedAt = Date.now();
      }
      return res.json({ ok: true, restored, total: store.size });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Import failed" });
    }
  });

  // Batch rehydration from Client IndexedDB Vault (merges safely without overwriting authoritative accounts)
  app.post("/api/db/rehydrate-batch", (req, res) => {
    try {
      const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
      let restored = 0;
      for (const item of entries.slice(0, 500)) {
        const pathArr = sanitizePath(item?.path);
        if (!pathArr || item?.data === undefined || item?.data === null) continue;
        const id = pathArr.join("|");
        if (store.has(id)) continue; // Authoritative server record takes priority
        if (pathArr.length === 2 && pathArr[0].endsWith("_users") && item.data && typeof item.data === "object") {
          const ns = pathArr[0].slice(0, -"_users".length);
          const sid = String(item.data.shortId || "").trim();
          if (sid && store.has(`${ns}_registry|${sid}`)) continue; // Already registered under another userKey
        }
        applyPut(io, pathArr, item.data);
        restored++;
      }
      if (restored > 0) {
        repairIncompleteUsers();
        flushDatabaseNow();
        lastFlushedAt = Date.now();
      }
      return res.json({ ok: true, restored, total: store.size });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Batch rehydrate failed" });
    }
  });

  app.post("/api/db/rehydrate-user", (req, res) => {
    try {
      const u = req.body?.user;
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!u || typeof u !== "object" || !u.username || !u.shortId) {
        return res.status(400).json({ ok: false, error: "Invalid user payload" });
      }
      const uname = String(u.username).trim();
      const sid = String(u.shortId).trim();
      const preferredKey = String(u.userKey || "").trim();
      if (!uname || !sid) return res.status(400).json({ ok: false, error: "Missing username or shortId" });

      // First look up via registry by shortId so duplicate usernames never collide
      const regDoc = store.get(`${ns}_registry|${sid}`);
      const regKey = regDoc ? String(unwrapDoc(regDoc) || "") : "";
      const lookupKey = regKey || preferredKey || uname;
      const fullId = `${ns}_users|${lookupKey}`;
      const existing = store.get(fullId);

      if (existing) {
        return res.json({ ok: true, rehydrated: false, userKey: lookupKey, existing: { ...unwrapDoc(existing), userKey: lookupKey } });
      }

      // Create under unique key if another different shortId already owns uname
      const collision = store.get(`${ns}_users|${uname}`);
      const targetKey = collision && collision.shortId !== sid ? `${uname}__${sid}` : (preferredKey || uname);
      const cleanUser = { ...u, username: uname, shortId: sid, userKey: targetKey, rehydratedAt: Date.now() };
      applyPut(io, [`${ns}_users`, targetKey], cleanUser);
      applyPut(io, [`${ns}_registry`, sid], targetKey);
      if (u.dp && typeof u.dp === "string" && u.dp.length > 32 && !u.dp.startsWith("data:image/svg+xml")) {
        applyPut(io, [`${ns}_dp_store`, sid], { dp: u.dp, ts: Date.now() });
      }
      return res.json({ ok: true, rehydrated: true, userKey: targetKey, existing: cleanUser });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Rehydrate failed" });
    }
  });

  // ===== Nearby People =====
  function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  app.post("/api/users/location", (req, res) => {
    try {
      const shortId = String(req.body?.shortId || "").trim().slice(0, 64);
      const username = String(req.body?.username || "").trim().slice(0, 64);
      const lat = Number(req.body?.lat);
      const lng = Number(req.body?.lng);
      if (!shortId || !username || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return res.status(400).json({ ok: false, error: "Valid user & coordinates required" });
      }
      const roundedLat = Math.round(lat * 1000) / 1000;
      const roundedLng = Math.round(lng * 1000) / 1000;
      applyPut(io, ["komo_locations", shortId], {
        shortId,
        username,
        lat: roundedLat,
        lng: roundedLng,
        dp: typeof req.body?.dp === "string" && req.body.dp.length < 180000 ? req.body.dp : "",
        verifiedBlueTick: Boolean(req.body?.verifiedBlueTick),
        enterpriseName: String(req.body?.enterpriseName || "").slice(0, 60),
        updatedAt: Date.now(),
      });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Location save failed" });
    }
  });

  app.delete("/api/users/location", (req, res) => {
    const shortId = String(req.query.shortId || req.body?.shortId || "").trim().slice(0, 64);
    if (!shortId) return res.status(400).json({ ok: false, error: "shortId required" });
    applyPut(io, ["komo_locations", shortId], null);
    return res.json({ ok: true });
  });

  // SSRF-safe cached Link Preview metadata fetcher for theme-matched chat cards
  const _linkPreviewCache = new Map<string, { ts: number; data: any }>();
  const _isPrivateHost = (host: string): boolean => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
    if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
    }
    return false;
  };
  const _decodeHtmlEntities = (s: string): string =>
    s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/gi, "'").trim();
  const _extractMeta = (html: string, names: string[]): string => {
    for (const name of names) {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]+content=["']([^"']{1,500})["']`, "i");
      const re2 = new RegExp(`<meta[^>]+content=["']([^"']{1,500})["'][^>]+(?:property|name)=["']${esc}["']`, "i");
      const m = html.match(re1) || html.match(re2);
      if (m && m[1]) return _decodeHtmlEntities(m[1]);
    }
    return "";
  };

  app.get("/api/link-preview", async (req, res) => {
    const rawUrl = String(req.query.url || "").trim().slice(0, 600);
    if (!rawUrl) return res.status(400).json({ ok: false, error: "url required" });
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid URL" });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return res.status(400).json({ ok: false, error: "Unsupported protocol" });
    }
    if (_isPrivateHost(parsed.hostname)) {
      return res.status(403).json({ ok: false, error: "Blocked host" });
    }
    const cacheKey = parsed.toString();
    const cached = _linkPreviewCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < 15 * 60 * 1000) {
      return res.json(cached.data);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const upstream = await fetch(cacheKey, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; KomoPreview/1.0)" },
      });
      clearTimeout(timer);
      const finalUrl = new URL(upstream.url || cacheKey);
      if (_isPrivateHost(finalUrl.hostname)) {
        return res.status(403).json({ ok: false, error: "Blocked redirect" });
      }
      const ctype = (upstream.headers.get("content-type") || "").toLowerCase();
      if (!ctype.includes("text/html") && !ctype.includes("application/xhtml")) {
        const data = {
          ok: true,
          url: finalUrl.toString(),
          domain: finalUrl.hostname.replace(/^www\./, ""),
          title: finalUrl.hostname.replace(/^www\./, ""),
          description: ctype ? ctype.split(";")[0] : "",
          image: "",
          favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(finalUrl.hostname)}&sz=64`,
        };
        if (_linkPreviewCache.size > 200) _linkPreviewCache.delete(_linkPreviewCache.keys().next().value!);
        _linkPreviewCache.set(cacheKey, { ts: Date.now(), data });
        return res.json(data);
      }
      const reader = upstream.body?.getReader();
      let html = "";
      if (reader) {
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let bytes = 0;
        while (bytes < 160 * 1024) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          bytes += value.byteLength;
          html += decoder.decode(value, { stream: true });
          if (/<\/head>/i.test(html)) break;
        }
        try { await reader.cancel(); } catch {}
      } else {
        html = (await upstream.text()).slice(0, 160 * 1024);
      }
      const titleTagMatch = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i);
      const title = _extractMeta(html, ["og:title", "twitter:title"]) || (titleTagMatch ? _decodeHtmlEntities(titleTagMatch[1]) : "") || finalUrl.hostname.replace(/^www\./, "");
      const description = _extractMeta(html, ["og:description", "twitter:description", "description"]).slice(0, 220);
      let image = _extractMeta(html, ["og:image", "twitter:image"]);
      if (image) {
        try { image = new URL(image, finalUrl).toString(); } catch { image = ""; }
        if (!/^https?:/i.test(image)) image = "";
      }
      const data = {
        ok: true,
        url: finalUrl.toString(),
        domain: finalUrl.hostname.replace(/^www\./, ""),
        title: title.slice(0, 140),
        description,
        image,
        favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(finalUrl.hostname)}&sz=64`,
      };
      if (_linkPreviewCache.size > 200) _linkPreviewCache.delete(_linkPreviewCache.keys().next().value!);
      _linkPreviewCache.set(cacheKey, { ts: Date.now(), data });
      return res.json(data);
    } catch {
      clearTimeout(timer);
      return res.json({
        ok: true,
        url: parsed.toString(),
        domain: parsed.hostname.replace(/^www\./, ""),
        title: parsed.hostname.replace(/^www\./, ""),
        description: "",
        image: "",
        favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parsed.hostname)}&sz=64`,
      });
    }
  });

  // ===== Snap Camera Kit Web SDK Config (reads token safely from server env) =====
  const DEFAULT_SNAP_LENS_GROUP_ID = "7cb6f123-336c-4b8f-90f6-21d91154876b";
  app.get("/api/snap-kit/config", (_req, res) => {
    const apiToken = String(process.env.SNAP_CAMERA_KIT_API_TOKEN || "").trim();
    const groupsRaw = String(process.env.SNAP_CAMERA_KIT_LENS_GROUPS || DEFAULT_SNAP_LENS_GROUP_ID).trim();
    const lensGroupIds = groupsRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[a-zA-Z0-9_-]{8,80}$/.test(s))
      .slice(0, 12);
    return res.json({
      ok: true,
      configured: Boolean(apiToken),
      apiToken: apiToken || "",
      lensGroupIds: lensGroupIds.length ? lensGroupIds : [DEFAULT_SNAP_LENS_GROUP_ID],
    });
  });

  // ===== Kōmō Snaps & Streaks System (Realtime + Durable Storage) =====
  const STREAK_DAY_MS = 24 * 60 * 60 * 1000;
  const STREAK_EXPIRE_MS = 36 * 60 * 60 * 1000; // 24h day + 12h grace before break
  const STREAK_WARN_MS = 20 * 60 * 60 * 1000; // Show ⏳ warning when >= 20h since last mutual snap
  const SNAP_TTL_MS = 24 * 60 * 60 * 1000; // Unread snaps expire after 24h
  const MAX_SNAP_BYTES = 2 * 1024 * 1024;
  const SNAP_DAY_KEY = (ts: number) => new Date(ts + 19800000).toISOString().slice(0, 10);

  const buildStreakView = (doc: any, mySid: string, now: number) => {
    const a = String(doc.a || "");
    const b = String(doc.b || "");
    const otherSid = a === mySid ? b : a;
    if (!otherSid) return null;
    const lastMutualTs = Number(doc.lastMutualTs || 0);
    const expiresAt = Number(doc.expiresAt || (lastMutualTs ? lastMutualTs + STREAK_EXPIRE_MS : 0));
    let count = Number(doc.count || 0);
    const bestCount = Number(doc.bestCount || count || 0);
    const lastSnapBy = doc.lastSnapBy && typeof doc.lastSnapBy === "object" ? doc.lastSnapBy : {};
    const myLastTs = Number(lastSnapBy[mySid] || 0);
    const otherLastTs = Number(lastSnapBy[otherSid] || 0);

    let status: "active" | "expiring" | "expired" | "pending" = "pending";
    if (count > 0 && lastMutualTs > 0) {
      const elapsed = now - lastMutualTs;
      if (elapsed > STREAK_EXPIRE_MS) {
        status = "expired";
        count = 0;
      } else if (elapsed >= STREAK_WARN_MS || expiresAt - now <= 12 * 60 * 60 * 1000) {
        status = "expiring";
      } else {
        status = "active";
      }
    } else if (myLastTs > 0 && now - myLastTs <= STREAK_EXPIRE_MS) {
      status = "pending";
    } else if (otherLastTs > 0 && now - otherLastTs <= STREAK_EXPIRE_MS) {
      status = "pending";
    }

    return {
      pairKey: String(doc.pairKey || [a, b].sort().join("_")),
      otherSid,
      count,
      bestCount,
      status,
      lastMutualTs,
      expiresAt,
      msLeft: count > 0 ? Math.max(0, expiresAt - now) : 0,
      myLastTs,
      otherLastTs,
      iSnappedToday: myLastTs > 0 && SNAP_DAY_KEY(myLastTs) === SNAP_DAY_KEY(now),
      otherSnappedToday: otherLastTs > 0 && SNAP_DAY_KEY(otherLastTs) === SNAP_DAY_KEY(now),
    };
  };

  app.get("/api/snaps/state", (req, res) => {
    try {
      const shortId = String(req.query.shortId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      if (!shortId) return res.status(400).json({ ok: false, error: "shortId required" });
      const now = Date.now();

      // Load streaks involving this user
      const rawStreaks = listChildren("komo_streaks", 2000);
      const streaks: any[] = [];
      for (const item of rawStreaks) {
        const d = item?.data;
        if (!d || typeof d !== "object") continue;
        if (d.a !== shortId && d.b !== shortId) continue;
        const view = buildStreakView(d, shortId, now);
        if (view) streaks.push(view);
      }

      // Load active unread snaps in this user's inbox
      const rawInbox = listChildren(`komo_snaps_inbox_${shortId}`, 150);
      const inbox: any[] = [];
      for (const item of rawInbox) {
        const s = item?.data;
        if (!s || typeof s !== "object" || s.viewed) continue;
        if (Number(s.expiresAt || 0) > 0 && Number(s.expiresAt) < now) continue;
        inbox.push(s);
      }
      inbox.sort((x, y) => Number(y.createdAt || 0) - Number(x.createdAt || 0));

      return res.json({
        ok: true,
        streaks,
        inbox,
        unreadCount: inbox.length,
        serverTs: now,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to load snaps" });
    }
  });

  app.post("/api/snaps/send", async (req, res) => {
    try {
      const fromSid = String(req.body?.fromSid || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      const fromName = String(req.body?.fromName || "Friend").trim().slice(0, 64);
      const fromDp = String(req.body?.fromDp || "").trim().slice(0, 400);
      const caption = String(req.body?.caption || "").trim().slice(0, 140);
      const filterId = String(req.body?.filterId || "natural").trim().slice(0, 40);
      const filterName = String(req.body?.filterName || "Natural").trim().slice(0, 40);
      const gameScore = Number.isFinite(Number(req.body?.gameScore)) ? Math.max(0, Math.min(99999, Math.floor(Number(req.body.gameScore)))) : 0;
      const rawB64 = String(req.body?.imageBase64 || "");
      const rawTargets = Array.isArray(req.body?.toSids) ? req.body.toSids : [];
      const toSids: string[] = Array.from(
        new Set<string>(
          rawTargets
            .map((s: any) => String(s || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64))
            .filter((s: string) => s.length > 0 && s !== fromSid)
        )
      ).slice(0, 25);

      if (!fromSid || !toSids.length) {
        return res.status(400).json({ ok: false, error: "Sender and at least one recipient required" });
      }
      if (!rawB64) {
        return res.status(400).json({ ok: false, error: "Snap image required" });
      }

      const mimeMatch = rawB64.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,/i);
      const mime = mimeMatch ? mimeMatch[1].toLowerCase().replace("image/jpg", "image/jpeg") : "image/jpeg";
      const cleanB64 = rawB64.includes(",") ? rawB64.split(",").pop() || "" : rawB64;
      const buf = Buffer.from(cleanB64, "base64");
      if (!buf.length || buf.length > MAX_SNAP_BYTES) {
        return res.status(400).json({ ok: false, error: "Snap must be under 2MB" });
      }

      const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
      const saved = saveUploadedFileRecord(io, buf, `snap_${Date.now()}.${ext}`, mime, fromSid, "snaps");
      const imageUrl = saved.previewUrl || `${saved.url}?inline=1`;
      const now = Date.now();
      const todayKey = SNAP_DAY_KEY(now);
      const updatedStreaks: any[] = [];

      for (const toSid of toSids) {
        const snapId = `sn_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
        const snapRecord = {
          id: snapId,
          fromSid,
          fromName,
          fromDp,
          toSid,
          fileId: saved.fileId,
          imageUrl,
          caption,
          filterId,
          filterName,
          gameScore,
          createdAt: now,
          expiresAt: now + SNAP_TTL_MS,
          viewed: false,
        };
        applyPut(io, [`komo_snaps_inbox_${toSid}`, snapId], snapRecord);

        // Update mutual streak atomically
        const [a, b] = [fromSid, toSid].sort();
        const pairKey = `${a}_${b}`;
        const prevRaw = store.get(`komo_streaks|${pairKey}`);
        const prev = prevRaw && typeof prevRaw === "object" ? prevRaw : {};
        const lastSnapBy: Record<string, number> = {
          ...(prev.lastSnapBy && typeof prev.lastSnapBy === "object" ? prev.lastSnapBy : {}),
        };
        lastSnapBy[fromSid] = now;

        const otherLastTs = Number(lastSnapBy[toSid] || 0);
        let count = Number(prev.count || 0);
        let bestCount = Number(prev.bestCount || count || 0);
        let lastMutualTs = Number(prev.lastMutualTs || 0);
        let lastMutualDay = String(prev.lastMutualDay || "");

        // Reset expired streak before evaluating today's exchange
        if (count > 0 && lastMutualTs > 0 && now - lastMutualTs > STREAK_EXPIRE_MS) {
          count = 0;
          lastMutualDay = "";
        }

        // Did the other person also send within the rolling 36h window?
        if (otherLastTs > 0 && now - otherLastTs <= STREAK_EXPIRE_MS) {
          if (count === 0) {
            count = 1;
            lastMutualTs = now;
            lastMutualDay = todayKey;
          } else if (lastMutualDay !== todayKey) {
            count += 1;
            lastMutualTs = now;
            lastMutualDay = todayKey;
          } else {
            // Same day mutual snap keeps window fresh
            lastMutualTs = now;
          }
          if (count > bestCount) bestCount = count;
        }

        const streakDoc = {
          pairKey,
          a,
          b,
          count,
          bestCount,
          lastMutualDay,
          lastMutualTs,
          lastSnapBy,
          expiresAt: lastMutualTs ? lastMutualTs + STREAK_EXPIRE_MS : 0,
          updatedAt: now,
        };
        applyPut(io, ["komo_streaks", pairKey], streakDoc);

        const viewForSender = buildStreakView(streakDoc, fromSid, now);
        const viewForRecipient = buildStreakView(streakDoc, toSid, now);
        if (viewForSender) updatedStreaks.push(viewForSender);

        emitToUser(toSid, "snap:new", { snap: snapRecord, streak: viewForRecipient });
        emitToUser(toSid, "streak:update", { streak: viewForRecipient });
        emitToUser(fromSid, "streak:update", { streak: viewForSender });

        // Fire gentle push notification so offline recipients see the Snap (skip if muted!)
        if (!isChatMutedForUser(DEFAULT_NS, toSid, [fromSid])) {
          const notifBody = gameScore > 0
            ? `Sent a Snap · Scored ${gameScore} in ${filterName}!`
            : (caption ? `Snap: ${caption.slice(0, 60)}` : `Sent you a Snap (${filterName})`);
          const streakSuffix = count > 0 ? ` · 🔥 ${count}` : "";
          // Fire push via OneSignal (fall back to Web Push if OneSignal is not configured or reached 0 recipients)
          const osSnapRes = await sendOneSignalToUser(toSid, {
            kind: "message",
            title: `${fromName}${streakSuffix}`,
            body: notifBody,
            fromId: fromSid,
            fromName,
            clickUrl: "/?openSnaps=1",
          }).catch(() => ({ configured: false, sent: 0 }));
          if (!osSnapRes.configured || !osSnapRes.sent) {
            sendWebPushToUser(toSid, {
              kind: "message",
              title: `${fromName}${streakSuffix}`,
              body: notifBody,
              fromId: fromSid,
              fromName,
              clickUrl: "/?openSnaps=1",
            }).catch(() => {});
          }
        }
      }

      return res.json({
        ok: true,
        imageUrl,
        sentCount: toSids.length,
        streaks: updatedStreaks,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to send snap" });
    }
  });

  app.post("/api/snaps/view", (req, res) => {
    try {
      const shortId = String(req.body?.shortId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      const snapId = String(req.body?.snapId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      if (!shortId || !snapId) return res.status(400).json({ ok: false, error: "shortId and snapId required" });

      const key = `komo_snaps_inbox_${shortId}|${snapId}`;
      const existing = store.get(key);
      if (existing && typeof existing === "object") {
        applyPut(io, [`komo_snaps_inbox_${shortId}`, snapId], {
          ...existing,
          viewed: true,
          viewedAt: Date.now(),
        });
        if (existing.fromSid) {
          emitToUser(String(existing.fromSid), "snap:opened", { snapId, bySid: shortId, viewedAt: Date.now() });
        }
      }
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to mark snap viewed" });
    }
  });

  app.get("/api/users/nearby", (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const exclude = String(req.query.exclude || "").trim();
    const radiusRaw = Number(req.query.radiusKm);
    const radiusKm = Number.isFinite(radiusRaw) && radiusRaw > 0 ? Math.min(radiusRaw, 25000) : 50;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ ok: false, error: "Valid lat/lng required" });
    }
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const people: any[] = [];

    for (const [id, doc] of store.entries()) {
      if (!id.startsWith("komo_locations|") || !doc || typeof doc !== "object") continue;
      if (exclude && doc.shortId === exclude) continue;
      if (doc.updatedAt && now - Number(doc.updatedAt) > maxAgeMs) continue;
      const uLat = Number(doc.lat);
      const uLng = Number(doc.lng);
      if (!Number.isFinite(uLat) || !Number.isFinite(uLng)) continue;
      const dKm = haversineKm(lat, lng, uLat, uLng);
      if (dKm > radiusKm) continue;

      let verified = Boolean(doc.verifiedBlueTick);
      let entName = String(doc.enterpriseName || "");
      let dp = typeof doc.dp === "string" ? doc.dp : "";
      let bio = "";
      let socials: any = {};
      let isPriv = false;
      for (const [uid, udoc] of store.entries()) {
        if (uid.includes("_users|") && udoc && udoc.shortId === doc.shortId) {
          isPriv = Boolean(udoc.isPrivate);
          if (isPriv && !isContactOrPrivileged(DEFAULT_NS, exclude, String(doc.shortId), udoc)) {
            break;
          }
          verified = verified || Boolean(udoc.verifiedBlueTick);
          entName = udoc.enterpriseName || entName;
          dp = udoc.dp || dp;
          bio = udoc.bio || "";
          try {
            socials = typeof udoc.socials === "string" ? JSON.parse(udoc.socials || "{}") : (udoc.socials || {});
          } catch {}
          break;
        }
      }
      if (isPriv) {
        const ownerEntry = findUserDocByShortId(DEFAULT_NS, String(doc.shortId));
        if (ownerEntry && !isContactOrPrivileged(DEFAULT_NS, exclude, String(doc.shortId), ownerEntry.doc)) {
          continue;
        }
      }

      const distLabel = dKm < 1 ? `${Math.max(50, Math.round((dKm * 1000) / 50) * 50)} m away` : `${dKm < 10 ? dKm.toFixed(1) : Math.round(dKm)} km away`;
      people.push({
        shortId: doc.shortId,
        username: doc.username,
        dp,
        bio,
        socials,
        verifiedBlueTick: verified,
        enterpriseName: entName,
        isPrivate: isPriv,
        distanceKm: Number(dKm.toFixed(2)),
        distanceLabel: distLabel,
        updatedAt: Number(doc.updatedAt || now),
      });
    }
    people.sort((a, b) => a.distanceKm - b.distanceKm);
    return res.json({ ok: true, people: people.slice(0, 40) });
  });

  app.get("/api/users/search", (req, res) => {
    const rawQ = String(req.query.q || "").trim().toLowerCase();
    const exclude = String(req.query.exclude || "").trim();
    const requester = String(req.query.requester || exclude || "").trim();
    const cleanQ = rawQ.replace(/^@/, "").replace(/^komo_/, "");
    if (!cleanQ) return res.json({ ok: true, users: [] });
    const deduped = collectDeduplicatedUsers();
    const matches: any[] = [];
    for (const { ns, userKey, shortId: sidRaw, doc } of deduped) {
      if (exclude && sidRaw === exclude) continue;
      const isPriv = Boolean(doc.isPrivate);
      if (isPriv && !isContactOrPrivileged(ns, requester, sidRaw, doc)) continue;
      const unameRaw = String(doc.username || userKey);
      const uname = unameRaw.toLowerCase();
      const ent = String(doc.enterpriseName || "").toLowerCase();
      const sid = sidRaw.toLowerCase();
      if (uname.includes(cleanQ) || ent.includes(cleanQ) || sid.includes(cleanQ)) {
        let socials: any = {};
        try {
          socials = typeof doc.socials === "string" ? JSON.parse(doc.socials || "{}") : (doc.socials || {});
        } catch {}
        matches.push({
          userKey,
          username: unameRaw,
          shortId: sidRaw,
          dp: typeof doc.dp === "string" ? doc.dp : "",
          bio: doc.bio || "",
          socials,
          verifiedBlueTick: !!doc.verifiedBlueTick,
          enterpriseName: doc.enterpriseName || "",
          enterpriseCategory: doc.enterpriseCategory || "",
          accountType: doc.accountType || "personal",
          isPrivate: isPriv,
        });
      }
      if (matches.length >= 30) break;
    }
    matches.sort((a, b) => {
      const aExact = a.username.toLowerCase() === cleanQ ? 1 : 0;
      const bExact = b.username.toLowerCase() === cleanQ ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      if (a.verifiedBlueTick !== b.verifiedBlueTick) return b.verifiedBlueTick ? 1 : -1;
      return a.username.localeCompare(b.username);
    });
    return res.json({ ok: true, users: matches });
  });

  app.get("/api/db/node", (req, res) => {
    const id = sanitizeId(req.query.id);
    if (!id) return res.status(400).json({ ok: false, error: "Invalid id" });
    const doc = store.get(id);
    return res.json({ ok: true, id, data: doc ? unwrapDoc(doc) : null, exists: !!doc });
  });

  app.put("/api/db/node", (req, res) => {
    try {
      const pathArr = sanitizePath(req.body?.path);
      if (!pathArr) return res.status(400).json({ ok: false, error: "Invalid path" });
      const prevId = pathArr.join("|");
      const prevDoc = store.get(prevId);
      const prevUnwrapped = prevDoc ? unwrapDoc(prevDoc) : null;
      const result = applyPut(io, pathArr, req.body?.data);
      const autoAccepted = autoAcceptOfficialRequestIfNeeded(io, pathArr, req.body?.data);

      // Re-add / unblock sync on inbox transitions (so re-adding a previously deleted or blocked user works reliably)
      try {
        if (pathArr.length === 2 && pathArr[0].includes("_inbox_") && req.body?.data && typeof req.body.data === "object") {
          const parent = pathArr[0];
          const inboxIdx = parent.indexOf("_inbox_");
          const ns = parent.slice(0, inboxIdx);
          const ownerSid = parent.slice(inboxIdx + "_inbox_".length);
          const peerSid = pathArr[1];
          const status = String(req.body.data.status || "");
          if (ownerSid && peerSid && ownerSid !== peerSid) {
            if (status === "sent_pending") {
              // ownerSid actively sent a new request to peerSid -> clear deleted & blocked on ownerSid
              const ownerEntry = findUserDocByShortId(ns, ownerSid);
              if (ownerEntry) {
                const nextDel = parseJsonArr(ownerEntry.doc.deleted).filter((id) => id !== peerSid);
                const nextBlk = parseJsonArr(ownerEntry.doc.blocked).filter((id) => id !== peerSid);
                applyPut(io, [`${ns}_users`, ownerEntry.key], {
                  deleted: JSON.stringify(nextDel),
                  blocked: JSON.stringify(nextBlk),
                });
              }
            } else if (status === "pending") {
              // peerSid actively sent a request to ownerSid -> clear ownerSid from peerSid's deleted & blocked
              const senderEntry = findUserDocByShortId(ns, peerSid);
              if (senderEntry) {
                const nextDel = parseJsonArr(senderEntry.doc.deleted).filter((id) => id !== ownerSid);
                const nextBlk = parseJsonArr(senderEntry.doc.blocked).filter((id) => id !== ownerSid);
                applyPut(io, [`${ns}_users`, senderEntry.key], {
                  deleted: JSON.stringify(nextDel),
                  blocked: JSON.stringify(nextBlk),
                });
              }
            } else if (status === "accepted") {
              const wasSentPending = prevUnwrapped?.status === "sent_pending";
              const wasReadd = Boolean(req.body.data.readd) || wasSentPending;
              const ownerEntry = findUserDocByShortId(ns, ownerSid);
              const peerEntry = findUserDocByShortId(ns, peerSid);
              if (ownerEntry && wasReadd) {
                const oContacts = Array.from(new Set([...parseJsonArr(ownerEntry.doc.contacts), peerSid]));
                const oDel = parseJsonArr(ownerEntry.doc.deleted).filter((id) => id !== peerSid);
                const oBlk = parseJsonArr(ownerEntry.doc.blocked).filter((id) => id !== peerSid);
                applyPut(io, [`${ns}_users`, ownerEntry.key], {
                  contacts: JSON.stringify(oContacts),
                  deleted: JSON.stringify(oDel),
                  blocked: JSON.stringify(oBlk),
                });
              }
              if (peerEntry && wasReadd) {
                const pContacts = Array.from(new Set([...parseJsonArr(peerEntry.doc.contacts), ownerSid]));
                const pDel = parseJsonArr(peerEntry.doc.deleted).filter((id) => id !== ownerSid);
                const pBlk = parseJsonArr(peerEntry.doc.blocked).filter((id) => id !== ownerSid);
                applyPut(io, [`${ns}_users`, peerEntry.key], {
                  contacts: JSON.stringify(pContacts),
                  deleted: JSON.stringify(pDel),
                  blocked: JSON.stringify(pBlk),
                });
              }
            }
          }
        }
      } catch {}

      // Broadcast contact_deleted / contact_blocked socket events & sync aliases store
      try {
        if (pathArr.length === 2 && pathArr[0].endsWith("_users") && req.body?.data && typeof req.body.data === "object") {
          const ns = pathArr[0].slice(0, -"_users".length) || DEFAULT_NS;
          const updated = unwrapDoc(store.get(prevId));
          const actorSid = String(updated?.shortId || "").trim();
          const prevData = prevDoc ? unwrapDoc(prevDoc) : {};
          if (actorSid && "aliases" in req.body.data) {
            const mergedAliases = getMergedAliasesForUser(ns, actorSid, store.get(prevId));
            applyPut(io, [`${ns}_aliases`, actorSid], mergedAliases);
          }
          if (actorSid && "deleted" in req.body.data) {
            const oldDel = new Set(parseJsonArr(prevData?.deleted));
            const newDel = parseJsonArr(updated?.deleted);
            for (const targetSid of newDel) {
              if (!oldDel.has(targetSid)) {
                // Mutual cleanup if someone deleted via raw /api/db/node PUT
                const targetEntry = findUserDocByShortId(ns, targetSid);
                if (targetEntry) {
                  const tContacts = parseJsonArr(targetEntry.doc.contacts).filter((id) => id !== actorSid);
                  const tDeleted = Array.from(new Set([...parseJsonArr(targetEntry.doc.deleted), actorSid]));
                  applyPut(io, [`${ns}_users`, targetEntry.key], {
                    contacts: JSON.stringify(tContacts),
                    deleted: JSON.stringify(tDeleted),
                  });
                }
                io.emit("contact_deleted", { actorId: actorSid, targetId: targetSid, mutual: true, ts: Date.now() });
              }
            }
          }
          if (actorSid && "blocked" in req.body.data) {
            const oldBlk = new Set(parseJsonArr(prevData?.blocked));
            const newBlk = new Set(parseJsonArr(updated?.blocked));
            for (const targetSid of newBlk) {
              if (!oldBlk.has(targetSid)) {
                io.emit("contact_blocked", { actorId: actorSid, targetId: targetSid, blocked: true, ts: Date.now() });
              }
            }
            for (const targetSid of oldBlk) {
              if (!newBlk.has(targetSid)) {
                io.emit("contact_blocked", { actorId: actorSid, targetId: targetSid, blocked: false, ts: Date.now() });
              }
            }
          }
        }
      } catch {}

      return res.json({ ok: true, id: result.id, key: result.key, autoAccepted });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to save node" });
    }
  });

  app.post("/api/db/set", (req, res) => {
    try {
      const pathArr = sanitizePath(req.body?.path);
      if (!pathArr) return res.status(400).json({ ok: false, error: "Invalid path" });
      const rand = Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
      const fullPath = [...pathArr, rand];
      const result = applyPut(io, fullPath, req.body?.data);
      const autoAccepted = autoAcceptOfficialRequestIfNeeded(io, fullPath, req.body?.data);
      return res.json({ ok: true, id: result.id, key: result.key, autoAccepted });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to append node" });
    }
  });

  // Authoritative Account Graph Bundle (Restores contacts, groups, inbox & chat previews seamlessly after logout -> login)
  app.get("/api/db/account-bundle", (req, res) => {
    try {
      const ns = String(req.query.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = String(req.query.shortId || "").trim();
      const userKeyParam = String(req.query.userKey || "").trim();
      if (!shortId) {
        return res.status(400).json({ ok: false, error: "shortId required" });
      }

      const regDoc = store.get(`${ns}_registry|${shortId}`);
      const resolvedKey = (regDoc ? String(unwrapDoc(regDoc) || "") : "") || userKeyParam;
      let userDoc = resolvedKey ? store.get(`${ns}_users|${resolvedKey}`) : undefined;
      let effectiveKey = resolvedKey;

      if (!userDoc) {
        const prefix = `${ns}_users|`;
        for (const [id, doc] of store.entries()) {
          if (id.startsWith(prefix) && doc && doc.shortId === shortId) {
            userDoc = doc;
            effectiveKey = id.slice(prefix.length);
            break;
          }
        }
      }

      const safeParseArr = (val: any): string[] => {
        if (Array.isArray(val)) return val.map((x) => String(x || "").trim()).filter(Boolean);
        if (typeof val === "string") {
          try {
            const p = JSON.parse(val || "[]");
            return Array.isArray(p) ? p.map((x) => String(x || "").trim()).filter(Boolean) : [];
          } catch {
            return [];
          }
        }
        return [];
      };

      const deletedSet = new Set<string>(userDoc ? safeParseArr(userDoc.deleted) : []);
      const contactIdSet = new Set<string>(userDoc ? safeParseArr(userDoc.contacts) : []);
      const joinedGroupsSet = new Set<string>(userDoc ? safeParseArr(userDoc.joinedGroups) : []);
      const leftGroupsSet = new Set<string>(userDoc ? safeParseArr(userDoc.leftGroups) : []);

      // Recover accepted contacts and pending/sent inbox requests
      const pendingRequests: Record<string, any> = {};
      const sentRequests: Record<string, any> = {};
      const inboxChildren = parentIndex.get(`${ns}_inbox_${shortId}`);
      if (inboxChildren) {
        for (const childId of inboxChildren) {
          const idoc = store.get(childId);
          if (!idoc || typeof idoc !== "object") continue;
          const sid = getKeyFromId(childId, idoc);
          const data = unwrapDoc(idoc);
          if (!data || deletedSet.has(sid)) continue;
          if (data.status === "accepted" || data.status === "auto_add") {
            contactIdSet.add(sid);
          } else if (data.status === "pending") {
            pendingRequests[sid] = data;
          } else if (data.status === "sent_pending") {
            sentRequests[sid] = data;
          }
        }
      }

      // Also keep any peer with an existing private chat room unless explicitly deleted by the user
      const privatePrefix = `${ns}_chat_private_`;
      for (const pKey of parentIndex.keys()) {
        if (!pKey.startsWith(privatePrefix)) continue;
        const msgSet = parentIndex.get(pKey);
        if (!msgSet || msgSet.size === 0) continue;
        const pair = pKey.slice(privatePrefix.length).split("_");
        if (pair.length !== 2) continue;
        const peerSid = pair[0] === shortId ? pair[1] : pair[1] === shortId ? pair[0] : "";
        if (peerSid && !deletedSet.has(peerSid)) {
          contactIdSet.add(peerSid);
        }
      }

      // Recover groups the user belongs to (members, creator/owner, or joinedGroups — never lost unless user left or admin deleted)
      const groups: any[] = [];
      const groupChildren = parentIndex.get(`${ns}_groups`);
      if (groupChildren) {
        for (const gidFull of groupChildren) {
          const gdoc = store.get(gidFull);
          if (!gdoc || typeof gdoc !== "object") continue;
          const gid = getKeyFromId(gidFull, gdoc);
          const gData = unwrapDoc(gdoc);
          if (!gData || gData._explicitDelete === true || gData._deleted === true || gData.deleted === true) continue;
          let members: string[] = [];
          if (Array.isArray(gData?.members)) members = gData.members.map((x: any) => String(x || "").trim()).filter(Boolean);
          else if (typeof gData?.members === "string") {
            try {
              const parsed = JSON.parse(gData.members || "[]");
              if (Array.isArray(parsed)) members = parsed.map((x: any) => String(x || "").trim()).filter(Boolean);
            } catch {}
          }
          const isCreator =
            String(gData.createdBy || "") === shortId ||
            String(gData.creator || "") === shortId ||
            String(gData.owner || "") === shortId;
          const isMember = members.includes(shortId);
          const inJoinedList = joinedGroupsSet.has(gid) && !leftGroupsSet.has(gid);
          const shouldInclude = isMember || (isCreator && !leftGroupsSet.has(gid)) || inJoinedList;
          if (shouldInclude) {
            if (!isMember) {
              members = [...new Set([...members, shortId])];
            }
            joinedGroupsSet.add(gid);
            groups.push({ ...gData, id: gData.id || gid, members });
          }
        }
      }

      // Gather contact profiles + latest presence + device type
      const contacts: Record<string, any> = {};
      const presence: Record<string, number> = {};
      const devices: Record<string, string> = {};
      for (const sid of contactIdSet) {
        if (deletedSet.has(sid)) continue;
        const cReg = store.get(`${ns}_registry|${sid}`);
        const cKey = cReg ? String(unwrapDoc(cReg) || "") : "";
        let cDoc = cKey ? store.get(`${ns}_users|${cKey}`) : undefined;
        if (!cDoc) {
          for (const [uid, udoc] of store.entries()) {
            if (uid.startsWith(`${ns}_users|`) && udoc?.shortId === sid) {
              cDoc = udoc;
              break;
            }
          }
        }
        const devDoc = store.get(`${ns}_user_device|${sid}`);
        const devRaw = devDoc ? unwrapDoc(devDoc) : null;
        const normDev = (v: any) => {
          const s = String(v || "").toLowerCase();
          return s === "phone" || s === "tablet" || s === "pc" ? s : "";
        };
        const recDev = normDev(devRaw && typeof devRaw === "object" ? devRaw.device : devRaw);
        if (cDoc) {
          const raw = unwrapDoc(cDoc);
          const dpRec = store.get(`${ns}_dp_store|${sid}`);
          const userDpTs = Number(raw.dpUpdatedAt || cDoc._updatedAt || 0);
          const recDpTs = Number(dpRec?.ts || dpRec?._updatedAt || 0);
          const isCleared = raw.dpCleared === true && userDpTs >= recDpTs;
          const dp = isCleared
            ? ""
            : (typeof raw.dp === "string" && raw.dp.length > 32 && !raw.dp.startsWith("data:image/svg+xml"))
              ? raw.dp
              : (dpRec && !dpRec.cleared && typeof dpRec.dp === "string" ? dpRec.dp : (raw.dp || ""));
          const resolvedDev = recDev || normDev(raw.lastDevice);
          if (resolvedDev) devices[sid] = resolvedDev;
          contacts[sid] = {
            username: raw.username || "komo_" + sid,
            userKey: cKey || raw.userKey || raw.username,
            shortId: sid,
            dp,
            dpCleared: isCleared,
            dpUpdatedAt: Number(raw.dpUpdatedAt || cDoc._updatedAt || 0),
            bio: raw.bio || "",
            socials: raw.socials || "{}",
            accountType: raw.accountType || "personal",
            verifiedBlueTick: !!raw.verifiedBlueTick,
            enterpriseName: raw.enterpriseName || "",
            enterpriseCategory: raw.enterpriseCategory || "",
            lastDevice: resolvedDev,
          };
        } else if (recDev) {
          devices[sid] = recDev;
        }
        const stDoc = store.get(`${ns}_status|${sid}`);
        if (stDoc) presence[sid] = Number(unwrapDoc(stDoc) || 0);
      }

      // Collect per-user clear cutoffs so cleared chats never show stale previews after reload
      const chatClears: Record<string, number> = {};
      const scanClearRoom = (parentKey: string, chatTargetId: string) => {
        const ts = getRoomClearCutoff(ns, parentKey, shortId);
        if (ts > 0) {
          chatClears[parentKey] = ts;
          chatClears[chatTargetId] = ts;
        }
      };

      // Compute latest message summaries per DM & Group room (includes documents, photos, voice notes & text)
      const lastMsgs: Record<string, { text: string; ts: number; isMe: boolean; deletedForAll?: boolean }> = {};
      const scanRoomLatest = (parentKey: string, chatTargetId: string) => {
        scanClearRoom(parentKey, chatTargetId);
        const clearCutoff = getRoomClearCutoff(ns, parentKey, shortId);
        const msgSet = parentIndex.get(parentKey);
        if (!msgSet || msgSet.size === 0) return;
        let latestDoc: StoredDoc | null = null;
        let latestTs = 0;
        for (const mid of msgSet) {
          const m = store.get(mid);
          if (!m || (!m.text && !m.html && !m.fileUrl && !m.fileName && !m.mediaUrl)) continue;
          const mts = Number(m.ts || m.timestamp || m._updatedAt || 0);
          if (clearCutoff > 0 && mts <= clearCutoff) continue;
          if (mts >= latestTs) {
            latestTs = mts;
            latestDoc = m;
          }
        }
        if (latestDoc) {
          const fallbackPreview = latestDoc.fileName
            ? `Document: ${latestDoc.fileName}`
            : latestDoc.fileUrl
              ? "Document"
              : latestDoc.mediaUrl
                ? "Media message"
                : "";
          lastMsgs[chatTargetId] = {
            text: String(latestDoc.text || latestDoc.html || fallbackPreview || ""),
            ts: latestTs,
            isMe: latestDoc.senderId === shortId,
            deletedForAll: Boolean(latestDoc.deletedForAll),
          };
        }
      };

      for (const sid of contactIdSet) {
        if (deletedSet.has(sid)) continue;
        const mix = [shortId, sid].sort().join("_");
        scanRoomLatest(`${ns}_chat_private_${mix}`, sid);
      }
      for (const g of groups) {
        scanRoomLatest(`${ns}_chat_group_${g.id}`, g.id);
      }
      scanClearRoom(`${ns}_chat_community`, "community");

      const mergedAliases = getMergedAliasesForUser(ns, shortId, userDoc);
      const hasMutedRecord = store.has(`${ns}_muted_chats|${shortId}`) || Boolean(userDoc && userDoc.mutedChats !== undefined);
      const mutedChats = getMutedChatsForUser(ns, shortId, userDoc);

      const cleanUser = userDoc
        ? {
            ...unwrapDoc(userDoc),
            userKey: effectiveKey,
            contacts: Array.from(contactIdSet),
            joinedGroups: Array.from(joinedGroupsSet),
            leftGroups: Array.from(leftGroupsSet),
            aliases: JSON.stringify(mergedAliases),
            mutedChats: JSON.stringify(mutedChats),
          }
        : null;
      return res.json({
        ok: true,
        user: cleanUser,
        contactIds: Array.from(contactIdSet),
        joinedGroups: Array.from(joinedGroupsSet),
        leftGroups: Array.from(leftGroupsSet),
        contacts,
        groups,
        pendingRequests,
        sentRequests,
        presence,
        devices,
        lastMsgs,
        aliases: mergedAliases,
        mutedChats,
        mutedChatsSynced: hasMutedRecord,
        chatClears,
        serverTs: Date.now(),
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Account bundle failed" });
    }
  });

  app.get("/api/db/list", (req, res) => {
    const parent = sanitizeId(req.query.parent);
    if (!parent) return res.status(400).json({ ok: false, error: "Invalid parent" });
    const maxItems = Number(req.query.limit) || (parent.includes("_chat_") ? 160 : 1000);
    const sinceTs = Number(req.query.since || 0);
    const items = listChildren(parent, maxItems, sinceTs);
    return res.json({ ok: true, parent, items, serverTs: Date.now() });
  });

  // Persistent Contact Nickname (Alias) API — survives server restarts & updates
  app.post("/api/users/alias", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = sanitizeId(req.body?.shortId);
      const targetId = sanitizeId(req.body?.targetId);
      const aliasRaw = typeof req.body?.alias === "string" ? req.body.alias.trim().slice(0, 64) : "";
      if (!shortId || !targetId) {
        return res.status(400).json({ ok: false, error: "shortId and targetId required" });
      }
      const userEntry = findUserDocByShortId(ns, shortId);
      const aliases = getMergedAliasesForUser(ns, shortId, userEntry?.doc);
      if (req.body?.bulk && typeof req.body.bulk === "object") {
        for (const [k, v] of Object.entries(req.body.bulk)) {
          const sk = String(k || "").trim();
          const sv = typeof v === "string" ? v.trim().slice(0, 64) : "";
          if (sk && sv && !aliases[sk]) aliases[sk] = sv;
        }
      }
      if (aliasRaw) aliases[targetId] = aliasRaw;
      else if (req.body?.delete === true || req.body?.alias === "") delete aliases[targetId];

      applyPut(io, [`${ns}_aliases`, shortId], aliases);
      if (userEntry) {
        applyPut(io, [`${ns}_users`, userEntry.key], { aliases: JSON.stringify(aliases) });
      }
      flushDatabaseNow();
      return res.json({ ok: true, aliases });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to save nickname" });
    }
  });

  // Persistent Muted Chats API — blocks message/snap notifications & unread marks across devices & server restarts
  app.post("/api/users/mute-chat", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = sanitizeId(req.body?.shortId);
      const targetId = sanitizeId(req.body?.targetId);
      if (!shortId) {
        return res.status(400).json({ ok: false, error: "shortId required" });
      }
      const userEntry = findUserDocByShortId(ns, shortId);
      const muteMap = getMutedChatsMapForUser(ns, shortId, userEntry?.doc);
      if (Array.isArray(req.body?.bulk)) {
        for (const id of req.body.bulk) {
          const sid = sanitizeId(id);
          if (sid && muteMap[sid] === undefined) muteMap[sid] = true;
        }
      }
      if (targetId && targetId !== "_bulk") {
        muteMap[targetId] = Boolean(req.body?.muted);
      }
      const mutedList = Object.keys(muteMap).filter((k) => muteMap[k] === true);
      applyPut(io, [`${ns}_muted_chats`, shortId], muteMap);
      if (userEntry) {
        applyPut(io, [`${ns}_users`, userEntry.key], { mutedChats: JSON.stringify(mutedList) });
      }
      flushDatabaseNow();
      return res.json({ ok: true, mutedChats: mutedList });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to update mute state" });
    }
  });

  // Live Change Username API — keeps userKey & shortId immutable so chats/contacts/groups stay intact
  app.post("/api/users/change-username", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = sanitizeId(req.body?.shortId);
      const rawNew = String(req.body?.newUsername || "").trim().toLowerCase().replace(/^@/, "");
      if (!shortId) return res.status(400).json({ ok: false, error: "Invalid user session." });
      if (!/^[a-z0-9._-]{3,24}$/.test(rawNew)) {
        return res.status(400).json({ ok: false, error: "Username must be 3-24 characters (a-z, 0-9, ., _, -)." });
      }
      const reserved = new Set(["admin", "administrator", "system", "komo", "official", "support", "null", "undefined"]);
      const entry = findUserDocByShortId(ns, shortId);
      if (!entry) return res.status(404).json({ ok: false, error: "Account not found." });
      const prevUsername = String(entry.doc.username || "").trim().toLowerCase();
      if (reserved.has(rawNew) && prevUsername !== rawNew && entry.doc.isOfficialSystemAccount !== true) {
        return res.status(400).json({ ok: false, error: "That username is reserved." });
      }
      if (rawNew === prevUsername) {
        return res.json({ ok: true, username: rawNew, prevUsername, shortId, userKey: entry.key, unchanged: true });
      }
      // Enforce uniqueness across active users in namespace
      const prefix = `${ns}_users|`;
      for (const [id, doc] of store.entries()) {
        if (!id.startsWith(prefix) || !doc || typeof doc !== "object" || doc._explicitDelete) continue;
        if (String(doc.shortId || "") === shortId) continue;
        const otherU = String(doc.username || "").trim().toLowerCase();
        if (otherU === rawNew) {
          return res.status(409).json({ ok: false, error: `@${rawNew} is already taken. Try another.` });
        }
      }

      applyPut(io, [`${ns}_users`, entry.key], {
        username: rawNew,
        prevUsername,
        usernameUpdatedAt: Date.now(),
      });
      applyPut(io, [`${ns}_registry`, shortId], entry.key);
      flushDatabaseNow();

      const payload = {
        shortId,
        userKey: entry.key,
        username: rawNew,
        prevUsername,
        dp: typeof entry.doc.dp === "string" && entry.doc.dp.length < 4096 ? entry.doc.dp : "",
        verifiedBlueTick: !!entry.doc.verifiedBlueTick,
        enterpriseName: entry.doc.enterpriseName || "",
        ts: Date.now(),
      };
      io.emit("user:updated", payload);
      return res.json({ ok: true, ...payload });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to change username." });
    }
  });

  // Mutual Contact Delete API — removes from BOTH users and allows clean re-adding later
  app.post("/api/contacts/delete", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = sanitizeId(req.body?.shortId);
      const targetId = sanitizeId(req.body?.targetId);
      if (!shortId || !targetId || shortId === targetId) {
        return res.status(400).json({ ok: false, error: "Invalid contact IDs." });
      }
      performMutualContactDelete(io, ns, shortId, targetId);
      flushDatabaseNow();
      return res.json({ ok: true, actorId: shortId, targetId, mutual: true });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to delete contact." });
    }
  });

  // Block / Unblock Contact API — persistent & live-synced across devices
  app.post("/api/contacts/block", (req, res) => {
    try {
      const ns = String(req.body?.ns || DEFAULT_NS).trim().replace(/[^a-zA-Z0-9_-]/g, "") || DEFAULT_NS;
      const shortId = sanitizeId(req.body?.shortId);
      const targetId = sanitizeId(req.body?.targetId);
      const blocked = Boolean(req.body?.blocked);
      if (!shortId || !targetId || shortId === targetId) {
        return res.status(400).json({ ok: false, error: "Invalid contact IDs." });
      }
      const entry = findUserDocByShortId(ns, shortId);
      if (!entry) return res.status(404).json({ ok: false, error: "User not found." });
      const currentBlk = new Set(parseJsonArr(entry.doc.blocked));
      if (blocked) currentBlk.add(targetId);
      else currentBlk.delete(targetId);
      const nextBlocked = Array.from(currentBlk);
      applyPut(io, [`${ns}_users`, entry.key], { blocked: JSON.stringify(nextBlocked) });
      flushDatabaseNow();
      io.emit("contact_blocked", { actorId: shortId, targetId, blocked, ts: Date.now() });
      return res.json({ ok: true, blocked: nextBlocked });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to update block status." });
    }
  });

  // Per-User Clear Chat API — only hides messages for the clearing user; deletes from server ONLY when BOTH clear
  app.post("/api/chat/clear", (req, res) => {
    try {
      const parent = sanitizeId(req.body?.parent);
      const shortId = sanitizeId(req.body?.shortId);
      const chatId = String(req.body?.chatId || "").trim().slice(0, 128);
      const isPrivate = Boolean(parent && parent.includes("_chat_private_"));
      const isGroup = Boolean(parent && parent.includes("_chat_group_"));
      const isCommunity = Boolean(parent && parent.endsWith("_chat_community"));
      if (!shortId || (!isPrivate && !isGroup && !isCommunity)) {
        return res.status(400).json({ ok: false, error: "Invalid chat room." });
      }

      const ns = isPrivate
        ? parent.slice(0, parent.indexOf("_chat_private_"))
        : isGroup
          ? parent.slice(0, parent.indexOf("_chat_group_"))
          : parent.slice(0, parent.indexOf("_chat_community"));

      let participants: string[] = [];
      if (isPrivate) {
        const pairPart = parent.slice(parent.indexOf("_chat_private_") + "_chat_private_".length);
        participants = pairPart.split("_").filter(Boolean);
        if (!participants.includes(shortId)) {
          return res.status(403).json({ ok: false, error: "Not authorized to clear this chat." });
        }
      } else if (isGroup) {
        const gid = parent.slice(parent.indexOf("_chat_group_") + "_chat_group_".length);
        const gdoc = store.get(`${ns}_groups|${gid}`);
        const gData = gdoc ? unwrapDoc(gdoc) : null;
        if (gData) participants = parseJsonArr(gData.members);
      }

      const now = Date.now();
      const clearRecord = getChatClearRecord(ns, parent);
      clearRecord[shortId] = Math.max(Number(clearRecord[shortId] || 0), now);
      applyPut(io, [`${ns}_chat_clears`, parent], clearRecord);

      let bothClearedCutoff = 0;
      if (isPrivate && participants.length >= 2) {
        const times = participants.map((p) => Number(clearRecord[p] || 0));
        if (times.every((t) => t > 0)) bothClearedCutoff = Math.min(...times);
      } else if (isGroup && participants.length > 0) {
        const times = participants.map((p) => Number(clearRecord[p] || 0));
        if (times.every((t) => t > 0)) bothClearedCutoff = Math.min(...times);
      }

      let deletedCount = 0;
      if (bothClearedCutoff > 0) {
        const prefix = `${parent}|`;
        const idsToCheck = new Set<string>(parentIndex.get(parent) || []);
        for (const id of store.keys()) {
          if (id.startsWith(prefix)) idsToCheck.add(id);
        }
        for (const id of idsToCheck) {
          const doc = store.get(id);
          if (!doc) continue;
          const mts = Number(doc.ts || doc.timestamp || doc._updatedAt || 0);
          if (mts <= bothClearedCutoff) {
            unindexDoc(id, doc);
            store.delete(id);
            if (!isVolatileKey(id)) {
              appendWalEntry({ op: "del", id, ts: now });
            }
            deletedCount++;
          }
        }
      }

      flushDatabaseNow();
      lastFlushedAt = Date.now();

      // Only notify the clearing user's own devices — never wipe the other participant's screen!
      io.to(`user:${shortId}`).emit("chat:cleared", {
        parent,
        chatId,
        by: shortId,
        clearedAt: clearRecord[shortId],
        bothCleared: bothClearedCutoff > 0,
        deletedCount,
        serverTs: now,
      });

      return res.json({
        ok: true,
        parent,
        clearedAt: clearRecord[shortId],
        bothCleared: bothClearedCutoff > 0,
        deletedCount,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to clear chat" });
    }
  });

  // Vonage Verify SMS routes
  app.post("/api/vonage/send", async (req, res) => {
    try {
      const { phone } = req.body;
      if (!phone) return res.status(400).json({ success: false, error: "Phone number is required" });
      const cleanPhone = phone.replace(/[^0-9]/g, "");
      if (cleanPhone.length < 8) return res.status(400).json({ success: false, error: "Invalid phone number length" });

      const apiKey = process.env.VONAGE_API_KEY || "41b98844";
      const apiSecret = process.env.VONAGE_API_SECRET;
      if (!apiSecret) {
        return res.json({
          success: true,
          requestId: "demo_req_" + Math.random().toString(36).substring(2, 10),
          phone: cleanPhone,
          isSimulator: true,
          message: "Simulator Mode Activated. Use verification code '123456'.",
        });
      }

      const response = await fetch("https://api.nexmo.com/verify/json", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, api_secret: apiSecret, number: cleanPhone, brand: "Komo" }),
      });
      const responseData = (await response.json()) as any;
      if (responseData.status === "0") {
        return res.json({ success: true, requestId: responseData.request_id, phone: cleanPhone, isSimulator: false });
      }
      return res.status(400).json({ success: false, error: responseData.error_text || `Vonage Error Code: ${responseData.status}` });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Failed to send SMS" });
    }
  });

  app.post("/api/vonage/check", async (req, res) => {
    try {
      const { requestId, code } = req.body;
      if (!requestId || !code) return res.status(400).json({ success: false, error: "Request ID and Verification Code are required" });
      if (requestId.startsWith("demo_req_")) {
        if (code === "123456" || code === "1234") return res.json({ success: true, message: "Demo SMS verification success!" });
        return res.status(400).json({ success: false, error: "Invalid demo code! Please use '123456'." });
      }

      const apiKey = process.env.VONAGE_API_KEY || "41b98844";
      const apiSecret = process.env.VONAGE_API_SECRET;
      if (!apiSecret) return res.status(500).json({ success: false, error: "VONAGE_API_SECRET is missing." });

      const response = await fetch("https://api.nexmo.com/verify/check/json", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, api_secret: apiSecret, request_id: requestId, code }),
      });
      const responseData = (await response.json()) as any;
      if (responseData.status === "0") return res.json({ success: true });
      return res.status(400).json({ success: false, error: responseData.error_text || `Vonage Verification Error: Code ${responseData.status}` });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Failed to verify SMS" });
    }
  });

  // Fast Multi-Mirror Music Search API (SWR Cache + Parallel Mirror Race + iTunes Safety Fallback)
  const JIOSAAVN_API_BASE = (process.env.JIOSAAVN_API_BASE || "https://renox.onrender.com").replace(/\/+$/, "");
  const SAAVN_MIRRORS = [...new Set([
    "https://saavn.dev",
    "https://jiosaavn-api-privatecvc2.vercel.app",
    JIOSAAVN_API_BASE,
  ].filter(Boolean))];
  const MUSIC_FRESH_MS = 30 * 60 * 1000;
  const MUSIC_STALE_MS = 12 * 60 * 60 * 1000;
  const musicSearchCache = new Map<string, { ts: number; source: string; tracks: any[] }>();
  const musicSearchInFlight = new Map<string, Promise<{ source: string; tracks: any[] }>>();
  const musicSongCache = new Map<string, { ts: number; track: any }>();

  const decodeHtmlEntities = (input: string): string => {
    return String(input || "")
      .replace(/&quot;/g, '"')
      .replace(/&#039;|&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
      .trim();
  };

  const pickSaavnImage = (images: any): string => {
    if (!Array.isArray(images) || !images.length) return "";
    const pref = ["500x500", "150x150", "50x50"];
    for (const q of pref) {
      const hit = images.find((im: any) => im && String(im.quality) === q && (im.url || im.link));
      if (hit) return String(hit.url || hit.link).replace(/^http:\/\//i, "https://");
    }
    const last = images[images.length - 1];
    const u = last?.url || last?.link || "";
    return u ? String(u).replace(/^http:\/\//i, "https://") : "";
  };

  const pickSaavnStream = (downloadUrls: any): { url: string; quality: string; fallbackUrl: string } => {
    if (!Array.isArray(downloadUrls) || !downloadUrls.length) return { url: "", quality: "", fallbackUrl: "" };
    const pref = ["160kbps", "96kbps", "320kbps", "48kbps", "12kbps"];
    let primary: any = null;
    let fallback: any = null;
    for (const q of pref) {
      const hit = downloadUrls.find((d: any) => d && String(d.quality) === q && (d.url || d.link));
      if (hit) {
        if (!primary) primary = hit;
        else if (!fallback) fallback = hit;
      }
    }
    if (!primary) primary = downloadUrls[downloadUrls.length - 1];
    return {
      url: String(primary?.url || primary?.link || "").replace(/^http:\/\//i, "https://"),
      quality: String(primary?.quality || ""),
      fallbackUrl: String(fallback?.url || fallback?.link || "").replace(/^http:\/\//i, "https://"),
    };
  };

  const normalizeSaavnSong = (r: any) => {
    const stream = pickSaavnStream(r?.downloadUrl);
    if (!r || !r.id || !stream.url) return null;
    const primaryArtists = Array.isArray(r?.artists?.primary)
      ? r.artists.primary.map((a: any) => decodeHtmlEntities(a?.name || "")).filter(Boolean)
      : [];
    const featuredArtists = Array.isArray(r?.artists?.featured)
      ? r.artists.featured.map((a: any) => decodeHtmlEntities(a?.name || "")).filter(Boolean)
      : [];
    const legacyArtists = typeof r?.primaryArtists === "string"
      ? r.primaryArtists.split(",").map((s: string) => decodeHtmlEntities(s)).filter(Boolean)
      : [];
    const artistNames = primaryArtists.length
      ? primaryArtists.slice(0, 3).join(", ")
      : legacyArtists.length
        ? legacyArtists.slice(0, 3).join(", ")
        : featuredArtists.slice(0, 2).join(", ") || "Unknown Artist";
    const downloadUrlsMap: Record<string, string> = {};
    if (Array.isArray(r?.downloadUrl)) {
      for (const d of r.downloadUrl) {
        const dUrl = d?.url || d?.link;
        if (d && d.quality && dUrl) {
          const q = String(d.quality);
          if (q === "320kbps" || q === "160kbps" || q === "96kbps" || q === "48kbps") {
            downloadUrlsMap[q] = String(dUrl).replace(/^http:\/\//i, "https://");
          }
        }
      }
    }
    const durSec = Number(r.duration || 0);
    return {
      id: String(r.id),
      title: decodeHtmlEntities(r.name || r.title || "Untitled"),
      artist: artistNames,
      album: decodeHtmlEntities(r?.album?.name || r?.album || ""),
      artwork: pickSaavnImage(r.image),
      previewUrl: stream.url,
      fallbackUrl: stream.fallbackUrl,
      downloadUrls: downloadUrlsMap,
      quality: stream.quality,
      durationSec: durSec > 0 ? durSec : 180,
      durationMs: (durSec > 0 ? durSec : 180) * 1000,
      year: r.year ? String(r.year) : "",
      language: r.language ? String(r.language) : "",
      playCount: Number(r.playCount || 0),
      source: "jiosaavn",
    };
  };

  const fetchJsonWithTimeout = async (url: string, ms: number): Promise<any> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ms);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json", "User-Agent": "KomoMessenger/1.0" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timeout);
    }
  };

  const fetchSaavnMirrorSearch = async (base: string, q: string, page: number, limit: number): Promise<any[]> => {
    const isLegacy = base.includes("privatecvc2");
    const apiUrl = isLegacy
      ? `${base}/search/songs?query=${encodeURIComponent(q)}&page=${page + 1}&limit=${limit}`
      : `${base}/api/search/songs?query=${encodeURIComponent(q)}&page=${page}&limit=${limit}`;
    const json = await fetchJsonWithTimeout(apiUrl, 4800);
    const rawResults = Array.isArray(json?.data?.results) ? json.data.results : [];
    const tracks = rawResults.map(normalizeSaavnSong).filter(Boolean);
    if (!tracks.length) throw new Error("Empty mirror results");
    return tracks;
  };

  const fetchItunesFallbackSearch = async (q: string, limit: number): Promise<any[]> => {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=${Math.min(limit, 25)}`;
    const json = await fetchJsonWithTimeout(url, 3800);
    const raw = Array.isArray(json?.results) ? json.results : [];
    const tracks = raw
      .filter((r: any) => r && r.trackId && r.previewUrl)
      .map((r: any) => {
        const art = String(r.artworkUrl100 || "").replace("100x100bb", "500x500bb").replace(/^http:\/\//i, "https://");
        const durSec = Math.round(Number(r.trackTimeMillis || 30000) / 1000) || 30;
        return {
          id: `it_${r.trackId}`,
          title: String(r.trackName || "Untitled"),
          artist: String(r.artistName || "Unknown Artist"),
          album: String(r.collectionName || ""),
          artwork: art,
          previewUrl: String(r.previewUrl).replace(/^http:\/\//i, "https://"),
          fallbackUrl: String(r.previewUrl).replace(/^http:\/\//i, "https://"),
          downloadUrls: {},
          quality: "256kbps",
          durationSec: durSec,
          durationMs: durSec * 1000,
          year: r.releaseDate ? String(r.releaseDate).slice(0, 4) : "",
          language: "",
          playCount: 0,
          source: "itunes",
        };
      });
    if (!tracks.length) throw new Error("Empty iTunes results");
    return tracks;
  };

  const resolveMusicSearchFast = async (q: string, page: number, limit: number): Promise<{ source: string; tracks: any[] }> => {
    const cacheKey = `${q.toLowerCase()}|${page}|${limit}`;
    const existing = musicSearchInFlight.get(cacheKey);
    if (existing) return existing;

    const job = (async () => {
      try {
        // Race all fast JioSaavn mirrors simultaneously — fastest healthy mirror wins immediately!
        const tracks = await Promise.any(SAAVN_MIRRORS.map((m) => fetchSaavnMirrorSearch(m, q, page, limit)));
        if (musicSearchCache.size > 240) {
          const oldest = musicSearchCache.keys().next().value;
          if (oldest) musicSearchCache.delete(oldest);
        }
        musicSearchCache.set(cacheKey, { ts: Date.now(), source: "jiosaavn", tracks });
        return { source: "jiosaavn", tracks };
      } catch {
        // All JioSaavn mirrors failed/timed out — instant iTunes fallback keeps player snappy
        const tracks = await fetchItunesFallbackSearch(q, limit);
        musicSearchCache.set(cacheKey, { ts: Date.now(), source: "itunes", tracks });
        return { source: "itunes", tracks };
      } finally {
        musicSearchInFlight.delete(cacheKey);
      }
    })();

    musicSearchInFlight.set(cacheKey, job);
    return job;
  };

  // Pre-warm popular queries + gentle keep-alive ping so Render cold starts don't hit users
  setTimeout(() => {
    const warmQueries = ["trending hindi", "lofi hindi", "punjabi hits", "english pop", "arijit singh"];
    warmQueries.forEach((wq, idx) => {
      setTimeout(() => { resolveMusicSearchFast(wq, 0, 20).catch(() => {}); }, idx * 900);
    });
  }, 2500);
  setInterval(() => {
    if (JIOSAAVN_API_BASE.includes("onrender.com")) {
      fetch(`${JIOSAAVN_API_BASE}/api/search/songs?query=hindi&limit=1`, { headers: { "User-Agent": "KomoKeepAlive/1.0" } }).catch(() => {});
    }
  }, 10 * 60 * 1000).unref?.();

  app.get("/api/music/search", async (req, res) => {
    try {
      const q = String(req.query.q || "trending hindi").trim().slice(0, 80) || "trending hindi";
      const page = Math.max(0, Math.min(10, Number(req.query.page || 0) || 0));
      const limit = Math.max(1, Math.min(25, Number(req.query.limit || 18) || 18));
      const cacheKey = `${q.toLowerCase()}|${page}|${limit}`;
      const cached = musicSearchCache.get(cacheKey);
      if (cached) {
        const age = Date.now() - cached.ts;
        if (age < MUSIC_FRESH_MS) {
          return res.json({ ok: true, source: cached.source, tracks: cached.tracks, cached: true });
        }
        if (age < MUSIC_STALE_MS) {
          // Stale-while-revalidate: instant response (0ms), refresh quietly in background
          resolveMusicSearchFast(q, page, limit).catch(() => {});
          return res.json({ ok: true, source: cached.source, tracks: cached.tracks, cached: true });
        }
      }
      const result = await resolveMusicSearchFast(q, page, limit);
      return res.json({ ok: true, source: result.source, tracks: result.tracks });
    } catch (err: any) {
      return res.status(502).json({ ok: false, error: err?.message || "Music search unavailable right now", tracks: [] });
    }
  });

  app.get("/api/music/song/:id", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!id) return res.status(400).json({ ok: false, error: "Song ID required" });
      const cached = musicSongCache.get(id);
      if (cached && Date.now() - cached.ts < 60 * 60 * 1000 && cached.track?.downloadUrls) {
        return res.json({ ok: true, source: "jiosaavn", track: cached.track });
      }
      const track = await Promise.any(SAAVN_MIRRORS.map(async (base) => {
        const isLegacy = base.includes("privatecvc2");
        const apiUrl = isLegacy
          ? `${base}/songs?id=${encodeURIComponent(id)}`
          : `${base}/api/songs/${encodeURIComponent(id)}`;
        const json = await fetchJsonWithTimeout(apiUrl, 4800);
        const first = Array.isArray(json?.data) ? json.data[0] : json?.data;
        const normalized = normalizeSaavnSong(first);
        if (!normalized) throw new Error("Song not found on mirror");
        return normalized;
      }));
      if (musicSongCache.size > 300) musicSongCache.clear();
      musicSongCache.set(id, { ts: Date.now(), track });
      return res.json({ ok: true, source: "jiosaavn", track });
    } catch (err: any) {
      return res.status(404).json({ ok: false, error: err?.message || "Song lookup failed" });
    }
  });

  app.get("/api/music/download", async (req, res) => {
    try {
      const id = String(req.query.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const reqQuality = String(req.query.quality || "320kbps").trim();
      if (!id) return res.status(400).json({ ok: false, error: "Song ID required" });

      let track: any = null;
      const cached = musicSongCache.get(id);
      if (cached && Date.now() - cached.ts < 30 * 60 * 1000 && cached.track?.downloadUrls) {
        track = cached.track;
      } else {
        const apiUrl = `${JIOSAAVN_API_BASE}/api/songs/${encodeURIComponent(id)}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
          const upstream = await fetch(apiUrl, {
            signal: controller.signal,
            headers: { Accept: "application/json", "User-Agent": "KomoMessenger/1.0" },
          });
          if (!upstream.ok) return res.status(502).json({ ok: false, error: "Song lookup failed" });
          const json = (await upstream.json()) as any;
          const first = Array.isArray(json?.data) ? json.data[0] : json?.data;
          track = normalizeSaavnSong(first);
        } finally {
          clearTimeout(timeout);
        }
        if (track) {
          if (musicSongCache.size > 200) musicSongCache.clear();
          musicSongCache.set(id, { ts: Date.now(), track });
        }
      }

      if (!track) return res.status(404).json({ ok: false, error: "Song not found" });

      const map = track.downloadUrls || {};
      const order = [reqQuality, "320kbps", "160kbps", "96kbps", "48kbps"];
      let targetUrl = "";
      for (const q of order) {
        if (map[q]) {
          targetUrl = String(map[q]);
          break;
        }
      }
      if (!targetUrl) targetUrl = String(track.previewUrl || track.fallbackUrl || "");
      if (!targetUrl) return res.status(404).json({ ok: false, error: "Audio stream unavailable" });

      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        return res.status(400).json({ ok: false, error: "Invalid audio URL" });
      }
      if (parsed.protocol !== "https:" || !parsed.hostname.toLowerCase().endsWith("saavncdn.com")) {
        return res.status(403).json({ ok: false, error: "Blocked download host" });
      }

      const audioCtrl = new AbortController();
      const audioTimeout = setTimeout(() => audioCtrl.abort(), 30000);
      let audioRes: globalThis.Response;
      try {
        audioRes = await fetch(parsed.toString(), {
          signal: audioCtrl.signal,
          headers: { "User-Agent": "KomoMessenger/1.0" },
        });
      } catch (e: any) {
        clearTimeout(audioTimeout);
        return res.status(502).json({ ok: false, error: e?.message || "Failed to fetch audio" });
      }
      clearTimeout(audioTimeout);

      if (!audioRes.ok || !audioRes.body) {
        return res.status(502).json({ ok: false, error: `Audio CDN returned ${audioRes.status}` });
      }

      const cleanPart = (s: string) =>
        String(s || "")
          .replace(/[<>:"/\\|?*\x00-\x1F]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60);
      const baseName = [cleanPart(track.artist), cleanPart(track.title)].filter(Boolean).join(" - ") || "komo-track";
      const asciiName = baseName.replace(/[^\x20-\x7E]/g, "").trim() || "komo-track";
      const encodedName = encodeURIComponent(`${baseName}.m4a`);

      res.setHeader("Content-Type", "audio/mp4");
      res.setHeader("Content-Disposition", `attachment; filename="${asciiName}.m4a"; filename*=UTF-8''${encodedName}`);
      const contentLen = audioRes.headers.get("content-length");
      if (contentLen) res.setHeader("Content-Length", contentLen);
      res.setHeader("Cache-Control", "private, max-age=3600");

      const reader = audioRes.body.getReader();
      req.on("close", () => {
        try { reader.cancel(); } catch {}
      });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (!res.write(Buffer.from(value))) {
              await new Promise<void>((resolve) => res.once("drain", resolve));
            }
          }
        }
        res.end();
      } catch {
        try { res.end(); } catch {}
      }
    } catch (err: any) {
      if (!res.headersSent) {
        return res.status(500).json({ ok: false, error: err?.message || "Download failed" });
      }
      try { res.end(); } catch {}
    }
  });

  const lyricsCache = new Map<string, { ts: number; data: any }>();
  const parseLrc = (lrc: string): Array<{ timeMs: number; text: string }> => {
    if (!lrc || typeof lrc !== "string") return [];
    const lines: Array<{ timeMs: number; text: string }> = [];
    const rx = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
    for (const rawLine of lrc.split(/\r?\n/)) {
      const matches = [...rawLine.matchAll(rx)];
      if (!matches.length) continue;
      const text = rawLine.replace(rx, "").trim();
      if (!text) continue;
      for (const m of matches) {
        const min = Number(m[1] || 0);
        const sec = Number(m[2] || 0);
        const fracRaw = m[3] || "0";
        const ms = Number(fracRaw.padEnd(3, "0").slice(0, 3));
        lines.push({ timeMs: (min * 60 + sec) * 1000 + ms, text });
      }
    }
    return lines.sort((a, b) => a.timeMs - b.timeMs);
  };

  app.get("/api/music/lyrics", async (req, res) => {
    try {
      const title = String(req.query.title || "").trim().slice(0, 120);
      const artist = String(req.query.artist || "").trim().slice(0, 120);
      const album = String(req.query.album || "").trim().slice(0, 120);
      const duration = Math.round(Number(req.query.duration || 0) || 0);
      if (!title) return res.status(400).json({ ok: false, error: "Title required" });

      const cleanTitle = title.replace(/\s*\((?:From|feat\.?|ft\.?)[^)]*\)\s*/gi, " ").replace(/\s+/g, " ").trim();
      const firstArtist = artist.split(",")[0]?.trim() || "";
      const cacheKey = `${cleanTitle.toLowerCase()}|${firstArtist.toLowerCase()}`;
      const cached = lyricsCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < 12 * 60 * 60 * 1000) {
        return res.json(cached.data);
      }

      const fetchJson = async (url: string) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 7500);
        try {
          const r = await fetch(url, {
            signal: ctrl.signal,
            headers: { Accept: "application/json", "User-Agent": "MusicPlayerModule/1.0" },
          });
          if (!r.ok) return null;
          return (await r.json()) as any;
        } catch {
          return null;
        } finally {
          clearTimeout(t);
        }
      };

      const params = new URLSearchParams({ track_name: cleanTitle });
      if (firstArtist) params.set("artist_name", firstArtist);
      if (album) params.set("album_name", album);
      if (duration > 10) params.set("duration", String(duration));

      let hit = await fetchJson(`https://lrclib.net/api/get?${params.toString()}`);
      if (!hit || (!hit.syncedLyrics && !hit.plainLyrics)) {
        const searchList = await fetchJson(
          `https://lrclib.net/api/search?q=${encodeURIComponent(`${cleanTitle} ${firstArtist}`.trim())}`
        );
        if (Array.isArray(searchList) && searchList.length) {
          hit = searchList.find((x: any) => x && x.syncedLyrics) || searchList.find((x: any) => x && x.plainLyrics) || null;
        }
      }

      const synced = hit && hit.syncedLyrics ? parseLrc(String(hit.syncedLyrics)) : [];
      const plain = hit && hit.plainLyrics
        ? String(hit.plainLyrics).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        : [];
      const payload = {
        ok: true,
        hasSynced: synced.length > 0,
        synced,
        plain,
      };
      if (lyricsCache.size > 300) lyricsCache.clear();
      lyricsCache.set(cacheKey, { ts: Date.now(), data: payload });
      return res.json(payload);
    } catch (err: any) {
      return res.json({ ok: true, hasSynced: false, synced: [], plain: [], error: err?.message });
    }
  });

  app.get("/api/music/artwork", async (req, res) => {
    try {
      const rawUrl = String(req.query.url || "").trim();
      if (!rawUrl) return res.status(400).end();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return res.status(400).end();
      }
      const host = parsed.hostname.toLowerCase();
      const allowedArtworkHosts = [
        "saavncdn.com",
        "jiosaavn.com",
        "mzstatic.com",
        "googleusercontent.com",
        "ytimg.com",
        "scdn.co",
        "dzcdn.net",
      ];
      if (parsed.protocol !== "https:" || !allowedArtworkHosts.some((d) => host === d || host.endsWith("." + d))) {
        return res.status(403).end();
      }
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      let imgRes: globalThis.Response;
      try {
        imgRes = await fetch(parsed.toString(), {
          signal: ctrl.signal,
          headers: { "User-Agent": "MusicPlayerModule/1.0", Accept: "image/*" },
        });
      } finally {
        clearTimeout(t);
      }
      if (!imgRes.ok) return res.status(502).end();
      const ctype = (imgRes.headers.get("content-type") || "image/jpeg").toLowerCase();
      if (!ctype.startsWith("image/")) return res.status(502).end();
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader("Content-Type", ctype);
      res.setHeader("Cache-Control", "public, max-age=604800, immutable");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.send(buf);
    } catch {
      return res.status(502).end();
    }
  });

  // Explicitly serve Digital Asset Links JSON before Vite/static/SPA fallback
  // (keeps express.static's default dotfile protection intact for other hidden files)
  app.get("/.well-known/assetlinks.json", (_req, res) => {
    const scriptDir = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : "";
    const baseDirs = [
      process.cwd(),
      typeof __dirname !== "undefined" ? __dirname : "",
      scriptDir,
    ].filter(Boolean);

    const candidates: string[] = [];
    for (const dir of baseDirs) {
      candidates.push(path.resolve(dir, "dist", ".well-known", "assetlinks.json"));
      candidates.push(path.resolve(dir, ".well-known", "assetlinks.json"));
      candidates.push(path.resolve(dir, "public", ".well-known", "assetlinks.json"));
      candidates.push(path.resolve(dir, "..", "public", ".well-known", "assetlinks.json"));
    }

    const targetPath = candidates.find((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });

    if (!targetPath) {
      return res.status(404).type("application/json").send("[]");
    }

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.sendFile(targetPath, { dotfiles: "allow" });
  });

  if (process.env.NODE_ENV !== "production") {
    app.use((req, res, next) => {
      if (
        req.method === "GET" &&
        (req.path === "/" ||
          req.path.endsWith(".html") ||
          req.path === "/sw.js" ||
          req.path === "/OneSignalSDKWorker.js" ||
          req.path === "/manifest.json")
      ) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
      }
      next();
    });

    const viteReady = createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: process.env.DISABLE_HMR === "true" ? null : undefined,
      },
      appType: "spa",
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await viteReady;
        return vite.middlewares(req, res, next);
      } catch (err) {
        return next(err);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(
      express.static(distPath, {
        etag: true,
        lastModified: true,
        setHeaders: (res, filePath) => {
          const norm = filePath.replace(/\\/g, "/");
          if (
            norm.endsWith(".html") ||
            norm.endsWith("/sw.js") ||
            norm.endsWith("/OneSignalSDKWorker.js") ||
            norm.endsWith("/manifest.json")
          ) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
          } else if (
            norm.includes("/assets/") ||
            norm.includes("/sounds/") ||
            /\.(?:woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico|mp3|ogg|m4a)$/i.test(norm)
          ) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            res.setHeader("Cache-Control", "public, max-age=3600");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.on("error", (err: any) => {
    console.error("[Server] HTTP server error:", err?.message || err);
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT} (KomoDB realtime ready)`);
  });
}

startServer().catch((err) => {
  console.error("[Server] Fatal startup error:", err);
  process.exit(1);
});
