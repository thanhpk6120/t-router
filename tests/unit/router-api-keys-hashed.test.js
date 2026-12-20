// Audit item 3 — router API keys hashed at rest + masked on read.
// Run from tests/:
//   bun x vitest run unit/router-api-keys-hashed.test.js
// Proof strategy: a REAL temp SQLite DB (DATA_DIR), seeded with legacy
// PLAINTEXT rows exactly like the live DB holds today (ONWER/Hermes key,
// daffa key, Default Key). Every migration claim below is executed
// against that DB, not asserted from source alone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let driver;
let keysRepo;
let apiKeyUtils;
let maskUtils;

const LEGACY_CUSTOM = "ONWER-simulated-key-123456";
const LEGACY_GENERATED_MACHINE = "0123456789abcdef";

async function storedRow(id) {
  const adapter = await driver.getAdapter();
  return adapter.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
}

function seedLegacy(id, plaintext, name = "legacy", isActive = 1, expiresAt = null) {
  return driver.getAdapter().then((adapter) => {
    adapter.run(
      `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, expiresAt, accessRestricted, accessAllow) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, plaintext, name, "m-legacy", isActive, new Date().toISOString(), expiresAt, 0, null]
    );
  });
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-keys-hashed-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  // NOTE: do NOT import "@/lib/db/index.js" here — in this shared worktree
  // its import chain is currently broken by a sibling item's in-progress
  // change (proxyPoolsRepo imports ./atRestCrypto.js, which does not exist
  // yet; the pre-existing key-admission test fails identically). The repo
  // under test only needs the driver (which runs migrations incl. the
  // apiKeys table) plus the repo module itself, so import those directly.
  // `db` below is the keys repo: it exports create/validate/get/update.
  driver = await import("../../src/lib/db/driver.js");
  await driver.getAdapter();
  keysRepo = await import("../../src/lib/db/repos/apiKeysRepo.js");
  db = keysRepo;
  apiKeyUtils = await import("../../src/shared/utils/apiKey.js");
  maskUtils = await import("../../src/shared/utils/maskApiKey.js");
});

afterAll(() => {
  try { driver?.closeAdapter?.(); } catch {}
  try {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("hash helpers (src/shared/utils/apiKey.js)", () => {
  it("hashes deterministically into sha256:<prefix>:<last4>:<hex>", () => {
    const { hashApiKey, parseHashedApiKey } = apiKeyUtils;
    const h1 = hashApiKey(LEGACY_CUSTOM);
    const h2 = hashApiKey(LEGACY_CUSTOM);
    expect(h1).toBe(h2);
    expect(h1.startsWith("sha256:")).toBe(true);
    const parsed = parseHashedApiKey(h1);
    expect(parsed).not.toBeNull();
    expect(parsed.last4).toBe(LEGACY_CUSTOM.slice(-4));
    expect(parsed.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toContain(LEGACY_CUSTOM);
    expect(hashApiKey("different-key-value-123")).not.toBe(h1);
  });

  it("embeds the standard-key prefix so regenerate keeps it after migration", () => {
    const { generateApiKeyWithMachine, hashApiKey, prefixOfStandardKey } = apiKeyUtils;
    const { key } = generateApiKeyWithMachine("0123456789abcdef", "myapp");
    expect(prefixOfStandardKey(key)).toBe("myapp");
    expect(prefixOfStandardKey(hashApiKey(key))).toBe("myapp");
    expect(prefixOfStandardKey(hashApiKey(LEGACY_CUSTOM))).toBeNull();
  });

  it("verifies with crypto.timingSafeEqual on fixed-length digests", () => {
    const src = readFileSync(new URL("../../src/shared/utils/apiKey.js", import.meta.url), "utf-8");
    expect(src).toContain("timingSafeEqual");
    expect(src).toContain('createHash("sha256")');
    const { hashApiKey, verifyApiKeyHash, isHashedApiKey } = apiKeyUtils;
    const stored = hashApiKey(LEGACY_CUSTOM);
    expect(isHashedApiKey(stored)).toBe(true);
    expect(isHashedApiKey(LEGACY_CUSTOM)).toBe(false);
    expect(verifyApiKeyHash(LEGACY_CUSTOM, stored)).toBe(true);
    expect(verifyApiKeyHash(LEGACY_CUSTOM, LEGACY_CUSTOM)).toBe(true); // legacy plaintext
    expect(verifyApiKeyHash("wrong-key-value-0000", stored)).toBe(false);
    expect(verifyApiKeyHash("wrong-key-value-0000", LEGACY_CUSTOM)).toBe(false);
    // Presenting the stored hash itself as a bearer token must NOT verify.
    expect(verifyApiKeyHash(stored, stored)).toBe(false);
    // Malformed stored values fail closed and never throw.
    expect(verifyApiKeyHash(LEGACY_CUSTOM, "sha256:garbage")).toBe(false);
    expect(verifyApiKeyHash(LEGACY_CUSTOM, "")).toBe(false);
    expect(verifyApiKeyHash("", stored)).toBe(false);
  });
});

describe("masking (src/shared/utils/maskApiKey.js)", () => {
  it("masks legacy plaintext as first8***last4 and hashed as ********last4", () => {
    const { maskApiKey, last4OfApiKey, toMaskedApiKeyRecord } = maskUtils;
    const legacy = "sk-0123456789abcdef-abc123-0123abcd";
    expect(maskApiKey(legacy)).toBe("sk-01234***abcd");
    expect(last4OfApiKey(legacy)).toBe("abcd");
    const stored = apiKeyUtils.hashApiKey(LEGACY_CUSTOM);
    expect(maskApiKey(stored)).toBe(`********${LEGACY_CUSTOM.slice(-4)}`);
    expect(maskApiKey(stored)).not.toContain(apiKeyUtils.parseHashedApiKey(stored).digest);
    expect(last4OfApiKey(stored)).toBe(LEGACY_CUSTOM.slice(-4));
    expect(maskApiKey("short-key")).toBe("s***");
    expect(maskApiKey(null)).toBeNull();
  });

  it("toMaskedApiKeyRecord drops `key` and keeps only keyMasked/last4", () => {
    const { toMaskedApiKeyRecord } = maskUtils;
    const out = toMaskedApiKeyRecord({
      id: "k1", name: "ONWER", key: apiKeyUtils.hashApiKey(LEGACY_CUSTOM),
      isActive: true, quotaUsed: 7,
    });
    expect(out).not.toHaveProperty("key");
    expect(out.keyMasked).toBe(`********${LEGACY_CUSTOM.slice(-4)}`);
    expect(out.last4).toBe(LEGACY_CUSTOM.slice(-4));
    expect(out.name).toBe("ONWER");
    expect(out.quotaUsed).toBe(7);
    const legacyOut = toMaskedApiKeyRecord({ id: "k2", key: LEGACY_CUSTOM });
    expect(legacyOut).not.toHaveProperty("key");
    expect(legacyOut.keyMasked).toContain(LEGACY_CUSTOM.slice(-4));
  });

  it("toDashboardApiKeyRecord keeps plaintext `key` for view/copy while hiding sha256 digests", () => {
    const { toDashboardApiKeyRecord } = maskUtils;
    const plainOut = toDashboardApiKeyRecord({
      id: "k-plain", name: "Primary", key: LEGACY_CUSTOM, isActive: true,
    });
    expect(plainOut.key).toBe(LEGACY_CUSTOM);
    expect(plainOut.keyMasked).toContain(LEGACY_CUSTOM.slice(-4));
    expect(plainOut.last4).toBe(LEGACY_CUSTOM.slice(-4));
    expect(plainOut.isHashed).toBeUndefined();

    const hashed = apiKeyUtils.hashApiKey(LEGACY_CUSTOM);
    const hashedOut = toDashboardApiKeyRecord({
      id: "k-hash", name: "LegacyHashed", key: hashed, isActive: true,
    });
    expect(hashedOut.key).toBeNull();
    expect(hashedOut.isHashed).toBe(true);
    expect(hashedOut.keyMasked).toBe(`********${LEGACY_CUSTOM.slice(-4)}`);
    expect(hashedOut.keyMasked).not.toContain(apiKeyUtils.parseHashedApiKey(hashed).digest);
    expect(hashedOut.last4).toBe(LEGACY_CUSTOM.slice(-4));
  });
});

describe("create/update store hash + reveal envelope, while legacy hashes still validate", () => {
  it("DB row stores the hash plus a decryptable envelope; it validates and stays copyable", async () => {
    const created = await db.createApiKey("fresh-hashed", "m-fresh");
    expect(created.key).toMatch(/^sk-/);
    const row = await storedRow(created.id);
    expect(row.key).not.toBe(created.key);
    expect(row.key.startsWith("sha256:")).toBe(true);
    expect(db.decryptStoredApiKey(row.keyEnc)).toBe(created.key);
    expect(await db.validateApiKey(created.key)).toBe(true);
    expect(await db.validateApiKey("invalid-key-zzzz")).toBe(false);
    const found = await db.getApiKeyByKey(created.key);
    expect(found?.id).toBe(created.id);
    expect(await db.getApiKeyByKey("invalid-key-zzzz")).toBeNull();
    const listed = (await db.getApiKeys()).find((k) => k.id === created.id);
    expect(listed?.hasReveal).toBe(true);
  });

  it("a custom key is stored hashed with a decryptable envelope and validates", async () => {
    const created = await db.createApiKey("fresh-custom", "m-fresh", {
      customKey: "my-custom-router-key-987654",
    });
    expect(created.key).toBe("my-custom-router-key-987654");
    const row = await storedRow(created.id);
    expect(row.key.startsWith("sha256:")).toBe(true);
    expect(row.key).not.toContain("my-custom-router-key-987654");
    expect(db.decryptStoredApiKey(row.keyEnc)).toBe("my-custom-router-key-987654");
    expect(await db.validateApiKey("my-custom-router-key-987654")).toBe(true);
  });

  it("legacy already-hashed sha256 rows still validate, and presenting the hash string fails", async () => {
    const hashed = apiKeyUtils.hashApiKey("legacy-hashed-secret-12345");
    await seedLegacy("legacy-hashed-row", hashed, "HashedRow");
    expect(await db.validateApiKey("legacy-hashed-secret-12345")).toBe(true);
    const found = await db.getApiKeyByKey("legacy-hashed-secret-12345");
    expect(found?.id).toBe("legacy-hashed-row");
    // Presenting the stored hash itself must NOT authenticate.
    expect(await db.validateApiKey(hashed)).toBe(false);
    expect(await db.getApiKeyByKey(hashed)).toBeNull();
  });
});

describe("plaintext keys migrate to hash + envelope on validation (still copyable)", () => {
  it("a plaintext key validates, is hashed, and gets an envelope for dashboard view/copy", async () => {
    await seedLegacy("legacy-onwer", LEGACY_CUSTOM, "ONWER");
    expect((await storedRow("legacy-onwer")).key).toBe(LEGACY_CUSTOM);

    expect(await db.validateApiKey(LEGACY_CUSTOM)).toBe(true);
    const after = await storedRow("legacy-onwer");
    expect(after.key.startsWith("sha256:")).toBe(true);
    expect(after.key).not.toBe(LEGACY_CUSTOM);
    expect(db.decryptStoredApiKey(after.keyEnc)).toBe(LEGACY_CUSTOM);
    expect(after.name).toBe("ONWER");
    expect(after.isActive).toBe(1);

    const found = await db.getApiKeyByKey(LEGACY_CUSTOM);
    expect(found?.id).toBe("legacy-onwer");
    expect(found?.name).toBe("ONWER");
    expect(found?.hasReveal).toBe(true);
  });

  it("inactive and expired keys still fail validation", async () => {
    await seedLegacy("legacy-off", "inactive-legacy-key-1234", "off", 0);
    expect(await db.validateApiKey("inactive-legacy-key-1234")).toBe(false);
    await seedLegacy("legacy-exp", "expired-legacy-key-1234", "exp", 1, "2000-01-01T00:00:00.000Z");
    expect(await db.validateApiKey("expired-legacy-key-1234")).toBe(false);
  });
});

describe("update stores replacement value hashed + enveloped; the old value dies", () => {
  it("updateApiKey with a new plaintext key stores hash+envelope and invalidates the old value", async () => {
    const created = await db.createApiKey("rotating", "m-rot");
    expect(await db.validateApiKey(created.key)).toBe(true);
    const updated = await db.updateApiKey(created.id, { key: "replacement-custom-key-777" });
    expect(updated).not.toBeNull();
    const row = await storedRow(created.id);
    expect(row.key.startsWith("sha256:")).toBe(true);
    expect(row.key).not.toBe("replacement-custom-key-777");
    expect(db.decryptStoredApiKey(row.keyEnc)).toBe("replacement-custom-key-777");
    expect(await db.validateApiKey("replacement-custom-key-777")).toBe(true);
    expect(await db.validateApiKey(created.key)).toBe(false);
  });
});

describe("legacy hash-only rows recover envelopes from usageHistory", () => {
  it("recovers an exact hash match into an encrypted envelope and leaves unmatched rows uncopyable", async () => {
    const raw = "recoverable-legacy-key-123456";
    const unmatched = "unmatched-legacy-key-123456";
    await seedLegacy("legacy-recover", apiKeyUtils.hashApiKey(raw), "RecoverMe");
    await seedLegacy("legacy-unmatched", apiKeyUtils.hashApiKey(unmatched), "NoMatch");
    const adapter = await driver.getAdapter();
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [new Date().toISOString(), "test", "model", null, raw, "/v1/chat", 1, 1, 0, "ok", 2]
    );

    const recovered = await db.getApiKeyById("legacy-recover");
    expect(recovered?.hasReveal).toBe(true);
    const row = await storedRow("legacy-recover");
    expect(row.key.startsWith("sha256:")).toBe(true);
    expect(db.decryptStoredApiKey(row.keyEnc)).toBe(raw);

    const stillHashed = await db.getApiKeyById("legacy-unmatched");
    expect(stillHashed?.hasReveal).toBe(false);
  });
});

describe("route responses (source guarantees — the routes need Next.js)", () => {
  it("GET list uses toDashboardApiKeyRecord; POST 201 returns the full value and mask", () => {
    const src = readFileSync(new URL("../../src/app/api/keys/route.js", import.meta.url), "utf-8");
    expect(src).toContain("toDashboardApiKeyRecord");
    expect(src).toContain("keys: keys.map(toDashboardApiKeyRecord)");
    expect(src).not.toContain("NextResponse.json({ keys })");
    expect(src).toContain("key: apiKey.key");
    expect(src).toContain("keyMasked: maskApiKey(apiKey.key)");
    expect(src).toContain("status: 201");
  });

  it("GET detail and PUT use toDashboardApiKeyRecord (disclosing new value on regenerate/custom)", () => {
    const src = readFileSync(new URL("../../src/app/api/keys/[id]/route.js", import.meta.url), "utf-8");
    expect(src).toContain("toDashboardApiKeyRecord");
    expect(src).toContain("NextResponse.json({ key: toDashboardApiKeyRecord(key) })");
    expect(src).toContain("const formatted = toDashboardApiKeyRecord(updated);");
    expect(src).toContain("if (newPlaintext) formatted.key = newPlaintext;");
    expect(src).toContain("return NextResponse.json({ key: formatted });");
    expect(src).not.toContain("NextResponse.json({ key: updated })");
    expect(src).toContain("const newPlaintext = typeof updateData.key === \"string\" && updateData.key !== \"\" ? updateData.key : null;");
  });
});
