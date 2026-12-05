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
process.env.LOCAL_BACKEND_ALLOWED_ORIGINS = "https://localhost";

const { createUser, db, publishPendingArchives, startServer } = require("../local-server");

test("local backend authenticates users and uploads/restores completed archives through mocked Supabase", async (t) => {
  assert.throws(
    () => startServer({ host: "0.0.0.0", port: 0 }),
    /Akses jaringan memerlukan sertifikat HTTPS/
  );
  const owner = createUser("indra", "owner-pass-123", "owner", false);
  const server = startServer({ host: "127.0.0.1", port: 0 });
  const realtimeReaders = [];
  t.after(async () => {
    await Promise.all(realtimeReaders.map((reader) => reader.cancel().catch(() => {})));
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
  assert.match(pageHtml, /src="\.\/local-backend-client\.js"/);
  assert.doesNotMatch(pageHtml, /supabase\.co/i);
  const privateNetworkPreflight = await fetch(`${baseUrl}/api/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://www.gjm.is-cool.dev",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Private-Network": "true"
    }
  });
  assert.equal(privateNetworkPreflight.status, 204);
  assert.equal(privateNetworkPreflight.headers.get("access-control-allow-origin"), "https://www.gjm.is-cool.dev");
  assert.equal(privateNetworkPreflight.headers.get("access-control-allow-private-network"), "true");
  const sharedGitHubPagesPreflight = await fetch(`${baseUrl}/api/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://maz-proxy.github.io",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Private-Network": "true"
    }
  });
  assert.equal(sharedGitHubPagesPreflight.status, 403);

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

  async function readSseEvent(stream, eventName, timeoutMs = 2000) {
    const marker = `event: ${eventName}\n`;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const eventStart = stream.buffer.indexOf(marker);
      if (eventStart >= 0) {
        const eventEnd = stream.buffer.indexOf("\n\n", eventStart);
        if (eventEnd >= 0) {
          const event = stream.buffer.slice(eventStart, eventEnd);
          stream.buffer = stream.buffer.slice(eventEnd + 2);
          return event;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for SSE event ${eventName}.`);
      let timeoutId;
      const result = await Promise.race([
        stream.reader.read(),
        new Promise((resolve, reject) => {
          timeoutId = setTimeout(() => reject(new Error(`Timed out waiting for SSE event ${eventName}.`)), remaining);
        })
      ]).finally(() => clearTimeout(timeoutId));
      if (result.done) throw new Error("Realtime stream closed before the expected event.");
      stream.buffer += stream.decoder.decode(result.value, { stream: true });
    }
  }

  async function openRealtimeStream(token) {
    const { response: ticketResponse, data: ticketData } = await request("/api/realtime/ticket", {
      method: "POST",
      token,
      body: { channel: "stock-opname-state:stock-opname-team" }
    });
    assert.equal(ticketResponse.status, 200);
    const response = await fetch(`${baseUrl}/api/realtime/events?ticket=${encodeURIComponent(ticketData.ticket)}`);
    assert.equal(response.status, 200);
    const stream = { reader: response.body.getReader(), buffer: "", decoder: new TextDecoder() };
    realtimeReaders.push(stream.reader);
    await readSseEvent(stream, "ready");
    return stream;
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
  const realtimeStreams = [
    await openRealtimeStream(ownerToken),
    await openRealtimeStream(staffToken)
  ];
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
  for (const stream of realtimeStreams) {
    const event = await readSseEvent(stream, "postgres_changes");
    const dataLine = event.split("\n").find((line) => line.startsWith("data: "));
    const payload = JSON.parse(dataLine.slice("data: ".length));
    assert.equal(payload.new.version, 2);
    assert.equal(payload.new.data.workspaces[0].data.products[0].count, 1);
  }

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

  db.prepare("UPDATE archive_outbox SET status = 'synced' WHERE archive_id = ?").run(sessionId);
  const cloudArchiveId = crypto.randomUUID();
  const cloudFinishedAt = new Date().toISOString();
  const cloudStoragePath = `${workspaceId}/${cloudArchiveId}/source.csv`;
  const cloudWorkbookContents = Buffer.from("sku,count\nSKU-REMOTE,1\n");
  const cloudSession = {
    id: cloudArchiveId,
    status: "completed",
    workspaceId,
    workspaceName: "Cloud backup",
    createdByUserId: owner.id,
    finishedAt: cloudFinishedAt,
    snapshot: {
      activeSession: { id: cloudArchiveId, status: "completed", finishedAt: cloudFinishedAt },
      products: [],
      workbookFiles: []
    },
    workbooks: [{
      name: "source.csv",
      size: cloudWorkbookContents.length,
      contentType: "text/csv",
      storagePath: cloudStoragePath
    }]
  };
  const previousSupabaseEnvironment = {
    ENABLE_SUPABASE_ARCHIVE_SYNC: process.env.ENABLE_SUPABASE_ARCHIVE_SYNC,
    SUPABASE_ARCHIVE_URL: process.env.SUPABASE_ARCHIVE_URL,
    SUPABASE_ARCHIVE_SERVICE_ROLE_KEY: process.env.SUPABASE_ARCHIVE_SERVICE_ROLE_KEY
  };
  process.env.ENABLE_SUPABASE_ARCHIVE_SYNC = "true";
  process.env.SUPABASE_ARCHIVE_URL = "https://test-project.supabase.co";
  process.env.SUPABASE_ARCHIVE_SERVICE_ROLE_KEY = "test-service-role-key";
  const originalFetch = global.fetch;
  const remoteRequests = [];
  global.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.origin !== "https://test-project.supabase.co") return originalFetch(input, options);
    remoteRequests.push({ url, options });
    if (url.pathname === "/rest/v1/stock_opname_archives" && options.method === "POST") {
      return new Response(null, { status: 201 });
    }
    if (url.pathname.startsWith("/storage/v1/object/")) {
      if (options.method === "POST") return new Response(null, { status: 200 });
      return new Response(cloudWorkbookContents, { status: 200, headers: { "content-type": "text/csv" } });
    }
    if (url.pathname === "/rest/v1/stock_opname_archives") {
      if (url.searchParams.has("id")) {
        return new Response(JSON.stringify([{
          id: cloudArchiveId,
          workspace_name: cloudSession.workspaceName,
          finished_at: cloudFinishedAt,
          payload: cloudSession
        }]), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify([{
        id: cloudArchiveId,
        workspace_name: cloudSession.workspaceName,
        finished_at: cloudFinishedAt
      }]), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("Unexpected Supabase request", { status: 500 });
  };
  try {
    const { response: cloudListResponse, data: cloudList } = await request("/api/functions/stock-opname-archives", {
      method: "POST",
      token: staffToken,
      body: { action: "list" }
    });
    assert.equal(cloudListResponse.status, 200);
    assert.equal(cloudList.archives[0].id, cloudArchiveId);

    const { response: staffRestoreResponse } = await request("/api/functions/stock-opname-archives", {
      method: "POST",
      token: staffToken,
      body: { action: "restore", id: cloudArchiveId }
    });
    assert.equal(staffRestoreResponse.status, 403);

    const { response: restoredResponse, data: restoredData } = await request("/api/functions/stock-opname-archives", {
      method: "POST",
      token: ownerToken,
      body: { action: "restore", id: cloudArchiveId }
    });
    assert.equal(restoredResponse.status, 200);
    assert.equal(restoredData.restored, true);
    assert.equal(db.prepare("SELECT status FROM archive_outbox WHERE archive_id = ?").get(cloudArchiveId).status, "synced");
    const restoredState = JSON.parse(db.prepare("SELECT data FROM app_state WHERE id = ?").get("stock-opname-team").data);
    assert.equal(restoredState.sessions.some((session) => session.id === cloudArchiveId), true);
    assert.equal(fs.readFileSync(path.join(dataDirectory, "files", "stock-opname-workbooks", cloudStoragePath), "utf8"), cloudWorkbookContents.toString());

    const uploadStoragePath = `${workspaceId}/${sessionId}/source.csv`;
    const uploadContents = Buffer.from("sku,count\nSKU-LOCAL,2\n");
    const localWorkbookPath = path.join(dataDirectory, "files", "stock-opname-workbooks", uploadStoragePath);
    fs.mkdirSync(path.dirname(localWorkbookPath), { recursive: true });
    fs.writeFileSync(localWorkbookPath, uploadContents);
    db.prepare(`
      INSERT INTO stored_files (bucket, object_path, content_type, size, created_by, updated_at)
      VALUES ('stock-opname-workbooks', ?, 'text/csv', ?, ?, ?)
    `).run(uploadStoragePath, uploadContents.length, owner.id, new Date().toISOString());
    const uploadSession = {
      ...cloudSession,
      id: "archive-upload-test",
      finishedAt: cloudFinishedAt,
      snapshot: {
        ...cloudSession.snapshot,
        activeSession: { id: "archive-upload-test", status: "completed", finishedAt: cloudFinishedAt }
      },
      workbooks: [{
        name: "source.csv",
        size: uploadContents.length,
        contentType: "text/csv",
        storagePath: uploadStoragePath
      }]
    };
    db.prepare(`
      INSERT INTO local_archives (id, workspace_name, finished_at, payload, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(uploadSession.id, uploadSession.workspaceName, cloudFinishedAt, JSON.stringify(uploadSession), cloudFinishedAt);
    db.prepare(`
      INSERT INTO archive_outbox (archive_id, status, attempts, last_error, updated_at)
      VALUES (?, 'pending', 0, NULL, ?)
    `).run(uploadSession.id, cloudFinishedAt);
    await publishPendingArchives();
    assert.equal(db.prepare("SELECT status FROM archive_outbox WHERE archive_id = ?").get(uploadSession.id).status, "synced");
    assert.ok(remoteRequests.some((entry) => entry.url.pathname === `/storage/v1/object/stock-opname-archives/${uploadStoragePath}` && entry.options.method === "POST"));
    assert.ok(remoteRequests.some((entry) => entry.url.pathname === "/rest/v1/stock_opname_archives" && entry.options.method === "POST"));
  } finally {
    global.fetch = originalFetch;
    for (const [name, value] of Object.entries(previousSupabaseEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
