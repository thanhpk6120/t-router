import { NextResponse } from "next/server";
import {
  deleteProxyPool,
  getProviderConnections,
  getProxyPoolById,
  updateProxyPool,
  validateProxyUrl,
} from "@/models";
import { parseProxyShorthand } from "../route.js";

function normalizeProxyPoolUpdate(body = {}) {
  const updates = {};

  if (Object.prototype.hasOwnProperty.call(body, "name")) {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) {
      return { error: "Name is required" };
    }
    updates.name = name;
  }

  if (Object.prototype.hasOwnProperty.call(body, "proxyUrl")) {
    let proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
    if (proxyUrl.includes("|")) {
      const parts = proxyUrl.split("|");
      proxyUrl = parts[0].trim();
      if (!Object.prototype.hasOwnProperty.call(body, "rotateLink") && parts.length > 1) {
        updates.rotateLink = parts.slice(1).join("|").trim();
      }
    }
    proxyUrl = parseProxyShorthand(proxyUrl);
    if (!proxyUrl) {
      return { error: "Proxy URL is required" };
    }
    const schemeError = validateProxyUrl(proxyUrl);
    if (schemeError) {
      return { error: schemeError };
    }
    updates.proxyUrl = proxyUrl;
  }

  if (Object.prototype.hasOwnProperty.call(body, "noProxy")) {
    updates.noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  }

  if (Object.prototype.hasOwnProperty.call(body, "rotateLink")) {
    updates.rotateLink = typeof body?.rotateLink === "string" ? body.rotateLink.trim() : "";
  }

  if (Object.prototype.hasOwnProperty.call(body, "isActive")) {
    updates.isActive = body?.isActive === true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "strictProxy")) {
    updates.strictProxy = body?.strictProxy === true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "type")) {
    const validTypes = ["http", "vercel", "cloudflare", "deno", "netlify"];
    updates.type = validTypes.includes(body?.type) ? body.type : "http";
  }
  if (Object.prototype.hasOwnProperty.call(body, "autoRotate")) {
    updates.autoRotate = Boolean(body.autoRotate);
  }

  if (Object.prototype.hasOwnProperty.call(body, "minIntervalSeconds") || Object.prototype.hasOwnProperty.call(body, "min_interval_seconds")) {
    const val = Number(body.minIntervalSeconds ?? body.min_interval_seconds);
    updates.minIntervalSeconds = Number.isFinite(val) ? Math.max(1, val) : 60;
  }

  if (Object.prototype.hasOwnProperty.call(body, "maxIntervalSeconds") || Object.prototype.hasOwnProperty.call(body, "max_interval_seconds")) {
    const val = Number(body.maxIntervalSeconds ?? body.max_interval_seconds);
    updates.maxIntervalSeconds = Number.isFinite(val) ? Math.max(0, val) : 1800;
  }

  if (Object.prototype.hasOwnProperty.call(body, "failedIpCacheSize") || Object.prototype.hasOwnProperty.call(body, "failed_ip_cache_size")) {
    const val = Number(body.failedIpCacheSize ?? body.failed_ip_cache_size);
    updates.failedIpCacheSize = Number.isFinite(val) ? Math.max(1, Math.min(100, val)) : 10;
  }

  return { updates };
}

function countBoundConnections(connections = [], proxyPoolId) {
  return connections.filter((connection) => connection?.providerSpecificData?.proxyPoolId === proxyPoolId).length;
}

// GET /api/proxy-pools/[id] - Get proxy pool
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const proxyPool = await getProxyPoolById(id);

    if (!proxyPool) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    return NextResponse.json({ proxyPool });
  } catch (error) {
    console.log("Error fetching proxy pool:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pool" }, { status: 500 });
  }
}

// PUT /api/proxy-pools/[id] - Update proxy pool
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getProxyPoolById(id);

    if (!existing) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    const body = await request.json();
    const normalized = normalizeProxyPoolUpdate(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    if (id === "direct") {
      normalized.updates.name = "Direct";
      normalized.updates.proxyUrl = "direct";
      normalized.updates.type = "direct";
    }

    const updated = await updateProxyPool(id, normalized.updates);
    return NextResponse.json({ proxyPool: updated });
  } catch (error) {
    console.log("Error updating proxy pool:", error);
    return NextResponse.json({ error: "Failed to update proxy pool" }, { status: 500 });
  }
}

// DELETE /api/proxy-pools/[id] - Delete proxy pool
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getProxyPoolById(id);

    if (!existing) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    if (id === "direct") {
      return NextResponse.json({ error: "Direct proxy cannot be deleted" }, { status: 400 });
    }

    const connections = await getProviderConnections();
    const boundConnectionCount = countBoundConnections(connections, id);

    if (boundConnectionCount > 0) {
      return NextResponse.json(
        {
          error: "Proxy pool is currently in use",
          boundConnectionCount,
        },
        { status: 409 }
      );
    }

    await deleteProxyPool(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting proxy pool:", error);
    return NextResponse.json({ error: "Failed to delete proxy pool" }, { status: 500 });
  }
}
