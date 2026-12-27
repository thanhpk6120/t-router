import { NextResponse } from "next/server";
import { getInternalHeaders } from "@/app/api/models/test/ping.js";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import {
  checkDashboardThrottle,
  DASHBOARD_THROTTLE_MAX_TEST,
  dashboardThrottleResponse,
} from "@/lib/auth/dashboardThrottle";

const MAX_BODY_BYTES = 256 * 1024;

// Dashboard "Example" runner for /v1/systemone. Router API keys are hashed at
// rest (GET /api/keys never returns plaintext), so the browser cannot attach a
// usable key. This route calls the local gateway with the server-side internal
// token (or the caller's own pasted key) so the example test works.
export async function POST(request) {
  const throttle = checkDashboardThrottle(request, "systemone/example", DASHBOARD_THROTTLE_MAX_TEST);
  if (!throttle.allowed) {
    return dashboardThrottleResponse(throttle.retryAfterSec);
  }
  try {
    const payload = await request.json().catch(() => null);
    const body = payload?.body;
    const connectionId = typeof payload?.connectionId === "string" ? payload.connectionId.trim() : "";
    const callerKey = typeof payload?.apiKey === "string" ? payload.apiKey.trim() : "";
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Missing request body" }, { status: 400 });
    }
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (!model || model.length > 256 || /[\r\n\0]/.test(model)) {
      return NextResponse.json({ error: "Missing or invalid model" }, { status: 400 });
    }
    if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    if (callerKey && (callerKey.length > 512 || /[\r\n\0]/.test(callerKey))) {
      return NextResponse.json({ error: "Invalid API key" }, { status: 400 });
    }

    const headers = await getInternalHeaders();
    if (callerKey) headers["Authorization"] = `Bearer ${callerKey}`;
    if (connectionId) headers["x-connection-id"] = connectionId;

    const baseUrl = `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`;
    const res = await fetch(`${baseUrl}/api/v1/systemone`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    return new NextResponse(text, {
      status: res.status,
      headers: { "Content-Type": res.headers.get("content-type") || "application/json" },
    });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Request failed" }, { status: 500 });
  }
}
