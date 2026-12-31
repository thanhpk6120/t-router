import { NextResponse } from "next/server";
import {
  deleteProxyPoolsByIds,
  setProxyPoolsActive,
} from "@/lib/db/repos/proxyPoolsRepo";
import { getBoundProxyPoolIds } from "@/lib/db/repos/connectionsRepo";
import { getProxyRotateJobState, startProxyRotateJob } from "@/lib/network/proxyRotateJob";
import { checkDashboardThrottle, dashboardThrottleResponse, DASHBOARD_THROTTLE_MAX_MUTATE } from "@/lib/auth/dashboardThrottle";

const ACTIONS = new Set(["activate", "deactivate", "delete", "rotate"]);
const MAX_IDS = 10000;

export async function GET() {
  return NextResponse.json(getProxyRotateJobState());
}

// POST /api/proxy-pools/bulk - one request for activate/deactivate/delete/rotate
// over many pool ids. Deleting skips the Direct pool and pools still bound to
// a connection, mirroring the single-pool delete rule.
export async function POST(request) {
  const throttle = checkDashboardThrottle(request, "proxy-pools/bulk", DASHBOARD_THROTTLE_MAX_MUTATE);
  if (!throttle.allowed) return dashboardThrottleResponse(throttle.retryAfterSec);
  try {
    const body = await request.json().catch(() => ({}));
    const action = typeof body?.action === "string" ? body.action : "";
    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: "Unknown bulk action" }, { status: 400 });
    }
    const ids = Array.isArray(body?.ids)
      ? [...new Set(body.ids.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))]
      : [];
    if (!ids.length) return NextResponse.json({ error: "No proxy pools selected" }, { status: 400 });
    if (ids.length > MAX_IDS) return NextResponse.json({ error: `Too many proxy pools (max ${MAX_IDS})` }, { status: 400 });

    if (action === "activate" || action === "deactivate") {
      const updated = await setProxyPoolsActive(ids, action === "activate");
      return NextResponse.json({ action, updated });
    }

    if (action === "delete") {
      const bound = new Set(await getBoundProxyPoolIds());
      const bounded = ids.filter((id) => bound.has(id));
      const deletable = ids.filter((id) => id !== "direct" && !bound.has(id));
      const deleted = await deleteProxyPoolsByIds(deletable);
      return NextResponse.json({ action, deleted, skippedBound: bounded.length, skipped: ids.length - deletable.length - bounded.length });
    }

    const state = await startProxyRotateJob(ids);
    return NextResponse.json({ action: "rotate", ...state });
  } catch (error) {
    console.log("Error running bulk proxy pool action:", error);
    return NextResponse.json({ error: "Failed to apply bulk action" }, { status: 500 });
  }
}
