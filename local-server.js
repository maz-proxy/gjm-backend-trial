const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { isDeepStrictEqual } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

loadEnvFile();

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.STOCK_OPNAME_DATA_DIR || path.join(ROOT, "data"));
const FILES_DIR = path.join(DATA_DIR, "files");
const DB_PATH = path.join(DATA_DIR, "stock-opname.sqlite");
const MAX_JSON_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_ROW_ID = "stock-opname-team";
const STATE_CHANNEL = "stock-opname-state:stock-opname-team";
const PRESENCE_CHANNEL = "online-users:stock-opname-team";
const allowedOrigins = new Set(
  [
    "https://www.gjm.is-cool.dev",
    ...(process.env.LOCAL_BACKEND_ALLOWED_ORIGINS || "https://localhost").split(",")
  ]
    .map((origin) => origin.trim())
    .filter(Boolean)
);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(FILES_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'resource_admin', 'staff')),
    disabled INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_state (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_events (
    event_id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    actor_username TEXT NOT NULL,
    actor_verified INTEGER NOT NULL,
    workspace_id TEXT NOT NULL,
    workspace_name TEXT NOT NULL,
    session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    description TEXT NOT NULL,
    changes TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_events_session_idx ON audit_events(session_id);
  CREATE INDEX IF NOT EXISTS audit_events_occurred_idx ON audit_events(occurred_at DESC, recorded_at DESC);
  CREATE TABLE IF NOT EXISTS local_archives (
    id TEXT PRIMARY KEY,
    workspace_name TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS archive_outbox (
    archive_id TEXT PRIMARY KEY REFERENCES local_archives(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stored_files (
    bucket TEXT NOT NULL,
    object_path TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bucket, object_path)
  );
`);
const storedFileColumns = db.prepare("PRAGMA table_info(stored_files)").all().map((column) => column.name);
if (!storedFileColumns.includes("created_by")) {
  db.exec("ALTER TABLE stored_files ADD COLUMN created_by TEXT NOT NULL DEFAULT ''");
}

const liveStreams = new Map();
const streamTickets = new Map();
const signedFileTickets = new Map();
const presenceUsers = new Map();
const loginAttempts = new Map();

class ApiError extends Error {
  constructor(status, message, code = "LOCAL_API_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function loadEnvFile() {
  const file = path.join(__dirname, ".env");
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function isoNow() {
  return new Date().toISOString();
}

function sendJson(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(body);
}

function sendApiError(response, error) {
  const status = error instanceof ApiError ? error.status : 500;
  const code = error instanceof ApiError ? error.code : "INTERNAL_ERROR";
  const message = error instanceof ApiError ? error.message : "Server lokal mengalami kesalahan.";
  if (!(error instanceof ApiError)) console.error("Local backend request failed:", error);
  sendJson(response, status, { message, code });
}

function applyCors(request, response) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) return false;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Vary", "Origin");
  response.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "authorization, content-type, x-storage-bucket, x-storage-path, x-storage-upsert");
  response.setHeader("Access-Control-Max-Age", "600");
  if (request.headers["access-control-request-private-network"] === "true") {
    response.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  return true;
}

function readBody(request, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApiError(413, "Ukuran permintaan melewati batas."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

async function readJson(request) {
  const raw = await readBody(request);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(400, "Format JSON tidak valid.");
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const actual = Buffer.from(hashPassword(password, salt).hash, "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function makeTemporaryPassword() {
  return crypto.randomBytes(24).toString("base64url");
}

function publicUser(user) {
  const username = user.username;
  const isOwner = user.role === "owner";
  return {
    id: user.id,
    email: `${username}@users.stock-opname.invalid`,
    user_metadata: { username, must_change_password: Boolean(user.must_change_password) },
    app_metadata: {
      username,
      role: isOwner ? "super_admin" : user.role,
      ...(isOwner ? { owner_username: "indra" } : {})
    }
  };
}

function createAuthSession(user) {
  const accessToken = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare("INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(crypto.createHash("sha256").update(accessToken).digest("hex"), user.id, expiresAt, isoNow());
  return {
    access_token: accessToken,
    refresh_token: accessToken,
    expires_at: Math.floor(new Date(expiresAt).getTime() / 1000),
    token_type: "bearer",
    user: publicUser(user)
  };
}

function findSession(token) {
  if (!token || token.length > 256) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const row = db.prepare(`
    SELECT users.*, auth_sessions.expires_at
    FROM auth_sessions JOIN users ON users.id = auth_sessions.user_id
    WHERE auth_sessions.token_hash = ?
  `).get(tokenHash);
  if (!row || new Date(row.expires_at).getTime() <= Date.now() || row.disabled) {
    if (row) db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return { tokenHash, user: row };
}

function requireUser(request) {
  const match = String(request.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  const session = findSession(match?.[1]);
  if (!session) throw new ApiError(401, "Sesi login tidak berlaku. Silakan login kembali.", "AUTH_REQUIRED");
  return session;
}

function requireOwner(user) {
  if (user.role !== "owner" || user.username !== "indra") {
    throw new ApiError(403, "Aksi ini hanya untuk Owner.", "FORBIDDEN");
  }
}

function requireResourceAdmin(user) {
  if (user.role !== "owner" && user.role !== "resource_admin") {
    throw new ApiError(403, "Aksi ini hanya untuk Owner atau Super Adm.", "FORBIDDEN");
  }
}

function bearerToken(request) {
  return String(request.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1] || "";
}

function emit(channel, event) {
  for (const stream of liveStreams.values()) {
    if (stream.channel !== channel || stream.response.destroyed) continue;
    stream.response.write(`event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`);
  }
}

function createStreamTicket(user, channel) {
  if (channel !== STATE_CHANNEL && channel !== PRESENCE_CHANNEL) {
    throw new ApiError(400, "Channel lokal tidak dikenal.");
  }
  const ticket = crypto.randomBytes(24).toString("base64url");
  streamTickets.set(ticket, { userId: user.id, channel, expiresAt: Date.now() + 30_000 });
  return ticket;
}

function addAuditEvents(state, user, previousData) {
  const priorIds = new Set(collectEvents(previousData).map((event) => String(event.id || "")));
  const now = Date.now();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO audit_events (
      event_id, actor_user_id, actor_username, actor_verified,
      workspace_id, workspace_name, session_id, event_type, entity_type, entity_id,
      description, changes, occurred_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const event of collectEvents(state)) {
    const eventId = String(event.id || "");
    if (!eventId) continue;
    const occurred = Date.parse(event.createdAt || "");
    const verified = !priorIds.has(eventId) && Number.isFinite(occurred) && Math.abs(now - occurred) <= 5 * 60 * 1000;
    insert.run(
      eventId,
      verified ? user.id : "",
      verified ? user.username : "",
      verified ? 1 : 0,
      String(event.workspaceId || ""),
      String(event.workspaceName || ""),
      String(event.sessionId || ""),
      String(event.type || ""),
      String(event.entityType || ""),
      String(event.entityId || ""),
      String(event.description || ""),
      JSON.stringify(Array.isArray(event.changes) ? event.changes : []),
      new Date(Number.isFinite(occurred) ? occurred : now).toISOString(),
      isoNow()
    );
  }
}

function collectEvents(state) {
  if (!state || typeof state !== "object") return [];
  const events = [];
  const add = (value) => {
    if (Array.isArray(value)) events.push(...value.filter((item) => item && typeof item === "object"));
  };
  add(state.historyEvents);
  for (const workspace of Array.isArray(state.workspaces) ? state.workspaces : []) {
    add(workspace?.data?.historyEvents);
  }
  for (const session of Array.isArray(state.sessions) ? state.sessions : []) {
    add(session?.snapshot?.historyEvents);
  }
  return events;
}

function currentUserNames(user) {
  return new Set([
    user.username,
    `${user.username}@users.stock-opname.invalid`
  ].map((value) => String(value || "").trim().toLowerCase()).filter(Boolean));
}

function isSessionOwnerOrPic(workspace, user) {
  const active = workspace?.data?.activeSession || {};
  if (active.createdByUserId === user.id) return true;
  const names = currentUserNames(user);
  return (Array.isArray(workspace?.picNames) ? workspace.picNames : [])
    .some((name) => names.has(String(name || "").trim().toLowerCase()));
}

function workspaceHasStartedData(workspace) {
  const data = workspace?.data || {};
  return Boolean(workspace?.startedAt
    || data.activeSession?.status === "completed"
    || (Array.isArray(data.products) && data.products.length)
    || (Array.isArray(data.scanEvents) && data.scanEvents.length)
    || (Array.isArray(data.manualEntries) && data.manualEntries.length)
    || (Array.isArray(data.workbookFiles) && data.workbookFiles.length));
}

function normalizedSku(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isMasterRowDeletion(oldState, newState) {
  const mirroredKeys = [
    "products", "serialMaster", "scanEvents", "manualEntries", "pjEntries",
    "inboundEntries", "historyEvents", "workbookFiles", "activeSession",
    "countMode", "importFile", "importMessage", "importDownloadedAt",
    "importUploadedAt", "layouts", "layoutQuantities", "layoutNumbers"
  ];
  if (oldState.currentWorkspaceId !== newState.currentWorkspaceId
    || !isDeepStrictEqual(oldState.resources, newState.resources)) return false;
  const oldWorkspaces = Array.isArray(oldState.workspaces) ? oldState.workspaces : [];
  const newWorkspaces = Array.isArray(newState.workspaces) ? newState.workspaces : [];
  if (oldWorkspaces.length !== newWorkspaces.length) return false;
  const oldById = new Map(oldWorkspaces.map((workspace) => [workspace.id, workspace]));
  const changed = [];
  for (const workspace of newWorkspaces) {
    const previous = oldById.get(workspace.id);
    if (!previous || !isDeepStrictEqual(
      Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "data")),
      Object.fromEntries(Object.entries(workspace).filter(([key]) => key !== "data"))
    )) return false;
    if (!isDeepStrictEqual(previous.data, workspace.data)) changed.push({ previous, workspace });
  }
  if (changed.length !== 1) return false;
  const { previous, workspace } = changed[0];
  if (previous.data?.activeSession?.status !== "active"
    || (previous.data.workbookFiles || []).every((file) => file.sessionId !== previous.data.activeSession?.id)) return false;
  if (!isDeepStrictEqual(
    Object.fromEntries(Object.entries(previous.data).filter(([key]) => ![
      "products", "serialMaster", "scanEvents", "manualEntries", "pjEntries", "inboundEntries", "historyEvents"
    ].includes(key))),
    Object.fromEntries(Object.entries(workspace.data).filter(([key]) => ![
      "products", "serialMaster", "scanEvents", "manualEntries", "pjEntries", "inboundEntries", "historyEvents"
    ].includes(key)))
  )) return false;

  const oldProducts = Array.isArray(previous.data.products) ? previous.data.products : [];
  const newProducts = Array.isArray(workspace.data.products) ? workspace.data.products : [];
  if (oldProducts.length !== newProducts.length + 1) return false;
  const newProductIds = new Set(newProducts.map((product) => product.id));
  const removed = oldProducts.filter((product) => !newProductIds.has(product.id));
  if (removed.length !== 1 || newProducts.some((product) => {
    const oldProduct = oldProducts.find((candidate) => candidate.id === product.id);
    return !oldProduct || !isDeepStrictEqual(oldProduct, product);
  })) return false;
  const removedProduct = removed[0];
  const productId = String(removedProduct.id || "");
  const sku = normalizedSku(removedProduct.sku);
  if (!productId || !sku) return false;
  const matchingSkuCount = oldProducts.filter((product) => normalizedSku(product.sku) === sku).length;
  const shouldKeepReference = (entry) => entry?.productId !== productId
    && !(entry?.productId == null && matchingSkuCount === 1 && normalizedSku(entry?.sku) === sku);
  const expectedSerials = Object.fromEntries(Object.entries(previous.data.serialMaster || {}).filter(([, serial]) => shouldKeepReference(serial)));
  if (!isDeepStrictEqual(expectedSerials, workspace.data.serialMaster || {})) return false;
  for (const key of ["scanEvents", "manualEntries", "pjEntries", "inboundEntries"]) {
    const expected = (previous.data[key] || []).filter(shouldKeepReference);
    if (!isDeepStrictEqual(expected, workspace.data[key] || [])) return false;
  }
  const oldHistory = Array.isArray(previous.data.historyEvents) ? previous.data.historyEvents : [];
  const newHistory = Array.isArray(workspace.data.historyEvents) ? workspace.data.historyEvents : [];
  if (newHistory.length !== oldHistory.length + 1
    || oldHistory.some((event, index) => !isDeepStrictEqual(event, newHistory[index]))) return false;
  const activity = newHistory[newHistory.length - 1];
  if (activity?.type !== "Master VEF item deleted"
    || activity.workspaceId !== workspace.id
    || activity.sessionId !== previous.data.activeSession.id
    || activity.auditVersion !== 1
    || activity.entityType !== "master_item"
    || activity.entityId !== productId
    || !Array.isArray(activity.changes)
    || activity.changes.length !== 1
    || activity.changes[0]?.field !== "Item Master VEF dan data terkait"
    || activity.changes[0]?.before?.id !== productId
    || activity.changes[0]?.after !== null
    || Object.keys(activity).some((key) => ![
      "id", "type", "description", "workspaceId", "workspaceName", "sessionId",
      "auditVersion", "entityType", "entityId", "changes", "createdAt"
    ].includes(key))) return false;

  const oldNonWorkspaceState = Object.fromEntries(Object.entries(oldState).filter(([key]) => ![
    "workspaces", ...mirroredKeys
  ].includes(key)));
  const newNonWorkspaceState = Object.fromEntries(Object.entries(newState).filter(([key]) => ![
    "workspaces", ...mirroredKeys
  ].includes(key)));
  if (!isDeepStrictEqual(oldNonWorkspaceState, newNonWorkspaceState)) return false;
  if (oldState.currentWorkspaceId === workspace.id) {
    return mirroredKeys.every((key) => isDeepStrictEqual(oldState[key], previous.data[key])
      && isDeepStrictEqual(newState[key], workspace.data[key]));
  }
  return mirroredKeys.every((key) => isDeepStrictEqual(oldState[key], newState[key]));
}

function assertChatTransition(previous, next, user) {
  const oldMessages = Array.isArray(previous.chatMessages) ? previous.chatMessages : [];
  const newMessages = Array.isArray(next.chatMessages) ? next.chatMessages : [];
  const oldArchive = Array.isArray(previous.chatArchiveMessages) ? previous.chatArchiveMessages : [];
  const newArchive = Array.isArray(next.chatArchiveMessages) ? next.chatArchiveMessages : [];
  const oldById = new Map(oldMessages.map((message) => [message.id, message]));
  const newById = new Map(newMessages.map((message) => [message.id, message]));
  const oldArchiveById = new Map(oldArchive.map((message) => [message.id, message]));
  const newArchiveById = new Map(newArchive.map((message) => [message.id, message]));
  const now = Date.now();

  for (const [id, oldMessage] of oldById) {
    const newMessage = newById.get(id);
    if (isDeepStrictEqual(oldMessage, newMessage)) continue;
    if (newMessage) {
      if (oldMessage.senderId !== user.id || newMessage.senderId !== user.id
        || oldMessage.createdAt !== newMessage.createdAt) {
        throw new ApiError(403, "Hanya pengirim atau Owner yang dapat mengubah pesan chat.", "42501");
      }
      continue;
    }
    const archived = newArchiveById.get(id);
    const createdAt = Date.parse(oldMessage.createdAt || "");
    if (archived && isDeepStrictEqual(archived, oldMessage) && now - createdAt >= 24 * 60 * 60 * 1000) continue;
    if (oldMessage.senderId !== user.id || !Number.isFinite(createdAt)
      || now - createdAt < 0 || now - createdAt > 60 * 60 * 1000) {
      throw new ApiError(403, "Pesan chat hanya dapat dihapus oleh pengirim dalam satu jam atau oleh Owner.", "42501");
    }
  }

  for (const [id, message] of newById) {
    if (oldById.has(id)) continue;
    const createdAt = Date.parse(message.createdAt || "");
    if (message.senderId !== user.id || !Number.isFinite(createdAt)
      || createdAt > now + 5 * 60 * 1000 || createdAt < now - 24 * 60 * 60 * 1000
      || oldArchiveById.has(id)) {
      throw new ApiError(403, "Pesan baru harus dibuat oleh akun yang sedang login.", "42501");
    }
  }

  for (const [id, message] of oldArchiveById) {
    if (!isDeepStrictEqual(message, newArchiveById.get(id))) {
      throw new ApiError(403, "Hanya Owner yang dapat mengubah arsip chat.", "42501");
    }
  }
  for (const [id, message] of newArchiveById) {
    if (oldArchiveById.has(id)) continue;
    const original = oldById.get(id);
    const createdAt = Date.parse(original?.createdAt || "");
    if (!original || !isDeepStrictEqual(message, original) || !Number.isFinite(createdAt)
      || now - createdAt < 24 * 60 * 60 * 1000) {
      throw new ApiError(403, "Arsip chat hanya dapat berisi pesan lama yang tidak diubah.", "42501");
    }
  }
}

function assertStateTransition(previous, next, user) {
  if (user.role === "owner") return;
  if (!previous || !next || typeof next !== "object" || Array.isArray(next)) {
    throw new ApiError(400, "Data workspace tidak valid.");
  }

  const resourcesChanged = !isDeepStrictEqual(previous.resources, next.resources);
  if (user.role === "resource_admin" && !resourcesChanged && isMasterRowDeletion(previous, next)) return;
  if (resourcesChanged) {
    if (user.role !== "resource_admin" || !isDeepStrictEqual(
      Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "resources")),
      Object.fromEntries(Object.entries(next).filter(([key]) => key !== "resources"))
    )) {
      throw new ApiError(403, "Hanya Owner atau Super Adm yang dapat mengubah Data Resource.", "42501");
    }
    const allowed = new Set(["brands", "picNames", "androidApp", "androidAppVersion"]);
    const strip = (value) => Object.fromEntries(Object.entries(value || {}).filter(([key]) => allowed.has(key)));
    const oldRest = Object.fromEntries(Object.entries(previous.resources || {}).filter(([key]) => !allowed.has(key)));
    const newRest = Object.fromEntries(Object.entries(next.resources || {}).filter(([key]) => !allowed.has(key)));
    if (!isDeepStrictEqual(oldRest, newRest)) {
      throw new ApiError(403, "Super Adm hanya dapat mengubah Nama Brand, Nama PIC, dan APK.", "42501");
    }
    if (!isDeepStrictEqual(strip(previous.resources), strip(next.resources))) return;
  }

  const oldWorkspaces = Array.isArray(previous.workspaces) ? previous.workspaces : [];
  const newWorkspaces = Array.isArray(next.workspaces) ? next.workspaces : [];
  const oldById = new Map(oldWorkspaces.map((workspace) => [workspace.id, workspace]));
  const newById = new Map(newWorkspaces.map((workspace) => [workspace.id, workspace]));
  const archives = Array.isArray(next.sessions) ? next.sessions : [];
  const oldArchives = new Map((Array.isArray(previous.sessions) ? previous.sessions : []).map((session) => [session.id, session]));

  for (const workspace of oldWorkspaces) {
    const updated = newById.get(workspace.id);
    if (!updated) {
      if (!workspaceHasStartedData(workspace)) continue;
      const sessionId = workspace.data?.activeSession?.id;
      const archived = archives.find((session) => session.id === sessionId
        && session.workspaceId === workspace.id && session.status === "completed"
        && session.snapshot?.activeSession?.id === sessionId
        && session.snapshot?.activeSession?.status === "completed");
      if (!archived || !isSessionOwnerOrPic(workspace, user)) {
        throw new ApiError(403, "Sesi aktif hanya dapat dihapus oleh pemiliknya atau saat diselesaikan dan diarsipkan.", "42501");
      }
      continue;
    }
    const oldData = workspace.data || {};
    const newData = updated.data || {};
    const oldActive = oldData.activeSession || {};
    const newActive = newData.activeSession || {};
    const dataChanged = !isDeepStrictEqual(oldData, newData);
    const scheduleKeys = ["name", "picNames", "month", "period", "startedAt", "scheduleCreatedAt", "scheduleOwnerUserId", "scheduleOwnerUsername", "schedulePlaceholder"];
    const scheduleChanged = scheduleKeys.some((key) => !isDeepStrictEqual(workspace[key], updated[key]));
    const oldOwnerId = oldActive.createdByUserId || workspace.scheduleOwnerUserId || "";
    if (scheduleChanged && workspaceHasStartedData(workspace) && oldOwnerId !== user.id) {
      throw new ApiError(403, "Sesi aktif dimiliki pengguna lain.", "42501");
    }
    if ((workspace.scheduleOwnerUserId !== updated.scheduleOwnerUserId
      || workspace.scheduleOwnerUsername !== updated.scheduleOwnerUsername)
      && oldOwnerId !== user.id) {
      throw new ApiError(403, "Pemilik jadwal hanya dapat diubah oleh pemilik sesi atau Owner.", "42501");
    }
    if (!dataChanged && !scheduleChanged) continue;
    if (oldActive.id !== newActive.id) {
      if (oldActive.createdByUserId !== user.id || newActive.createdByUserId !== user.id) {
        throw new ApiError(403, "Hanya pemilik sesi yang dapat memulai ulang sesi.", "42501");
      }
    } else if (dataChanged && workspaceHasStartedData(workspace) && !isSessionOwnerOrPic(workspace, user)) {
      throw new ApiError(403, "Sesi aktif dimiliki pengguna lain.", "42501");
    }
    if ((oldActive.createdByUserId && newActive.createdByUserId !== oldActive.createdByUserId)
      || (oldActive.createdByUsername && newActive.createdByUsername !== oldActive.createdByUsername)) {
      throw new ApiError(403, "Pemilik sesi tidak dapat diganti.", "42501");
    }
    if (oldActive.status !== newActive.status || oldActive.finishedAt !== newActive.finishedAt) {
      const isOwner = oldActive.createdByUserId === user.id;
      const isPic = isSessionOwnerOrPic(workspace, user) && !isOwner;
      if (!isOwner && !(isPic && oldActive.status === "active" && newActive.status === "completed"
        && !oldActive.finishedAt && Boolean(newActive.finishedAt)
        && isDeepStrictEqual(
          Object.fromEntries(Object.entries(oldActive).filter(([key]) => !["status", "finishedAt"].includes(key))),
          Object.fromEntries(Object.entries(newActive).filter(([key]) => !["status", "finishedAt"].includes(key)))
        ))) {
        throw new ApiError(403, "PIC hanya dapat menyelesaikan sesi aktif, bukan memulai ulang.", "42501");
      }
    }
  }

  for (const archive of archives) {
    const oldArchive = oldArchives.get(archive.id);
    if (oldArchive && isDeepStrictEqual(oldArchive, archive)) continue;
    if (oldArchive && oldArchive.createdByUserId !== user.id) {
      throw new ApiError(403, "Hanya pemilik sesi yang dapat mengubah atau menghapus arsip.", "42501");
    }
    if (!oldArchive) {
      const source = oldById.get(archive.workspaceId);
      const active = source?.data?.activeSession;
      if (!source || archive.status !== "completed" || archive.id !== active?.id
        || active.status !== "active" || archive.createdByUserId !== active.createdByUserId
        || archive.snapshot?.activeSession?.id !== archive.id
        || archive.snapshot?.activeSession?.status !== "completed"
        || !archive.snapshot?.activeSession?.finishedAt
        || !isSessionOwnerOrPic(source, user)) {
        throw new ApiError(403, "Arsip harus berasal dari sesi aktif yang sah.", "42501");
      }
    }
  }
  for (const [id, oldArchive] of oldArchives) {
    if (!archives.some((archive) => archive.id === id) && oldArchive.createdByUserId !== user.id) {
      throw new ApiError(403, "Hanya pemilik sesi yang dapat menghapus arsip.", "42501");
    }
  }

  assertChatTransition(previous, next, user);
  const oldReadAt = previous.chatReadAt || {};
  const newReadAt = next.chatReadAt || {};
  const readKeys = new Set([...Object.keys(oldReadAt), ...Object.keys(newReadAt)]);
  for (const key of readKeys) {
    if (oldReadAt[key] !== newReadAt[key] && key !== user.id) {
      throw new ApiError(403, "Pengguna hanya dapat mengubah status baca chat miliknya.", "42501");
    }
  }
}

function captureCompletedArchives(state) {
  const insertArchive = db.prepare(`
    INSERT INTO local_archives (id, workspace_name, finished_at, payload, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_name = excluded.workspace_name,
      finished_at = excluded.finished_at,
      payload = excluded.payload,
      updated_at = excluded.updated_at
  `);
  const enqueue = db.prepare(`
    INSERT INTO archive_outbox (archive_id, status, attempts, last_error, updated_at)
    VALUES (?, 'pending', 0, NULL, ?)
    ON CONFLICT(archive_id) DO NOTHING
  `);
  for (const session of Array.isArray(state?.sessions) ? state.sessions : []) {
    if (!session?.id || !session.finishedAt || !session.snapshot) continue;
    const payload = JSON.stringify(session);
    insertArchive.run(session.id, String(session.workspaceName || ""), session.finishedAt, payload, isoNow());
    enqueue.run(session.id, isoNow());
  }
}

function buildAuditQuery(input) {
  const allowedFields = new Set([
    "event_id", "actor_user_id", "actor_username", "actor_verified", "workspace_id",
    "workspace_name", "session_id", "event_type", "entity_type", "entity_id",
    "description", "changes", "occurred_at", "recorded_at"
  ]);
  const filters = Array.isArray(input.filters) ? input.filters : [];
  const where = [];
  const params = [];
  for (const filter of filters) {
    if (!allowedFields.has(filter.field)) continue;
    const column = `"${filter.field}"`;
    if (filter.op === "neq") {
      where.push(`${column} <> ?`);
      params.push(filter.value);
    } else if (filter.op === "gte" || filter.op === "lt") {
      where.push(`${column} ${filter.op === "gte" ? ">=" : "<"} ?`);
      params.push(filter.value);
    } else if (filter.op === "ilike") {
      where.push(`LOWER(${column}) LIKE LOWER(?) ESCAPE '\\'`);
      params.push(filter.value);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM audit_events ${whereSql}`).get(...params).count);
  const orders = (Array.isArray(input.orders) ? input.orders : [])
    .filter((order) => allowedFields.has(order.field))
    .map((order) => `"${order.field}" ${order.ascending ? "ASC" : "DESC"}`);
  const orderSql = orders.length ? `ORDER BY ${orders.join(", ")}` : "ORDER BY occurred_at DESC, recorded_at DESC";
  const start = Number.isSafeInteger(input.start) ? Math.max(0, input.start) : 0;
  const end = Number.isSafeInteger(input.end) ? Math.max(start, input.end) : start + 49;
  const limit = Math.min(500, end - start + 1);
  const rows = db.prepare(`SELECT * FROM audit_events ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, limit, start)
    .map((row) => ({ ...row, actor_verified: Boolean(row.actor_verified), changes: JSON.parse(row.changes || "[]") }));
  return { rows, count: total };
}

async function handleTableRequest(request, response) {
  const user = requireUser(request).user;
  const input = await readJson(request);
  const table = input.table;
  if (table === "stock_opname_state") {
    if (input.action === "select") {
      const row = db.prepare("SELECT id, data, updated_at, version, updated_by FROM app_state WHERE id = ?")
        .get(SESSION_ROW_ID);
      const data = row ? { ...row, data: JSON.parse(row.data) } : null;
      sendJson(response, 200, { data, count: data ? 1 : 0 });
      return;
    }
    if (input.action === "insert") {
      const row = input.values;
      if (!row || row.id !== SESSION_ROW_ID || !row.data || typeof row.data !== "object") {
        throw new ApiError(400, "Data workspace tidak valid.");
      }
      if (user.role !== "owner") throw new ApiError(403, "Hanya Owner yang dapat membuat data workspace awal.", "42501");
      const now = isoNow();
      db.prepare("BEGIN IMMEDIATE").run();
      try {
        db.prepare("INSERT INTO app_state (id, data, version, updated_at, updated_by) VALUES (?, ?, 1, ?, ?)")
          .run(SESSION_ROW_ID, JSON.stringify(row.data), now, user.id);
        addAuditEvents(row.data, user, null);
        captureCompletedArchives(row.data);
        db.prepare("COMMIT").run();
      } catch (error) {
        db.prepare("ROLLBACK").run();
        if (String(error.message).includes("UNIQUE")) throw new ApiError(409, "Data workspace sudah dibuat.", "23505");
        throw error;
      }
      const saved = { id: SESSION_ROW_ID, data: row.data, updated_at: now, version: 1, updated_by: user.id };
      emit(STATE_CHANNEL, { type: "postgres_changes", payload: { new: saved } });
      void publishPendingArchives();
      sendJson(response, 200, { data: saved, count: 1 });
      return;
    }
    if (input.action === "update") {
      const row = db.prepare("SELECT data, version FROM app_state WHERE id = ?").get(SESSION_ROW_ID);
      const filterValue = (field) => input.filters?.find((filter) => filter.field === field && filter.op === "eq")?.value;
      if (filterValue("id") !== SESSION_ROW_ID || !row || Number(row.version) !== Number(filterValue("version"))) {
        sendJson(response, 200, { data: null, count: 0 });
        return;
      }
      const currentData = JSON.parse(row.data);
      const nextData = input.values?.data;
      if (!nextData || typeof nextData !== "object" || Array.isArray(nextData)) {
        throw new ApiError(400, "Data workspace tidak valid.");
      }
      assertStateTransition(currentData, nextData, user);
      const now = isoNow();
      const nextVersion = Number(row.version) + 1;
      db.prepare("BEGIN IMMEDIATE").run();
      try {
        const result = db.prepare(`
          UPDATE app_state SET data = ?, version = ?, updated_at = ?, updated_by = ?
          WHERE id = ? AND version = ?
        `).run(JSON.stringify(nextData), nextVersion, now, user.id, SESSION_ROW_ID, row.version);
        if (Number(result.changes) !== 1) {
          db.prepare("ROLLBACK").run();
          sendJson(response, 200, { data: null, count: 0 });
          return;
        }
        addAuditEvents(nextData, user, currentData);
        captureCompletedArchives(nextData);
        db.prepare("COMMIT").run();
      } catch (error) {
        db.prepare("ROLLBACK").run();
        throw error;
      }
      const saved = { id: SESSION_ROW_ID, updated_at: now, version: nextVersion };
      emit(STATE_CHANNEL, { type: "postgres_changes", payload: { new: { ...saved, data: nextData, updated_by: user.id } } });
      void publishPendingArchives();
      sendJson(response, 200, { data: saved, count: 1 });
      return;
    }
    throw new ApiError(400, "Operasi workspace tidak dikenal.");
  }
  if (table === "stock_opname_audit_log" && input.action === "select") {
    const result = buildAuditQuery(input);
    sendJson(response, 200, { data: result.rows, count: result.count });
    return;
  }
  throw new ApiError(404, "Tabel lokal tidak ditemukan.", "PGRST205");
}

function createUser(username, password, role = "staff", mustChangePassword = true) {
  const normalized = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(normalized)) {
    throw new ApiError(400, "Username harus 3–30 karakter: huruf kecil, angka, titik, garis bawah, atau tanda hubung.");
  }
  if (!["owner", "resource_admin", "staff"].includes(role)) throw new ApiError(400, "Peran akun tidak valid.");
  const id = crypto.randomUUID();
  const { salt, hash } = hashPassword(password);
  db.prepare(`
    INSERT INTO users (id, username, password_salt, password_hash, role, disabled, must_change_password, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?)
  `).run(id, normalized, salt, hash, role, mustChangePassword ? 1 : 0, isoNow());
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id);
}

function makeLoginAttemptKey(request, username) {
  return `${request.socket.remoteAddress || "unknown"}:${username}`;
}

function checkLoginThrottle(request, username) {
  const key = makeLoginAttemptKey(request, username);
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= 10) throw new ApiError(429, "Terlalu banyak percobaan login. Coba lagi dalam 15 menit.");
  recent.push(now);
  loginAttempts.set(key, recent);
}

async function handleFunction(request, response, functionName) {
  const input = await readJson(request);
  if (functionName === "login-with-username") {
    const username = String(input.username || "").trim().toLowerCase();
    checkLoginThrottle(request, username);
    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (input.action === "reset-password") {
      sendJson(response, 200, { message: "Hubungi Owner untuk mengatur ulang password." });
      return;
    }
    if (input.action === "change-initial-password") {
      if (!user || user.disabled || !user.must_change_password
        || typeof input.temporaryPassword !== "string"
        || !verifyPassword(input.temporaryPassword, user.password_salt, user.password_hash)
        || typeof input.password !== "string" || input.password.length < 8) {
        throw new ApiError(401, "Sesi penggantian password tidak berlaku. Silakan login ulang.");
      }
      const { salt, hash } = hashPassword(input.password);
      db.prepare("UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 0 WHERE id = ?")
        .run(salt, hash, user.id);
      const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
      sendJson(response, 200, createAuthSession(updated));
      return;
    }
    if (input.action !== "sign-in" || !user || user.disabled || typeof input.password !== "string") {
      throw new ApiError(401, "Username atau password salah.", "INVALID_CREDENTIALS");
    }
    if (!verifyPassword(input.password, user.password_salt, user.password_hash)) {
      throw new ApiError(401, "Username atau password salah.", "INVALID_CREDENTIALS");
    }
    if (user.must_change_password) {
      sendJson(response, 200, { requires_password_change: true });
      return;
    }
    const session = createAuthSession(user);
    sendJson(response, 200, { access_token: session.access_token, refresh_token: session.refresh_token });
    return;
  }
  const auth = requireUser(request);
  if (functionName === "stock-opname-archives") {
    await handleCloudArchives(request, response, input, auth.user);
    return;
  }
  if (functionName === "admin-users") {
    requireOwner(auth.user);
    const action = String(input.action || "");
    if (action === "list") {
      const users = db.prepare("SELECT username, role, disabled FROM users ORDER BY username COLLATE NOCASE")
        .all()
        .map((user) => ({
          username: user.username,
          disabled: Boolean(user.disabled),
          superAdmin: user.role === "owner",
          resourceAdmin: user.role === "resource_admin"
        }));
      sendJson(response, 200, { users });
      return;
    }
    const username = String(input.username || "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(username)) throw new ApiError(400, "Username tidak valid.");
    if (action === "create") {
      const temporaryPassword = makeTemporaryPassword();
      try {
        createUser(username, temporaryPassword, "staff", true);
      } catch (error) {
        if (String(error.message).includes("UNIQUE")) throw new ApiError(409, "Username tersebut sudah digunakan.");
        throw error;
      }
      sendJson(response, 201, { username, temporaryPassword, message: "Akun dibuat. Password sementara wajib diganti saat login pertama." });
      return;
    }
    const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (!target) throw new ApiError(404, "Akun tidak ditemukan.");
    if (target.role === "owner") throw new ApiError(403, "Akun Owner tidak dapat diubah.");
    if (action === "set-role") {
      if (input.role !== "staff" && input.role !== "resource_admin") throw new ApiError(400, "Peran yang dipilih tidak valid.");
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(input.role, target.id);
      db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(target.id);
      sendJson(response, 200, { username, role: input.role, message: "Peran diperbarui. Pengguna perlu login kembali." });
      return;
    }
    if (action === "reset-password") {
      const temporaryPassword = makeTemporaryPassword();
      const { salt, hash } = hashPassword(temporaryPassword);
      db.prepare("UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 1 WHERE id = ?")
        .run(salt, hash, target.id);
      db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(target.id);
      sendJson(response, 200, { username, temporaryPassword, message: "Password sementara dibuat dan wajib diganti saat login berikutnya." });
      return;
    }
    if (action === "set-disabled") {
      if (typeof input.disabled !== "boolean") throw new ApiError(400, "Status akun tidak valid.");
      db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(input.disabled ? 1 : 0, target.id);
      if (input.disabled) db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(target.id);
      sendJson(response, 200, { message: input.disabled ? `Akun ${username} dinonaktifkan.` : `Akun ${username} diaktifkan kembali.` });
      return;
    }
    throw new ApiError(400, "Aksi admin tidak dikenal.");
  }
  if (functionName === "admin-storage") {
    requireOwner(auth.user);
    sendJson(response, 200, { usage: getLocalStorageUsage() });
    return;
  }
  throw new ApiError(404, "Fungsi lokal tidak ditemukan.");
}

function getLocalStorageUsage() {
  const files = db.prepare("SELECT bucket, COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes FROM stored_files GROUP BY bucket").all();
  const buckets = files.map((row) => {
    return { bucketId: row.bucket, objects: Number(row.objects), bytes: Number(row.bytes) };
  });
  const archiveCounts = db.prepare("SELECT status, COUNT(*) AS count FROM archive_outbox GROUP BY status").all();
  const archives = { pending: 0, synced: 0, failed: 0 };
  for (const row of archiveCounts) {
    archives[row.status] = Number(row.count);
  }
  let databaseBytes = 0;
  try {
    databaseBytes = fs.statSync(DB_PATH).size;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return {
    databaseBytes,
    buckets,
    archives,
    archiveSyncEnabled: process.env.ENABLE_SUPABASE_ARCHIVE_SYNC === "true",
    tables: [
      { schema: "local", table: "app_state", bytes: databaseBytes },
      { schema: "local", table: "audit_events", bytes: 0 },
      { schema: "local", table: "local_archives", bytes: 0 }
    ],
    measuredAt: isoNow()
  };
}

function safeFilePath(bucket, objectPath) {
  if (!/^[a-z0-9-]{1,80}$/.test(bucket)) throw new ApiError(400, "Bucket file tidak valid.");
  const parts = String(objectPath || "").split("/");
  if (!parts.length || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) {
    throw new ApiError(400, "Lokasi file tidak valid.");
  }
  const target = path.resolve(FILES_DIR, bucket, ...parts);
  if (!target.startsWith(`${FILES_DIR}${path.sep}`)) throw new ApiError(400, "Lokasi file tidak valid.");
  return target;
}

function getArchiveSyncConfiguration() {
  if (process.env.ENABLE_SUPABASE_ARCHIVE_SYNC !== "true") {
    throw new ApiError(503, "Sinkronisasi arsip Supabase belum diaktifkan pada server laptop.");
  }
  const endpoint = String(process.env.SUPABASE_ARCHIVE_URL || "").replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_ARCHIVE_SERVICE_ROLE_KEY || "";
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new ApiError(503, "Konfigurasi Supabase arsip pada server laptop belum lengkap.");
  }
  if (!serviceKey || (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")
    || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new ApiError(503, "Konfigurasi Supabase arsip pada server laptop tidak valid.");
  }
  return { endpoint: parsed.origin, serviceKey };
}

async function requestSupabaseArchive(config, pathname, options = {}) {
  let response;
  try {
    response = await fetch(`${config.endpoint}${pathname}`, {
      ...options,
      headers: {
        apikey: config.serviceKey,
        Authorization: `Bearer ${config.serviceKey}`,
        ...(options.headers || {})
      },
      signal: options.signal || AbortSignal.timeout(20_000)
    });
  } catch (error) {
    throw new ApiError(502, `Supabase arsip tidak dapat dihubungi: ${String(error.message || "koneksi gagal").slice(0, 180)}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError(502, `Permintaan Supabase arsip gagal (HTTP ${response.status}).`);
  }
  return response;
}

function archiveIdFromInput(input) {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id || id.length > 200) throw new ApiError(400, "ID arsip tidak valid.");
  return id;
}

async function readLimitedResponse(response, maxBytes) {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new ApiError(413, "File workbook arsip melebihi batas ukuran.");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > maxBytes) throw new ApiError(413, "File workbook arsip melebihi batas ukuran.");
    return body;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ApiError(413, "File workbook arsip melebihi batas ukuran.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

async function fetchCloudArchive(config, id) {
  const query = new URLSearchParams({
    select: "id,workspace_name,finished_at,payload",
    id: `eq.${id}`,
    limit: "1"
  });
  const response = await requestSupabaseArchive(config, `/rest/v1/stock_opname_archives?${query}`);
  const rows = await response.json();
  if (!Array.isArray(rows) || !rows.length) throw new ApiError(404, "Arsip Supabase tidak ditemukan.");
  const row = rows[0];
  if (row.id !== id || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) {
    throw new ApiError(502, "Data arsip Supabase tidak valid.");
  }
  return row;
}

function validateCloudArchiveSession(row) {
  const session = row.payload;
  if (session.id !== row.id || session.status !== "completed"
    || typeof session.finishedAt !== "string" || !Number.isFinite(Date.parse(session.finishedAt))
    || !Number.isFinite(Date.parse(row.finished_at)) || Date.parse(row.finished_at) !== Date.parse(session.finishedAt)
    || !session.snapshot || typeof session.snapshot !== "object" || Array.isArray(session.snapshot)
    || session.snapshot.activeSession?.id !== session.id
    || session.snapshot.activeSession?.status !== "completed"
    || !Array.isArray(session.workbooks || []) || session.workbooks.length > 100) {
    throw new ApiError(502, "Arsip Supabase tidak memiliki snapshot sesi selesai yang valid.");
  }
  const workbookPaths = new Set();
  for (const workbook of session.workbooks || []) {
    if (!workbook || typeof workbook.storagePath !== "string" || typeof workbook.name !== "string"
      || (workbook.size !== undefined && (!Number.isSafeInteger(workbook.size) || workbook.size < 0 || workbook.size > MAX_FILE_BYTES))
      || workbookPaths.has(workbook.storagePath)) {
      throw new ApiError(502, "Metadata file pada arsip Supabase tidak valid.");
    }
    try {
      safeFilePath("stock-opname-workbooks", workbook.storagePath);
    } catch {
      throw new ApiError(502, "Lokasi file pada arsip Supabase tidak valid.");
    }
    workbookPaths.add(workbook.storagePath);
  }
  return session;
}

function supabaseStorageObjectPath(bucket, objectPath) {
  const encoded = String(objectPath).split("/").map((part) => encodeURIComponent(part)).join("/");
  return `/storage/v1/object/${bucket}/${encoded}`;
}

async function downloadCloudWorkbooks(config, session, userId) {
  const downloaded = [];
  for (const workbook of session.workbooks || []) {
    const target = safeFilePath("stock-opname-workbooks", workbook.storagePath);
    const existing = db.prepare("SELECT size FROM stored_files WHERE bucket = ? AND object_path = ?")
      .get("stock-opname-workbooks", workbook.storagePath);
    if (existing && fs.existsSync(target)) {
      const actualSize = fs.statSync(target).size;
      if (existing.size === actualSize
        && (!Number.isSafeInteger(workbook.size) || existing.size === workbook.size)) continue;
    }
    if (fs.existsSync(target)) {
      throw new ApiError(409, "Lokasi workbook sudah digunakan file lokal yang tidak cocok. Data lokal tidak diubah.");
    }
    const response = await requestSupabaseArchive(
      config,
      supabaseStorageObjectPath("stock-opname-archives", workbook.storagePath)
    );
    const contents = await readLimitedResponse(response, MAX_FILE_BYTES);
    if (Number.isSafeInteger(workbook.size) && contents.length !== workbook.size) {
      throw new ApiError(502, "Ukuran workbook arsip tidak cocok dengan metadata.");
    }
    downloaded.push({
      bucket: "stock-opname-workbooks",
      objectPath: workbook.storagePath,
      target,
      contentType: String(response.headers.get("content-type") || workbook.contentType || "application/octet-stream").slice(0, 200),
      size: contents.length,
      userId,
      contents
    });
  }
  return downloaded;
}

async function handleCloudArchives(request, response, input, user) {
  const action = String(input.action || "");
  if (action === "list") {
    if (process.env.ENABLE_SUPABASE_ARCHIVE_SYNC !== "true") {
      sendJson(response, 200, { enabled: false, archives: [] });
      return;
    }
    const config = getArchiveSyncConfiguration();
    const query = new URLSearchParams({
      select: "id,workspace_name,finished_at",
      order: "finished_at.desc",
      limit: "500"
    });
    const result = await requestSupabaseArchive(config, `/rest/v1/stock_opname_archives?${query}`);
    const rows = await result.json();
    if (!Array.isArray(rows)) throw new ApiError(502, "Daftar arsip Supabase tidak valid.");
    sendJson(response, 200, {
      enabled: true,
      archives: rows.map((row) => ({
        id: String(row.id || ""),
        workspaceName: String(row.workspace_name || ""),
        finishedAt: String(row.finished_at || "")
      })).filter((archive) => archive.id && archive.id.length <= 200 && Number.isFinite(Date.parse(archive.finishedAt)))
    });
    return;
  }
  if (action !== "restore") throw new ApiError(400, "Aksi arsip Supabase tidak dikenal.");
  requireOwner(user);
  const id = archiveIdFromInput(input);
  const config = getArchiveSyncConfiguration();
  const row = await fetchCloudArchive(config, id);
  const session = validateCloudArchiveSession(row);
  const stateRow = db.prepare("SELECT data, version FROM app_state WHERE id = ?").get(SESSION_ROW_ID);
  if (!stateRow) throw new ApiError(409, "Data lokal belum siap. Masuk kembali setelah inisialisasi server selesai.");
  const currentState = JSON.parse(stateRow.data);
  const existingSession = (Array.isArray(currentState.sessions) ? currentState.sessions : []).find((item) => item.id === id);
  const localArchive = db.prepare("SELECT payload FROM local_archives WHERE id = ?").get(id);
  if ((existingSession && !isDeepStrictEqual(existingSession, session))
    || (localArchive && !isDeepStrictEqual(JSON.parse(localArchive.payload), session))) {
    throw new ApiError(409, "Arsip dengan ID yang sama sudah ada tetapi isinya berbeda. Data lokal tidak diubah.");
  }
  const files = await downloadCloudWorkbooks(config, session, user.id);
  const now = isoNow();
  const nextState = currentState;
  if (!existingSession) {
    if (!Array.isArray(nextState.sessions)) nextState.sessions = [];
    nextState.sessions.push(session);
  }
  const nextVersion = Number(stateRow.version) + (existingSession ? 0 : 1);
  const createdFiles = [];
  try {
    for (const file of files) {
      fs.mkdirSync(path.dirname(file.target), { recursive: true });
      createdFiles.push(file.target);
      fs.writeFileSync(file.target, file.contents);
    }
    db.prepare("BEGIN IMMEDIATE").run();
    try {
      if (!existingSession) {
        const result = db.prepare(`
          UPDATE app_state SET data = ?, version = ?, updated_at = ?, updated_by = ?
          WHERE id = ? AND version = ?
        `).run(JSON.stringify(nextState), nextVersion, now, user.id, SESSION_ROW_ID, stateRow.version);
        if (Number(result.changes) !== 1) throw new ApiError(409, "Data lokal berubah selama pemulihan. Muat ulang lalu coba lagi.");
      }
      for (const file of files) {
        db.prepare(`
          INSERT INTO stored_files (bucket, object_path, content_type, size, created_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(bucket, object_path) DO UPDATE SET
            content_type = excluded.content_type, size = excluded.size, created_by = excluded.created_by, updated_at = excluded.updated_at
        `).run(file.bucket, file.objectPath, file.contentType, file.size, file.userId, now);
      }
      captureCompletedArchives(nextState);
      db.prepare(`
        UPDATE archive_outbox SET status = 'synced', last_error = NULL, updated_at = ?
        WHERE archive_id = ?
      `).run(now, id);
      db.prepare("COMMIT").run();
    } catch (error) {
      db.prepare("ROLLBACK").run();
      throw error;
    }
  } catch (error) {
    for (const filePath of createdFiles) {
      try {
        fs.unlinkSync(filePath);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") console.error("Temporary restored workbook cleanup failed:", cleanupError);
      }
    }
    throw error;
  }
  if (!existingSession) {
    emit(STATE_CHANNEL, {
      type: "postgres_changes",
      payload: { new: { id: SESSION_ROW_ID, data: nextState, version: nextVersion, updated_at: now, updated_by: user.id } }
    });
  }
  sendJson(response, 200, { restored: true, alreadyPresent: Boolean(existingSession), sessionId: id });
}

async function handleStorage(request, response, url) {
  const bucket = url.searchParams.get("bucket") || "";
  const objectPath = url.searchParams.get("path") || "";
  if (url.pathname === "/api/storage/upload" && request.method === "POST") {
    const user = requireUser(request).user;
    if (!["stock-opname-workbooks", "stock-opname-chat-attachments", "stock-opname-app-downloads"].includes(bucket)) {
      throw new ApiError(400, "Bucket file tidak dikenal.");
    }
    if (bucket === "stock-opname-app-downloads") requireResourceAdmin(user);
    if (bucket === "stock-opname-chat-attachments" && !objectPath.startsWith(`${user.id}/`)) {
      throw new ApiError(403, "Lampiran chat hanya dapat diunggah untuk akun yang sedang login.", "42501");
    }
    const contentType = String(request.headers["content-type"] || "application/octet-stream").slice(0, 200);
    const raw = await readBody(request, MAX_FILE_BYTES);
    if (!raw.length) throw new ApiError(400, "File kosong.");
    const target = safeFilePath(bucket, objectPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = db.prepare("SELECT created_by FROM stored_files WHERE bucket = ? AND object_path = ?").get(bucket, objectPath);
    if (existing && request.headers["x-storage-upsert"] !== "true") throw new ApiError(409, "File dengan nama tersebut sudah ada.");
    if (existing && existing.created_by !== user.id && user.role !== "owner" && bucket !== "stock-opname-app-downloads") {
      throw new ApiError(403, "File milik pengguna lain tidak dapat diganti.", "42501");
    }
    fs.writeFileSync(target, raw);
    db.prepare(`
      INSERT INTO stored_files (bucket, object_path, content_type, size, created_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket, object_path) DO UPDATE SET
        content_type = excluded.content_type, size = excluded.size, created_by = excluded.created_by, updated_at = excluded.updated_at
    `).run(bucket, objectPath, contentType, raw.length, user.id, isoNow());
    sendJson(response, 200, { data: { path: objectPath, fullPath: `${bucket}/${objectPath}` } });
    return;
  }
  if (url.pathname === "/api/storage/remove" && request.method === "POST") {
    const user = requireUser(request).user;
    const input = await readJson(request);
    const paths = Array.isArray(input.paths) ? input.paths : [];
    if (paths.length > 200) throw new ApiError(400, "Terlalu banyak file dalam satu permintaan.");
    if (bucket === "stock-opname-app-downloads") requireResourceAdmin(user);
    if (!["stock-opname-workbooks", "stock-opname-chat-attachments", "stock-opname-app-downloads"].includes(bucket)) {
      throw new ApiError(400, "Bucket file tidak dikenal.");
    }
    for (const item of paths) {
      const target = safeFilePath(bucket, item);
      const file = db.prepare("SELECT created_by FROM stored_files WHERE bucket = ? AND object_path = ?").get(bucket, item);
      if (!file) continue;
      const isChatOwner = bucket === "stock-opname-chat-attachments" && String(item).startsWith(`${user.id}/`);
      if (file && user.role !== "owner" && !isChatOwner && file.created_by !== user.id) {
        throw new ApiError(403, "File milik pengguna lain tidak dapat dihapus.", "42501");
      }
      try {
        fs.unlinkSync(target);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      db.prepare("DELETE FROM stored_files WHERE bucket = ? AND object_path = ?").run(bucket, item);
    }
    sendJson(response, 200, { data: paths });
    return;
  }
  if (url.pathname === "/api/storage/signed-url" && request.method === "POST") {
    requireUser(request);
    const input = await readJson(request);
    const target = safeFilePath(input.bucket, input.path);
    if (!fs.existsSync(target)) throw new ApiError(404, "File tidak ditemukan.");
    const lifetime = Math.min(60 * 60 * 1000, Math.max(1000, Number(input.expiresIn || 60) * 1000));
    const ticket = crypto.randomBytes(24).toString("base64url");
    signedFileTickets.set(ticket, {
      bucket: input.bucket,
      path: input.path,
      download: typeof input.download === "string" ? input.download : "",
      expiresAt: Date.now() + lifetime
    });
    sendJson(response, 200, { data: { signedUrl: `/api/storage/download?ticket=${encodeURIComponent(ticket)}` } });
    return;
  }
  if (url.pathname === "/api/storage/download" && (request.method === "GET" || request.method === "HEAD")) {
    const ticket = signedFileTickets.get(url.searchParams.get("ticket") || "");
    if (!ticket || ticket.expiresAt <= Date.now()) throw new ApiError(403, "Tautan file sudah kedaluwarsa.");
    sendStoredFile(response, ticket.bucket, ticket.path, ticket.download, request.method === "HEAD");
    return;
  }
  if (url.pathname === "/api/storage/public" && (request.method === "GET" || request.method === "HEAD")) {
    if (bucket !== "stock-opname-app-downloads" || objectPath !== "latest.apk") throw new ApiError(404, "File publik tidak ditemukan.");
    sendStoredFile(response, bucket, objectPath, url.searchParams.get("download") || "", request.method === "HEAD");
    return;
  }
  if (url.pathname === "/api/storage/download-authenticated" && (request.method === "GET" || request.method === "HEAD")) {
    requireUser(request);
    sendStoredFile(response, bucket, objectPath, "", request.method === "HEAD");
    return;
  }
  throw new ApiError(404, "Rute file lokal tidak ditemukan.");
}

function sendStoredFile(response, bucket, objectPath, downloadName = "", headOnly = false) {
  const target = safeFilePath(bucket, objectPath);
  const file = db.prepare("SELECT content_type, size FROM stored_files WHERE bucket = ? AND object_path = ?")
    .get(bucket, objectPath);
  if (!file || !fs.existsSync(target)) throw new ApiError(404, "File tidak ditemukan.");
  const safeName = String(downloadName || path.basename(objectPath)).replace(/["\r\n]/g, "_");
  response.writeHead(200, {
    "Content-Type": file.content_type || "application/octet-stream",
    "Content-Length": file.size,
    "Content-Disposition": `inline; filename="${safeName}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff"
  });
  if (headOnly) response.end();
  else fs.createReadStream(target).pipe(response);
}

async function handleRpc(request, response, name) {
  const user = requireUser(request).user;
  if (name === "list_stock_opname_chat_mentions") {
    const users = db.prepare("SELECT username FROM users WHERE disabled = 0 ORDER BY username COLLATE NOCASE").all();
    sendJson(response, 200, { data: users });
    return;
  }
  if (name === "purge_stock_opname_session_audit") {
    requireResourceAdmin(user);
    const input = await readJson(request);
    const sessionId = String(input.p_session_id || "").trim();
    if (!sessionId) throw new ApiError(400, "Session ID tidak valid.");
    const result = db.prepare("DELETE FROM audit_events WHERE session_id = ?").run(sessionId);
    sendJson(response, 200, { data: Number(result.changes) });
    return;
  }
  throw new ApiError(404, `RPC ${name} tidak ditemukan.`);
}

async function handleAuth(request, response, pathname) {
  if (pathname === "/api/auth/session" && request.method === "POST") {
    const input = await readJson(request);
    const session = findSession(input.access_token);
    if (!session) throw new ApiError(401, "Sesi login tidak berlaku.", "AUTH_REQUIRED");
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
    sendJson(response, 200, { data: { session: { access_token: input.access_token, refresh_token: input.access_token, expires_at: Math.floor(new Date(session.user.expires_at).getTime() / 1000), user: publicUser(user) } } });
    return;
  }
  if (pathname === "/api/auth/sign-out" && request.method === "POST") {
    const session = requireUser(request);
    db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(session.tokenHash);
    sendJson(response, 200, { error: null });
    return;
  }
  if (pathname === "/api/auth/password" && request.method === "PATCH") {
    const session = requireUser(request);
    const input = await readJson(request);
    if (typeof input.password !== "string" || input.password.length < 8) throw new ApiError(400, "Password harus terdiri dari minimal 8 karakter.");
    const { salt, hash } = hashPassword(input.password);
    db.prepare("UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 0 WHERE id = ?")
      .run(salt, hash, session.user.id);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
    sendJson(response, 200, { data: { user: publicUser(user) } });
    return;
  }
  throw new ApiError(404, "Rute autentikasi tidak ditemukan.");
}

async function handleRealtime(request, response, url) {
  if (url.pathname === "/api/realtime/ticket" && request.method === "POST") {
    const user = requireUser(request).user;
    const input = await readJson(request);
    sendJson(response, 200, { ticket: createStreamTicket(user, String(input.channel || "")) });
    return;
  }
  if (url.pathname === "/api/realtime/events" && request.method === "GET") {
    const ticketValue = url.searchParams.get("ticket") || "";
    const ticket = streamTickets.get(ticketValue);
    streamTickets.delete(ticketValue);
    if (!ticket || ticket.expiresAt <= Date.now()) throw new ApiError(401, "Tiket realtime tidak berlaku.");
    const id = crypto.randomUUID();
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write("event: ready\ndata: {}\n\n");
    liveStreams.set(id, { id, channel: ticket.channel, userId: ticket.userId, response, presence: null });
    if (ticket.channel === PRESENCE_CHANNEL) {
      const users = [...presenceUsers.values()].filter((item) => item.channel === ticket.channel).map((item) => item.user);
      response.write(`event: presence\ndata: ${JSON.stringify({ event: "sync", users })}\n\n`);
    }
    const heartbeat = setInterval(() => {
      if (!response.destroyed) response.write(": keep-alive\n\n");
    }, 20_000);
    request.on("close", () => {
      clearInterval(heartbeat);
      const stream = liveStreams.get(id);
      liveStreams.delete(id);
      if (stream?.presence?.key) {
        presenceUsers.delete(stream.presence.key);
        broadcastPresence("leave", ticket.channel);
      }
    });
    return;
  }
  if (url.pathname === "/api/realtime/presence" && request.method === "POST") {
    const auth = requireUser(request);
    const input = await readJson(request);
    const stream = [...liveStreams.values()].find((item) => item.userId === auth.user.id && item.channel === PRESENCE_CHANNEL);
    if (!stream) throw new ApiError(409, "Presence channel belum tersambung.");
    const user = {
      username: String(input.username || auth.user.username).slice(0, 60),
      name: String(input.name || auth.user.username).slice(0, 60),
      userId: auth.user.id
    };
    stream.presence = { key: auth.user.id, user };
    presenceUsers.set(auth.user.id, { channel: PRESENCE_CHANNEL, user });
    broadcastPresence("sync", PRESENCE_CHANNEL);
    return sendJson(response, 200, { status: "ok" });
  }
  if (url.pathname === "/api/realtime/presence" && request.method === "DELETE") {
    const auth = requireUser(request);
    const stream = [...liveStreams.values()].find((item) => item.userId === auth.user.id && item.channel === PRESENCE_CHANNEL);
    if (stream?.presence?.key) presenceUsers.delete(stream.presence.key);
    broadcastPresence("sync", PRESENCE_CHANNEL);
    return sendJson(response, 200, { status: "ok" });
  }
  throw new ApiError(404, "Rute realtime tidak ditemukan.");
}

function broadcastPresence(event, channel) {
  const users = [...presenceUsers.values()].filter((item) => item.channel === channel).map((item) => item.user);
  emit(channel, { type: "presence", payload: { event, users } });
}

async function publishPendingArchives() {
  if (process.env.ENABLE_SUPABASE_ARCHIVE_SYNC !== "true") return;
  let config;
  try {
    config = getArchiveSyncConfiguration();
  } catch (error) {
    console.error(`Archive sync disabled: ${error.message}`);
    return;
  }
  const pending = db.prepare(`
    SELECT archive_outbox.archive_id, local_archives.workspace_name, local_archives.finished_at, local_archives.payload
    FROM archive_outbox JOIN local_archives ON local_archives.id = archive_outbox.archive_id
    WHERE archive_outbox.status = 'pending'
    ORDER BY archive_outbox.updated_at LIMIT 10
  `).all();
  for (const archive of pending) {
    try {
      const session = JSON.parse(archive.payload);
      for (const workbook of session.workbooks || []) {
        const localPath = safeFilePath("stock-opname-workbooks", workbook.storagePath);
        const fileRow = db.prepare("SELECT content_type FROM stored_files WHERE bucket = ? AND object_path = ?")
          .get("stock-opname-workbooks", workbook.storagePath);
        if (!fileRow || !fs.existsSync(localPath)) throw new Error(`workbook ${workbook.storagePath} is missing locally`);
        const contents = fs.readFileSync(localPath);
        if (contents.length > MAX_FILE_BYTES) throw new Error(`workbook ${workbook.storagePath} exceeds the file size limit`);
        const uploadedFile = await requestSupabaseArchive(config, supabaseStorageObjectPath("stock-opname-archives", workbook.storagePath), {
          method: "POST",
          headers: {
            "Content-Type": fileRow.content_type || workbook.contentType || "application/octet-stream",
            "x-upsert": "true"
          },
          body: contents,
          signal: AbortSignal.timeout(20_000)
        });
        await uploadedFile.body?.cancel();
      }
      const uploadedArchive = await requestSupabaseArchive(config, "/rest/v1/stock_opname_archives?on_conflict=id", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify([{
          id: archive.archive_id,
          workspace_name: archive.workspace_name,
          finished_at: archive.finished_at,
          payload: session
        }])
      });
      await uploadedArchive.body?.cancel();
      db.prepare("UPDATE archive_outbox SET status = 'synced', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE archive_id = ?")
        .run(isoNow(), archive.archive_id);
    } catch (error) {
      db.prepare("UPDATE archive_outbox SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE archive_id = ?")
        .run(String(error.message || "Archive sync failed").slice(0, 500), isoNow(), archive.archive_id);
      console.error(`Archive ${archive.archive_id} could not be uploaded; it remains in the local outbox.`);
    }
  }
}

function serveStatic(request, response, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") throw new ApiError(405, "Method tidak diizinkan.");
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new ApiError(400, "Path tidak valid.");
  }
  const relative = decoded === "/" ? "index.html" : decoded.slice(1);
  const target = path.resolve(ROOT, relative);
  if (!target.startsWith(`${ROOT}${path.sep}`) || relative.split(/[\\/]/).some((part) => part.startsWith("."))) {
    throw new ApiError(404, "File tidak ditemukan.");
  }
  const allowedRootFile = new Set(["index.html", "local-backend-client.js", "favicon.ico", "site.webmanifest"]);
  const isAllowedAsset = target.startsWith(`${path.join(ROOT, "assets")}${path.sep}`);
  if (!allowedRootFile.has(relative) && !isAllowedAsset) throw new ApiError(404, "File tidak ditemukan.");
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (error) {
    if (error.code === "ENOENT") throw new ApiError(404, "File tidak ditemukan.");
    throw error;
  }
  if (!stat.isFile()) throw new ApiError(404, "File tidak ditemukan.");
  const ext = path.extname(target).toLowerCase();
  const contentType = ({
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json"
  })[ext] || "application/octet-stream";
  response.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff"
  });
  if (request.method === "HEAD") response.end();
  else fs.createReadStream(target).pipe(response);
}

async function route(request, response) {
  if (!applyCors(request, response)) {
    sendJson(response, 403, { message: "Origin tidak diizinkan.", code: "ORIGIN_NOT_ALLOWED" });
    return;
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (url.pathname === "/api/health" && request.method === "GET") {
      sendJson(response, 200, { status: "ok", ownerConfigured: Boolean(db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) });
    } else if (url.pathname === "/api/table" && request.method === "POST") {
      await handleTableRequest(request, response);
    } else if (url.pathname.startsWith("/api/functions/") && request.method === "POST") {
      const name = decodeURIComponent(url.pathname.slice("/api/functions/".length));
      await handleFunction(request, response, name);
    } else if (url.pathname.startsWith("/api/rpc/") && request.method === "POST") {
      const name = decodeURIComponent(url.pathname.slice("/api/rpc/".length));
      await handleRpc(request, response, name);
    } else if (url.pathname.startsWith("/api/storage/")) {
      await handleStorage(request, response, url);
    } else if (url.pathname.startsWith("/api/auth/")) {
      await handleAuth(request, response, url.pathname);
    } else if (url.pathname.startsWith("/api/realtime/")) {
      await handleRealtime(request, response, url);
    } else {
      serveStatic(request, response, url.pathname);
    }
  } catch (error) {
    sendApiError(response, error);
  }
}

function createOwner() {
  if (db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) {
    throw new Error("Owner sudah dibuat. Perintah ini hanya dapat dijalankan satu kali.");
  }
  const username = String(process.argv[3] || "indra").trim().toLowerCase();
  if (username !== "indra") throw new Error("Akun Owner awal harus menggunakan username indra.");
  const password = makeTemporaryPassword();
  createUser(username, password, "owner", true);
  console.log(`Owner lokal dibuat: ${username}`);
  console.log(`Password sementara (simpan sekarang, tampil sekali): ${password}`);
  console.log("Login lalu ganti password saat diminta.");
}

function startServer(options = {}) {
  const host = options.host || process.env.LOCAL_BACKEND_HOST || "127.0.0.1";
  const port = options.port === undefined ? Number(process.env.LOCAL_BACKEND_PORT || 8080) : options.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("LOCAL_BACKEND_PORT tidak valid.");
  const isLoopbackHost = ["127.0.0.1", "::1", "localhost"].includes(host);
  const pfxPath = process.env.LOCAL_BACKEND_PFX_PATH;
  if (!isLoopbackHost && !pfxPath) {
    throw new Error("Akses jaringan memerlukan sertifikat HTTPS. Jalankan scripts/setup-local-lan.ps1 terlebih dahulu.");
  }
  const handler = (request, response) => void route(request, response);
  const server = pfxPath
    ? https.createServer({
      pfx: fs.readFileSync(path.resolve(ROOT, pfxPath)),
      passphrase: process.env.LOCAL_BACKEND_PFX_PASSPHRASE || ""
    }, handler)
    : http.createServer(handler);
  server.listen(port, host, () => {
    const protocol = pfxPath ? "https" : "http";
    console.log(`Stock Opname local backend listening at ${protocol}://${host}:${server.address().port}`);
    if (!isLoopbackHost) {
      console.log(`Open https://${host}:${server.address().port} from devices on the same network.`);
    }
    console.log(`Data directory: ${DATA_DIR}`);
    console.log(process.env.ENABLE_SUPABASE_ARCHIVE_SYNC === "true"
      ? "Supabase archive sync is enabled by configuration."
      : "Supabase archive sync is disabled. Set ENABLE_SUPABASE_ARCHIVE_SYNC=true to enable.");
  });
  const archiveTimer = setInterval(() => void publishPendingArchives(), 60_000);
  server.on("close", () => {
    clearInterval(archiveTimer);
    db.close();
  });
  return server;
}

if (require.main === module) {
  if (process.argv[2] === "create-owner") {
    try {
      createOwner();
      db.close();
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
    const port = Number(process.env.LOCAL_BACKEND_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("LOCAL_BACKEND_PORT tidak valid.");
    startServer({ port });
  }
}

module.exports = { createUser, db, publishPendingArchives, startServer };
