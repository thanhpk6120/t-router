import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { isPlainObject, parseJson, parseJsonObject, stringifyJson } from "../helpers/jsonCol.js";
import { encryptSensitiveFields, decryptSensitiveFields } from "@/lib/atRestCrypto.js";
import { invalidateModelsListCache } from "../../../sse/services/modelsListCache.js";

// List-affecting subset of a connection: only these fields change what
// /v1/models publishes. Health writes (locks, errors, tokens) must NOT
// invalidate the models cache, or every failure storm would thrash it.
function modelsListSignature(conn) {
  const spec = conn?.providerSpecificData || {};
  return JSON.stringify([
    conn?.isActive,
    spec.enabledModels || null,
    spec.prefix || null,
  ]);
}

// MiniMax desktop-lease connections carry no token of their own (the usage
// handler borrows one from the desktop broker), so eligibility is by authType.
const LEASE_AUTH_TYPE = "mcode-lease";

const CATALOG_SCOPE = "providerModels";

export async function readProviderCatalogs(providers) {
  const catalogs = new Map();
  if (!providers.size) return catalogs;
  const db = await getAdapter();
  const rows = providers.size === 1
    ? db.all("SELECT key, value FROM kv WHERE scope = ? AND key = ?", [CATALOG_SCOPE, providers.values().next().value])
    : db.all("SELECT key, value FROM kv WHERE scope = ?", [CATALOG_SCOPE]);
  for (const { key, value } of rows) {
    if (!providers.has(key)) continue;
    const entry = parseJson(value);
    if (entry?.provider === key && Array.isArray(entry.models) && entry.models.length) {
      catalogs.set(key, entry);
    }
  }
  return catalogs;
}

export async function listCatalogProviders() {
  const db = await getAdapter();
  return db.all(`SELECT DISTINCT c.provider, kv.key AS savedId FROM providerConnections c
                 LEFT JOIN kv ON kv.scope = ? AND kv.key = c.provider WHERE c.isActive = 1`, [CATALOG_SCOPE]);
}

export async function saveProviderCatalog(conn, catalog) {
  const db = await getAdapter();
  return db.transaction(() => {
    const current = rowToConn(db.get("SELECT * FROM providerConnections WHERE id = ?", [conn.id]));
    if (!current?.isActive || catalogSourceChanged(conn, current)) return false;
    db.run(
      `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)
       ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
      [CATALOG_SCOPE, conn.provider, stringifyJson(catalog)]
    );
    return true;
  });
}

function catalogSourceChanged(before, after) {
  return before.provider !== after.provider || before.apiKey !== after.apiKey ||
    before.email !== after.email || before.authType !== after.authType || before.projectId !== after.projectId ||
    (before.authType === "access_token" && before.accessToken !== after.accessToken) ||
    ["baseUrl", "region", "kimchiEndpoint", "chatgptAccountId", "projectId", "antigravityAccountBinding"].some((key) =>
      before.providerSpecificData?.[key] !== after.providerSpecificData?.[key]);
}

function clearUnusedCatalog(db, provider, excludeId) {
  const result = db.run(`DELETE FROM kv WHERE scope = ? AND key = ? AND NOT EXISTS
          (SELECT 1 FROM providerConnections WHERE provider = ? AND id != ?)`,
    [CATALOG_SCOPE, provider, provider, excludeId]);
  if (result.changes) globalThis.__routerModelSync?.forget(provider);
}

function scheduleCatalog(conn) {
  if (conn?.isActive) globalThis.__routerModelSync?.enqueue(conn);
}

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (patch?.testStatus !== "active") return patch;

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  // Both OAuth reconnection and a duplicate sign-in activate the row inside this transaction.
  if (existing.provider === "antigravity" && patch.authType === "oauth" && patch.providerSpecificData?.antigravityAccountBinding) {
    const binding = existing.providerSpecificData?.antigravityAccountBinding;
    const sameAccount = binding
      ? binding === patch.providerSpecificData.antigravityAccountBinding
      : existing.email && existing.email.trim().toLowerCase() === patch.email?.trim().toLowerCase();
    if (!sameAccount) throw new Error("Sign in with the original Google account or add a separate Antigravity connection.");
    normalized.providerSpecificData = { ...existing.providerSpecificData, ...patch.providerSpecificData };
  }
  return normalized;
}

function rowToConn(row) {
  if (!row) return null;
  const extra = decryptSensitiveFields(parseJsonObject(row.data));
  // A legacy row may carry providerSpecificData as a string/array/null;
  // downstream code reads fields off it unconditionally.
  if ("providerSpecificData" in extra && !isPlainObject(extra.providerSpecificData)) {
    extra.providerSpecificData = {};
  }
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(encryptSensitiveFields(rest)),
    createdAt,
    updatedAt,
  };
}

function upsert(db, c) {
  const r = connToRow(c);
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

export async function getProviderConnections(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.provider) { where.push("provider = ?"); params.push(filter.provider); }
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => {
    const pA = a.priority != null ? a.priority : 999;
    const pB = b.priority != null ? b.priority : 999;
    if (pA !== pB) return pA - pB;
    const uDiff = new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
    if (uDiff !== 0) return uDiff;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });
  return list;
}

// 9Router Pro (opt26): quota page only — fetch usage-eligible connections
// straight from SQLite instead of loading + decrypting the whole table.
// Mirrors the providers/client route's eligibility rule exactly: the provider
// must support usage AND (oauth auth, an apikey-whitelisted provider, or a
// MiniMax desktop lease — authType "mcode-lease", which stores no token).
export async function getUsageEligibleConnections(usageProviders, apikeyProviders) {
  const db = await getAdapter();
  const usage = Array.isArray(usageProviders) ? usageProviders.filter(Boolean) : [];
  const apikey = Array.isArray(apikeyProviders) ? apikeyProviders.filter(Boolean) : [];
  if (!usage.length) return [];
  const usagePlaceholders = usage.map(() => "?").join(", ");
  const apikeyPlaceholders = apikey.length ? apikey.map(() => "?").join(", ") : null;
  const eligibleAuth = apikeyPlaceholders
    ? `(authType = 'oauth' OR authType = ? OR provider IN (${apikeyPlaceholders}))`
    : `(authType = 'oauth' OR authType = ?)`;
  const sql = `SELECT * FROM providerConnections WHERE provider IN (${usagePlaceholders}) AND ${eligibleAuth}`;
  const rows = db.all(sql, [...usage, LEASE_AUTH_TYPE, ...apikey]);
  const list = rows.map(rowToConn);
  list.sort((a, b) => {
    const pA = a.priority != null ? a.priority : 999;
    const pB = b.priority != null ? b.priority : 999;
    if (pA !== pB) return pA - pB;
    const uDiff = new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
    if (uDiff !== 0) return uDiff;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// 9Router Pro: dashboard list-page stats, aggregated server-side so the
// providers page no longer downloads every connection (18k+ rows ≈ 7MB).
// Mirrors the page's own rules: "unavailable" counts as connected unless a
// modelLock_* is still in the future (cooldown), in which case it's an error.
export async function getProviderConnectionStats() {
  const db = await getAdapter();
  const rows = db.all(`SELECT provider, authType, isActive, data FROM providerConnections`);
  const nowMs = Date.now();
  const stats = {};
  for (const row of rows) {
    const extra = parseJsonObject(row.data);
    const key = `${row.provider}|${row.authType}`;
    const s = (stats[key] ||= {
      provider: row.provider, authType: row.authType,
      total: 0, connected: 0, error: 0, allDisabled: true, latestError: null, lastTested: null,
    });
    s.total++;
    if (row.isActive === 1 || row.isActive === true) s.allDisabled = false;
    // A switched-off row is not connected anywhere: connected/error (and
    // the latest error) count active rows only. total still covers all
    // stored rows, so the shelf can show stored vs serving totals distinctly.
    if (!(row.isActive === 1 || row.isActive === true)) continue;
    const cooling = Object.entries(extra).some(
      ([k, v]) => k.startsWith(MODEL_LOCK_PREFIX) && v && new Date(v).getTime() > nowMs,
    );
    const status = extra.testStatus === "unavailable" && !cooling ? "active" : extra.testStatus;
    // A connection is "connected" unless it carries a concrete failure status.
    // "unknown" / null / undefined means never tested — still usable, not an
    // error. Counting only active/success made fresh connections invisible
    // (total > 0, connected = 0, error = 0 -> UI printed "No connections").
    if (status === "error" || status === "expired" || status === "unavailable") {
      s.error++;
      if (!s.latestError || new Date(extra.lastErrorAt || 0) > new Date(s.latestError.lastErrorAt || 0)) {
        s.latestError = {
          lastErrorType: extra.lastErrorType || null,
          errorCode: extra.errorCode ?? null,
          lastError: extra.lastError || null,
          lastErrorAt: extra.lastErrorAt || null,
        };
      }
    } else {
      s.connected++;
    }
    if (!s.lastTested || (extra.lastTested && new Date(extra.lastTested) > new Date(s.lastTested))) {
      s.lastTested = extra.lastTested || null;
    }
  }
  return stats;
}

// 9Router Pro: server-side pagination + search for connection lists, so a
// provider with tens of thousands of keys loads one page at a time.
export async function getProviderConnectionsPage({ provider, page = 1, pageSize = 100, search = "" } = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (provider) { where.push("provider = ?"); params.push(provider); }
  const q = typeof search === "string" ? search.trim() : "";
  if (q) { where.push("(name LIKE ? OR email LIKE ?)"); params.push(`%${q}%`, `%${q}%`); }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const total = db.get(`SELECT COUNT(*) AS n FROM providerConnections${whereSql}`, params)?.n ?? 0;
  const safePage = Math.max(1, Math.floor(page) || 1);
  const safeSize = Math.min(500, Math.max(1, Math.floor(pageSize) || 100));
  const rows = db.all(
    `SELECT * FROM providerConnections${whereSql} ORDER BY CASE WHEN priority IS NULL THEN 999 ELSE priority END ASC, createdAt ASC LIMIT ? OFFSET ?`,
    [...params, safeSize, (safePage - 1) * safeSize],
  );
  return { connections: rows.map(rowToConn), total, page: safePage, pageSize: safeSize };
}

// 9Router Pro: one UPDATE for a whole provider instead of one PUT per
// connection when toggling a provider on/off from the list page.
export async function bulkSetConnectionsActive(provider, authTypes, isActive) {
  if (!provider) return 0;
  const db = await getAdapter();
  const wanted = Array.isArray(authTypes) ? authTypes.filter(Boolean) : [];
  // The switch on the providers list is per PROVIDER, not per auth type. It
  // used to be filtered by the registry's auth-type list, which does not match
  // the values actually stored (`access_token` for codex, `mcode-lease` for
  // minimax-code, `cookie` for iflow): the UPDATE matched zero rows, the route
  // still answered 200, and the provider kept serving after "disabled".
  // Filter by auth type only when a caller explicitly asks for one.
  const sql = wanted.length
    ? `UPDATE providerConnections SET isActive = ?, updatedAt = ? WHERE provider = ? AND authType IN (${wanted.map(() => "?").join(", ")})`
    : `UPDATE providerConnections SET isActive = ?, updatedAt = ? WHERE provider = ?`;
  const params = wanted.length
    ? [isActive ? 1 : 0, new Date().toISOString(), provider, ...wanted]
    : [isActive ? 1 : 0, new Date().toISOString(), provider];
  let info;
  db.transaction(() => {
    info = db.run(sql, params);
    if (isActive) {
      // Re-enable is a deliberate operator action: give a quarantined account a
      // fresh chance instead of letting one failure re-quarantine it, matching
      // what updateProviderConnection already does on a single-row enable.
      // Those counters live INSIDE the `data` JSON column, not in columns of
      // their own — an UPDATE naming them threw "no such column", the whole
      // transaction rolled back and every attempt to re-enable a provider
      // answered 500. Rewrite the JSON for the rows that actually carry them.
      const scope = wanted.length
        ? `provider = ? AND authType IN (${wanted.map(() => "?").join(", ")})`
        : `provider = ?`;
      const rows = db.all(`SELECT * FROM providerConnections WHERE ${scope}`, [provider, ...wanted]);
      for (const row of rows) {
        const conn = rowToConn(row);
        if (
          conn.consecutiveAuthFailures == null &&
          conn.quarantineReason == null &&
          conn.quarantinedAt == null
        ) continue;
        delete conn.consecutiveAuthFailures;
        delete conn.quarantineReason;
        delete conn.quarantinedAt;
        upsert(db, conn);
      }
    }
  });
  if ((info?.changes ?? 0) > 0) invalidateModelsListCache();
  return info?.changes ?? 0;
}

// Assign a proxy pool to EVERY connection of a provider in one transaction,
// in the same order the detail page lists them (priority, createdAt).
// poolIds null/empty unbinds all; one id binds all to that pool; several ids
// rotate one-to-one across the connections. Returns the connection count.
export async function bulkAssignProxyPool(provider, poolIds) {
  if (!provider) return 0;
  const db = await getAdapter();
  const rows = db.all(
    `SELECT id, data FROM providerConnections WHERE provider = ? ORDER BY priority ASC, createdAt ASC`,
    [provider],
  );
  if (!rows.length) return 0;
  const now = new Date().toISOString();
  db.transaction(() => {
    rows.forEach((row, i) => {
      const data = parseJsonObject(row.data);
      const spec = { ...(isPlainObject(data.providerSpecificData) ? data.providerSpecificData : {}) };
      spec.proxyPoolId = poolIds && poolIds.length ? poolIds[i % poolIds.length] : null;
      data.providerSpecificData = spec;
      db.run(
        `UPDATE providerConnections SET data = ?, updatedAt = ? WHERE id = ?`,
        [stringifyJson(data), now, row.id],
      );
    });
  });
  return rows.length;
}

// Per-provider proxy bindings, aggregated in SQL.
//
// The providers list needs to know, per provider, which proxy the *connections*
// are pinned to — a connection-level `providerSpecificData.proxyPoolId` wins
// over both the provider override and the rotation strategy (see auth.js:
// `if (!connPoolId) { …provider override… }`), so a card that reported only
// rotation would be lying about traffic that is actually pinned.
//
// Grouped in SQL rather than in JS on purpose: an install with tens of
// thousands of connections must not ship 7MB of rows to the dashboard just to
// read one field. `json_extract` on this exact path is already the established
// pattern (see getBoundProxyPoolIds), and the proxyPoolId field is not one of
// the encrypted ones, so the JSON is readable in place.
//
// Returns Map<provider, { active, byPool: Map<poolId|null, count>, legacy }>
// where poolId null counts connections with no pool binding, and `legacy`
// counts connections using the old connectionProxyUrl mechanism instead.
export async function getProviderConnectionProxyBindings() {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT provider,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.providerSpecificData.proxyPoolId') END AS pid,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.providerSpecificData.connectionProxyEnabled') END AS legacyEnabled,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.providerSpecificData.connectionProxyUrl') END AS legacyUrl,
            COUNT(*) AS n
       FROM providerConnections
      WHERE isActive = 1
      GROUP BY provider, pid, legacyEnabled, legacyUrl`,
  );

  const out = new Map();
  for (const row of rows) {
    const provider = row.provider;
    if (!provider) continue;
    const entry = out.get(provider) || { active: 0, byPool: new Map(), legacy: 0 };
    const n = Number(row.n) || 0;
    entry.active += n;
    // "__none__" is the explicit "no proxy" marker the UI writes when the
    // operator unbinds a connection — treat it as unbound, not as a pool id.
    // "direct" is kept verbatim: it is a real pool id, and the descriptor has to
    // tell an explicit Direct pin apart from a pin to a pool that was deleted.
    const pid = row.pid && row.pid !== "__none__" ? String(row.pid) : null;
    if (pid) {
      entry.byPool.set(pid, (entry.byPool.get(pid) || 0) + n);
    } else if (row.legacyEnabled === 1 || row.legacyEnabled === true) {
      if (row.legacyUrl) entry.legacy += n;
      else entry.byPool.set(null, (entry.byPool.get(null) || 0) + n);
    } else {
      entry.byPool.set(null, (entry.byPool.get(null) || 0) + n);
    }
    out.set(provider, entry);
  }
  return out;
}

// Distinct proxy pool ids currently bound to any connection.
export async function getBoundProxyPoolIds() {
  const db = await getAdapter();
  const rows = db.all(
    // json_valid guard: json_extract throws "malformed JSON" on a corrupt
    // legacy row, which used to 500 bulk/delete-failed pool actions.
    `SELECT DISTINCT json_extract(data, '$.providerSpecificData.proxyPoolId') AS pid FROM providerConnections WHERE json_valid(data) AND json_extract(data, '$.providerSpecificData.proxyPoolId') IS NOT NULL`,
  );
  return rows.map((r) => r.pid).filter(Boolean);
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
function reorderInTx(db, providerId) {
  const list = db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId]).map(rowToConn);
  list.sort((a, b) => {
    const pA = a.priority != null ? a.priority : 999;
    const pB = b.priority != null ? b.priority : 999;
    if (pA !== pB) return pA - pB;
    const uDiff = new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
    if (uDiff !== 0) return uDiff;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });
  list.forEach((c, i) => {
    const want = i + 1;
    if (c.priority !== want) {
      db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [want, c.id]);
    }
  });
}

// Names of existing apikey connections for one provider, for server-side
// bulk name allocation (opt21). Served by idx_pc_provider; names only, no
// secrets. The conflict check in createProviderConnection is (provider,
// authType, name), so allocation queries the same scope.
export async function getApikeyConnectionNames(provider) {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT name FROM providerConnections WHERE provider = ? AND authType = ?`,
    [provider, "apikey"]
  );
  return rows.map((row) => row.name).filter((name) => typeof name === "string" && name);
}

export async function createProviderConnection(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  let result;

  db.transaction(() => {
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key — the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [data.provider, "apikey", data.name]
        ).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find(c => {
        if (c.authType !== "oauth" || c.email !== data.email) return false;

        // Codex/OpenAI can issue multiple OAuth grants for the same email.
        // Refresh tokens are rotated single-use; collapsing a new login onto an
        // existing bare-email row overwrites the first account's token pair and
        // makes it look "invalid" after adding a second account. Only update an
        // existing Codex row when both rows expose the same ChatGPT account ID.
        if (data.provider === "codex") {
          const existingWs = c.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }

        // Workspace providers use workspace ID when both sides have it
        const existingWs = c.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs && !existingWs) return false;
        if (!incomingWs && existingWs) return false;
        // Non-workspace providers: match on (email + username) so cross-IdP
        // accounts don't overwrite each other. Require username on both sides
        // — if only one side has it, treat as a distinct identity rather than
        // collapsing onto the bare-email fallback (which would re-introduce
        // the cross-IdP overwrite).
        const existingUsername = c.providerSpecificData?.username;
        if (incomingUsername && existingUsername) {
          return incomingUsername === existingUsername;
        }
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find(c => c.authType === "apikey" && c.name === data.name);
    }
    // access_token: never dedup — user manages duplicates manually

    if (existing) {
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (data.allowOverwrite === false) {
        const err = new Error(
          `A connection named "${existing.name}" already exists for provider "${data.provider}". ` +
          `Pass allowOverwrite: true to replace it.`
        );
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: now };
      if (catalogSourceChanged(existing, merged)) clearUnusedCatalog(db, existing.provider, existing.id);
      upsert(db, merged);
      result = merged;
      return;
    }

    let connectionName = data.name || null;
    if (!connectionName && (data.authType === "oauth" || data.authType === "access_token")) {
      connectionName = deriveConnectionName(data, data.email || `Account ${poolSize + 1}`);
    }
    let connectionPriority = data.priority;
    if (!connectionPriority) {
      // MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
      // apikey path no longer has the whole pool in memory, and the aggregate
      // is served by the index instead of a row scan. #4311
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }

    const conn = {
      id: uuidv4(),
      provider: data.provider,
      authType: data.authType || "oauth",
      name: connectionName,
      priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now,
      updatedAt: now,
    };
    for (const f of OPTIONAL_FIELDS) {
      if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length > 0) {
      conn.providerSpecificData = data.providerSpecificData;
    }
    if (data.email !== undefined) conn.email = data.email;

    upsert(db, conn);
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert — O(pool) —
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  invalidateModelsListCache();
  scheduleCatalog(result);
  return result;
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  const db = await getAdapter();
  let result;
  let resync = false;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
    if (!row) { result = null; return; }
    const existing = rowToConn(row);
    const beforeSig = modelsListSignature(existing);
    const normalized = resetHealthStateOnActivation(existing, data);
    const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
    // Re-enable is a deliberate operator action: a quarantined account
    // gets a fresh chance instead of re-quarantining on its next failure.
    if (existing.isActive === false && merged.isActive === true) {
      merged.consecutiveAuthFailures = 0;
      merged.quarantineReason = null;
      merged.quarantinedAt = null;
    }
    upsert(db, merged);
    const changed = catalogSourceChanged(existing, merged);
    if (changed) clearUnusedCatalog(db, existing.provider, id);
    resync = changed || (!existing.isActive && merged.isActive);
    if (data.priority !== undefined) reorderInTx(db, existing.provider);
    result = merged;
    if (modelsListSignature(merged) !== beforeSig) invalidateModelsListCache();
  });
  if (resync) scheduleCatalog(result);
  return result;
}

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
  let ok = false;
  db.transaction(() => {
    const row = db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return;
    db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    clearUnusedCatalog(db, row.provider, id);
    reorderInTx(db, row.provider);
    ok = true;
  });
  if (ok) invalidateModelsListCache();
  return ok;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  db.transaction(() => {
    db.run("DELETE FROM kv WHERE scope = ? AND key = ?", [CATALOG_SCOPE, providerId]);
    db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  });
  globalThis.__routerModelSync?.forget(providerId);
  const deleted = before?.n || 0;
  if (deleted > 0) invalidateModelsListCache();
  return deleted;
}

export async function reorderProviderConnections(providerId, orderedConnectionIds = null) {
  const db = await getAdapter();
  let updatedCount = 0;
  db.transaction(() => {
    if (Array.isArray(orderedConnectionIds) && orderedConnectionIds.length > 0) {
      const now = new Date().toISOString();
      orderedConnectionIds.forEach((id, index) => {
        const priority = index + 1;
        const res = db.run(
          `UPDATE providerConnections SET priority = ?, updatedAt = ? WHERE id = ? AND provider = ?`,
          [priority, now, id, providerId]
        );
        if ((res?.changes ?? 0) > 0) updatedCount++;
      });
      const placeholders = orderedConnectionIds.map(() => "?").join(",");
      const remaining = db.all(
        `SELECT id FROM providerConnections WHERE provider = ? AND id NOT IN (${placeholders}) ORDER BY CASE WHEN priority IS NULL THEN 999 ELSE priority END ASC, createdAt ASC`,
        [providerId, ...orderedConnectionIds]
      );
      remaining.forEach((row, i) => {
        const priority = orderedConnectionIds.length + i + 1;
        db.run(
          `UPDATE providerConnections SET priority = ?, updatedAt = ? WHERE id = ?`,
          [priority, now, row.id]
        );
      });
    } else {
      reorderInTx(db, providerId);
    }
  });
  invalidateModelsListCache();
  return updatedCount;
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
  ];
  let cleaned = 0;
  db.transaction(() => {
    const rows = db.all(`SELECT * FROM providerConnections`);
    for (const row of rows) {
      const conn = rowToConn(row);
      let dirty = false;
      for (const f of fieldsToCheck) {
        if (conn[f] === null || conn[f] === undefined) {
          if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
        }
      }
      if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
        delete conn.providerSpecificData;
        cleaned++;
        dirty = true;
      }
      if (dirty) upsert(db, conn);
    }
  });
  if (cleaned > 0) invalidateModelsListCache();
  return cleaned;
}
