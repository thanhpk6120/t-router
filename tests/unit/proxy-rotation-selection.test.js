import { describe, it, expect, vi } from "vitest";

vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(),
  getProxyPools: vi.fn(async () => []),
}));

import { resolveRotationPoolIds } from "../../src/lib/network/connectionProxy.js";

const pools = [
  { id: "a", proxyUrl: "http://a:1" },
  { id: "b", proxyUrl: "http://b:2" },
  { id: "c", proxyUrl: "" },
  { id: "d", proxyUrl: "http://d:4" },
];

describe("resolveRotationPoolIds", () => {
  it("returns every usable pool when no selection is saved", () => {
    expect(resolveRotationPoolIds(pools, undefined)).toEqual(["a", "b", "d"]);
    expect(resolveRotationPoolIds(pools, [])).toEqual(["a", "b", "d"]);
  });

  it("restricts rotation to the selected subset, keeping its priority order", () => {
    expect(resolveRotationPoolIds(pools, ["d", "a"])).toEqual(["d", "a"]);
  });

  it("keeps direct last when real pools are selected", () => {
    const withDirect = [...pools, { id: "direct", proxyUrl: "direct" }];
    expect(resolveRotationPoolIds(withDirect, ["direct", "d", "a"])).toEqual(["d", "a", "direct"]);
  });

  it("drops selected ids that are gone or unusable", () => {
    expect(resolveRotationPoolIds(pools, ["c", "zzz", "b"])).toEqual(["b"]);
  });

  it("handles empty inputs", () => {
    expect(resolveRotationPoolIds([], ["a"])).toEqual([]);
    expect(resolveRotationPoolIds(null, null)).toEqual([]);
  });
});
