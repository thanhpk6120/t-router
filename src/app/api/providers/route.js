import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider } from "@/shared/utils/selectableModels";
import { NextResponse } from "next/server";
import {
  getProviderConnections,
  getProviderConnectionsPage,
  getProviderConnectionStats,
  bulkSetConnectionsActive,
  createProviderConnection,
  getApikeyConnectionNames,
  getProviderNodeById,
  getProviderNodes,
  getProxyPoolById,
} from "@/models";
import { allocateFreeName } from "@/lib/allocateName";
import { APIKEY_PROVIDERS } from "@/shared/constants/config";
import { AI_PROVIDERS, FREE_PROVIDERS, FREE_TIER_PROVIDERS, WEB_COOKIE_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import { normalizeProviderId, normalizeProviderSpecificData } from "@/lib/providerNormalization";
import { getProviderBreakerSnapshot } from "@/sse/services/providerBreaker.js";
import { getProviderHealthSummary } from "@/lib/providerHealthSummary.js";
import { toProviderConnectionResponse } from "@/lib/providerConnectionResponse";
import { getStatsCache, setStatsCache, invalidateStatsCache } from "@/lib/providerStatsCache";
import { invalidateModelsListCache } from "@/sse/services/modelsListCache.js";

export const dynamic = "force-dynamic";

function normalizeProxyConfig(body = {}) {
  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return { error: "Connection proxy URL is required when connection proxy is enabled" };
  }

  return {
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolId(proxyPoolId) {
  if (proxyPoolId === undefined || proxyPoolId === null || proxyPoolId === "") {
    return { proxyPoolId: null };
  }

  // "__none__" is a real marker, not "no pool": it means this key is
  // explicitly DIRECT and must never inherit a provider-level pool.
  // Persist it as-is so the guard in resolveEffectiveProxyPoolId can fire.
  if (proxyPoolId === "__none__") {
    return { proxyPoolId: "__none__" };
  }

  const normalizedId = String(proxyPoolId).trim();
  if (!normalizedId) {
    return { proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(normalizedId);
  if (!proxyPool) {
    return { error: "Proxy pool not found" };
  }

  return { proxyPoolId: normalizedId };
}

// T Router / Pro: summary stats are computed from up to tens of thousands of
// rows — cache them briefly so reopening the providers page is instant.
// The cache lives in @/lib/providerStatsCache so every providers write path
// (PATCH, POST, [id] PUT/DELETE, test-batch) can invalidate it.

// T Router: lite projection for picker/list consumers that only need
// identity + status — drops error strings, model locks, and token material.
function liteConnection(c) {
  const psd = c.providerSpecificData && typeof c.providerSpecificData === "object" && !Array.isArray(c.providerSpecificData)
    ? c.providerSpecificData : {};
  const trimmedPsd = {};
  // Identity/picker fields only — but keep the small scalars a few
  // consumers legitimately read (custom model lists for CLI-tool
  // pickers, Xiaomi uid matching for duplicate detection).
  for (const k of ["nodeName", "prefix", "proxyPoolId", "enabledModels", "customModels", "defaultModel", "uid", "mimoUserId"]) {
    if (psd[k] !== undefined) trimmedPsd[k] = psd[k];
  }
  return {
    id: c.id,
    provider: c.provider,
    authType: c.authType,
    name: c.name,
    email: c.email ?? null,
    isActive: c.isActive,
    priority: c.priority,
    testStatus: c.testStatus ?? null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    ...(c.defaultModel !== undefined ? { defaultModel: c.defaultModel } : {}),
    providerSpecificData: trimmedPsd,
  };
}

// GET /api/providers - List connections.
// Pro additions: ?summary=1 → per-provider aggregates (tiny payload);
// ?provider=<id> → server-side filter; ?page=&pageSize=&search= →
// server-side pagination; ?lite=1 → slim projection for pickers;
// ?include=models → attach live provider model catalogs.
export async function GET(request) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.get("summary") === "1") {
      let data = getStatsCache();
      if (!data) {
        data = await getProviderConnectionStats();
        setStatsCache(data);
      }
      // Breaker states are live (they flip on failures) so they bypass the
      // stats cache — reading the in-memory map is cheap.
      // G10/G11: health tiers + quarantine exposure are likewise live
      // (they read current connection rows), so they bypass the stats
      // cache too. Breaker entries gain `preTrip`: true when the breaker
      // is still closed but has failures in the window — the pre-trip
      // state, i.e. one failure away from opening. Original breaker
      // fields (state, failuresInWindow, openedAt, probeUntil) are kept
      // unchanged; see providerHealthSummary.js for the tier mapping.
      const rawBreakers = getProviderBreakerSnapshot();
      const breakers = {};
      for (const [provider, b] of Object.entries(rawBreakers)) {
        breakers[provider] = {
          ...b,
          preTrip: b.state === "closed" && (b.failuresInWindow || 0) > 0,
        };
      }
      const health = await getProviderHealthSummary();
      // No-auth free providers have no connection rows, so their on/off state
      // lives here. The page needs it to render their switch truthfully.
      let providerStrategies = {};
      try {
        const { getSettings } = await import("@/lib/localDb");
        providerStrategies = (await getSettings())?.providerStrategies || {};
      } catch { /* fail-open */ }
      // Which proxy each provider is actually routing through right now.
      // Providers with no proxy are omitted entirely, so the UI renders a badge
      // only where one is true. Non-mutating: rotation state is peeked, never
      // advanced, so opening the page cannot shift live traffic.
      let effectiveProxies = {};
      try {
        const { resolveProviderEffectiveProxyMap } = await import("@/lib/network/effectiveProxy");
        effectiveProxies = await resolveProviderEffectiveProxyMap();
      } catch { /* fail-open — the page just shows no proxy badges */ }
      return NextResponse.json({ stats: data, breakers, health, providerStrategies, effectiveProxies });
    }
    const providerFilter = params.get("provider") || undefined;
    const lite = params.get("lite") === "1";

    // Build nodeNameMap for compatible providers (id → name)
    let nodeNameMap = {};
    try {
      const nodes = await getProviderNodes();
      for (const node of nodes) {
        if (node.id && node.name) nodeNameMap[node.id] = node.name;
      }
    } catch { }

    // Hide sensitive fields, enrich name for compatible providers
    const shape = (list) => list.map(c => {
      const isCompatible = isOpenAICompatibleProvider(c.provider) || isAnthropicCompatibleProvider(c.provider);
      const name = isCompatible
        ? (c.name || nodeNameMap[c.provider] || c.providerSpecificData?.nodeName || c.provider)
        : c.name;
      const shaped = { ...toProviderConnectionResponse(c), name };
      return lite ? liteConnection(shaped) : shaped;
    });

    if (params.has("page")) {
      const paged = await getProviderConnectionsPage({
        provider: providerFilter,
        page: Number(params.get("page")) || 1,
        pageSize: Number(params.get("pageSize")) || 100,
        search: params.get("search") || "",
      });
      return NextResponse.json({
        connections: shape(paged.connections),
        total: paged.total,
        page: paged.page,
        pageSize: paged.pageSize,
      });
    }

    const connections = await getProviderConnections(
      providerFilter ? { provider: providerFilter } : {},
    );
    if (params.get("include") === "models") {
      const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
      return NextResponse.json({ connections: shape(connections), liveModels: catalogModelsByProvider(catalogs) });
    }
    return NextResponse.json({ connections: shape(connections) });
  } catch (error) {
    console.log("Error fetching providers:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}

// PATCH /api/providers - T Router: bulk-toggle every connection of one
// provider (the list page's provider switch) in a single UPDATE.
export async function PATCH(request) {
  try {
    const { provider, authTypes: rawAuthTypes, isActive } = await request.json();
    if (!provider) {
      return NextResponse.json({ error: "provider is required" }, { status: 400 });
    }
    // An empty/absent list means "every connection of this provider" — that is
    // what the dashboard switch means. A non-empty list narrows it.
    const authTypes = Array.isArray(rawAuthTypes) ? rawAuthTypes.filter(Boolean) : [];

    const isFreeOrNoAuth = !!(FREE_PROVIDERS[provider]?.noAuth || FREE_TIER_PROVIDERS[provider]?.noAuth || provider === "opencode" || AI_PROVIDERS[provider]?.noAuth);
    if (isFreeOrNoAuth) {
      const { getSettings, updateSettings } = await import("@/lib/localDb");
      const settings = await getSettings();
      const current = settings.providerStrategies || {};
      const override = { ...(current[provider] || {}) };
      override.isActive = !!isActive;
      override.disabled = !isActive;
      await updateSettings({ providerStrategies: { ...current, [provider]: override } });
      invalidateStatsCache();
      // The settings row feeds /v1/models for no-auth providers; without this
      // the disabled provider keeps publishing its cached model list for up to
      // a minute (modelsListCache TTL).
      invalidateModelsListCache();
      return NextResponse.json({ updated: 1 });
    }

    const updated = await bulkSetConnectionsActive(provider, authTypes, !!isActive);
    invalidateStatsCache();
    return NextResponse.json({ updated });
  } catch (error) {
    console.log("Error bulk-toggling providers:", error);
    return NextResponse.json({ error: "Failed to update connections" }, { status: 500 });
  }
}

// POST /api/providers - Create new connection (API Key only, OAuth via separate flow)
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = normalizeProviderId(body.provider);
    const { apiKey, name, displayName, priority, globalPriority, defaultModel, testStatus } = body;
    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolId(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }
    const proxyPoolId = proxyPoolResult.proxyPoolId;

    // Validation
    const isWebCookieProvider = !!WEB_COOKIE_PROVIDERS[provider];
    // Dual-auth providers (e.g. codebuddy-cn, xai) live under category "oauth" but also
    // accept an API key via authModes — they aren't in APIKEY_PROVIDERS, so allow them here.
    const supportsApiKeyMode = !!AI_PROVIDERS[provider]?.authModes?.includes("apikey");
    const isValidProvider = APIKEY_PROVIDERS[provider] ||
      FREE_TIER_PROVIDERS[provider] ||
      supportsApiKeyMode ||
      isWebCookieProvider ||
      isOpenAICompatibleProvider(provider) ||
      isAnthropicCompatibleProvider(provider) ||
      isCustomEmbeddingProvider(provider);

    if (!provider || !isValidProvider) {
      return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    }
    // A provider may declare a providerSpecificData field that stands in for an API key — e.g.
    // Bedrock's `profile`, where the credential lives in the local AWS config and there is no
    // key to paste. Without this, following such a provider's own setup notice returns 400.
    const apiKeySubstitute = AI_PROVIDERS[provider]?.apiKeyOptionalWith;
    const hasApiKeySubstitute = !!(apiKeySubstitute && body.providerSpecificData?.[apiKeySubstitute]);
    if (!apiKey && provider !== "ollama-local" && !hasApiKeySubstitute) {
      return NextResponse.json({ error: `${isWebCookieProvider ? "Cookie value" : "API Key"} is required` }, { status: 400 });
    }
    const connectionName = name || displayName || AI_PROVIDERS[provider]?.name;
    if (!connectionName) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    let providerSpecificData = normalizeProviderSpecificData(provider, body, body.providerSpecificData);

    // Compatible LLM nodes support multiple API-key connections (key pool); runtime
    // rotates/fails over via getProviderCredentials. Embedding nodes stay single-connection.
    if (isOpenAICompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        apiType: node.apiType,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isAnthropicCompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isCustomEmbeddingProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Custom Embedding node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    }

    const mergedProviderSpecificData = {
      ...(providerSpecificData || {}),
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled,
      connectionProxyUrl: proxyConfig.connectionProxyUrl,
      connectionNoProxy: proxyConfig.connectionNoProxy,
    };

    if (proxyPoolId !== null) {
      mergedProviderSpecificData.proxyPoolId = proxyPoolId;
    }

    const newConnection = await createProviderConnection({
      provider,
      authType: isWebCookieProvider ? "cookie" : "apikey",
      name: connectionName,
      apiKey: apiKey || "",
      priority: priority || 1,
      globalPriority: globalPriority || null,
      defaultModel: defaultModel || null,
      providerSpecificData: mergedProviderSpecificData,
      isActive: true,
      testStatus: testStatus || "unknown",
      // POST with an id is an explicit edit of that connection; without one, a
      // name collision is refused rather than silently overwriting a key. #4311
      allowOverwrite: body.id ? true : (body.allowOverwrite === true || body.overwrite === true),
    });

    invalidateStatsCache();

    return NextResponse.json(
      { connection: toProviderConnectionResponse(newConnection) },
      { status: 201 },
    );
  } catch (error) {
    if (error?.code === "PROVIDER_NAME_CONFLICT") {
      return NextResponse.json(
        { error: error.message, code: error.code, existingId: error.existingId, existingName: error.existingName },
        { status: 409 }
      );
    }
    console.log("Error creating provider:", error);
    return NextResponse.json({ error: "Failed to create provider" }, { status: 500 });
  }
}
