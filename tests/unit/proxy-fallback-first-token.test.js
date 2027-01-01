import { describe, it, expect, vi, beforeEach } from "vitest";

const mockUpdateProxyPool = vi.fn();
const mockGetProxyPools = vi.fn(async () => []);
const mockGetProxyPoolById = vi.fn();

vi.mock("@/models", () => ({
  getProxyPoolById: (...args) => mockGetProxyPoolById(...args),
  getProxyPools: (...args) => mockGetProxyPools(...args),
}));

vi.mock("../../src/lib/db/repos/proxyPoolsRepo.js", () => ({
  updateProxyPool: (...args) => mockUpdateProxyPool(...args),
}));

vi.mock("@/lib/network/proxyTest", () => ({
  testProxyUrl: vi.fn(async () => ({ ok: true, status: 200 })),
  testRelayUrl: vi.fn(async () => ({ ok: true, status: 200 })),
}));

import { proxyAwareFetch, resetProxyHostCooldownsForTests } from "../../open-sse/utils/proxyFetch.js";
import { resolveRotationPoolIds } from "../../src/lib/network/connectionProxy.js";
import {
  DEFAULT_PROXY_FALLBACK_TIMEOUT_SECONDS,
  proxyFallbackTimeoutMsForOverride,
  resolveProxyFallbackTimeoutSeconds,
} from "../../open-sse/config/proxyFallback.js";

const CANDIDATES = [
  { proxyUrl: "http://127.0.0.1:9001", id: "p1", name: "Slow" },
  { proxyUrl: "http://127.0.0.1:9002", id: "p2", name: "Fast" },
];

function sseResponse(chunks, { keepOpen = false } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!keepOpen) controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("proxy fallback first-token policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProxyHostCooldownsForTests();
  });

  it("normalizes timeout values and only enables the fallback strategy", () => {
    expect(resolveProxyFallbackTimeoutSeconds(undefined)).toBe(DEFAULT_PROXY_FALLBACK_TIMEOUT_SECONDS);
    expect(resolveProxyFallbackTimeoutSeconds(0)).toBe(0);
    expect(resolveProxyFallbackTimeoutSeconds(999)).toBe(300);
    expect(proxyFallbackTimeoutMsForOverride({ rotateStrategy: "fallback" })).toBe(10000);
    expect(proxyFallbackTimeoutMsForOverride({ rotateStrategy: "fallback", proxyFallbackTimeoutSeconds: 0 })).toBe(0);
    expect(proxyFallbackTimeoutMsForOverride({ rotateStrategy: "round-robin" })).toBe(0);
  });

  it("aborts a proxy that only emits SSE metadata without marking healthy pool testStatus=error and falls back to the next proxy", async () => {
    const original = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start"}\n\n',
        ], { keepOpen: true });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST" }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 60,
        candidateProxies: CANDIDATES,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(attempts).toBe(2);
      // Post-headers TTFT stall must not flip a healthy proxy pool to persistent testStatus="error".
      expect(mockUpdateProxyPool).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("marks pool testStatus=error when proxy times out before response headers (phase=connect)", async () => {
    const original = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = vi.fn(async (_url, opts) => {
      attempts += 1;
      if (attempts === 1) {
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason || new Error("fetch connect timeout")), { once: true });
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST", stream: true }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 60,
        candidateProxies: CANDIDATES,
      });
      expect(res.status).toBe(200);
      expect(attempts).toBe(2);
      expect(mockUpdateProxyPool).toHaveBeenCalledWith("p1", expect.objectContaining({
        testStatus: "error",
        firstTokenTimeout: true,
        lastError: expect.stringContaining("First-token timeout"),
      }));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not count SSE metadata as first token; waits for real output when it arrives in time", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          await new Promise((resolve) => setTimeout(resolve, 20));
          controller.enqueue(encoder.encode('data: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST" }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 300,
        candidateProxies: CANDIDATES,
      });
      expect(await res.text()).toContain('"text":"hi"');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(mockUpdateProxyPool).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("recognizes OpenAI Responses API delta output as the first token", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n'));
          await new Promise((resolve) => setTimeout(resolve, 20));
          controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/responses", { method: "POST" }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 300,
        candidateProxies: CANDIDATES,
      });
      expect(await res.text()).toContain("Hello");
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(mockUpdateProxyPool).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not apply first-token fallback to non-streaming requests", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ stream: false }),
      }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 20,
        candidateProxies: CANDIDATES,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(mockUpdateProxyPool).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not mark a candidate when the shared phase budget, not the first-token budget, expired", async () => {
    const original = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return sseResponse(['event: message_start\ndata: {"type":"message_start"}\n\n'], { keepOpen: true });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    try {
      await expect(proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST", stream: true, connectTimeoutMs: 40 }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 300,
        candidateProxies: [
          ...CANDIDATES,
          { proxyUrl: "http://127.0.0.1:9003", id: "p3", name: "Third" },
        ],
      })).rejects.toThrow();
      expect(mockUpdateProxyPool).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("marks a slow connect as errored and falls back before headers arrive", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls += 1;
      if (calls === 1) {
        return await new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(new Error("fetch connect timeout")), { once: true });
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      const res = await proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST", stream: true }, {
        proxyIntended: true,
        directActive: false,
        proxyFallbackTimeoutMs: 50,
        candidateProxies: CANDIDATES,
      });
      expect(res.status).toBe(200);
      expect(calls).toBe(2);
      expect(mockUpdateProxyPool).toHaveBeenCalledWith("p1", expect.objectContaining({ testStatus: "error" }));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("skips pools marked with a first-token timeout when building rotation targets", () => {
    const pools = [
      { id: "a", proxyUrl: "http://a:1", firstTokenTimeout: true },
      { id: "b", proxyUrl: "http://b:2", testStatus: "error" },
      { id: "c", proxyUrl: "http://c:3", testStatus: "active" },
    ];
    expect(resolveRotationPoolIds(pools, undefined)).toEqual(["b", "c"]);
    expect(resolveRotationPoolIds(pools, ["a", "b"])).toEqual(["b"]);
  });
});
