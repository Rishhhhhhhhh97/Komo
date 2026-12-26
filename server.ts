import express from "express";
import http from "http";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import { Server as SocketIOServer } from "socket.io";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";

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

const MIRROR_DIR = "/home/appuser/.komo_persist";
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

async function startServer() {
  loadDatabase();
  lastFlushedAt = Date.now();

  const app = express();
  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST", "PUT", "DELETE"] },
    maxHttpBufferSize: 25 * 1024 * 1024,
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  const PORT = Number(process.env.PORT) || 3000;
  // Lightweight gzip compression for JSON/API responses to cut multi-user bandwidth
  app.use((req, res, next) => {
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    if (!acceptEnc.includes("gzip") || (!req.path.startsWith("/api/") && req.path !== "/")) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      try {
        const raw = JSON.stringify(body);
        if (raw.length < 1024) {
          return origJson(body);
        }
        zlib.gzip(Buffer.from(raw, "utf8"), (err, compressed) => {
          if (err || !compressed) return origJson(body);
          if (res.headersSent) return;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Vary", "Accept-Encoding");
          res.send(compressed);
        });
        return res;
      } catch {
        return origJson(body);
      }
    }) as any;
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
    onHold: boolean;
    speaking: boolean;
    joinedAt: number;
  };
  const meetRooms = new Map<string, Map<string, MeetParticipant>>();
  const socketToMeetRoom = new Map<string, string>();
  const socketToRtcCall = new Map<string, string>();

  function normalizeRoomId(raw: any): string {
    return String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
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

    // ===== Direct 1-on-1 Low-Latency WebRTC Signaling Relay =====
    socket.on("webrtc:join", (payload: { callId?: string; role?: string }) => {
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!callId) return;
      const prev = socketToRtcCall.get(socket.id);
      if (prev && prev !== callId) {
        socket.leave(`rtc:${prev}`);
      }
      socket.join(`rtc:${callId}`);
      socketToRtcCall.set(socket.id, callId);
      socket.to(`rtc:${callId}`).emit("webrtc:peer-ready", {
        callId,
        fromSocketId: socket.id,
        role: payload?.role || "",
      });
    });

    socket.on("webrtc:signal", (payload: { callId?: string; signal?: any }) => {
      const callId = String(payload?.callId || "").trim().slice(0, 128);
      if (!callId || !payload?.signal) return;
      socket.to(`rtc:${callId}`).emit("webrtc:signal", {
        callId,
        fromSocketId: socket.id,
        signal: payload.signal,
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
      const isHost = Boolean(payload?.isHost) || (Boolean(hostId) && incomingPeerId === hostId);

      const participant: MeetParticipant = {
        socketId: socket.id,
        peerId: incomingPeerId,
        name: rawName || "Guest",
        dp: typeof payload?.dp === "string" && payload.dp.length < 180000 ? payload.dp : "",
        verifiedBlueTick: Boolean(payload?.verifiedBlueTick),
        enterpriseName: String(payload?.enterpriseName || "").trim().slice(0, 60),
        isHost,
        muted: Boolean(payload?.muted),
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
      if (typeof payload?.onHold === "boolean") p.onHold = payload.onHold;
      if (typeof payload?.speaking === "boolean") p.speaking = payload.speaking && !p.muted && !p.onHold;
      io.to(`meet:${roomId}`).emit("meet:peer-updated", {
        roomId,
        socketId: socket.id,
        muted: p.muted,
        onHold: p.onHold,
        speaking: p.speaking,
      });
    });

    socket.on("meet:leave", () => {
      const roomId = socketToMeetRoom.get(socket.id);
      if (roomId) {
        socket.leave(`meet:${roomId}`);
        leaveMeetRoom(socket.id);
      }
    });

    socket.on("disconnect", () => {
      leaveMeetRoom(socket.id);
      const rtcCallId = socketToRtcCall.get(socket.id);
      if (rtcCallId) {
        socketToRtcCall.delete(socket.id);
        socket.to(`rtc:${rtcCallId}`).emit("webrtc:peer-left", { callId: rtcCallId, fromSocketId: socket.id });
      }
    });
  });

  // ===== Permanent Document & File Vault API =====
  app.post("/api/files", (req, res) => {
    try {
      const name = String(req.body?.name || "document").trim().slice(0, 160) || "document";
      const mime = String(req.body?.mime || "application/octet-stream").trim().slice(0, 120);
      const senderId = String(req.body?.senderId || "").trim().slice(0, 64);
      const chatId = String(req.body?.chatId || "").trim().slice(0, 96);
      const rawB64 = String(req.body?.dataBase64 || "");
      if (!rawB64) {
        return res.status(400).json({ ok: false, error: "File data required" });
      }
      const cleanB64 = rawB64.includes(",") ? rawB64.split(",").pop() || "" : rawB64;
      const buf = Buffer.from(cleanB64, "base64");
      if (!buf.length || buf.length > 6 * 1024 * 1024) {
        return res.status(400).json({ ok: false, error: "File must be between 1B and 6MB" });
      }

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
      applyPut(io, ["komo_files", fileId], meta);

      return res.json({
        ok: true,
        fileId,
        url: `/api/files/${encodeURIComponent(fileId)}`,
        name,
        mime,
        size: buf.length,
      });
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
    const mime = String(meta?.mime || "application/octet-stream");
    const inline = req.query.inline === "1";

    res.setHeader("Content-Type", mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${fileName}"`);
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
        if (key === rawUsername || docU === rawUsername) {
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

  // ===== Authoritative Admin Users & Permanent Admin Link API =====
  app.get("/api/admin/users", (req, res) => {
    try {
      const nsFilter = String(req.query.ns || "").trim();
      const allUsers: any[] = [];
      for (const [id, doc] of store.entries()) {
        const uIdx = id.indexOf("_users|");
        if (uIdx <= 0 || !doc || typeof doc !== "object") continue;
        const ns = id.slice(0, uIdx);
        const userKey = id.slice(uIdx + "_users|".length);
        const sid = String(doc.shortId || userKey);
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

        allUsers.push({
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
          lastSeenTs,
        });
      }
      const filtered = nsFilter ? allUsers.filter((u) => u.ns === nsFilter) : allUsers;
      const users = (filtered.length > 0 || !nsFilter) ? filtered : allUsers;
      users.sort((a, b) => Number(b.createdAt || b._updatedAt || 0) - Number(a.createdAt || a._updatedAt || 0));
      return res.json({ ok: true, users, count: users.length });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Admin user list failed" });
    }
  });

  app.get("/api/admin/graph", (req, res) => {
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
      const shortIdToKey = new Map<string, string>();

      for (const [id, rawDoc] of store.entries()) {
        const uIdx = id.indexOf("_users|");
        if (uIdx <= 0 || !rawDoc || typeof rawDoc !== "object") continue;
        const docNs = id.slice(0, uIdx);
        if (docNs !== ns) continue;
        const userKey = id.slice(uIdx + "_users|".length);
        const doc = unwrapDoc(rawDoc);
        if (!doc || doc._explicitDelete) continue;
        const sid = String(doc.shortId || userKey);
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
          groups: [] as string[],
        });
        shortIdToKey.set(sid, userKey);
      }

      // Also scan inbox to recover mutual accepted/auto_add connections
      for (const sid of userMap.keys()) {
        const inboxChildren = parentIndex.get(`${ns}_inbox_${sid}`);
        if (inboxChildren) {
          const uEntry = userMap.get(sid);
          for (const childId of inboxChildren) {
            const idoc = store.get(childId);
            if (!idoc || typeof idoc !== "object") continue;
            const peerSid = getKeyFromId(childId, idoc);
            const data = unwrapDoc(idoc);
            if (!data || data._explicitDelete) continue;
            if (data.status === "accepted" || data.status === "auto_add") {
              if (userMap.has(peerSid)) {
                uEntry.contacts.add(peerSid);
              }
            }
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

  app.get("/api/admin/link", (req, res) => {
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

  app.post("/api/admin/link", (req, res) => {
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

  app.delete("/api/admin/link", (req, res) => {
    const shortId = String(req.query.shortId || req.body?.shortId || "").trim().slice(0, 64);
    if (!shortId) return res.status(400).json({ ok: false, error: "shortId required" });
    applyPut(io, ["komo_admin_links", shortId], { _explicitDelete: true });
    return res.json({ ok: true, linked: false });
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
    let usersCount = 0;
    let groupsCount = 0;
    let filesCount = 0;
    let adminLinksCount = 0;
    for (const id of store.keys()) {
      if (id.includes("_users|")) usersCount++;
      else if (id.includes("_groups|")) groupsCount++;
      else if (id.startsWith("komo_files|")) filesCount++;
      else if (id.startsWith("komo_admin_links|")) adminLinksCount++;
    }
    let diskBytes = 0;
    try {
      if (fs.existsSync(DB_FILE)) diskBytes = fs.statSync(DB_FILE).size;
    } catch {}
    res.json({
      ok: true,
      engine: "komo-local+wal+mirror",
      count: store.size,
      usersCount,
      groupsCount,
      filesCount,
      adminLinksCount,
      mirrorActive: fs.existsSync(MIRROR_DB_FILE),
      walActive: fs.existsSync(WAL_FILE),
      lastWalCompactedCount,
      diskBytes,
      lastFlushedAt,
    });
  });

  app.post("/api/admin/refresh-vault", (_req, res) => {
    try {
      repairIncompleteUsers();
      flushDatabaseNow();
      lastFlushedAt = Date.now();
      let totalUsers = 0;
      let totalGroups = 0;
      for (const id of store.keys()) {
        if (id.includes("_users|")) totalUsers++;
        else if (id.includes("_groups|")) totalGroups++;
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
      for (const [uid, udoc] of store.entries()) {
        if (uid.includes("_users|") && udoc && udoc.shortId === doc.shortId) {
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

      const distLabel = dKm < 1 ? `${Math.max(50, Math.round((dKm * 1000) / 50) * 50)} m away` : `${dKm < 10 ? dKm.toFixed(1) : Math.round(dKm)} km away`;
      people.push({
        shortId: doc.shortId,
        username: doc.username,
        dp,
        bio,
        socials,
        verifiedBlueTick: verified,
        enterpriseName: entName,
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
    const cleanQ = rawQ.replace(/^@/, "").replace(/^komo_/, "");
    if (!cleanQ) return res.json({ ok: true, users: [] });
    const matches: any[] = [];
    for (const [id, doc] of store.entries()) {
      const uIdx = id.indexOf("_users|");
      if (uIdx <= 0) continue;
      if (!doc || typeof doc !== "object") continue;
      const userKey = id.slice(uIdx + "_users|".length);
      const unameRaw = String(doc.username || userKey);
      const sidRaw = String(doc.shortId || userKey);
      if (exclude && sidRaw === exclude) continue;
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
      const result = applyPut(io, pathArr, req.body?.data);
      return res.json({ ok: true, id: result.id, key: result.key });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Failed to save node" });
    }
  });

  app.post("/api/db/set", (req, res) => {
    try {
      const pathArr = sanitizePath(req.body?.path);
      if (!pathArr) return res.status(400).json({ ok: false, error: "Invalid path" });
      const rand = Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
      const result = applyPut(io, [...pathArr, rand], req.body?.data);
      return res.json({ ok: true, id: result.id, key: result.key });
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

      // Gather contact profiles + latest presence
      const contacts: Record<string, any> = {};
      const presence: Record<string, number> = {};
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
          };
        }
        const stDoc = store.get(`${ns}_status|${sid}`);
        if (stDoc) presence[sid] = Number(unwrapDoc(stDoc) || 0);
      }

      // Compute latest message summaries per DM & Group room (includes documents, photos, voice notes & text)
      const lastMsgs: Record<string, { text: string; ts: number; isMe: boolean; deletedForAll?: boolean }> = {};
      const scanRoomLatest = (parentKey: string, chatTargetId: string) => {
        const msgSet = parentIndex.get(parentKey);
        if (!msgSet || msgSet.size === 0) return;
        let latestDoc: StoredDoc | null = null;
        let latestTs = 0;
        for (const mid of msgSet) {
          const m = store.get(mid);
          if (!m || (!m.text && !m.html && !m.fileUrl && !m.fileName && !m.mediaUrl)) continue;
          const mts = Number(m.ts || m.timestamp || m._updatedAt || 0);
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

      const cleanUser = userDoc
        ? {
            ...unwrapDoc(userDoc),
            userKey: effectiveKey,
            contacts: Array.from(contactIdSet),
            joinedGroups: Array.from(joinedGroupsSet),
            leftGroups: Array.from(leftGroupsSet),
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
        lastMsgs,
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

  // JioSaavn API proxy for Status Music (uses user's API at https://renox.onrender.com)
  const JIOSAAVN_API_BASE = (process.env.JIOSAAVN_API_BASE || "https://renox.onrender.com").replace(/\/+$/, "");
  const musicSearchCache = new Map<string, { ts: number; tracks: any[] }>();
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
      const hit = images.find((im: any) => im && String(im.quality) === q && im.url);
      if (hit) return String(hit.url).replace(/^http:\/\//i, "https://");
    }
    const last = images[images.length - 1];
    return last && last.url ? String(last.url).replace(/^http:\/\//i, "https://") : "";
  };

  const pickSaavnStream = (downloadUrls: any): { url: string; quality: string; fallbackUrl: string } => {
    if (!Array.isArray(downloadUrls) || !downloadUrls.length) return { url: "", quality: "", fallbackUrl: "" };
    const pref = ["160kbps", "96kbps", "320kbps", "48kbps", "12kbps"];
    let primary: any = null;
    let fallback: any = null;
    for (const q of pref) {
      const hit = downloadUrls.find((d: any) => d && String(d.quality) === q && d.url);
      if (hit) {
        if (!primary) primary = hit;
        else if (!fallback) fallback = hit;
      }
    }
    if (!primary) primary = downloadUrls[downloadUrls.length - 1];
    return {
      url: primary?.url ? String(primary.url).replace(/^http:\/\//i, "https://") : "",
      quality: String(primary?.quality || ""),
      fallbackUrl: fallback?.url ? String(fallback.url).replace(/^http:\/\//i, "https://") : "",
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
    const artistNames = primaryArtists.length
      ? primaryArtists.slice(0, 3).join(", ")
      : featuredArtists.slice(0, 2).join(", ") || "Unknown Artist";
    const downloadUrlsMap: Record<string, string> = {};
    if (Array.isArray(r?.downloadUrl)) {
      for (const d of r.downloadUrl) {
        if (d && d.quality && d.url) {
          const q = String(d.quality);
          if (q === "320kbps" || q === "160kbps" || q === "96kbps" || q === "48kbps") {
            downloadUrlsMap[q] = String(d.url).replace(/^http:\/\//i, "https://");
          }
        }
      }
    }
    const durSec = Number(r.duration || 0);
    return {
      id: String(r.id),
      title: decodeHtmlEntities(r.name || r.title || "Untitled"),
      artist: artistNames,
      album: decodeHtmlEntities(r?.album?.name || ""),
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

  app.get("/api/music/search", async (req, res) => {
    try {
      const q = String(req.query.q || "trending hindi").trim().slice(0, 80) || "trending hindi";
      const page = Math.max(0, Math.min(10, Number(req.query.page || 0) || 0));
      const limit = Math.max(1, Math.min(25, Number(req.query.limit || 18) || 18));
      const cacheKey = `${q.toLowerCase()}|${page}|${limit}`;
      const cached = musicSearchCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
        return res.json({ ok: true, source: "jiosaavn", tracks: cached.tracks });
      }

      const apiUrl = `${JIOSAAVN_API_BASE}/api/search/songs?query=${encodeURIComponent(q)}&page=${page}&limit=${limit}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18000);
      let upstream: globalThis.Response;
      try {
        upstream = await fetch(apiUrl, {
          signal: controller.signal,
          headers: { Accept: "application/json", "User-Agent": "KomoMessenger/1.0" },
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!upstream.ok) {
        return res.status(502).json({ ok: false, error: `JioSaavn API returned ${upstream.status}`, tracks: [] });
      }
      const json = (await upstream.json()) as any;
      const rawResults = Array.isArray(json?.data?.results) ? json.data.results : [];
      const tracks = rawResults.map(normalizeSaavnSong).filter(Boolean);

      if (musicSearchCache.size > 120) musicSearchCache.clear();
      musicSearchCache.set(cacheKey, { ts: Date.now(), tracks });
      return res.json({ ok: true, source: "jiosaavn", tracks });
    } catch (err: any) {
      const msg = err?.name === "AbortError" ? "JioSaavn API timed out (waking up — try again)" : err?.message || "Music search failed";
      return res.status(500).json({ ok: false, error: msg, tracks: [] });
    }
  });

  app.get("/api/music/song/:id", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!id) return res.status(400).json({ ok: false, error: "Song ID required" });
      const cached = musicSongCache.get(id);
      if (cached && Date.now() - cached.ts < 30 * 60 * 1000 && cached.track?.downloadUrls) {
        return res.json({ ok: true, source: "jiosaavn", track: cached.track });
      }
      const apiUrl = `${JIOSAAVN_API_BASE}/api/songs/${encodeURIComponent(id)}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let upstream: globalThis.Response;
      try {
        upstream = await fetch(apiUrl, {
          signal: controller.signal,
          headers: { Accept: "application/json", "User-Agent": "KomoMessenger/1.0" },
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!upstream.ok) return res.status(502).json({ ok: false, error: "Song lookup failed" });
      const json = (await upstream.json()) as any;
      const first = Array.isArray(json?.data) ? json.data[0] : json?.data;
      const track = normalizeSaavnSong(first);
      if (!track) return res.status(404).json({ ok: false, error: "Song not found" });
      if (musicSongCache.size > 200) musicSongCache.clear();
      musicSongCache.set(id, { ts: Date.now(), track });
      return res.json({ ok: true, source: "jiosaavn", track });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Song lookup failed" });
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
      if (parsed.protocol !== "https:" || !parsed.hostname.toLowerCase().endsWith("saavncdn.com")) {
        return res.status(403).end();
      }
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      let imgRes: globalThis.Response;
      try {
        imgRes = await fetch(parsed.toString(), {
          signal: ctrl.signal,
          headers: { "User-Agent": "MusicPlayerModule/1.0" },
        });
      } finally {
        clearTimeout(t);
      }
      if (!imgRes.ok) return res.status(502).end();
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader("Content-Type", imgRes.headers.get("content-type") || "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=604800, immutable");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.send(buf);
    } catch {
      return res.status(502).end();
    }
  });

  if (process.env.NODE_ENV !== "production") {
    app.use((req, res, next) => {
      if (req.method === "GET" && (req.path === "/" || req.path.endsWith(".html") || req.path === "/sw.js" || req.path === "/manifest.json")) {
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
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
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
