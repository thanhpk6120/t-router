import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetProxyPools = vi.fn();
const mockUpdateProxyPool = vi.fn(async () => ({}));
const mockTestProxyUrl = vi.fn();

vi.mock("@/lib/db/repos/proxyPoolsRepo", () => ({
  getProxyPools: (...args) => mockGetProxyPools(...args),
  updateProxyPool: (...args) => mockUpdateProxyPool(...args),
}));

vi.mock("@/lib/network/proxyTest", () => ({
  testProxyUrl: (...args) => mockTestProxyUrl(...args),
  testRelayUrl: vi.fn(async () => ({ ok: true, status: 200 })),
}));

import { recoverErroredProxyPools, PROXY_RECOVERY_INTERVAL_MS } from "../../src/lib/network/proxyHealthJob.js";

describe("proxy recovery job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retests only active pools flagged with a first-token timeout and reactivates recovered ones", async () => {
    expect(PROXY_RECOVERY_INTERVAL_MS).toBe(300_000);
    mockGetProxyPools.mockResolvedValue([
      { id: "p1", proxyUrl: "http://p1:8080", isActive: true, testStatus: "error", firstTokenTimeout: true, type: "http" },
      { id: "p2", proxyUrl: "http://p2:8080", isActive: true, testStatus: "error", type: "http" },
      { id: "p3", proxyUrl: "http://p3:8080", isActive: false, testStatus: "error", firstTokenTimeout: true, type: "http" },
      { id: "direct", proxyUrl: "direct", isActive: true, testStatus: "error", type: "direct" },
    ]);
    mockTestProxyUrl.mockResolvedValue({ ok: true, status: 200 });

    const result = await recoverErroredProxyPools();

    expect(result).toEqual({ skipped: false, checked: 1, recovered: 1 });
    expect(mockTestProxyUrl).toHaveBeenCalledTimes(1);
    expect(mockTestProxyUrl).toHaveBeenCalledWith({ proxyUrl: "http://p1:8080" });
    expect(mockUpdateProxyPool).toHaveBeenCalledWith("p1", expect.objectContaining({
      testStatus: "active",
      firstTokenTimeout: false,
      lastError: null,
    }));
  });

  it("keeps a still-failing pool flagged", async () => {
    mockGetProxyPools.mockResolvedValue([
      { id: "p1", proxyUrl: "http://p1:8080", isActive: true, testStatus: "error", firstTokenTimeout: true, type: "http" },
    ]);
    mockTestProxyUrl.mockResolvedValue({ ok: false, status: 500, error: "boom" });

    const result = await recoverErroredProxyPools();

    expect(result).toEqual({ skipped: false, checked: 1, recovered: 0 });
    expect(mockUpdateProxyPool).toHaveBeenCalledWith("p1", expect.objectContaining({
      testStatus: "error",
      lastError: "boom",
    }));
  });
});
