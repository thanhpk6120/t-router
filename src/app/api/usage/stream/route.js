import { getUsageStats, statsEmitter, getActiveRequests } from "@/lib/usageDb";

export const dynamic = "force-dynamic";

// M1: sendFull used to recompute getUsageStats on every connect and every
// 60s per open tab, bypassing the stats route's 5s cache. Share the same
// 5s window here (module-level: all SSE connections read one value).
// 5s of staleness is invisible — light updates still push realtime fields.
const FULL_CACHE_TTL_MS = 5000;
let fullCache = { ts: 0, data: null };

async function getFullStatsCached() {
  if (fullCache.data && Date.now() - fullCache.ts < FULL_CACHE_TTL_MS) {
    return fullCache.data;
  }
  const stats = await getUsageStats();
  fullCache = { ts: Date.now(), data: stats };
  return stats;
}

// The client merges only activeRequests / recentRequests / errorProvider /
// pending from SSE messages, so "update" and "pending" events push just
// those fields (built from getActiveRequests, no stats recompute). The full
// stats object is sent once on connect and refreshed on a slow interval.
export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, refresh: null, onAbort: null, cachedStats: null, cleanup: null };

  const stream = new ReadableStream({
    async start(controller) {
      const enqueue = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));

      const cleanup = () => {
        if (state.closed) return;
        state.closed = true;
        signal?.removeEventListener("abort", state.onAbort);
        statsEmitter.off("update", sendLight);
        statsEmitter.off("pending", sendLight);
        clearInterval(state.keepalive);
        clearInterval(state.refresh);
      };
      state.cleanup = cleanup;

      const fail = (error) => {
        if (state.closed) return;
        cleanup();
        controller.error(error);
      };

      const sendFull = async () => {
        if (state.closed) return;
        try {
          state.cachedStats = await getFullStatsCached();
          if (state.closed) return;
          enqueue(state.cachedStats);
        } catch (error) {
          fail(error);
        }
      };

      const sendLight = async () => {
        if (state.closed || !state.cachedStats) return;
        try {
          const { activeRequests, recentRequests, errorProvider } = await getActiveRequests();
          if (state.closed) return;
          enqueue({ activeRequests, recentRequests, errorProvider, pending: state.cachedStats.pending });
        } catch (error) {
          fail(error);
        }
      };

      // Next.js can signal a disconnect without calling the stream's cancel().
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        try { controller.close(); } catch {}
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      await sendFull();
      if (state.closed) return;

      statsEmitter.on("update", sendLight);
      statsEmitter.on("pending", sendLight);

      state.refresh = setInterval(sendFull, 60000);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch (error) {
          fail(error);
        }
      }, 25000);
    },

    cancel() {
      state.cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
