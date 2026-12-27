// /v1/systemone combo expansion: a kind="systemone" combo name routes through
// its members with fallback, and x-connection-id pins the account.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "so-fallback", kind: "systemone", models: ["v1m/rev-latest", "nace/drex-max"] },
  ],
  classCalls: [],
}));
const mocks = vi.hoisted(() => ({
  handleSystemoneCore: vi.fn(),
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
  clearAccountError: vi.fn(async () => {}),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({
    requireApiKey: false,
    comboStrategy: "fallback",
    comboStrategies: {},
    comboStickyRoundRobinLimit: 1,
    comboMemberAttemptCap: 10,
  }),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getCustomModels: async () => [],
  getApiKeyByKey: async () => null,
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (m) => {
    const i = m.indexOf("/");
    return i > 0 ? { provider: m.slice(0, i), model: m.slice(i + 1) } : { provider: null, model: m };
  },
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  enforceKeyAccessResolved: async () => null,
}));
vi.mock("@/sse/services/keyAdmission.js", () => ({ withKeyAdmission: async (_req, fn) => fn() }));
vi.mock("@/sse/services/modalityUsage.js", () => ({ recordModalityUsage: () => {} }));
vi.mock("@/lib/spamAbuse.js", () => ({ clientMetaFromRequest: () => ({}) }));
vi.mock("@/sse/utils/requestId.js", () => ({
  requestIdFromRequest: () => null,
  attachRequestId: (response) => response,
}));
vi.mock("open-sse/handlers/systemoneCore.js", () => ({
  handleSystemoneCore: mocks.handleSystemoneCore,
  validateSystemonePayload: () => null,
}));

const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");

const post = (model, extraHeaders = {}) => new Request("http://localhost/v1/systemone", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...extraHeaders },
  body: JSON.stringify({ model, state: "customer issue", questions: { urgent: { type: "noul" } } }),
});

describe("/v1/systemone combo fallback", () => {
  beforeEach(() => {
    fx.classCalls.length = 0;
    mocks.getProviderCredentials.mockImplementation(async (provider, exclude) => {
      const id = `c-${provider}`;
      if (exclude && typeof exclude.has === "function" && exclude.has(id)) {
        return { allRateLimited: true, lastError: "boom", lastErrorCode: 503, retryAfterHuman: "1s" };
      }
      return { connectionId: id, connectionName: `${provider}-acct`, apiKey: `${provider}-key`, allRateLimited: false };
    });
    mocks.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      fx.classCalls.push(modelInfo.provider);
      if (modelInfo.provider === "v1m") {
        return { success: false, status: 500, error: "v1m down", response: new Response("fail", { status: 500 }) };
      }
      return {
        success: true,
        response: new Response(JSON.stringify({ answers: { urgent: { type: "noul", noul: 0.93 } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      };
    });
  });

  it("falls back to the next combo member when the first fails", async () => {
    const res = await handleSystemone(post("so-fallback"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.answers.urgent.noul).toBe(0.93);
    expect(fx.classCalls).toEqual(["v1m", "nace"]);
  });

  it("pins the account from x-connection-id on a direct model call", async () => {
    const res = await handleSystemone(post("nace/drex-max", { "x-connection-id": "conn-xyz" }));
    expect(res.status).toBe(200);
    expect(mocks.getProviderCredentials).toHaveBeenCalledWith(
      "nace",
      expect.any(Set),
      "drex-max",
      { preferredConnectionId: "conn-xyz" },
    );
  });
});
