import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

// Short-lived cache: the dashboard polls this on every period switch and
// mount, and a full stats build scans rollups + history. 5s is invisible
// to the user (SSE covers realtime) and absorbs duplicate calls.
const CACHE_TTL_MS = 5000;
const cache = new Map();

export async function GET(request) {
  try {
    const { period, keyId, range, error } = parseUsageQuery(request);
    if (error) return NextResponse.json({ error }, { status: 400 });

    const cacheKey = `${period}|${keyId || ""}|${range?.startKey || ""}|${range?.endKey || ""}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      return NextResponse.json(hit.data);
    }

    const stats = await getUsageStats(period, range || keyId || null, range ? keyId : null);
    if (stats === null) {
      return NextResponse.json({ error: "Unknown keyId" }, { status: 404 });
    }
    cache.set(cacheKey, { ts: Date.now(), data: stats });
    return NextResponse.json(stats);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
