const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const test = require("node:test");

const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-opname-local-test-"));
process.env.STOCK_OPNAME_DATA_DIR = dataDirectory;
process.env.ENABLE_SUPABASE_ARCHIVE_SYNC = "false";
process.env.LOCAL_BACKEND_PFX_PATH = "";

const { createUser, db, startServer } = require("../local-server");

test("local backend authenticates users, protects sessions, and keeps completed archives local", async (t) => {
  assert.throws(
    () => startServer({ host: "0.0.0.0", port: 0 }),
    /Akses jaringan memerlukan sertifikat HTTPS/
  );
  const owner = createUser("indra", "owner-pass-123", "owner", false);
  const server = startServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
    if (db.isOpen) db.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const pageResponse = await fetch(baseUrl);
  const pageHtml = await pageResponse.text();
  assert.equal(pageResponse.status, 200);
  assert.match(pageHtml, /local-backend-client\.js/);
  assert.doesNotMatch(pageHtml, /supabase\.co/i);

  async function request(route, { method = "GET", token = "", body } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json();
    return { response, data };
  }

  const { data: login } = await request("/api/functions/login-with-username", {
    method: "POST",
    body: { action: "sign-in", username: "indra", password: "owner-pass-123" }
  });
  assert.ok(login.access_token);
  const ownerToken = login.access_token;
  const { data: ownerSession } = await request("/api/auth/session", {
    method: "POST",
    body: { access_token: ownerToken }
  });
  assert.equal(ownerSession.data.session.user.id, owner.id);

  const { data: createdStaff } = await request("/api/functions/admin-users", {
    method: "POST",
    token: ownerToken,
    body: { action: "create", username: "staf" }
  });
  assert.ok(createdStaff.temporaryPassword);
  const { data: initialLogin } = await request("/api/functions/login-with-username", {
    method: "POST",
    body: { action: "sign-in", username: "staf", password: createdStaff.temporaryPassword }
  });
  assert.equal(initialLogin.requires_password_change, true);
  const { data: changedPassword } = await request("/api/functions/login-with-username", {
    method: "POST",
    body: {
      action: "change-initial-password",
      username: "staf",
      temporaryPassword: createdStaff.temporaryPassword,
      password: "staff-pass-123"
    }
  });
  assert.ok(changedPassword.access_token);

  const workspaceId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const initialState = {
    resources: { brands: [], picNames: [], androidApp: null },
    workspaces: [{
      id: workspaceId,
      name: "Trial",
      month: "DECEMBER",
      period: "Week 1",
      picNames: ["staf"],
      startedAt: new Date().toISOString(),
      scheduleOwnerUserId: owner.id,
      scheduleOwnerUsername: "indra",
      data: {
        activeSession: { id: sessionId, status: "active", createdByUserId: owner.id, createdByUsername: "indra" },
        products: [{ id: "product-1", sku: "SKU-1", count: 0 }],
        scanEvents: [],
        manualEntries: [],
        pjEntries: [],
        inboundEntries: [],
        historyEvents: [],
        workbookFiles: []
      }
    }],
    sessions: [],
    chatMessages: [],
    chatArchiveMessages: [],
    chatReadAt: {},
    historyEvents: []
  };
  const { response: inserted } = await request("/api/table", {
    method: "POST",
    token: ownerToken,
    body: { table: "stock_opname_state", action: "insert", values: { id: "stock-opname-team", data: initialState } }
  });
  assert.equal(inserted.status, 200);

  const staffToken = changedPassword.access_token;
  const picUpdate = structuredClone(initialState);
  picUpdate.workspaces[0].data.products[0].count = 1;
  const { response: picSaved } = await request("/api/table", {
    method: "POST",
    token: staffToken,
    body: {
      table: "stock_opname_state",
      action: "update",
      values: { data: picUpdate },
      filters: [
        { field: "id", op: "eq", value: "stock-opname-team" },
        { field: "version", op: "eq", value: 1 }
      ]
    }
  });
  assert.equal(picSaved.status, 200);

  const unauthorizedResourceEdit = structuredClone(picUpdate);
  unauthorizedResourceEdit.resources.brands.push("No access");
  const { response: denied } = await request("/api/table", {
    method: "POST",
    token: staffToken,
    body: {
      table: "stock_opname_state",
      action: "update",
      values: { data: unauthorizedResourceEdit },
      filters: [
        { field: "id", op: "eq", value: "stock-opname-team" },
        { field: "version", op: "eq", value: 2 }
      ]
    }
  });
  assert.equal(denied.status, 403);

  const completedState = structuredClone(picUpdate);
  const completedSnapshot = structuredClone(completedState.workspaces[0].data);
  completedSnapshot.activeSession.status = "completed";
  completedSnapshot.activeSession.finishedAt = new Date().toISOString();
  completedState.sessions.push({
    id: sessionId,
    status: "completed",
    workspaceId,
    workspaceName: "Trial",
    createdByUserId: owner.id,
    finishedAt: completedSnapshot.activeSession.finishedAt,
    snapshot: completedSnapshot
  });
  const { response: archived } = await request("/api/table", {
    method: "POST",
    token: ownerToken,
    body: {
      table: "stock_opname_state",
      action: "update",
      values: { data: completedState },
      filters: [
        { field: "id", op: "eq", value: "stock-opname-team" },
        { field: "version", op: "eq", value: 2 }
      ]
    }
  });
  assert.equal(archived.status, 200);
  const archiveRow = db.prepare("SELECT status FROM archive_outbox WHERE archive_id = ?").get(sessionId);
  assert.equal(archiveRow.status, "pending");

  const { response: storageResponse, data: storageData } = await request("/api/functions/admin-storage", {
    method: "POST",
    token: ownerToken,
    body: {}
  });
  assert.equal(storageResponse.status, 200);
  assert.equal(storageData.usage.archives.pending, 1);
  assert.equal(storageData.usage.archives.synced, 0);
  assert.equal(storageData.usage.archiveSyncEnabled, false);
});
