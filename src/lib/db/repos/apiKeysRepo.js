import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { hashApiKey, isHashedApiKey, parseHashedApiKey, verifyApiKeyHash } from "@/shared/utils/apiKey.js";
import { encryptRevealValue, decryptRevealValue } from "@/lib/atRestCrypto.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { invalidateModelsListCache } from "@/sse/services/modelsListCache.js";
import { isInternalApiToken } from "@/lib/auth/internalToken.js";

// keyEnc column (reveal envelopes) is declared in src/lib/db/schema.js in
// the live tree, but pro.31's schema does not have it yet — and schema.js
// is outside this file's scope. Until that one-line addition lands, make
// sure the column exists here, lazily, before any statement touches it:
// without this, an INSERT/UPDATE/SELECT naming keyEnc would throw
// ("no such column") on a pro.31 database. PRAGMA + ADD COLUMN, both
// best-effort; false means "no envelope support on this DB" and callers
// fall back to the pre-envelope behaviour (keyEnc stays NULL, keys stay
// uncopyable until regenerate). Once schema.js declares the column, this
// is a no-op PRAGMA check.
function ensureKeyEncColumn(db) {
  try {
    if (!db || typeof db.all !== "function") return false;
    const cols = db.all(`PRAGMA table_info(apiKeys)`) || [];
    if (cols.some((c) => c?.name === "keyEnc")) return true;
    const exec = typeof db.exec === "function" ? db.exec.bind(db) : db.run.bind(db);
    exec(`ALTER TABLE apiKeys ADD COLUMN keyEnc TEXT`);
    return true;
  } catch {
    return false;
  }
}

// Audit item 3 — lazy migration: the live DB stores router keys in
// PLAINTEXT today. On the first successful validation of a still-plaintext
// row, replace the stored value with its hash IN PLACE (same id, same
// name, same access/expiry). The UPDATE is guarded by `AND key = ?` so a
// concurrent migration cannot clobber it, and any failure is swallowed:
// migration must never fail a validation that already succeeded.
function migrateStoredKeyToHash(db, row) {
  try {
    const hashed = hashApiKey(row.key);
    // Re-audit 2026-11-21: the raw value is in hand RIGHT NOW — store its
    // envelope too, or the key can never be copied again after this hash.
    // (4 live keys were still plaintext because they'd never been validated
    // since the migration landed; their raw values would have been lost.)
    // Only when the credential key is configured and no envelope exists yet.
    const enc = !row.keyEnc && ensureKeyEncColumn(db) ? encryptRevealValue(row.key) : null;
    const res = enc
      ? db.run(`UPDATE apiKeys SET key = ?, keyEnc = ? WHERE id = ? AND key = ?`, [hashed, enc, row.id, row.key])
      : db.run(`UPDATE apiKeys SET key = ? WHERE id = ? AND key = ?`, [hashed, row.id, row.key]);
    if ((res?.changes ?? 0) > 0) return { ...row, key: hashed, keyEnc: enc || row.keyEnc || null };
  } catch {}
  return null;
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt || null,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    // Reveal: boolean only — the envelope itself never leaves the repo.
    hasReveal: !!row.keyEnc,
  };
}

// Per-key policy (P3-26): a key is expired only when expiresAt parses to a
// date in the past. Garbage values fail open (treated as no expiry) so a
// corrupt row cannot lock out an otherwise valid key; the dashboard PUT
// route validates the format on write.
export function isKeyExpired(expiresAt, now = Date.now()) {
  if (!expiresAt) return false;
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return false;
  return t <= now;
}

// Legacy rows hashed before keyEnc envelopes existed (audit item 3) have
// no recoverable raw value on the apiKeys row itself, so their Copy button
// disappears. usageHistory retains the exact key presented on each request;
// when a candidate's SHA-256 matches the stored hash digest we seal it into
// the same AES-GCM envelope used for new keys. Exact digest match only —
// no match leaves the row unrecoverable (regenerate to copy), and
// plaintext is never written back to apiKeys. The pending id set is cached
// per adapter so unrecoverable rows never rescan usageHistory on every
// list, while a newly added legacy row still gets one attempt.
const legacyRecoveryDone = new WeakMap();

function recoverLegacyKeyEnvelopes(db) {
  if (!db || typeof db.all !== "function" || typeof db.run !== "function") return 0;
  try {
    if (!ensureKeyEncColumn(db)) return 0;
    const pending = db.all(`SELECT id, key FROM apiKeys WHERE keyEnc IS NULL AND key LIKE 'sha256:%'`) || [];
    if (!pending.length) return 0;
    const pendingSig = pending.map((row) => row.id).sort().join(",");
    if (legacyRecoveryDone.get(db) === pendingSig) return 0;
    legacyRecoveryDone.set(db, pendingSig);
    const byDigest = new Map();
    for (const row of pending) {
      const parsed = parseHashedApiKey(row.key);
      if (parsed) byDigest.set(parsed.digest, { id: row.id, key: row.key });
    }
    if (!byDigest.size) return 0;
    let candidates = [];
    try {
      candidates = db.all(`SELECT DISTINCT apiKey FROM usageHistory WHERE apiKey IS NOT NULL AND apiKey <> ''`) || [];
    } catch {
      return 0;
    }
    let recovered = 0;
    for (const candidate of candidates) {
      const raw = candidate?.apiKey;
      if (typeof raw !== "string" || !raw || raw.startsWith("sha256:")) continue;
      const parsed = parseHashedApiKey(hashApiKey(raw));
      const entry = parsed && byDigest.get(parsed.digest);
      if (!entry) continue;
      const enc = encryptRevealValue(raw);
      if (!enc) continue;
      const res = db.run(`UPDATE apiKeys SET keyEnc = ? WHERE id = ? AND key = ? AND keyEnc IS NULL`, [enc, entry.id, entry.key]);
      if ((res?.changes ?? 0) > 0) {
        recovered++;
        byDigest.delete(parsed.digest);
      }
      if (!byDigest.size) break;
    }
    if (recovered > 0) {
      // New remaining set differs from pendingSig, so the next call gets one
      // more attempt only if a row could not be matched above.
      legacyRecoveryDone.delete(db);
    }
    return recovered;
  } catch {
    return 0;
  }
}

export async function getApiKeys() {
  const db = await getAdapter();
  recoverLegacyKeyEnvelopes(db);
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  recoverLegacyKeyEnvelopes(db);
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

// Reveal (Appsheet complaint 2026-11-21): read the encrypted copy of a
// key's raw value. Returns null when the key predates the keyEnc column
// (unrecoverable) or no credential key is configured. Only the
// dashboard-gated POST /api/keys/[id]/reveal and the dashboard-gated
// resolveCliApiKey (which logs an api-key-revealed admin event) may call
// this — never a list/read route, never an API-key-authenticated caller.
export async function getApiKeyEncById(id) {
  const db = await getAdapter();
  recoverLegacyKeyEnvelopes(db);
  if (!ensureKeyEncColumn(db)) return null;
  const row = db.get(`SELECT keyEnc FROM apiKeys WHERE id = ?`, [id]);
  return row?.keyEnc || null;
}

// Decrypt a stored envelope back to the raw key. Returns null when there
// is no envelope OR decryption fails (wrong/absent credential key) — the
// two cases are intentionally NOT distinguished here: the caller (reveal
// route) checks getApiKeyEncById first, so a null here with a present
// envelope means "decrypt failed", never "key predates the feature".
// Never throws, never returns the envelope itself.
export function decryptStoredApiKey(keyEnc) {
  if (!keyEnc || typeof keyEnc !== "string") return null;
  const out = decryptRevealValue(keyEnc);
  if (!out || out === keyEnc) return null;
  return out;
}

// Used by the /v1 handlers to read the presented key's access settings.
// Supports both plaintext rows (used so dashboard view/copy works) and
// legacy hashed rows (`sha256:...`). A stored hash string presented as a
// bearer token never matches: plaintext check rejects `isHashedApiKey(row.key)`,
// and hash check computes `hashApiKey(presented)` so `hash(storedHash) != storedHash`.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  let row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  if (row && !isHashedApiKey(row.key) && verifyApiKeyHash(key, row.key)) {
    return rowToKey(migrateStoredKeyToHash(db, row) || row);
  }
  row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [hashApiKey(key)]);
  if (row && verifyApiKeyHash(key, row.key)) {
    return rowToKey(row);
  }
  return null;
}

export async function createApiKey(name, machineId, opts = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  // opt10: a custom value is stored verbatim (generation skipped); a
  // generated value retries on (extremely unlikely) collision.
  let key;
  if (typeof opts.customKey === "string" && opts.customKey.trim() !== "") {
    key = opts.customKey.trim();
  } else {
    let generated = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateApiKeyWithMachine(machineId, opts.prefix);
      if (!(await getApiKeyByKey(candidate.key))) { generated = candidate; break; }
    }
    if (!generated) throw new Error("Failed to generate a unique key");
    key = generated.key;
  }
  const expiresAt = opts.expiresAt || null;
  // Audit item 3: only the HASH is stored. The returned object's `key` is
  // the plaintext value, held in memory ONLY so the POST 201 creation
  // response can disclose it once; it is never written to the DB and no
  // read path ever returns it again. getApiKeys/getApiKeyById return the
  // stored (hashed) value in `key` — callers must not treat it as a secret.
  const storedKey = hashApiKey(key);
  const apiKey = {
    id: uuidv4(),
    name,
    key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    expiresAt,
    access: { restricted: false, allow: [] },
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  // Reveal (Appsheet complaint 2026-11-21): store an encrypted copy of
  // the raw key so it can be copied again later. Only when the credential
  // key is configured — encryptValue without it returns plaintext, which
  // must never be stored. NULL means "not copyable" (reveal 410s).
  const hasKeyEnc = ensureKeyEncColumn(db);
  const keyEnc = hasKeyEnc ? encryptRevealValue(key) : null;
  if (hasKeyEnc) {
    db.run(
      `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, expiresAt, accessRestricted, accessAllow, keyEnc) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [apiKey.id, storedKey, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, expiresAt, cols.accessRestricted, cols.accessAllow, keyEnc]
    );
  } else {
    db.run(
      `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, expiresAt, accessRestricted, accessAllow) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [apiKey.id, storedKey, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, expiresAt, cols.accessRestricted, cols.accessAllow]
    );
  }
  invalidateModelsListCache();
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  // Ensure the envelope column exists BEFORE the SELECT below, so a row
  // read inside the transaction already carries its keyEnc (otherwise a
  // plain name/active update would silently clear a live envelope).
  const hasKeyEnc = ensureKeyEncColumn(db);
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    // Audit item 3: a new plaintext value (regenerate / custom) is hashed
    // before it is written. A value that is already a stored hash (e.g. a
    // record round-tripped through a read) is stored as-is, never double-
    // hashed — hashApiKey(hash) would be unverifiable.
    const storedKey =
      typeof merged.key === "string" && merged.key && !isHashedApiKey(merged.key)
        ? hashApiKey(merged.key)
        : merged.key;
    // Reveal: a new plaintext value also rotates the encrypted copy so
    // the new key stays copyable; without a credential key it clears to
    // NULL (never plaintext). A round-tripped hash keeps the old envelope.
    const isNewPlaintext = typeof merged.key === "string" && merged.key && !isHashedApiKey(merged.key);
    const nextKeyEnc = isNewPlaintext
      ? (hasKeyEnc ? encryptRevealValue(merged.key) : null)
      : (row.keyEnc || null);
    const cols = keyAccessToColumns(merged.access);
    if (hasKeyEnc) {
      db.run(
        `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, expiresAt = ?, accessRestricted = ?, accessAllow = ?, keyEnc = ? WHERE id = ?`,
        [storedKey, merged.name, merged.machineId, merged.isActive ? 1 : 0, merged.expiresAt || null, cols.accessRestricted, cols.accessAllow, nextKeyEnc, id]
      );
    } else {
      db.run(
        `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, expiresAt = ?, accessRestricted = ?, accessAllow = ? WHERE id = ?`,
        [storedKey, merged.name, merged.machineId, merged.isActive ? 1 : 0, merged.expiresAt || null, cols.accessRestricted, cols.accessAllow, id]
      );
    }
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  if (result) invalidateModelsListCache();
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  const ok = (res?.changes ?? 0) > 0;
  if (ok) invalidateModelsListCache();
  return ok;
}

export async function validateApiKey(key) {
  if (!key) return false;
  // (0) Internal service token (server-side consumers only): valid and
  // unrestricted, never expires. Checked first so internal callers never
  // depend on a user key's plaintext.
  if (await isInternalApiToken(key).catch(() => false)) return true;
  const db = await getAdapter();
  // (1) Plaintext rows: constant-time digest check, then hash in place
  // (lazy migration — a still-plaintext key keeps working on its very
  // first request after deploy, and every request after). A stored hash
  // presented as a bearer token is rejected here, never validated.
  let row = db.get(`SELECT id, isActive, expiresAt, key FROM apiKeys WHERE key = ?`, [key]);
  if (row && !isHashedApiKey(row.key) && verifyApiKeyHash(key, row.key)) {
    migrateStoredKeyToHash(db, row);
    if (!(row.isActive === 1 || row.isActive === true)) return false;
    return !isKeyExpired(row.expiresAt);
  }
  // (2) Legacy hashed rows (`sha256:...`): indexed hash lookup + constant-time
  // digest check. A stored hash presented as a bearer token is rejected.
  row = db.get(`SELECT isActive, expiresAt, key FROM apiKeys WHERE key = ?`, [hashApiKey(key)]);
  if (row && verifyApiKeyHash(key, row.key)) {
    if (!(row.isActive === 1 || row.isActive === true)) return false;
    return !isKeyExpired(row.expiresAt);
  }
  return false;
}
