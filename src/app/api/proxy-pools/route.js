import { NextResponse } from "next/server";
import { createProxyPool, getProviderConnections, getProxyPools, validateProxyUrl } from "@/models";

function toBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

const VALID_PROXY_TYPES = ["http", "vercel", "cloudflare", "deno", "netlify"];

export function parseProxyShorthand(raw) {
  let str = (raw || "").trim();
  if (!str || str.toLowerCase() === "direct") return str;
  if (str.includes("://")) return str;

  let protocol = "http";
  if (str.toLowerCase().startsWith("socks5:") || str.toLowerCase().startsWith("socks5h:")) {
    const parts = str.split(":");
    protocol = parts[0].toLowerCase();
    str = parts.slice(1).join(":");
  }

  const parts = str.split(":");
  if (parts.length === 2) {
    return `${protocol}://${parts[0]}:${parts[1]}`;
  }
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `${protocol}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  return str;
}

export function normalizeProxyPoolInput(body = {}) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  let proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
  let rotateLink = typeof body?.rotateLink === "string" ? body.rotateLink.trim() : "";

  if (proxyUrl.includes("|")) {
    const parts = proxyUrl.split("|");
    proxyUrl = parts[0].trim();
    if (!rotateLink && parts.length > 1) {
      rotateLink = parts.slice(1).join("|").trim();
    }
  }

  proxyUrl = parseProxyShorthand(proxyUrl);
  const noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  const isActive = body?.isActive === undefined ? true : body.isActive === true;
  const strictProxy = body?.strictProxy === true;
  const type = VALID_PROXY_TYPES.includes(body?.type) ? body.type : "http";
  const autoRotate = body?.autoRotate === undefined ? true : Boolean(body.autoRotate);
  const minIntervalSeconds = Number.isFinite(Number(body?.minIntervalSeconds))
    ? Math.max(1, Number(body.minIntervalSeconds))
    : (Number.isFinite(Number(body?.min_interval_seconds)) ? Math.max(1, Number(body.min_interval_seconds)) : 60);
  const maxIntervalSeconds = Number.isFinite(Number(body?.maxIntervalSeconds))
    ? Math.max(0, Number(body.maxIntervalSeconds))
    : (Number.isFinite(Number(body?.max_interval_seconds)) ? Math.max(0, Number(body.max_interval_seconds)) : 1800);
  const failedIpCacheSize = Number.isFinite(Number(body?.failedIpCacheSize))
    ? Math.max(1, Math.min(100, Number(body.failedIpCacheSize)))
    : (Number.isFinite(Number(body?.failed_ip_cache_size)) ? Math.max(1, Math.min(100, Number(body.failed_ip_cache_size))) : 10);

  if (!name) {
    return { error: "Name is required" };
  }

  if (!proxyUrl) {
    return { error: "Proxy URL is required" };
  }

  const schemeError = validateProxyUrl(proxyUrl);
  if (schemeError) {
    return { error: schemeError };
  }
  return { name, proxyUrl, noProxy, rotateLink, isActive, strictProxy, type, autoRotate, minIntervalSeconds, maxIntervalSeconds, failedIpCacheSize };
}
function mergeLiveLatency(pool) {
  const store = globalThis.__trouterProxyLatency;
  if (!(store instanceof Map)) return pool;
  const live = store.get(pool.id);
  if (!live || !Number.isFinite(live.ms)) return pool;
  const dbAt = pool.lastLatencyAt ? new Date(pool.lastLatencyAt).getTime() : 0;
  const liveAt = live.at ? new Date(live.at).getTime() : 0;
  if (liveAt >= dbAt) {
    return {
      ...pool,
      lastLatencyMs: live.ms,
      lastLatencyAt: live.at,
      lastLatencySource: live.source || "live",
    };
  }
  return pool;
}

function comparePools(a, b, sort = "createdAt", dir = "desc") {
  if (a.id === "direct") return -1;
  if (b.id === "direct") return 1;
  const mult = String(dir).toLowerCase() === "asc" ? 1 : -1;
  const tie = () => String(a.id || "").localeCompare(String(b.id || ""));
  if (sort === "name") {
    const av = String(a.name || "").toLowerCase();
    const bv = String(b.name || "").toLowerCase();
    return av === bv ? tie() : (av < bv ? -1 : 1) * mult;
  }
  if (sort === "testStatus") {
    const av = a.testStatus ?? null;
    const bv = b.testStatus ?? null;
    if (av === null && bv === null) return tie();
    if (av === null) return 1;
    if (bv === null) return -1;
    return av === bv ? tie() : (String(av) < String(bv) ? -1 : 1) * mult;
  }
  if (sort === "lastLatencyMs") {
    const parseLatency = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const av = parseLatency(a.lastLatencyMs);
    const bv = parseLatency(b.lastLatencyMs);
    if (av === null && bv === null) return tie();
    if (av === null) return 1;
    if (bv === null) return -1;
    return av === bv ? tie() : (av - bv) * mult;
  }
  if (sort === "lastTestedAt" || sort === "updatedAt" || sort === "createdAt") {
    const av = a[sort] ? new Date(a[sort]).getTime() : null;
    const bv = b[sort] ? new Date(b[sort]).getTime() : null;
    const aValid = av !== null && Number.isFinite(av);
    const bValid = bv !== null && Number.isFinite(bv);
    if (!aValid && !bValid) return sort === "createdAt" ? 0 : tie();
    if (!aValid) return 1;
    if (!bValid) return -1;
    return av === bv ? tie() : (av - bv) * mult;
  }
  const av = a.createdAt ? new Date(a.createdAt).getTime() : 0;
  const bv = b.createdAt ? new Date(b.createdAt).getTime() : 0;
  return av === bv ? tie() : (bv - av);
}

function buildUsageMap(connections = []) {
  const usageMap = new Map();

  for (const connection of connections) {
    const proxyPoolId = connection?.providerSpecificData?.proxyPoolId;
    if (!proxyPoolId) continue;

    usageMap.set(proxyPoolId, (usageMap.get(proxyPoolId) || 0) + 1);
  }

  return usageMap;
}

// GET /api/proxy-pools - List proxy pools
// No page/pageSize params → legacy full list (used by provider pickers).
// With page/pageSize → one page + total/activeCount/failedCount.
// ?search= filters by pool name (case-insensitive substring).
// ?status=active|inactive|failed narrows to that pool status (all = no filter).
// activeCount/failedCount are global (pre-filter) so the toolbar badges stay
// meaningful while a search or status filter narrows the list itself.
// ?idsOnly=1 returns just { ids, total } for the current filter+search
// (bulk actions that target "all pools" without downloading every row).
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isActive = toBoolean(searchParams.get("isActive"));
    const includeUsage = searchParams.get("includeUsage") === "true";
    const idsOnly = searchParams.get("idsOnly") === "true";
    const searchRaw = (searchParams.get("search") || "").trim();
    const search = searchRaw.toLowerCase();
    const statusRaw = searchParams.get("status") || "";
    const STATUS_ALIASES = { enabled: "active", disabled: "inactive" };
    const statusInput = STATUS_ALIASES[statusRaw] || statusRaw;
    const status = ["active", "inactive", "failed"].includes(statusInput) ? statusInput : null;
    const sort = searchParams.get("sort") || "createdAt";
    const dir = searchParams.get("dir") || "desc";
    const hasPage = searchParams.has("page") || searchParams.has("pageSize");
    const page = Math.max(1, Number.parseInt(searchParams.get("page") || "1", 10) || 1);
    const pageSizeRaw = Number.parseInt(searchParams.get("pageSize") || "", 10);
    const pageSize = [10, 20, 50].includes(pageSizeRaw) ? pageSizeRaw : 50;

    const filter = {};
    if (isActive !== undefined) {
      filter.isActive = isActive;
    }

    // Paged branch: SQL WHERE/ORDER/LIMIT/OFFSET, decrypts only the page.
    // When sorting by lastLatencyMs, use the JS path so in-memory live latency
    // is merged BEFORE sorting and slicing pages.
    if (hasPage && !idsOnly && isActive === undefined && sort !== "lastLatencyMs") {
      let paged = null;
      try {
        const models = await import("@/models");
        if (typeof models.listProxyPoolsPage === "function") {
          paged = await models.listProxyPoolsPage({ page, pageSize, search: searchRaw, status: statusInput, sort, dir });
        }
      } catch {
        // Legacy mocks without the paged helper keep working through the JS path.
      }
      if (paged) {
        let pagePools = paged.proxyPools.map(mergeLiveLatency);
        if (includeUsage) {
          const connections = await getProviderConnections();
          const usageMap = buildUsageMap(connections);
          pagePools = pagePools.map((pool) => ({
            ...pool,
            boundConnectionCount: usageMap.get(pool.id) || 0,
          }));
        }
        return NextResponse.json({
          proxyPools: pagePools,
          total: paged.total,
          activeCount: paged.activeCount,
          failedCount: paged.failedCount,
          page: paged.page ?? page,
          pageSize: paged.pageSize ?? pageSize,
        });
      }
    }

    let proxyPools = await getProxyPools(filter);
    const activeCount = proxyPools.filter((pool) => pool.isActive === true).length;
    const failedCount = proxyPools.filter((pool) => pool.testStatus === "error" || pool.healthStatus === "failed").length;
    proxyPools = proxyPools.map(mergeLiveLatency);
    proxyPools.sort((a, b) => comparePools(a, b, sort, dir));
    if (search) {
      proxyPools = proxyPools.filter((pool) => {
        const name = String(pool.name ?? "").toLowerCase();
        const rawUrl = String(pool.proxyUrl ?? "");
        const at = rawUrl.lastIndexOf("@");
        const hostPort = (at >= 0 ? rawUrl.slice(at + 1) : rawUrl).toLowerCase();
        const rotate = String(pool.rotateLink || pool.rotateUrl || "").toLowerCase();
        return name.includes(search) || hostPort.includes(search) || rotate.includes(search);
      });
    }
    if (status === "active" || status === "enabled") {
      proxyPools = proxyPools.filter((pool) => pool.isActive === true);
    } else if (status === "inactive" || status === "disabled") {
      proxyPools = proxyPools.filter((pool) => pool.isActive !== true);
    } else if (status === "failed") {
      proxyPools = proxyPools.filter((pool) => pool.testStatus === "error" || pool.healthStatus === "failed");
    }
    if (idsOnly) {
      // With includeUsage, also report how many connections are currently
      // bound to any pool — the delete-all confirm dialog needs that count
      // without downloading every row. The sum covers dangling bindings too
      // (a connection whose pool id no longer exists still gets unpinned).
      if (includeUsage) {
        const connections = await getProviderConnections();
        const usageMap = buildUsageMap(connections);
        const boundConnectionCount = [...usageMap.values()].reduce((a, b) => a + b, 0);
        return NextResponse.json({ ids: proxyPools.map((pool) => pool.id), total: proxyPools.length, boundConnectionCount });
      }
      return NextResponse.json({ ids: proxyPools.map((pool) => pool.id), total: proxyPools.length });
    }

    if (!hasPage) {
      if (!includeUsage) {
        return NextResponse.json({ proxyPools });
      }

      const connections = await getProviderConnections();
      const usageMap = buildUsageMap(connections);

      const enrichedProxyPools = proxyPools.map((pool) => ({
        ...pool,
        boundConnectionCount: usageMap.get(pool.id) || 0,
      }));

      return NextResponse.json({ proxyPools: enrichedProxyPools });
    }

    const total = proxyPools.length;
    const start = (page - 1) * pageSize;
    let pagePools = proxyPools.slice(start, start + pageSize);

    if (includeUsage) {
      const connections = await getProviderConnections();
      const usageMap = buildUsageMap(connections);
      pagePools = pagePools.map((pool) => ({
        ...pool,
        boundConnectionCount: usageMap.get(pool.id) || 0,
      }));
    }

    return NextResponse.json({ proxyPools: pagePools, total, activeCount, failedCount, page, pageSize });
  } catch (error) {
    console.log("Error fetching proxy pools:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pools" }, { status: 500 });
  }
}

// POST /api/proxy-pools - Create proxy pool
export async function POST(request) {
  try {
    const body = await request.json();
    const normalized = normalizeProxyPoolInput(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    if (normalized.name.toLowerCase() === "direct") {
      return NextResponse.json({ error: "The name 'Direct' is reserved for the system direct connection pool" }, { status: 400 });
    }

    const proxyPool = await createProxyPool(normalized);
    return NextResponse.json({ proxyPool }, { status: 201 });
  } catch (error) {
    console.log("Error creating proxy pool:", error);
    return NextResponse.json({ error: "Failed to create proxy pool" }, { status: 500 });
  }
}
