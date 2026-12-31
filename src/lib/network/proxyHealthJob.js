import { getProxyPools, updateProxyPool } from "@/lib/db/repos/proxyPoolsRepo";
import { testProxyUrl, testRelayUrl } from "@/lib/network/proxyTest";
import { rotateProxyWithRangeCheck } from "open-sse/utils/proxyRotator.js";

// Server-side bulk proxy health check. The dashboard used to test pools one
// HTTP request per pool from the browser, which falls apart at thousands of
// pools; this job runs in-process with bounded concurrency and the page just
// polls its progress. State lives on globalThis so module reloads share it.
const RELAY_TYPES = ["vercel", "cloudflare", "deno", "netlify"];
const CONCURRENCY = 40;

function freshState() {
  return { running: false, total: 0, done: 0, passed: 0, failed: 0, startedAt: null, finishedAt: null };
}

if (!globalThis.__proxyHealthJob) globalThis.__proxyHealthJob = freshState();
const job = globalThis.__proxyHealthJob;

export function getProxyHealthJobState() {
  return { ...job };
}

export async function startProxyHealthJob(ids) {  if (job.running) return { ...job };
  const all = await getProxyPools();
  const explicitlySelected = Array.isArray(ids) && ids.length > 0;
  // opt46 (M2-proxy): the default run (no ids) skips pools the operator
  // turned off; explicitly selected ids are still tested even if off.
  const targets = explicitlySelected
    ? all.filter((p) => ids.includes(p.id))
    : all.filter((p) => p.isActive !== false && p.isActive !== 0);
  Object.assign(job, freshState(), {
    running: true,
    total: targets.length,
    startedAt: new Date().toISOString(),
  });

  const queue = [...targets];
  const worker = async () => {
    while (queue.length > 0) {
      const pool = queue.shift();
      if (!pool) break;
      const result = RELAY_TYPES.includes(pool.type)
        ? await testRelayUrl(pool.proxyUrl)
        : await testProxyUrl({ proxyUrl: pool.proxyUrl });
      const now = new Date().toISOString();
      const latencyFields = Number.isFinite(Number(result.elapsedMs)) && Number(result.elapsedMs) >= 0
        ? { lastLatencyMs: Math.round(Number(result.elapsedMs)), lastLatencyAt: now, lastLatencySource: "check" }
        : {};
      try {
        await updateProxyPool(pool.id, {
          testStatus: result.ok ? "active" : "error",
          ...(result.ok ? { firstTokenTimeout: false, healthStatus: "healthy" } : {}),
          lastTestedAt: now,
          lastError: result.ok ? null : (result.error || `Proxy test failed with status ${result.status}`),
          ...latencyFields,
        });
      } catch {
        // a failed write must not stall the job; the counters still move
      }
      job.done += 1;
      if (result.ok) job.passed += 1; else job.failed += 1;
    }
  };

  (async () => {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(targets.length, 1)) }, worker));
    job.running = false;
    job.finishedAt = new Date().toISOString();
  })();

  return { ...job };
}

// Proxy pools marked errored (including a first-token timeout in fallback
// routing) stay skipped until a health check proves them healthy again.
// This job retries only those errored active pools every 5 minutes.
export const PROXY_RECOVERY_INTERVAL_MS = 300_000;
const RECOVERY_CONCURRENCY = 10;

if (!globalThis.__proxyRecoveryState) globalThis.__proxyRecoveryState = { running: false, startedAt: null, finishedAt: null };
const recoveryState = globalThis.__proxyRecoveryState;

export async function recoverErroredProxyPools() {
  if (job.running || recoveryState.running) return { skipped: true };
  recoveryState.running = true;
  recoveryState.startedAt = new Date().toISOString();
  recoveryState.finishedAt = null;
  let checked = 0;
  let recovered = 0;
  try {
    const all = await getProxyPools();
    const targets = all.filter((p) =>
      p && p.id !== "direct" &&
      p.isActive !== false && p.isActive !== 0 &&
      p.firstTokenTimeout === true
    );
    const queue = [...targets];
    const worker = async () => {
      while (queue.length > 0) {
        const pool = queue.shift();
        if (!pool) break;
        const result = RELAY_TYPES.includes(pool.type)
          ? await testRelayUrl(pool.proxyUrl)
          : await testProxyUrl({ proxyUrl: pool.proxyUrl });
        const now = new Date().toISOString();
        const latencyFields = Number.isFinite(Number(result.elapsedMs)) && Number(result.elapsedMs) >= 0
          ? { lastLatencyMs: Math.round(Number(result.elapsedMs)), lastLatencyAt: now, lastLatencySource: "check" }
          : {};
        try {
          await updateProxyPool(pool.id, {
            testStatus: result.ok ? "active" : "error",
            ...(result.ok ? { healthStatus: "healthy", firstTokenTimeout: false } : {}),
            lastTestedAt: now,
            lastError: result.ok ? null : (result.error || `Proxy test failed with status ${result.status}`),
            ...latencyFields,
          });
        } catch {
          // A failed write must not stall recovery of the remaining pools.
        }
        checked += 1;
        if (result.ok) recovered += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(RECOVERY_CONCURRENCY, Math.max(targets.length, 1)) }, worker));
  } finally {
    recoveryState.running = false;
    recoveryState.finishedAt = new Date().toISOString();
  }
  return { skipped: false, checked, recovered };
}

if (!globalThis.__proxyRecoveryInterval) {
  globalThis.__proxyRecoveryInterval = setInterval(() => {
    recoverErroredProxyPools().catch((err) => {
      console.warn("[ProxyRecovery] run failed:", err?.message || err);
    });
  }, PROXY_RECOVERY_INTERVAL_MS);
}
/**
 * Periodically rotate proxies whose last rotation is older than maxIntervalSec (opencode2api standard)
 */
export async function rotateDueProxies(defaultMaxIntervalSec = 1800) {
  const all = await getProxyPools({ isActive: true });
  const now = Date.now();
  for (const pool of all) {
    const rotateLink = pool.rotateLink || pool.rotateUrl;
    if (!rotateLink) continue;
    if (pool.autoRotate === false) continue; // Respect disabled autoRotate

    const maxIntervalSec = pool.maxIntervalSeconds !== undefined ? Number(pool.maxIntervalSeconds) : defaultMaxIntervalSec;
    if (maxIntervalSec <= 0) continue; // 0 disables periodic auto-rotation

    const lastRotated = pool.lastRotatedAt ? new Date(pool.lastRotatedAt).getTime() : 0;
    if (now - lastRotated >= maxIntervalSec * 1000) {
      try {
        const result = await rotateProxyWithRangeCheck(rotateLink, pool.proxyUrl, {
          minIntervalSeconds: pool.minIntervalSeconds,
          failedIpCacheSize: pool.failedIpCacheSize,
        });
        if (result.ok) {
          await updateProxyPool(pool.id, {
            lastRotatedAt: new Date().toISOString(),
            lastRotateResponse: `Auto-rotate due (${result.attempts || 1} attempts)${result.exitRange ? ` -> ${result.exitRange}` : ""}`,
            lastExitRange: result.exitRange || undefined,
          });
        }
      } catch (err) {
        console.warn(`[ProxyRotate] Auto-rotate due failed for ${pool.name}: ${err.message}`);
      }
    }
  }
}

if (!globalThis.__proxyRotateInterval) {
  globalThis.__proxyRotateInterval = setInterval(() => {
    rotateDueProxies().catch(() => {});
  }, 60000);
}
