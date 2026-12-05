(() => {
  const AUTH_STORAGE_KEY = "stock-opname-auth-session";
  const SERVER_URL_KEY = "stock-opname-server-url";
  const authListeners = new Set();

  function getServerUrl() {
    try {
      const configured = localStorage.getItem(SERVER_URL_KEY);
      return configured ? new URL(configured).origin : location.origin;
    } catch (error) {
      console.error("Alamat server lokal tersimpan tidak valid:", error);
      return location.origin;
    }
  }

  function apiUrl(path) {
    return `${getServerUrl()}${path}`;
  }

  function setServerUrl(value) {
    const url = new URL(String(value || "").trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
      || url.search || url.hash || url.pathname !== "/") {
      throw new Error("Masukkan alamat server tanpa path, query, atau kredensial.");
    }
    localStorage.setItem(SERVER_URL_KEY, url.origin);
    return url.origin;
  }

  function readSession(storage) {
    try {
      const raw = storage.getItem(AUTH_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      console.error("Sesi lokal tidak dapat dibaca:", error);
      return null;
    }
  }

  function saveSession(storage, session) {
    try {
      if (session) storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
      else storage.removeItem(AUTH_STORAGE_KEY);
    } catch (error) {
      console.error("Sesi lokal tidak dapat disimpan:", error);
      throw error;
    }
  }

  async function fetchJson(path, options = {}, token = "") {
    const headers = new Headers(options.headers || {});
    if (options.body && !(options.body instanceof Blob) && typeof options.body !== "string") {
      headers.set("Content-Type", "application/json");
      options.body = JSON.stringify(options.body);
    }
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(apiUrl(path), { ...options, headers, cache: "no-store" });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    if (!response.ok) {
      const error = new Error(data?.message || `Local server returned HTTP ${response.status}`);
      error.status = response.status;
      error.code = data?.code || "LOCAL_API_ERROR";
      error.responseData = data;
      throw error;
    }
    return data;
  }

  function resultError(error) {
    return error ? { message: error.message, code: error.code, status: error.status } : null;
  }

  class LocalQuery {
    constructor(client, table) {
      this.client = client;
      this.table = table;
      this.action = "select";
      this.values = null;
      this.columns = "*";
      this.withCount = false;
      this.singleResult = false;
      this.filters = [];
      this.orders = [];
      this.start = 0;
      this.end = 49;
      this.signal = null;
      this.promise = null;
    }

    select(columns = "*", options = {}) {
      this.columns = columns;
      this.withCount = options.count === "exact";
      return this;
    }

    insert(values) {
      this.action = "insert";
      this.values = values;
      return this;
    }

    update(values) {
      this.action = "update";
      this.values = values;
      return this;
    }

    eq(field, value) { return this.addFilter(field, "eq", value); }
    neq(field, value) { return this.addFilter(field, "neq", value); }
    ilike(field, value) { return this.addFilter(field, "ilike", value); }
    gte(field, value) { return this.addFilter(field, "gte", value); }
    lt(field, value) { return this.addFilter(field, "lt", value); }

    addFilter(field, op, value) {
      this.filters.push({ field, op, value });
      return this;
    }

    order(field, options = {}) {
      this.orders.push({ field, ascending: options.ascending !== false });
      return this;
    }

    range(start, end) {
      this.start = start;
      this.end = end;
      return this;
    }

    abortSignal(signal) {
      this.signal = signal;
      return this;
    }

    single() {
      this.singleResult = true;
      return this.execute();
    }

    maybeSingle() {
      this.singleResult = true;
      return this.execute();
    }

    then(resolve, reject) {
      return this.execute().then(resolve, reject);
    }

    execute() {
      if (this.promise) return this.promise;
      this.promise = this.run();
      return this.promise;
    }

    async run() {
      const current = this.client.currentSession();
      if (!current?.access_token) {
        return { data: null, error: { message: "Sesi login tidak berlaku.", status: 401, code: "AUTH_REQUIRED" }, count: null };
      }
      try {
        const result = await fetchJson("/api/table", {
          method: "POST",
          body: {
            table: this.table,
            action: this.action,
            values: this.values,
            columns: this.columns,
            withCount: this.withCount,
            single: this.singleResult,
            filters: this.filters,
            orders: this.orders,
            start: this.start,
            end: this.end
          },
          signal: this.signal
        }, current.access_token);
        let data = result.data;
        if (this.singleResult && Array.isArray(data)) data = data[0] || null;
        return { data, error: null, count: this.withCount ? result.count : null };
      } catch (error) {
        return { data: null, error: resultError(error), count: null };
      }
    }
  }

  class LocalStorageBucket {
    constructor(client, bucket) {
      this.client = client;
      this.bucket = bucket;
    }

    async upload(objectPath, file, options = {}) {
      try {
        const session = this.client.currentSession();
        if (!session?.access_token) throw new Error("Sesi login tidak berlaku.");
        const contentType = options.contentType || file.type || "application/octet-stream";
        const result = await fetchJson(`/api/storage/upload?bucket=${encodeURIComponent(this.bucket)}&path=${encodeURIComponent(objectPath)}`, {
          method: "POST",
          body: file,
          headers: {
            "Content-Type": contentType,
            "X-Storage-Upsert": options.upsert ? "true" : "false"
          }
        }, session.access_token);
        return result;
      } catch (error) {
        return { data: null, error: resultError(error) };
      }
    }

    async remove(paths) {
      try {
        const session = this.client.currentSession();
        const result = await fetchJson(`/api/storage/remove?bucket=${encodeURIComponent(this.bucket)}`, {
          method: "POST",
          body: { paths }
        }, session?.access_token || "");
        return { data: result.data, error: null };
      } catch (error) {
        return { data: null, error: resultError(error) };
      }
    }

    async createSignedUrl(objectPath, expiresIn = 60, options = {}) {
      try {
        const session = this.client.currentSession();
        const result = await fetchJson("/api/storage/signed-url", {
          method: "POST",
          body: { bucket: this.bucket, path: objectPath, expiresIn, download: options.download || "" }
        }, session?.access_token || "");
        if (result.data?.signedUrl?.startsWith("/")) result.data.signedUrl = apiUrl(result.data.signedUrl);
        return result;
      } catch (error) {
        return { data: null, error: resultError(error) };
      }
    }

    async download(objectPath) {
      try {
        const session = this.client.currentSession();
        const response = await fetch(apiUrl(`/api/storage/download-authenticated?bucket=${encodeURIComponent(this.bucket)}&path=${encodeURIComponent(objectPath)}`), {
          headers: { Authorization: `Bearer ${session?.access_token || ""}` },
          cache: "no-store"
        });
        if (!response.ok) {
          const errorBody = await response.json().catch(() => ({}));
          throw Object.assign(new Error(errorBody.message || `Local server returned HTTP ${response.status}`), {
            status: response.status,
            code: errorBody.code || "LOCAL_API_ERROR"
          });
        }
        return { data: await response.blob(), error: null };
      } catch (error) {
        return { data: null, error: resultError(error) };
      }
    }
  }

  class LocalChannel {
    constructor(client, name, config = {}) {
      this.client = client;
      this.name = name;
      this.config = config;
      this.handlers = [];
      this.source = null;
      this.presence = {};
      this.subscribed = false;
      this.reconnectTimer = null;
      this.reconnectAttempts = 0;
      this.statusCallback = null;
      this.closed = false;
    }

    on(type, filter, callback) {
      this.handlers.push({ type, filter: filter || {}, callback });
      return this;
    }

    presenceState() {
      return this.presence;
    }

    async track(payload) {
      const session = this.client.currentSession();
      try {
        await fetchJson("/api/realtime/presence", {
          method: "POST",
          body: { username: payload.username, name: payload.name }
        }, session?.access_token || "");
        return "ok";
      } catch (error) {
        console.error("Presence lokal gagal diperbarui:", error);
        return "error";
      }
    }

    async subscribe(callback) {
      this.closed = false;
      this.statusCallback = callback;
      try {
        await this.connect();
      } catch (error) {
        callback?.("CHANNEL_ERROR", error);
        this.scheduleReconnect();
      }
      return this;
    }

    async connect() {
      if (this.closed) return;
      const session = this.client.currentSession();
      const ticketData = await fetchJson("/api/realtime/ticket", {
        method: "POST",
        body: { channel: this.name }
      }, session?.access_token || "");
      if (this.closed) return;
      const source = new EventSource(apiUrl(`/api/realtime/events?ticket=${encodeURIComponent(ticketData.ticket)}`));
      this.source = source;
      source.addEventListener("ready", () => {
        if (this.closed || this.source !== source) return;
        this.subscribed = true;
        this.reconnectAttempts = 0;
        this.statusCallback?.("SUBSCRIBED");
      });
      source.addEventListener("postgres_changes", (message) => {
        if (this.closed || this.source !== source) return;
        const payload = JSON.parse(message.data);
        for (const handler of this.handlers) {
          if (handler.type !== "postgres_changes") continue;
          const filter = handler.filter || {};
          if (filter.table && payload.new?.table && payload.new.table !== filter.table) continue;
          if (filter.filter && payload.new?.id !== filter.filter.split("eq.")[1]) continue;
          handler.callback(payload);
        }
      });
      source.addEventListener("presence", (message) => {
        if (this.closed || this.source !== source) return;
        const payload = JSON.parse(message.data);
        const users = Array.isArray(payload.users) ? payload.users : [];
        this.presence = Object.fromEntries(users.map((user) => [user.userId || user.username, [user]]));
        for (const handler of this.handlers) {
          if (handler.type === "presence" && (!handler.filter?.event || handler.filter.event === payload.event)) {
            handler.callback();
          }
        }
      });
      source.onerror = () => {
        if (this.closed || this.source !== source) return;
        source.close();
        this.source = null;
        this.subscribed = false;
        this.statusCallback?.("CHANNEL_ERROR", new Error("Koneksi realtime lokal gagal."));
        this.scheduleReconnect();
      };
    }

    scheduleReconnect() {
      if (this.closed || this.reconnectTimer) return;
      const delay = Math.min(10_000, 1000 * (2 ** Math.min(this.reconnectAttempts, 4)));
      this.reconnectAttempts += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect().catch((error) => {
          this.statusCallback?.("CHANNEL_ERROR", error);
          this.scheduleReconnect();
        });
      }, delay);
    }

    async unsubscribe() {
      this.closed = true;
      this.statusCallback = null;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.source?.close();
      this.source = null;
      this.subscribed = false;
      if (this.name === "online-users:stock-opname-team") {
        const session = this.client.currentSession();
        try {
          await fetchJson("/api/realtime/presence", {
            method: "DELETE",
            body: {}
          }, session?.access_token || "");
        } catch (error) {
          console.warn("Presence lokal gagal ditutup:", error);
        }
      }
      return "ok";
    }
  }

  class LocalBackendClient {
    constructor(options = {}) {
      this.authStorage = options.auth?.storage || window.localStorage;
      this.listeners = authListeners;
      this.auth = {
        getSession: async () => {
          const current = readSession(this.authStorage);
          if (!current?.access_token) return { data: { session: null }, error: null };
          try {
            const result = await fetchJson("/api/auth/session", {
              method: "POST",
              body: { access_token: current.access_token }
            });
            saveSession(this.authStorage, result.data.session);
            return { data: result.data, error: null };
          } catch (error) {
            saveSession(this.authStorage, null);
            return { data: { session: null }, error: resultError(error) };
          }
        },
        setSession: async ({ access_token }) => {
          try {
            const result = await fetchJson("/api/auth/session", {
              method: "POST",
              body: { access_token }
            });
            saveSession(this.authStorage, result.data.session);
            this.emitAuth("SIGNED_IN", result.data.session);
            return { data: result.data, error: null };
          } catch (error) {
            return { data: { session: null }, error: resultError(error) };
          }
        },
        signOut: async () => {
          const current = this.currentSession();
          try {
            if (current?.access_token) {
              await fetchJson("/api/auth/sign-out", { method: "POST", body: {} }, current.access_token);
            }
            saveSession(this.authStorage, null);
            this.emitAuth("SIGNED_OUT", null);
            return { error: null };
          } catch (error) {
            return { error: resultError(error) };
          }
        },
        updateUser: async ({ password }) => {
          const current = this.currentSession();
          try {
            const result = await fetchJson("/api/auth/password", {
              method: "PATCH",
              body: { password }
            }, current?.access_token || "");
            const session = { ...current, user: result.data.user };
            saveSession(this.authStorage, session);
            return { data: { user: result.data.user }, error: null };
          } catch (error) {
            return { data: { user: null }, error: resultError(error) };
          }
        },
        onAuthStateChange: (callback) => {
          this.listeners.add(callback);
          return { data: { subscription: { unsubscribe: () => this.listeners.delete(callback) } } };
        }
      };
      this.functions = {
        invoke: async (name, options = {}) => {
          const current = this.currentSession();
          try {
            const data = await fetchJson(`/api/functions/${encodeURIComponent(name)}`, {
              method: "POST",
              body: options.body || {}
            }, current?.access_token || "");
            return { data, error: null };
          } catch (error) {
            if (!Number.isInteger(error.status)) {
              return {
                data: { error: error.message },
                error: { name: "FunctionsFetchError", message: error.message, context: null }
              };
            }
            const response = new Response(JSON.stringify({ error: error.responseData?.message || error.message }), {
              status: error.status,
              headers: { "Content-Type": "application/json" }
            });
            return {
              data: error.responseData || { error: error.message },
              error: { name: "FunctionsHttpError", message: error.message, context: response }
            };
          }
        }
      };
      this.storage = {
        from: (bucket) => new LocalStorageBucket(this, bucket)
      };
    }

    currentSession() {
      return readSession(this.authStorage);
    }

    emitAuth(event, session) {
      for (const listener of this.listeners) {
        try {
          listener(event, session);
        } catch (error) {
          console.error("Local auth listener failed:", error);
        }
      }
    }

    from(table) {
      return new LocalQuery(this, table);
    }

    rpc(name, args = {}) {
      return (async () => {
        try {
          const session = this.currentSession();
          const result = await fetchJson(`/api/rpc/${encodeURIComponent(name)}`, {
            method: "POST",
            body: args
          }, session?.access_token || "");
          return { data: result.data, error: null };
        } catch (error) {
          return { data: null, error: resultError(error) };
        }
      })();
    }

    channel(name, config) {
      return new LocalChannel(this, name, config);
    }

    async removeChannel(channel) {
      return channel.unsubscribe();
    }

  }

  window.stockOpnameBackend = {
    createClient: (options) => new LocalBackendClient(options),
    apiUrl,
    getServerUrl,
    setServerUrl
  };
})();
