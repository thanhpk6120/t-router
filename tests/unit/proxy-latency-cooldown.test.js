import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { proxyAwareFetch, evictProxyDispatcher, recordLiveProxyLatency, resetProxyHostCooldownsForTests } from "../../open-sse/utils/proxyFetch.js";
import { resetOpencodeTlsSession, __test__ as tlsTest } from "../../open-sse/services/opencodeTlsClient.js";
import { tagProxyFailure, getProxyFailureInfo } from "../../open-sse/utils/proxyProvenance.js";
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

describe("proxyFetch t.8 goals (single-flight, latency ordering, uniformStatus, hedging)", () => {
  it("coalesces concurrent probes on an exhausted pool so only 1 request probes 2 candidates", async () => {
    const candidates = Array.from({ length: 5 }, (_, i) => ({
      proxyUrl: `http://127.0.0.1:${49001 + i}`,
      id: `sf${i + 1}`,
      rotateLink: "",
    }));
    const failAll = Object.assign(async () => jsonRes(429, { error: "limit" }, { "retry-after": "15" }), { proxyCapable: true });

    await expect(
      proxyAwareFetch(
        "https://sf.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failAll },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 5 configured proxies failed/);

    let probeCalls = 0;
    let releaseProbe;
    const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
    const slowProbe = Object.assign(async () => {
      probeCalls += 1;
      await probeGate;
      return jsonRes(200);
    }, { proxyCapable: true });

    const reqs = Array.from({ length: 5 }, () =>
      proxyAwareFetch(
        "https://sf.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: slowProbe },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      ).then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason }),
      )
    );

    // Let the first request enter slowProbe.
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseProbe();
    const results = await Promise.all(reqs);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    expect(probeCalls).toBe(1);
    for (const r of rejected) {
      const info = getProxyFailureInfo(r.reason);
      expect(info?.singleFlightSkipped).toBe(true);
      expect(info?.uniformStatus).toBe(429);
      expect(info?.lastStatus).toBe(429);
      expect(info?.retryAfter).toBe("15");
    }

    // After recovery, the pool is unlocked and normal traffic succeeds immediately.
    const okFetch = Object.assign(async () => jsonRes(200), { proxyCapable: true });
    const after = await proxyAwareFetch(
      "https://sf.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(after.status).toBe(200);
  });

  it("orders healthy static proxies by latency ascending while preserving rotating-first", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49101", id: "lat-slow", rotateLink: "", lastLatencyMs: 1800 },
      { proxyUrl: "http://127.0.0.1:49102", id: "lat-fast", rotateLink: "", lastLatencyMs: 200 },
      { proxyUrl: "http://127.0.0.1:49103", id: "lat-none", rotateLink: "" },
    ];
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://lat.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
    );
    expect(seen).toEqual(["http://127.0.0.1:49102"]);

    // rotating-first invariant when proxySource === "both"
    const mixed = [
      { proxyUrl: "http://127.0.0.1:49111", id: "rot-slow", rotateLink: "http://rot.invalid/2", lastLatencyMs: 2500 },
      { proxyUrl: "http://127.0.0.1:49112", id: "st-fast", rotateLink: "", lastLatencyMs: 100 },
    ];
    const mixedSeen = [];
    const mixedOk = Object.assign(async (_url, _opts, proxyUrl) => {
      mixedSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://lat-mixed.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: mixedOk },
      { proxyIntended: true, directActive: false, proxySource: "both", candidateProxies: mixed, proxyRotateStatuses: [429] }
    );
    expect(mixedSeen).toEqual(["http://127.0.0.1:49111"]);
  });

  it("preserves lastStatus and uniformStatus on tagProxyFailure when all proxies return 429", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49201", id: "u1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49202", id: "u2", rotateLink: "" },
    ];
    const fail429 = Object.assign(async () => jsonRes(429, { error: "rate_limit" }, { "retry-after": "20" }), { proxyCapable: true });

    let caught = null;
    try {
      await proxyAwareFetch(
        "https://uniform.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: fail429 },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    const info = getProxyFailureInfo(caught);
    expect(info?.lastStatus).toBe(429);
    expect(info?.uniformStatus).toBe(429);
    expect(info?.retryAfter).toBe("20");
  });

  it("hedges pre-header request after hedgeDelayMs and aborts the slower primary leg", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49301", id: "h1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49302", id: "h2", rotateLink: "" },
    ];
    let primaryAborted = false;
    const hedgeFetch = Object.assign(async (_url, opts, proxyUrl) => {
      if (proxyUrl === candidates[0].proxyUrl) {
        return await new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(jsonRes(200, { winner: "primary" })), 5000);
          opts?.signal?.addEventListener("abort", () => {
            primaryAborted = true;
            clearTimeout(t);
            reject(opts.signal.reason || new Error("aborted"));
          }, { once: true });
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      return jsonRes(200, { winner: "hedge" });
    }, { proxyCapable: true });

    const startedAt = Date.now();
    const res = await proxyAwareFetch(
      "https://hedge.example.test/v1/chat/completions",
      { method: "POST", body: "{}", stream: true, directFetch: hedgeFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, hedgeDelayMs: 60 }
    );
    const elapsed = Date.now() - startedAt;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ winner: "hedge" });
    expect(primaryAborted).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });

  it("keeps BaseExecutor fail-fast when proxyFailure.singleFlightSkipped is true", async () => {
    const exec = new BaseExecutor("test-sf", { baseUrl: "https://sf-exec.example.test/v1/chat/completions" });
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      throw tagProxyFailure(
        new Error("[ProxyFetch] Skipping duplicate probe; another request is probing sf-exec.example.test"),
        { singleFlightSkipped: true, candidateCount: 0, lastStatus: 429, uniformStatus: 429 }
      );
    });
    try {
      await expect(
        exec.execute({
          model: "test-model",
          body: { messages: [] },
          stream: false,
          credentials: { apiKey: "k" },
        })
      ).rejects.toThrow(/Skipping duplicate probe/);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("sorts mixed rotating/static candidates transitively by latency when proxySource is omitted", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49401", id: "tr-a", rotateLink: "http://rot.invalid/a", lastLatencyMs: 2500 },
      { proxyUrl: "http://127.0.0.1:49402", id: "tr-b", rotateLink: "", lastLatencyMs: 2500 },
      { proxyUrl: "http://127.0.0.1:49403", id: "tr-c", rotateLink: "http://rot.invalid/c", lastLatencyMs: 100 },
    ];
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://trans.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates }
    );
    expect(seen).toEqual(["http://127.0.0.1:49403"]);
  });

  it("clears poolLastExhausted on evictProxyDispatcher so full pool is available again", async () => {
    const candidates = Array.from({ length: 4 }, (_, i) => ({
      proxyUrl: `http://127.0.0.1:${49501 + i}`,
      id: `ev${i + 1}`,
      rotateLink: "",
    }));
    const failAll = Object.assign(async () => jsonRes(429), { proxyCapable: true });
    await expect(
      proxyAwareFetch(
        "https://evpool.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failAll },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 4 configured proxies failed/);

    evictProxyDispatcher(candidates[0].proxyUrl);

    const seen = [];
    const failAgain = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(429);
    }, { proxyCapable: true });
    await expect(
      proxyAwareFetch(
        "https://evpool.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failAgain },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 4 configured proxies failed/);
    expect(seen).toHaveLength(4);
  });

  it("does not mark poolLastExhausted when all failures are local OpencodeTlsUnavailableError", async () => {
    const candidates = Array.from({ length: 4 }, (_, i) => ({
      proxyUrl: `http://127.0.0.1:${49601 + i}`,
      id: `loc${i + 1}`,
      rotateLink: "",
    }));
    const depFail = Object.assign(async () => {
      const err = new Error("wreq-js missing");
      err.name = "OpencodeTlsUnavailableError";
      throw err;
    }, { proxyCapable: true });

    await expect(
      proxyAwareFetch(
        "https://localdep.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: depFail },
        { proxyIntended: true, directActive: false, candidateProxies: candidates }
      )
    ).rejects.toThrow(/All 4 configured proxies failed/);

    const seen = [];
    const secondRun = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://localdep.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: secondRun },
      { proxyIntended: true, directActive: false, candidateProxies: candidates }
    );
    expect(seen).toEqual([candidates[0].proxyUrl]);
  });

  it("prefers newer DB lastLatencyAt over stale in-memory live latency and ignores null", async () => {
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    if (!(globalThis.__trouterProxyRoutingLatency instanceof Map)) {
      globalThis.__trouterProxyRoutingLatency = new Map();
    }
    globalThis.__trouterProxyRoutingLatency.set("ts-a", { ms: 3000, at: new Date().toISOString() });
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49701", id: "ts-a", rotateLink: "", lastLatencyMs: 120, lastLatencyAt: futureIso },
      { proxyUrl: "http://127.0.0.1:49702", id: "ts-b", rotateLink: "", lastLatencyMs: 900, lastLatencyAt: futureIso },
    ];
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://ts.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, candidateProxies: candidates }
    );
    expect(seen).toEqual(["http://127.0.0.1:49701"]);

    // Null DB latency with newer timestamp must NOT coerce to 0ms and override real routing latency.
    globalThis.__trouterProxyRoutingLatency.set("ts-null-slow", { ms: 1800, at: new Date().toISOString() });
    const nullSeen = [];
    const nullOk = Object.assign(async (_url, _opts, proxyUrl) => {
      nullSeen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://ts-null.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: nullOk },
      {
        proxyIntended: true,
        directActive: false,
        candidateProxies: [
          { proxyUrl: "http://127.0.0.1:49711", id: "ts-null-slow", rotateLink: "", lastLatencyMs: null, lastTestedAt: futureIso },
          { proxyUrl: "http://127.0.0.1:49712", id: "ts-null-fast", rotateLink: "", lastLatencyMs: 150, lastTestedAt: futureIso },
        ],
      }
    );
    expect(nullSeen).toEqual(["http://127.0.0.1:49712"]);
  });

  it("preserves candidateProxies[0] when rotateStrategy is round-robin", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49801", id: "rr-slow", rotateLink: "", lastLatencyMs: 1800 },
      { proxyUrl: "http://127.0.0.1:49802", id: "rr-fast", rotateLink: "", lastLatencyMs: 120 },
    ];
    const seen = [];
    const okFetch = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });

    await proxyAwareFetch(
      "https://rr.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okFetch },
      { proxyIntended: true, directActive: false, rotateStrategy: "round-robin", candidateProxies: candidates }
    );
    expect(seen).toEqual(["http://127.0.0.1:49801"]);
  });

  it("isolates single-flight pool exhaustion between disjoint proxy pools on the same host", async () => {
    const poolA = [
      { proxyUrl: "http://127.0.0.1:49901", id: "pa1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49902", id: "pa2", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49903", id: "pa3", rotateLink: "" },
    ];
    const poolB = [
      { proxyUrl: "http://127.0.0.1:49911", id: "pb1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49912", id: "pb2", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49913", id: "pb3", rotateLink: "" },
    ];
    const failA = Object.assign(async () => jsonRes(429), { proxyCapable: true });
    await expect(
      proxyAwareFetch(
        "https://disjoint.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failA },
        { proxyIntended: true, directActive: false, candidateProxies: poolA, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 3 configured proxies failed/);

    const seenB = [];
    const okB = Object.assign(async (_url, _opts, proxyUrl) => {
      seenB.push(proxyUrl);
      return jsonRes(200);
    }, { proxyCapable: true });
    const resB = await proxyAwareFetch(
      "https://disjoint.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: okB },
      { proxyIntended: true, directActive: false, candidateProxies: poolB, proxyRotateStatuses: [429] }
    );
    expect(resB.status).toBe(200);
    expect(seenB).toEqual([poolB[0].proxyUrl]);
  });

  it("does not hedge into a cooling-down candidate", async () => {
    const candidates = [
      { proxyUrl: "http://127.0.0.1:49921", id: "hc1", rotateLink: "" },
      { proxyUrl: "http://127.0.0.1:49922", id: "hc2", rotateLink: "" },
    ];
    // Cool down hc2 first by returning 429 on hc2 (while hc1 succeeds later).
    const seed = Object.assign(async (_url, _opts, proxyUrl) => {
      if (proxyUrl === candidates[1].proxyUrl) return jsonRes(429);
      return jsonRes(200);
    }, { proxyCapable: true });
    await proxyAwareFetch(
      "https://hcool.example.test/v1/chat/completions",
      { method: "POST", body: "{}", directFetch: seed },
      { proxyIntended: true, directActive: false, candidateProxies: [candidates[1], candidates[0]], proxyRotateStatuses: [429] }
    );

    // Now hc1 is healthy and hc2 is cooling down: slow hc1 (> hedgeDelayMs) must NOT hedge to hc2.
    const seen = [];
    const slowPrimary = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      await new Promise((resolve) => setTimeout(resolve, 90));
      return jsonRes(200, { ok: true });
    }, { proxyCapable: true });
    const res = await proxyAwareFetch(
      "https://hcool.example.test/v1/chat/completions",
      { method: "POST", body: "{}", stream: true, directFetch: slowPrimary },
      { proxyIntended: true, directActive: false, candidateProxies: candidates, hedgeDelayMs: 40 }
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([candidates[0].proxyUrl]);
  });

  it("evicts poolLastExhausted for a proxy outside the 2-candidate probe slice", async () => {
    const candidates = Array.from({ length: 4 }, (_, i) => ({
      proxyUrl: `http://127.0.0.1:${49931 + i}`,
      id: `sl${i + 1}`,
      rotateLink: "",
    }));
    const fail429 = Object.assign(async () => jsonRes(429), { proxyCapable: true });
    // Full sweep exhausts all 4 and marks poolLastExhausted.
    await expect(
      proxyAwareFetch(
        "https://slice-evict.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: fail429 },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 4 configured proxies failed/);

    // Single-flight probe only tries 2 and fails; must NOT shrink proxyKeys or erase fullPoolProxyKeys.
    await expect(
      proxyAwareFetch(
        "https://slice-evict.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: fail429 },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 2 configured proxies failed/);

    // Evicting the 4th proxy (outside the 2-proxy probe slice) must clear poolLastExhausted.
    evictProxyDispatcher(candidates[3].proxyUrl);

    const seen = [];
    const failCount = Object.assign(async (_url, _opts, proxyUrl) => {
      seen.push(proxyUrl);
      return jsonRes(429);
    }, { proxyCapable: true });
    await expect(
      proxyAwareFetch(
        "https://slice-evict.example.test/v1/chat/completions",
        { method: "POST", body: "{}", directFetch: failCount },
        { proxyIntended: true, directActive: false, candidateProxies: candidates, proxyRotateStatuses: [429] }
      )
    ).rejects.toThrow(/All 4 configured proxies failed/);
    expect(seen).toHaveLength(4);
  });
});
