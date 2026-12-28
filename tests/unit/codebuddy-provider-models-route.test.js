import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null, catalog: new Map() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [db.connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => (id === db.connection?.id ? db.connection : null),
}));
// In-memory catalog store: keeps the unit test out of the real ~/.trouter DB.
vi.mock("@/lib/db/index.js", () => ({
  getLoadedModels: async (key) => db.catalog.get(key) || null,
  setLoadedModels: async (key, value) => { db.catalog.set(key, value); },
}));

const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
const { clearCodeBuddyModelCache } = await import("../../open-sse/services/codebuddyModels.js");
const { setProviderCapsSource } = await import("../../open-sse/providers/capabilities.js");
const { setProviderThinkingLevelsSource } = await import("../../open-sse/providers/thinkingLevels.js");
const { LIVE_CATALOG_PROVIDERS } = await import("../../src/shared/utils/selectableModels.js");

const liveModels = [{
  id: "minimax-m4",
  name: "MiniMax-M4",
  maxInputTokens: 1200000,
  maxOutputTokens: 222000,
  supportsImages: true,
  supportsReasoning: true,
  supportsToolCall: true,
  onlyReasoning: true,
  reasoning: { canDisableThinking: false, supportedEfforts: ["low", "high"] },
}];

beforeEach(() => {
  clearCodeBuddyModelCache();
  db.catalog.clear();
  db.connection = {
    id: "cb-conn-1",
    provider: "codebuddy-cn",
    isActive: true,
    accessToken: "token-1",
    providerSpecificData: {},
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { models: liveModels } }),
  })));
});

afterEach(() => {
  clearCodeBuddyModelCache();
  setProviderCapsSource(null);
  setProviderThinkingLevelsSource(null);
  vi.unstubAllGlobals();
});

describe("CodeBuddy dashboard live catalog", () => {
  it("serves the live catalog through the provider-models route with caps and levels", async () => {
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    const model = data.models.find((entry) => entry.id === "minimax-m4");
    expect(model).toMatchObject({
      id: "minimax-m4",
      name: "MiniMax-M4",
      contextLength: 1200000,
      isVL: true,
      isReasoning: true,
      thinking_levels: ["low", "high"],
    });
  });

  it("serves — but does not persist — the bundled catalog when discovery fails on a cold cache", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.models.length).toBeGreaterThan(0);
    expect(data.source).toBe("static");
    expect(data.warning).toBeTruthy();
    expect(db.catalog.has("cb-conn-1")).toBe(false);
  });

  it("keeps the stored catalog (stale) when discovery fails after a good fetch", async () => {
    const stored = { models: [{ id: "stored-1", name: "Stored Model" }], source: "live", updatedAt: "2026-01-01T00:00:00.000Z" };
    db.catalog.set("cb-conn-1", stored);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.stale).toBe(true);
    expect(data.models.map((m) => m.id)).toContain("stored-1");
    expect(data.warning).toBeTruthy();
  });

  it("registers both CodeBuddy providers in the shared live catalog list and page live fetch", () => {
    expect(LIVE_CATALOG_PROVIDERS).toEqual(expect.arrayContaining(["codebuddy-cn", "codebuddy-intl"]));
    const pageSource = fs.readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/providers/[id]/page.js", import.meta.url),
      "utf-8"
    );
    expect(pageSource).toContain("/api/providers/${connection.id}/models");
    expect(pageSource).toContain("/api/providers/${encodeURIComponent(providerId)}/models");
  });
});
