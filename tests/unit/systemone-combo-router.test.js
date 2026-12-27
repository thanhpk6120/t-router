// Smart Router training on a System One combo: the router model may be a
// kind="systemone" combo; its members are tried in order until one answers.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { resolveSystemoneModelsUrl, filterSystemoneCatalog } from "../../open-sse/services/systemoneModels.js";

const fx = vi.hoisted(() => ({ providersCalled: [] }));
const mocks = vi.hoisted(() => ({
  handleSystemoneCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getComboByName: async (name) => (name === "so-router-combo"
    ? { id: "c1", name, kind: "systemone", models: ["v1m/rev-latest", "nace/drex-max"] }
    : null),
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (m) => {
    const i = m.indexOf("/");
    return i > 0 ? { provider: m.slice(0, i), model: m.slice(i + 1) } : { provider: null, model: m };
  },
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: async (provider, _exclude, model) => ({
    connectionId: `c-${provider}`,
    connectionName: `${provider}-acct`,
    model,
    allRateLimited: false,
  }),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c }));
vi.mock("open-sse/handlers/systemoneCore.js", () => ({
  handleSystemoneCore: mocks.handleSystemoneCore,
}));

const { resolveSmartChoice } = await import("../../src/sse/services/systemoneRouter.js");

describe("resolveSmartChoice with a System One combo router", () => {
  beforeEach(() => {
    fx.providersCalled.length = 0;
    mocks.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      fx.providersCalled.push(modelInfo.provider);
      if (modelInfo.provider === "v1m") {
        return { success: false, status: 503, error: "unavailable" };
      }
      return {
        success: true,
        response: new Response(JSON.stringify({
          answers: { route: { type: "choice", choice: "openai/gpt-4o", confidence: 0.9 } },
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
      };
    });
  });

  it("falls back across combo members and returns the parsed route", async () => {
    const route = await resolveSmartChoice({
      body: { messages: [{ role: "user", content: "Write a SQL query" }] },
      models: ["openai/gpt-4o", "anthropic/claude-sonnet"],
      routerModel: "so-router-combo",
    });
    expect(route?.choice).toBe("openai/gpt-4o");
    expect(fx.providersCalled).toEqual(["v1m", "nace"]);
  });
});

describe("System One catalog helpers", () => {
  it("resolves catalog URLs from explicit modelsUrl and modelsFetcher", () => {
    expect(resolveSystemoneModelsUrl("v1m")).toBe("https://v1m.ir/v1/models");
    expect(resolveSystemoneModelsUrl("nace")).toBe("https://console.nace.ai/v1/models");
    expect(resolveSystemoneModelsUrl("opencode-zen")).toBe("https://opencode.ai/zen/v1/models");
  });

  it("tags systemone-only provider rows and drops other kinds", () => {
    const rows = filterSystemoneCatalog([{ id: "rev-latest", name: "Rev Latest" }], "v1m");
    expect(rows).toEqual([{ id: "rev-latest", name: "Rev Latest", kind: "systemone" }]);

    const mixed = filterSystemoneCatalog([
      { id: "jev-1.13-free", name: "Jev" },
      { id: "claude-sonnet-4", name: "Claude" },
    ], "opencode");
    expect(mixed.map((m) => m.id)).toEqual(["jev-1.13-free"]);
  });
});
