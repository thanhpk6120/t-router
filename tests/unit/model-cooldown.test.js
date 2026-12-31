import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let settings;
let cooldown;
let conn;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t-router-model-cooldown-"));
  process.env.DATA_DIR = tempDir;
  db = await import("@/lib/db/index.js");
  await db.initDb();
  settings = await import("@/lib/db/repos/settingsRepo.js");
  cooldown = await import("@/shared/services/modelCooldown.js");
  conn = await db.createProviderConnection({
    provider: "opencode",
    authType: "none",
    name: "cooldown-test",
    providerSpecificData: { baseUrl: "http://127.0.0.1:1" },
  });
});

afterAll(async () => {
  await db.closeAdapter();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("model cooldown persistence", () => {
  it("records configured statuses per connection/model and clears removed statuses", async () => {
    await settings.updateSettings({ modelCooldownStatuses: [429, 503] });
    const recorded = await cooldown.recordModelCooldown({
      provider: "opencode",
      model: "jev-1.13-free",
      connectionId: conn.id,
      kind: "systemone",
      status: 429,
      response: new Response(null, { status: 429, headers: { "retry-after": "1" } }),
    });

    expect(recorded).toBe(true);
    const rows = await cooldown.getBlockedModelConnections("opencode", "jev-1.13-free");
    expect(rows).toHaveLength(1);
    expect(rows[0].connectionId).toBe(conn.id);
    expect(rows[0].status).toBe(429);
    expect(rows[0].nextProbeAt).toBeGreaterThan(Date.now());

    await settings.updateSettings({ modelCooldownStatuses: [503] });
    expect(await cooldown.getBlockedModelConnections("opencode", "jev-1.13-free")).toHaveLength(0);
  });

  it("validates and deduplicates configured statuses", async () => {
    await settings.updateSettings({ modelCooldownStatuses: [429, 429, 503] });
    expect((await settings.getSettings()).modelCooldownStatuses).toEqual([429, 503]);
    await settings.updateSettings({ modelCooldownStatuses: [429, 700] });
    expect((await settings.getSettings()).modelCooldownStatuses).toEqual([429, 404, 502, 503]);
  });

  it("ignores statuses outside the configured set and supports disabling", async () => {
    await settings.updateSettings({ modelCooldownStatuses: [429] });
    expect(await cooldown.recordModelCooldown({
      provider: "opencode",
      model: "jev-1.14",
      connectionId: conn.id,
      kind: "systemone",
      status: 404,
      response: new Response(null, { status: 404 }),
    })).toBe(false);

    await settings.updateSettings({ modelCooldownStatuses: [] });
    expect(await cooldown.recordModelCooldown({
      provider: "opencode",
      model: "jev-1.14",
      connectionId: conn.id,
      kind: "systemone",
      status: 429,
      response: new Response(null, { status: 429 }),
    })).toBe(false);
  });
});

describe("credential selection with cooldowns", () => {
  it("recognizes only provider-setting tests with the dedicated header and internal token", async () => {
    const { getInternalApiToken } = await import("@/lib/auth/internalToken.js");
    const token = await getInternalApiToken();
    const { getInternalHeaders } = await import("@/app/api/models/test/ping.js");
    expect((await getInternalHeaders())["x-9r-provider-test"]).toBeUndefined();
    expect((await getInternalHeaders({ providerTest: true }))["x-9r-provider-test"]).toBe("1");
    const probe = new Request("http://localhost/v1/chat/completions", {
      headers: { "x-9r-provider-test": "1" },
    });
    expect(await cooldown.isProviderTest(probe, token)).toBe(true);
    expect(await cooldown.isProviderTest(probe, "not-the-internal-token")).toBe(false);
    expect(await cooldown.isProviderTest(new Request("http://localhost/v1/chat/completions"), token)).toBe(false);
    expect(await cooldown.isProviderTest(new Request("http://localhost/v1/chat/completions", {
      headers: { "x-9r-capability-probe": "1" },
    }), token)).toBe(false);
  });

  it("does not stamp selection state during a health check", async () => {
    const auth = await import("@/sse/services/auth.js");
    const c = await db.createProviderConnection({ provider: "openai-health", authType: "apikey", name: "health", apiKey: "h" });
    await auth.getProviderCredentials("openai-health", null, "gpt-health", { healthCheck: true });
    const stored = await db.getProviderConnectionById(c.id);
    expect(stored.lastUsedAt || null).toBe(null);
  });

  it("skips only the cooled connection while another account can serve", async () => {
    const auth = await import("@/sse/services/auth.js");
    const a = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "a", apiKey: "a" });
    const b = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "b", apiKey: "b" });
    const picked = await auth.getProviderCredentials("openai", null, "gpt-test", {
      modelCooldowns: new Map([[a.id, { connectionId: a.id, nextProbeAt: Date.now() + 60_000 }]]),
    });
    expect(picked.connectionId).toBe(b.id);

    const blocked = await auth.getProviderCredentials("openai", null, "gpt-test", {
      modelCooldowns: new Map([
        [a.id, { connectionId: a.id, nextProbeAt: Date.now() + 60_000 }],
        [b.id, { connectionId: b.id, nextProbeAt: Date.now() + 120_000 }],
      ]),
    });
    expect(blocked.modelCooldowns).toHaveLength(2);
  });
});
