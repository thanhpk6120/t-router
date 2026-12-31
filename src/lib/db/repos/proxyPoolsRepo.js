import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { isPlainObject, parseJsonObject, stringifyJson } from "../helpers/jsonCol.js";
import { encryptValue, decryptValue } from "../../atRestCrypto.js";

// Proxy-pool credentials (the user:password embedded in proxyUrl) are
// encrypted at rest through the same atRestCrypto envelope as provider
// credentials (PRO_CREDENTIAL_KEY, AES-256-GCM). Only the password segment
// is encrypted, so the host/port stay readable for pool pickers and the
// value keeps working as a ProxyAgent URL after decryption on read.
// Without a key configured, encryptValue passes plaintext through — the
// same documented legacy fallback provider credentials use.
// Passwords containing a raw "@" must be URL-encoded when stored (standard
// URL userinfo rule); the split below takes the LAST "@" as the delimiter.
function splitProxyUrl(proxyUrl) {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?([^/?#]*)([\s\S]*)$/.exec(proxyUrl || "");
  if (!m) return null;
  const authority = m[2] || "";
  const at = authority.lastIndexOf("@");
  if (at === -1) return { scheme: m[1] || "", user: null, password: null, hostport: authority, rest: m[3] || "" };
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(":");
  if (colon === -1) return { scheme: m[1] || "", user: userinfo, password: null, hostport: authority.slice(at + 1), rest: m[3] || "" };
  return {
    scheme: m[1] || "",
    user: userinfo.slice(0, colon),
    password: userinfo.slice(colon + 1),
    hostport: authority.slice(at + 1),
    rest: m[3] || "",
  };
}

function joinProxyUrl(p, password) {
  const auth = p.user === null ? p.hostport : `${p.user}:${password}@${p.hostport}`;
  return `${p.scheme}${auth}${p.rest}`;
}

function isEnvelopeText(value) {
  if (typeof value !== "string" || !value.startsWith("{")) return false;
  try {
    const p = JSON.parse(value);
    return p && p.v === 1 && typeof p.iv === "string" && typeof p.tag === "string" && typeof p.data === "string";
  } catch { return false; }
}

export function encryptProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== "string" || !proxyUrl) return proxyUrl;
  const p = splitProxyUrl(proxyUrl);
  if (!p || p.password === null || p.password === "") return proxyUrl;
  let decoded = p.password;
  try { decoded = decodeURIComponent(p.password); } catch { /* keep raw */ }
  if (isEnvelopeText(decoded)) return proxyUrl; // already encrypted: never double-wrap
  const enc = encryptValue(decoded);
  if (enc === decoded) return proxyUrl; // no key configured: legacy plaintext passthrough
  return joinProxyUrl(p, encodeURIComponent(enc));
}

export function decryptProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== "string" || !proxyUrl) return proxyUrl;
  const p = splitProxyUrl(proxyUrl);
  if (!p || p.password === null || p.password === "") return proxyUrl;
  let decoded = p.password;
  try { decoded = decodeURIComponent(p.password); } catch { return proxyUrl; }
  if (!isEnvelopeText(decoded)) return proxyUrl; // legacy plaintext pool
  const dec = decryptValue(decoded);
  if (dec === decoded) return proxyUrl; // key absent: leave the envelope intact, never corrupt it
  // Re-encode: a decrypted password may itself contain "@" or ":".
  return joinProxyUrl(p, encodeURIComponent(dec));
}

export const DIRECT_PROXY_ID = "direct";
export const DIRECT_PROXY_NAME = "Direct";

function ensureDirectPool(db) {
  try {
    const row = db.get("SELECT id FROM proxyPools WHERE id = ?", [DIRECT_PROXY_ID]);
    if (!row) {
      const now = new Date().toISOString();
      const directPool = {
        id: DIRECT_PROXY_ID,
        name: DIRECT_PROXY_NAME,
        proxyUrl: "direct",
        noProxy: "",
        rotateLink: "",
        type: "direct",
        isActive: true,
        strictProxy: false,
        autoRotate: false,
        minIntervalSeconds: 60,
        maxIntervalSeconds: 0,
        failedIpCacheSize: 10,
        testStatus: "active",
        lastRotatedAt: null,
        lastRotateResponse: null,
        lastError: null,
        createdAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
        isSystem: true,
      };
      upsert(db, directPool);
    }
  } catch {}
}

function rowToPool(row) {
  if (!row) return null;
  const extra = parseJsonObject(row.data);
  if (typeof extra.proxyUrl === "string") extra.proxyUrl = decryptProxyUrl(extra.proxyUrl);
  return {
    ...extra,
    id: row.id,
    isActive: row.isActive === 1 || row.isActive === true,
    testStatus: row.testStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function poolToRow(p) {
  const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
  if (typeof rest.proxyUrl === "string") rest.proxyUrl = encryptProxyUrl(rest.proxyUrl);
  return {
    id,
    isActive: isActive === false ? 0 : 1,
    testStatus: testStatus ?? null,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

function upsert(db, p) {
  const r = poolToRow(p);
  db.run(
    `INSERT INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       isActive=excluded.isActive, testStatus=excluded.testStatus,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.isActive, r.testStatus, r.data, r.createdAt, r.updatedAt]
  );
}

// Proxy URLs are consumed by undici's ProxyAgent, which only speaks
// http/https. A bare `host:port` (or `user:pass@host:port`) is normalized
// to http:// at use time. Any other scheme (ftp://, socks5://, ...) would
// fail confusingly at request time, so reject it at creation/update.
// Returns an error string, or null when the URL is acceptable.
export function validateProxyUrl(proxyUrl) {
  const value = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!value) return "Proxy URL is required";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(value);
  if (schemeMatch && schemeMatch[1].toLowerCase() !== "http" && schemeMatch[1].toLowerCase() !== "https") {
    return "Proxy URL scheme must be http:// or https://";
  }
  let parsed;
  try {
    parsed = new URL(schemeMatch ? value : `http://${value}`);
  } catch {
    return "Proxy URL is not a valid URL";
  }
  if (!parsed.hostname) {
    return "Proxy URL must include a host";
  }
  return null;
}

export async function getProxyPools(filter = {}) {
  const db = await getAdapter();
  ensureDirectPool(db);
  const where = [];
  const params = [];
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  if (filter.testStatus) { where.push("testStatus = ?"); params.push(filter.testStatus); }
  const sql = `SELECT * FROM proxyPools${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const list = db.all(sql, params).map(rowToPool);
  list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0) || String(a.id || "").localeCompare(String(b.id || "")));
  return list;
}

// SQL-side paged listing for the dashboard table. JSON fields are read with
// json_extract (guarded by json_valid so a corrupt legacy row cannot throw);
// rows outside the requested page are never decrypted.
const POOL_SORT_COLUMNS = {
  createdAt: "createdAt",
  updatedAt: "updatedAt",
  name: "LOWER(CASE WHEN json_valid(data) THEN json_extract(data, '$.name') END)",
  testStatus: "testStatus",
  lastTestedAt: "CASE WHEN json_valid(data) THEN json_extract(data, '$.lastTestedAt') END",
  lastLatencyMs: "CASE WHEN json_valid(data) THEN CAST(json_extract(data, '$.lastLatencyMs') AS REAL) END",
};

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function listProxyPoolsPage({
  page = 1,
  pageSize = 50,
  search = "",
  status = "",
  sort = "createdAt",
  dir = "desc",
} = {}) {
  const db = await getAdapter();
  ensureDirectPool(db);

  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeSize = Math.min(200, Math.max(1, Number.parseInt(pageSize, 10) || 50));

  const where = [];
  const params = [];
  if (status === "active" || status === "enabled") {
    where.push("isActive = 1");
  } else if (status === "inactive" || status === "disabled") {
    where.push("(isActive IS NULL OR isActive <> 1)");
  } else if (status === "failed") {
    where.push(`(testStatus = 'error' OR (CASE WHEN json_valid(data) THEN json_extract(data, '$.healthStatus') END) = 'failed')`);
  }

  const term = typeof search === "string" ? search.trim() : "";
  if (term) {
    const like = `%${escapeLike(term)}%`;
    const proxyUrl = "CASE WHEN json_valid(data) THEN json_extract(data, '$.proxyUrl') END";
    // Match only the host/port portion of proxyUrl (after any userinfo '@'),
    // so searching never matches against the stored password.
    const hostPort = `(CASE WHEN instr(${proxyUrl}, '@') > 0 THEN substr(${proxyUrl}, instr(${proxyUrl}, '@') + 1) ELSE ${proxyUrl} END)`;
    const name = "CASE WHEN json_valid(data) THEN json_extract(data, '$.name') END";
    const rotateLink = "CASE WHEN json_valid(data) THEN json_extract(data, '$.rotateLink') END";
    where.push(`(${name} LIKE ? ESCAPE '\\' OR ${hostPort} LIKE ? ESCAPE '\\' OR ${rotateLink} LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }

  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  // Global counts (pre search/status filter) so toolbar badges stay meaningful.
  const activeCount = db.get(`SELECT COUNT(*) AS n FROM proxyPools WHERE isActive = 1`)?.n ?? 0;
  const failedCount = db.get(
    `SELECT COUNT(*) AS n FROM proxyPools WHERE testStatus = 'error' OR (CASE WHEN json_valid(data) THEN json_extract(data, '$.healthStatus') END) = 'failed'`
  )?.n ?? 0;

  const sortCol = POOL_SORT_COLUMNS[sort] || POOL_SORT_COLUMNS.createdAt;
  const direction = String(dir).toLowerCase() === "asc" ? "ASC" : "DESC";
  const offset = (safePage - 1) * safeSize;

  // If a search hits any legacy row containing more than one "@", filter by
  // lastIndexOf("@") BEFORE counting and paginating so total matches rows.
  if (term) {
    const proxyUrlExpr = "CASE WHEN json_valid(data) THEN json_extract(data, '$.proxyUrl') END";
    const hostPortExpr = `(CASE WHEN instr(${proxyUrlExpr}, '@') > 0 THEN substr(${proxyUrlExpr}, instr(${proxyUrlExpr}, '@') + 1) ELSE ${proxyUrlExpr} END)`;
    const hasMultiAt = db.get(
      `SELECT 1 FROM proxyPools${whereSql} AND instr(${hostPortExpr}, '@') > 0 LIMIT 1`,
      params
    );
    if (hasMultiAt) {
      const lowerTerm = term.toLowerCase();
      const matched = db.all(
        `SELECT * FROM proxyPools${whereSql} ORDER BY (id = 'direct') DESC, (${sortCol} IS NULL) ASC, ${sortCol} ${direction}, id ASC`,
        params
      ).map(rowToPool).filter((pool) => {
        const name = String(pool.name || "").toLowerCase();
        const rawUrl = String(pool.proxyUrl || "");
        const at = rawUrl.lastIndexOf("@");
        const hostPort = (at >= 0 ? rawUrl.slice(at + 1) : rawUrl).toLowerCase();
        const rotate = String(pool.rotateLink || pool.rotateUrl || "").toLowerCase();
        return name.includes(lowerTerm) || hostPort.includes(lowerTerm) || rotate.includes(lowerTerm);
      });
      return {
        proxyPools: matched.slice(offset, offset + safeSize),
        total: matched.length,
        activeCount,
        failedCount,
        page: safePage,
        pageSize: safeSize,
      };
    }
  }

  const total = db.get(`SELECT COUNT(*) AS n FROM proxyPools${whereSql}`, params)?.n ?? 0;
  const rows = db.all(
    `SELECT * FROM proxyPools${whereSql} ORDER BY (id = 'direct') DESC, (${sortCol} IS NULL) ASC, ${sortCol} ${direction}, id ASC LIMIT ? OFFSET ?`,
    [...params, safeSize, offset]
  );

  return {
    proxyPools: rows.map(rowToPool),
    total,
    activeCount,
    failedCount,
    page: safePage,
    pageSize: safeSize,
  };
}

export async function getProxyPoolById(id) {
  const db = await getAdapter();
  return rowToPool(db.get(`SELECT * FROM proxyPools WHERE id = ?`, [id]));
}

// Bulk activate/deactivate without decrypting/re-encrypting every data blob.
export async function setProxyPoolsActive(ids, isActive) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const db = await getAdapter();
  const now = new Date().toISOString();
  let changes = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(",");
    const info = db.run(
      `UPDATE proxyPools SET isActive = ?, updatedAt = ? WHERE id IN (${marks})`,
      [isActive ? 1 : 0, now, ...chunk]
    );
    changes += info?.changes ?? 0;
  }
  return changes;
}

export async function isDirectProxyActive() {
  const db = await getAdapter();
  ensureDirectPool(db);
  const row = db.get("SELECT isActive FROM proxyPools WHERE id = ?", [DIRECT_PROXY_ID]);
  return row ? (row.isActive === 1 || row.isActive === true) : true;
}


export async function createProxyPool(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const pool = {
    id: data.id || uuidv4(),
    name: data.name,
    proxyUrl: data.proxyUrl,
    noProxy: data.noProxy || "",
    rotateLink: data.rotateLink || "",
    type: data.type || "http",
    isActive: data.isActive !== undefined ? data.isActive : true,
    strictProxy: data.strictProxy === true,
    autoRotate: data.autoRotate !== undefined ? Boolean(data.autoRotate) : true,
    minIntervalSeconds: data.minIntervalSeconds !== undefined ? Number(data.minIntervalSeconds) : 60,
    maxIntervalSeconds: data.maxIntervalSeconds !== undefined ? Number(data.maxIntervalSeconds) : 1800,
    failedIpCacheSize: data.failedIpCacheSize !== undefined ? Number(data.failedIpCacheSize) : 10,
    testStatus: data.testStatus || "unknown",
    lastRotatedAt: data.lastRotatedAt || null,
    lastRotateResponse: data.lastRotateResponse || null,
    lastError: data.lastError || null,
    createdAt: now,
    updatedAt: now,
  };
  upsert(db, pool);
  return pool;
}

// Batch insert in ONE transaction. Dedupes against existing rows (decrypted
// proxyUrl + noProxy) and within the incoming batch; skips duplicates.
export async function createProxyPoolsBatch(items = []) {
  const db = await getAdapter();
  ensureDirectPool(db);
  const now = new Date().toISOString();
  let created = 0;
  let skipped = 0;
  const list = Array.isArray(items) ? items : [];
  db.transaction(() => {
    const existing = new Set(
      db.all(`SELECT * FROM proxyPools`)
        .map(rowToPool)
        .map((p) => `${(p.proxyUrl || "").trim()}|||${(p.noProxy || "").trim()}`)
    );
    for (const data of list) {
      const proxyUrl = typeof data?.proxyUrl === "string" ? data.proxyUrl.trim() : "";
      const noProxy = typeof data?.noProxy === "string" ? data.noProxy.trim() : "";
      const key = `${proxyUrl}|||${noProxy}`;
      if (!proxyUrl || existing.has(key)) {
        skipped += 1;
        continue;
      }
      const pool = {
        id: data.id || uuidv4(),
        name: data.name,
        proxyUrl,
        noProxy,
        rotateLink: data.rotateLink || "",
        type: data.type || "http",
        isActive: data.isActive !== undefined ? data.isActive : true,
        strictProxy: data.strictProxy === true,
        autoRotate: data.autoRotate !== undefined ? Boolean(data.autoRotate) : true,
        minIntervalSeconds: data.minIntervalSeconds !== undefined ? Number(data.minIntervalSeconds) : 60,
        maxIntervalSeconds: data.maxIntervalSeconds !== undefined ? Number(data.maxIntervalSeconds) : 1800,
        failedIpCacheSize: data.failedIpCacheSize !== undefined ? Number(data.failedIpCacheSize) : 10,
        testStatus: data.testStatus || "unknown",
        lastRotatedAt: data.lastRotatedAt || null,
        lastRotateResponse: data.lastRotateResponse || null,
        lastError: data.lastError || null,
        createdAt: now,
        updatedAt: now,
      };
      upsert(db, pool);
      existing.add(key);
      created += 1;
    }
  });
  return { created, skipped };
}

export async function updateProxyPool(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM proxyPools WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToPool(row), ...data, updatedAt: new Date().toISOString() };
    upsert(db, merged);
    result = merged;
  });
  return result;
}

export async function deleteProxyPool(id) {
  if (id === DIRECT_PROXY_ID) return null; // Direct proxy cannot be deleted
  const db = await getAdapter();
  let removed = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM proxyPools WHERE id = ?`, [id]);
    if (!row) return;
    removed = rowToPool(row);
    db.run(`DELETE FROM proxyPools WHERE id = ?`, [id]);
  });
  return removed;
}

export async function deleteProxyPoolsByIds(ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const safeIds = ids.filter(id => id !== DIRECT_PROXY_ID);
  if (!safeIds.length) return 0;
  const db = await getAdapter();
  let changes = 0;
  db.transaction(() => {
    for (const id of safeIds) {
      const info = db.run(`DELETE FROM proxyPools WHERE id = ?`, [id]);
      changes += info?.changes ?? 0;
    }
  });
  return changes;
}

// Delete EVERY proxy pool and unpin every connection bound to a pool (back
// to DIRECT), in a single transaction. Unlike deleteProxyPoolsByIds, bound
// pools are NOT skipped — unpinning is the point. Other providerSpecificData
// fields on the connection are preserved; only proxyPoolId is cleared.
// Returns { deletedPools, unpinnedConnections }.
export async function deleteAllProxyPools() {
  const db = await getAdapter();
  let deletedPools = 0;
  let unpinnedConnections = 0;
  const now = new Date().toISOString();
  db.transaction(() => {
    const bound = db.all(
      `SELECT id, data FROM providerConnections WHERE json_valid(data) AND json_extract(data, '$.providerSpecificData.proxyPoolId') IS NOT NULL`
    );
    for (const row of bound) {
      const data = parseJsonObject(row.data);
      const spec = { ...(isPlainObject(data.providerSpecificData) ? data.providerSpecificData : {}) };
      spec.proxyPoolId = null;
      data.providerSpecificData = spec;
      db.run(
        `UPDATE providerConnections SET data = ?, updatedAt = ? WHERE id = ?`,
        [stringifyJson(data), now, row.id]
      );
    }
    unpinnedConnections = bound.length;
    const info = db.run(`DELETE FROM proxyPools`);
    deletedPools = info?.changes ?? 0;
  });
  return { deletedPools, unpinnedConnections };
}
