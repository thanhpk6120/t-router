// Regression: "Load models from provider" on an OpenAI-compatible node threw
// out of fetch() on a transient network failure / timeout, so the route fell
// into its outer catch and returned 500 even though a catalog was already
// stored. The UI showed an error toast instead of keeping the cached models.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

const upstream = vi.hoisted(() => ({ mode: "ok" }));

beforeEach(() => {
  upstream.mode = "ok";
  vi.stubGlobal("fetch", async (url) => {
    if (!String(url).startsWith("https://upstream.compat.test/")) {
      return new Response("unexpected url", { status: 404 });
    }
    if (upstream.mode === "network") throw new TypeError("fetch failed");
    if (upstream.mode === "rate-limit") return new Response("slow down", { status: 429 });
    return Response.json({ data: [{ id: "model-a", name: "Model A" }] });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const originalDataDir = process.env.DATA_DIR;
let GET;
let createProviderConnection;
let driver;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "9router-compat-refresh-"));
  vi.resetModules();
  ({ GET } = await import("@/app/api/providers/[id]/models/route.js"));
  ({ createProviderConnection } = await import("@/models/index.js"));
  driver = await import("@/lib/db/driver.js");
});

afterAll(() => {
  try { driver?.closeAdapter?.(); } catch {}
  try {
    if (process.env.DATA_DIR) fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch {}
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function seedConnection() {
  return createProviderConnection({
    provider: "openai-compatible-chat-compat-refresh-test",
    authType: "apikey",
    name: `compat-${Date.now()}`,
    apiKey: "sk-compat-test",
    providerSpecificData: { baseUrl: "https://upstream.compat.test/v1", apiType: "chat", prefix: "ct" },
  });
}

async function getModels(connectionId, refresh = false) {
  const url = `http://localhost/api/providers/${connectionId}/models${refresh ? "?refresh=1" : ""}`;
  return GET(new Request(url), { params: Promise.resolve({ id: connectionId }) });
}

describe("provider models refresh fallback", () => {
  it("keeps the stored catalog when the upstream request throws", async () => {
    const conn = await seedConnection();
    const first = await (await getModels(conn.id)).json();
    expect(first.models.map((m) => m.id)).toEqual(["model-a"]);

    upstream.mode = "network";
    const res = await getModels(conn.id, true);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.stale).toBe(true);
    expect(data.warning).toMatch(/Failed to fetch models/);
    expect(data.models.map((m) => m.id)).toEqual(["model-a"]);
  });

  it("keeps the stored catalog when the upstream returns an error status", async () => {
    const conn = await seedConnection();
    await getModels(conn.id);

    upstream.mode = "rate-limit";
    const res = await getModels(conn.id, true);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.stale).toBe(true);
    expect(data.warning).toMatch(/Failed to fetch models: 429/);
    expect(data.models.map((m) => m.id)).toEqual(["model-a"]);
  });
});
