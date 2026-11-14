// Stale custom-provider node recovery: same upstream or nothing.
//
// Regression lock for the cross-vendor leak: "fall back to any active custom
// node" sent a model id to another vendor with that vendor's API key
// (upstream 404 model_not_found). The rule under test: recover only when the
// deleted id's upstream (baseUrl from surviving connection rows) matches a
// live node; otherwise refuse.
//
// Run from tests/:
//   npx vitest run unit/custom-node-fallback.test.js
import { describe, it, expect } from "vitest";
import { resolveSameUpstreamNode } from "../../src/lib/network/customNodeFallback.js";

const NODES = [
  { id: "openai-compatible-chat-vilao", baseUrl: "https://api.vilao.ai/v1" },
  { id: "openai-compatible-chat-xing", baseUrl: "https://api.xingchiapi.com/v1" },
  { id: "anthropic-compatible-chat-claude", baseUrl: "https://api.hcnsec.cn/v1" },
];

const conn = (provider, baseUrl) => ({ provider, providerSpecificData: { baseUrl } });

describe("resolveSameUpstreamNode", () => {
  it("never borrows for a node that still exists", () => {
    const got = resolveSameUpstreamNode({
      staleProviderId: "openai-compatible-chat-vilao",
      nodes: NODES,
      connections: [conn("openai-compatible-chat-vilao", "https://api.vilao.ai/v1")],
      nodeIdPrefix: "openai-compatible-chat-",
    });
    expect(got).toBeNull();
  });

  it("recovers onto the node serving the same upstream", () => {
    const got = resolveSameUpstreamNode({
      staleProviderId: "openai-compatible-chat-old-vilao",
      nodes: NODES,
      connections: [conn("openai-compatible-chat-old-vilao", "https://api.vilao.ai/v1/")],
      nodeIdPrefix: "openai-compatible-chat-",
    });
    expect(got?.id).toBe("openai-compatible-chat-vilao");
  });

  it("refuses when no live node serves that upstream", () => {
    const got = resolveSameUpstreamNode({
      staleProviderId: "openai-compatible-chat-old-vilao",
      nodes: NODES,
      connections: [conn("openai-compatible-chat-old-vilao", "https://api.vilao.ai/v1")],
      nodeIdPrefix: "openai-compatible-chat-xing",
    });
    expect(got).toBeNull();
  });

  it("refuses when the upstream cannot be proven", () => {
    const got = resolveSameUpstreamNode({
      staleProviderId: "openai-compatible-chat-old-vilao",
      nodes: NODES,
      connections: [],
      nodeIdPrefix: "openai-compatible-chat-",
    });
    expect(got).toBeNull();
  });

  it("keeps families apart", () => {
    const got = resolveSameUpstreamNode({
      staleProviderId: "anthropic-compatible-chat-old-claude",
      nodes: NODES,
      connections: [conn("anthropic-compatible-chat-old-claude", "https://api.vilao.ai/v1")],
      nodeIdPrefix: "anthropic-compatible-chat-",
    });
    expect(got).toBeNull();
  });

  it("tolerates junk input", () => {
    expect(resolveSameUpstreamNode()).toBeNull();
    expect(resolveSameUpstreamNode({ staleProviderId: "" })).toBeNull();
    expect(resolveSameUpstreamNode({ staleProviderId: "x", nodes: null, connections: null })).toBeNull();
  });
});
