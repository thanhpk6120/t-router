import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { proxyAwareFetch, evictProxyDispatcher, resetProxyHostCooldownsForTests } from "../../open-sse/utils/proxyFetch.js";
import { resetOpencodeTlsSession, __test__ as tlsTest } from "../../open-sse/services/opencodeTlsClient.js";
import { tagProxyFailure } from "../../open-sse/utils/proxyProvenance.js";
import { clearBadRanges, setProxyRefreshing } from "../../open-sse/utils/proxyRotator.js";
import { BaseExecutor } from "../../open-sse/executors/base.js";

const originalFetch = globalThis.fetch;

function jsonRes(status, body = { ok: true }, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  resetProxyHostCooldownsForTests();
  clearBadRanges();
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  resetProxyHostCooldownsForTests();
  globalThis.fetch = originalFetch;
});

describe("proxyFetch per-host proxy cooldown", () => {
  it("demotes a 429'd proxy behind healthy candidates for the same host only", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:41001", id: "p1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:41002", id: "p2", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:41003", id: "p3", rotateLink: "" },
    ];
    const seenA = [];
    const directFetchA = Object.assign(async (_url, _opts, proxyUrl) => {
      seenA.push(proxyUrl);
      if (proxyUrl === "http://127.0.0.1:41001") return jsonRes(429, { error: "limit" });
      return jsonRes(200);
    }, { proxyCapable: true });

    const r1 = await proxyAwareFetch(
      "https://host-a.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: directFetchA },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(r1.status).toBe(200);
    expect(seenA).toEqual(["http://127.0.0.1:41001", "http://127.0.0.1:41002"]);

    // Next request to host-a skips p1 (starts directly at p2).
    const seenA2 = [];
    const directFetchA2 = Object.assign(async (_url, _opts, proxyUrl) => {
      seenA2.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://host-a.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: directFetchA2 },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(seenA2).toEqual(["http://127.0.0.1:41002"]);

    // Host-b is unaffected: still starts at p1.
    const seenB = [];
    const directFetchB = Object.assign(async (_url, _opts, proxyUrl) => {
      seenB.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://host-b.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: directFetchB },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(seenB).toEqual(["http://127.0.0.1:41001"]);
  });

  it("caps probes to 2 candidates when all proxies are cooling down and clears cooldown on recovery", async () => {
    const candidates = Array.from({ length: 5 }, (_, i) => ({
      proxyUrl: `http://127.0.0.1:${42001 + i}`,
      id: `p${i + 1}`,
      rotateLink: "",
    }));
    const firstRun = [];
    const failAll = Object.assign(async (_url, _opts, proxyUrl) => {
      firstRun.push(proxyUrl);
      return jsonRes(429, { error: "rate_limit" });
    }, { proxyCapable: true });

    await expect(
      proxyAwareFetch(
        "https://cooled.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failAll },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 5 configured proxies failed/);
    expect(firstRun).toHaveLength(5);

    // Second request while all 5 are cooling down only probes 2.
    const secondRun = [];
    const failProbe = Object.assign(async (_url, _opts, proxyUrl) => {
      secondRun.push(proxyUrl);
      return jsonRes(429, { error: "rate_limit" });
    }, { proxyCapable: true });

    await expect(
      proxyAwareFetch(
        "https://cooled.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failProbe },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 2 configured proxies failed/);
    expect(secondRun).toHaveLength(2);

    // Recovery: a 200 clears cooldown for the probed candidate immediately.
    const recoverRun = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      recoverRun.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    const recovered = await proxyAwareFetch(
      "https://cooled.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(recovered.status).toBe(200);
    expect(recoverRun).toHaveLength(1);
  });

  it("isolates cooldown keys for distinct credentials sharing the same host:port", async () => {
    const candidates = [
      { proxyUrl: "http://user-s1:pass@127.0.0.1:43001", id: "s1", rotateLink: "" },
      { proxyUrl: "http://user-s2:pass@127.0.0.1:43001", id: "s2", rotateLink: "" },
      { proxyUrl: "http://user-s3:pass@127.0.0.1:43001", id: "s3", rotateLink: "" },
    ];
    const first = [];
    const fetch1 = Object.assign(async (_url, _opts, proxyUrl) => {
      first.push(proxyUrl);
      if (proxyUrl.includes("user-s1")) return jsonRes(429, { error: "limit" });
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://creds.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: fetch1 },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(first).toEqual([candidates[0].proxyUrl, candidates[1].proxyUrl]);

    // Second request skips user-s1 only, still starts at user-s2 (not cooled down by user-s1).
    const second = [];
    const fetch2 = Object.assign(async (_url, _opts, proxyUrl) => {
      second.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://creds.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: fetch2 },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(second).toEqual([candidates[1].proxyUrl]);
  });

  it("does not apply static cooldown to rotating proxies or local OpencodeTlsUnavailableError", async () => {
    const rotating = [
      { proxyUrl: "http://127.0.0.1:44001", id: "rot1", rotateLink: "http://rot.invalid/1" },
      { proxyUrl: "http://127.0.0.1:44002", id: "static2", rotateLink: "" },
    ];
    const rotFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === rotating[0].proxyUrl) return jsonRes(429);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://rot.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: rotFetch },
      { proxyIntended: true, directActive: false, candidateProxies: rotating, proxyRotateStatuses: [429] }
    );
    // Simulate background rotation completing; rotating[0] must NOT be stuck in static cooldown.
    setProxyRefreshing(rotating[0].proxyUrl, false);
    const seenAfter = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seenAfter.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://rot.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: rotating, proxyRotateStatuses: [429] }
    );
    expect(seenAfter).toEqual([rotating[0].proxyUrl]);

    // Local dependency error does not cool down static proxy.
    const statics = [
      { proxyUrl: "http://127.0.0.1:44011", id: "st1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:44012", id: "st2", rotateLink: "" },
    ];
    const depErrFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === statics[0].proxyUrl) {
        const err = new Error("wreq-js missing");
        err.name = "OpencodeTlsUnavailableError";
        throw err;
      }
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://dep.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: depErrFetch },
      { proxyIntended: true, directActive: false, candidateProxies: statics, proxyRotateStatuses: [429] }
    );
    const depSeen = [];
    const depOk = Object.assign(async (_url, _opts, proxyUrl) => {
      depSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://dep.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: depOk },
      { proxyIntended: true, directActive: false, candidateProxies: statics, proxyRotateStatuses: [429] }
    );
    expect(depSeen).toEqual([statics[0].proxyUrl]);
  });

  it("does not cool down a proxy when aborted by shared phaseDeadline instead of first-token timeout", async () => {
    const statics = [
      { proxyUrl: "http://127.0.0.1:45001", id: "ph1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:45002", id: "ph2", rotateLink: "" },
    ];
    const sharedErrFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === statics[0].proxyUrl) {
        const err = new Error("[TTFT] phase exhausted");
        err.ttftRungExhausted = true;
        throw err;
      }
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://phase.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: sharedErrFetch },
      { proxyIntended: true, directActive: false, candidateProxies: statics, proxyRotateStatuses: [429] }
    );
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://phase.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: statics, proxyRotateStatuses: [429] }
    );
    expect(seen).toEqual([statics[0].proxyUrl]);
  });
});

describe("BaseExecutor does not retry exhausted proxy pool errors", () => {
  it("fails fast without invoking retry loop when tagProxyFailure carries candidateCount > 0", async () => {
    const ex = new BaseExecutor("test", {
      baseUrl: "https://x.example.test/v1/chat/completions",
      retry: { 502: { attempts: 3, delayMs: 0 } },
    });
    const proxyFetchMod = await import("../../open-sse/utils/proxyFetch.js");
    const spy = vi.spyOn(proxyFetchMod, "proxyAwareFetch").mockImplementationOnce(async () => {
      throw tagProxyFailure(new Error("[ProxyFetch] All 30 configured proxies failed"), {
        candidateCount: 30,
        reason: "HTTP 429",
      });
    });
    try {
      await expect(
        ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k" } })
      ).rejects.toThrow(/All 30 configured proxies failed/);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("opencodeTlsClient session cache isolation and targeted eviction", () => {
  afterEach(() => {
    resetOpencodeTlsSession();
  });

  it("keys sessionsByProxy separately for distinct credentials sharing host:port and evicts only the requested URL", () => {
    const k1 = tlsTest.sessionCacheKey("http://user-s1:pass@127.0.0.1:46001");
    const k2 = tlsTest.sessionCacheKey("http://user-s2:pass@127.0.0.1:46001");
    expect(k1).not.toBe(k2);
    expect(tlsTest.normalizeProxyKey("http://user-s1:pass@127.0.0.1:46001")).toBe("http://127.0.0.1:46001");
    expect(tlsTest.normalizeProxyKey("http://user-s2:pass@127.0.0.1:46001")).toBe("http://127.0.0.1:46001");

    const close1 = vi.fn();
    const close2 = vi.fn();
    tlsTest.sessionsByProxy.set(k1, Promise.resolve({ close: close1 }));
    tlsTest.sessionsByProxy.set(k2, Promise.resolve({ close: close2 }));

    resetOpencodeTlsSession("http://user-s1:pass@127.0.0.1:46001");
    expect(tlsTest.sessionsByProxy.has(k1)).toBe(false);
    expect(tlsTest.sessionsByProxy.has(k2)).toBe(true);
  });

  it("evictProxyDispatcher clears per-host cooldown for that proxy URL", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:47001", id: "e1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:47002", id: "e2", rotateLink: "" },
    ];
    const failFirst = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === candidates[0].proxyUrl) return jsonRes(429);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://evict.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: failFirst },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    evictProxyDispatcher(candidates[0].proxyUrl);
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://evict.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(seen).toEqual([candidates[0].proxyUrl]);
  });

  it("isolates systemone cooldown scope from default chat cooldown on the same host", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:48001", id: "sc1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:48002", id: "sc2", rotateLink: "" },
    ];
    const chatFail = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === candidates[0].proxyUrl) return jsonRes(429, { error: "chat limit" });
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://shared-host.example.test/inference/openai/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: chatFail },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );

    // System One on the same host is NOT cooled down by chat 429 (still starts at sc1)
    // and its 200 does NOT clear chat's cooldown on sc1.
    const sysSeen = [];
    const sysOk = Object.assign(async (_url, _opts, proxyUrl) => {
      sysSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://shared-host.example.test/v1/systemone",
      { method: "POST", body: "{}", directFetch: sysOk },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429], cooldownScope: "systemone" }
    );
    expect(sysSeen).toEqual([candidates[0].proxyUrl]);

    const chatSeen = [];
    const chatOk = Object.assign(async (_url, _opts, proxyUrl) => {
      chatSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://shared-host.example.test/inference/openai/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: chatOk },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(chatSeen).toEqual([candidates[1].proxyUrl]);

    // Reverse direction: systemone 429 does NOT cool down chat, and chat 200 does NOT clear systemone cooldown.
    const revCandidates = [
      { proxyUrl: "http://127.0.0.1:48011", id: "rv1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:48012", id: "rv2", rotateLink: "" },
    ];
    const sysFail = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === revCandidates[0].proxyUrl) return jsonRes(429, { error: "sys limit" });
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://rev-host.example.test/v1/systemone",
      { method: "POST", body: "{}", directFetch: sysFail },
      { proxyIntended: true, directActive: false, candidateProxies: revCandidates, proxyRotateStatuses: [429], cooldownScope: "systemone" }
    );

    const revChatSeen = [];
    const revChatOk = Object.assign(async (_url, _opts, proxyUrl) => {
      revChatSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://rev-host.example.test/inference/openai/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: revChatOk },
      { proxyIntended: true, directActive: false, candidateProxies: revCandidates, proxyRotateStatuses: [429] }
    );
    expect(revChatSeen).toEqual([revCandidates[0].proxyUrl]);

    const revSysSeen = [];
    const revSysOk = Object.assign(async (_url, _opts, proxyUrl) => {
      revSysSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://rev-host.example.test/v1/systemone",
      { method: "POST", body: "{}", directFetch: revSysOk },
      { proxyIntended: true, directActive: false, candidateProxies: revCandidates, proxyRotateStatuses: [429], cooldownScope: "systemone" }
    );
    expect(revSysSeen).toEqual([revCandidates[1].proxyUrl]);
  });
});
