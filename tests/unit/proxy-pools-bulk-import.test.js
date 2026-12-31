import { describe, it, expect, vi, beforeEach } from "vitest";

const mockSetActive = vi.fn();
const mockDeleteByIds = vi.fn();
const mockGetPools = vi.fn();
const mockGetBound = vi.fn();
const mockCreateBatch = vi.fn();
const mockRotate = vi.fn();
const mockUpdatePool = vi.fn();

vi.mock("@/lib/db/repos/proxyPoolsRepo", () => ({
  setProxyPoolsActive: (...args) => mockSetActive(...args),
  deleteProxyPoolsByIds: (...args) => mockDeleteByIds(...args),
  getProxyPools: (...args) => mockGetPools(...args),
  createProxyPoolsBatch: (...args) => mockCreateBatch(...args),
  getProxyPoolById: vi.fn(),
  updateProxyPool: (...args) => mockUpdatePool(...args),
}));
vi.mock("@/lib/db/repos/connectionsRepo", () => ({
  getBoundProxyPoolIds: (...args) => mockGetBound(...args),
}));
vi.mock("open-sse/utils/proxyRotator.js", () => ({
  rotateProxyWithRangeCheck: (...args) => mockRotate(...args),
}));
vi.mock("@/lib/auth/dashboardThrottle", () => ({
  checkDashboardThrottle: () => ({ allowed: true }),
  dashboardThrottleResponse: () => null,
  DASHBOARD_THROTTLE_MAX_MUTATE: 100,
}));
vi.mock("@/models", () => ({
  createProxyPool: vi.fn(),
  getProviderConnections: vi.fn(async () => []),
  getProxyPools: vi.fn(async () => []),
  validateProxyUrl: () => null,
}));

import { POST as bulkPost } from "../../src/app/api/proxy-pools/bulk/route.js";
import { POST as importPost } from "../../src/app/api/proxy-pools/import/route.js";

function req(url, body) {
  return new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

describe("proxy pool bulk/import routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("bulk activate updates ids in one call", async () => {
    mockSetActive.mockResolvedValue(2);
    const res = await bulkPost(req("http://localhost/api/proxy-pools/bulk", { action: "activate", ids: ["a", "b", "a"] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ action: "activate", updated: 2 });
    expect(mockSetActive).toHaveBeenCalledWith(["a", "b"], true);
  });

  it("bulk delete skips bound pools and the direct pool", async () => {
    mockGetBound.mockResolvedValue(["a"]);
    mockDeleteByIds.mockResolvedValue(1);
    const res = await bulkPost(req("http://localhost/api/proxy-pools/bulk", { action: "delete", ids: ["a", "b", "direct"] }));
    expect(await res.json()).toEqual({ action: "delete", deleted: 1, skippedBound: 1, skipped: 1 });
    expect(mockDeleteByIds).toHaveBeenCalledWith(["b"]);
  });

  it("rejects unknown actions and empty ids", async () => {
    expect((await bulkPost(req("http://localhost/api/proxy-pools/bulk", { action: "drop", ids: ["a"] }))).status).toBe(400);
    expect((await bulkPost(req("http://localhost/api/proxy-pools/bulk", { action: "activate", ids: [] }))).status).toBe(400);
  });

  it("import validates, dedupes through the repo, and reports invalid rows", async () => {
    mockCreateBatch.mockResolvedValue({ created: 1, skipped: 1 });
    const res = await importPost(req("http://localhost/api/proxy-pools/import", {
      items: [
        { name: "A", proxyUrl: "http://a:1" },
        { name: "B", proxyUrl: "http://b:2" },
        { name: "", proxyUrl: "http://c:3" },
      ],
    }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ created: 1, skipped: 1, failed: 1 });
    expect(mockCreateBatch).toHaveBeenCalledWith([
      expect.objectContaining({ name: "A", proxyUrl: "http://a:1" }),
      expect.objectContaining({ name: "B", proxyUrl: "http://b:2" }),
    ]);
  });
});
