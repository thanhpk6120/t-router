import { NextResponse } from "next/server";
import { normalizeProxyPoolInput } from "../route.js";
import { createProxyPoolsBatch } from "@/lib/db/repos/proxyPoolsRepo";
import { checkDashboardThrottle, dashboardThrottleResponse, DASHBOARD_THROTTLE_MAX_MUTATE } from "@/lib/auth/dashboardThrottle";

const MAX_IMPORT_ITEMS = 5000;

// POST /api/proxy-pools/import - validate + insert a batch in one request and
// one transaction. Existing duplicates and duplicates inside the payload are
// skipped rather than failing the whole import.
export async function POST(request) {
  const throttle = checkDashboardThrottle(request, "proxy-pools/import", DASHBOARD_THROTTLE_MAX_MUTATE);
  if (!throttle.allowed) return dashboardThrottleResponse(throttle.retryAfterSec);
  try {
    const body = await request.json().catch(() => ({}));
    const items = Array.isArray(body?.items) ? body.items : [];
    if (!items.length) return NextResponse.json({ error: "No proxies to import" }, { status: 400 });
    if (items.length > MAX_IMPORT_ITEMS) {
      return NextResponse.json({ error: `Too many proxies in one import (max ${MAX_IMPORT_ITEMS})` }, { status: 400 });
    }

    const valid = [];
    const errors = [];
    for (let i = 0; i < items.length; i++) {
      const normalized = normalizeProxyPoolInput(items[i] || {});
      if (normalized.error) {
        errors.push({ index: i, error: normalized.error });
        continue;
      }
      if (normalized.name.toLowerCase() === "direct") {
        errors.push({ index: i, error: "The name 'Direct' is reserved" });
        continue;
      }
      valid.push(normalized);
    }

    const { created, skipped } = await createProxyPoolsBatch(valid);
    return NextResponse.json({ created, skipped, failed: errors.length, errors: errors.slice(0, 50) }, { status: 201 });
  } catch (error) {
    console.log("Error importing proxy pools:", error);
    return NextResponse.json({ error: "Failed to import proxy pools" }, { status: 500 });
  }
}
