import { getProxyPools, updateProxyPool } from "@/lib/db/repos/proxyPoolsRepo";
import { rotateProxyWithRangeCheck } from "open-sse/utils/proxyRotator.js";

const CONCURRENCY = 10;

function freshState() {
  return { running: false, total: 0, done: 0, rotated: 0, failed: 0, skipped: 0, startedAt: null, finishedAt: null };
}

if (!globalThis.__proxyRotateJob) globalThis.__proxyRotateJob = freshState();
const job = globalThis.__proxyRotateJob;

export function getProxyRotateJobState() {
  return { ...job };
}

export async function startProxyRotateJob(ids) {
  if (job.running) return { ...job };
  // Claim synchronously before the first await so concurrent POSTs cannot
  // both pass the guard and start overlapping jobs.
  Object.assign(job, freshState(), {
    running: true,
    startedAt: new Date().toISOString(),
  });
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  let targets;
  try {
    const all = await getProxyPools();
    targets = all.filter((pool) => wanted.has(pool.id) && (pool.rotateLink || pool.rotateUrl));
  } catch (error) {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    throw error;
  }
  job.total = targets.length;
  job.skipped = wanted.size - targets.length;

  const queue = [...targets];
  const worker = async () => {
    while (queue.length > 0) {
      const pool = queue.shift();
      if (!pool) break;
      let ok = false;
      try {
        const result = await rotateProxyWithRangeCheck(pool.rotateLink || pool.rotateUrl, pool.proxyUrl, {
          minIntervalSeconds: pool.minIntervalSeconds,
          failedIpCacheSize: pool.failedIpCacheSize,
        });
        ok = result.ok === true;
        if (ok) {
          await updateProxyPool(pool.id, {
            lastRotatedAt: new Date().toISOString(),
            lastRotateResponse: `Rotated successfully (${result.attempts || 1} attempts)${result.exitRange ? ` -> ${result.exitRange}` : ""}`,
            lastExitRange: result.exitRange || undefined,
          });
        }
      } catch {
        ok = false;
      }
      job.done += 1;
      if (ok) job.rotated += 1; else job.failed += 1;
    }
  };

  (async () => {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(targets.length, 1)) }, worker));
    job.running = false;
    job.finishedAt = new Date().toISOString();
  })();

  return { ...job };
}
