import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases, getInjectVariants, resolveComboContextWindow } from "@/lib/localDb";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider, selectCatalogAccount, supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { enforceBlockedIp } from "@/lib/spamAbuse.js";
import { AUTO_INTENTS } from "@/sse/services/autoRouting.js";
import { isModelDisabled } from "@/sse/services/model.js";
import { getModelsListCache, setModelsListCache } from "@/sse/services/modelsListCache.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { fetchLiveModelFeed, findLiveLimits } from "@/lib/liveModelFeed";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {}
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Combo seats use UI aliases; the model registry also has transport aliases.
// Capability overrides and catalog limits are keyed by provider id.
const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

function comboSeatCapabilities(seat) {
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  const alias = seat.slice(0, slash);
  // Strip a trailing thinking-level override like "(max)" or "(high)" before the
  // capability lookup — it is not part of the model id. Otherwise the lookup
  // misses the provider-scoped catalog entry and falls through to a default.
  const model = seat.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim();
  return getCapabilitiesForModel(ALIAS_TO_PROVIDER_ID[alias] || alias, model);
}

// A combo/variant seat is servable with zero stored connections when its
// provider is a no-auth free provider (the router injects a virtual
// connection for it — see auth.js). Nested combo names (no slash) cannot
// be proven servable here, so they stay unlisted until a connection exists.
function isNoAuthSeat(seat) {
  if (typeof seat !== "string") return false;
  const slash = seat.indexOf("/");
  if (slash <= 0) return false;
  const alias = seat.slice(0, slash);
  const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
  return FREE_PROVIDERS[providerId]?.noAuth === true;
}

const OPENCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENCODE_ERROR_TTL_MS = 30 * 1000;
const OPENCODE_FETCH_TIMEOUT_MS = 4000;
let opencodeModelsCache = { result: null, expiresAt: 0 };
let opencodeModelsInflight = null;

export function resetOpencodeModelsCache() {
  opencodeModelsCache = { result: null, expiresAt: 0 };
  opencodeModelsInflight = null;
}

async function fetchOpencodeLiveModels() {
  const now = Date.now();
  if (opencodeModelsCache.expiresAt > now) {
    return opencodeModelsCache.result;
  }
  if (opencodeModelsInflight) return opencodeModelsInflight;

  opencodeModelsInflight = (async () => {
    try {
      const res = await fetch("https://opencode.ai/zen/v1/models", {
        headers: { "x-opencode-client": "desktop" },
        cache: "no-store",
        signal: AbortSignal.timeout(OPENCODE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
        return opencodeModelsCache.result;
      }
      const data = await res.json();
      const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      const KNOWN_FREE = new Set(["big-pickle"]);
      const DEAD = new Set(["deepseek-v4-flash-free"]);
      const models = raw
        .filter((m) => {
          const id = m?.id || m?.name;
          if (typeof id !== "string") return false;
          return id.endsWith("-free") || KNOWN_FREE.has(id);
        })
        .filter((m) => !DEAD.has(m?.id || m?.name))
        .map((m) => {
          const id = m.id || m.name;
          const caps = {};
          if (m.limit?.context) caps.contextWindow = m.limit.context;
          if (m.limit?.output) caps.maxOutput = m.limit.output;
          if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
          if (m.capabilities?.tools?.supported) caps.tools = true;
          return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
        });
      const result = models.length ? { models } : null;
      opencodeModelsCache = { result, expiresAt: Date.now() + OPENCODE_CACHE_TTL_MS };
      return result;
    } catch {
      opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
      return opencodeModelsCache.result;
    } finally {
      opencodeModelsInflight = null;
    }
  })();

  return opencodeModelsInflight;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const codeBuddyLiveResolver = (providerId) => async (conn) => {
  installCodeBuddyMetadataSource();
  const result = await resolveCodeBuddyModels(conn, providerId, {
    log: console,
    onCredentialsRefreshed: async (refreshed) => {
      await updateProviderCredentials(conn.id, {
        ...refreshed,
        existingProviderSpecificData: conn.providerSpecificData || {},
      });
    },
  });
  return result?.models?.length ? { models: result.models } : null;
};

const LIVE_MODEL_RESOLVERS = {
  "codebuddy-cn": codeBuddyLiveResolver("codebuddy-cn"),
  "codebuddy-intl": codeBuddyLiveResolver("codebuddy-intl"),
  minimax: (conn) => resolveMiniMaxModels(conn),
  opencode: () => fetchOpencodeLiveModels(),
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // CommandCode's catalog is public and account-independent, so no per-connection
  // credentials are needed — the connection only has to exist and be active.
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
};

// Header sent by fetchCompatibleModelFeed to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  // Decision models (e.g. oc/jev-1.13-free) only speak /v1/systemone. Listing
  // them as LLMs makes clients pick them for chat, where the upstream rejects
  // the protocol with 400 ModelProtocolUnsupported.
  systemone: "systemone",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// Build an id -> kind map where a model id listed under several kinds keeps
// the LLM entry. The static registry lists a few flagship ids twice — once
// as an LLM and once as an stt/transcription variant of the same model
// (gemini-2.5-pro/flash/flash-lite). A naive last-wins Map recorded them as
// stt and dropped them from the /v1/models LLM list entirely.
function buildKindById(models) {
  const map = new Map();
  for (const m of models || []) {
    if (!m?.id) continue;
    const k = modelKind(m);
    const prev = map.get(m.id);
    if (prev === undefined) map.set(m.id, k);
    else if (prev !== LLM_KIND && k === LLM_KIND) map.set(m.id, LLM_KIND);
  }
  return map;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed|bge-|voyage|e5-|nomic-embed/.test(lower)) return "embedding";
  if (/whisper|parakeet/.test(lower)) return "stt";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelFeed(connection) {
  if (!connection?.apiKey) return null;

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return null;

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return null;
  }

  // The feed carries ids AND limits; the fetcher caches ~5 min per
  // credential and returns null on any failure, so the caller falls back
  // to the static registry without ever emptying the provider.
  return fetchLiveModelFeed({
    url,
    headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
  });
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Nested combo names are valid seats — the model selector exposes them and
// chat routing resolves them recursively — but a no-slash seat is otherwise
// treated as a literal model and publishes the 200k floor. Expand nested
// names (cycle-guarded) so the published window is the true min across the
// whole chain.
function comboSeatLimits(combo, combosByName, { visiting = new Set(), resolveSeatCaps = comboSeatCapabilities } = {}) {
  const name = typeof combo?.name === "string" ? combo.name : null;
  if (name) {
    if (visiting.has(name)) return { contextWindow: undefined, maxOutput: undefined };
    visiting.add(name);
  }

  let contextWindow = Infinity;
  let maxContextWindow = -Infinity;
  let maxOutput = Infinity;
  try {
    for (const seat of Array.isArray(combo?.models) ? combo.models : []) {
      if (typeof seat !== "string") continue;
      const slash = seat.indexOf("/");
      if (slash <= 0) {
        const nested = combosByName.get(seat);
        if (nested) {
          const nestedLimits = comboSeatLimits(nested, combosByName, { visiting, resolveSeatCaps });
          if (Number.isFinite(nestedLimits.contextWindow)) {
            contextWindow = Math.min(contextWindow, nestedLimits.contextWindow);
            maxContextWindow = Math.max(maxContextWindow, nestedLimits.contextWindow);
          }
          if (Number.isFinite(nestedLimits.maxOutput)) maxOutput = Math.min(maxOutput, nestedLimits.maxOutput);
          continue;
        }
      }
      const caps = resolveSeatCaps(seat) || getCapabilitiesForModel(null, seat);
      if (Number.isFinite(caps?.contextWindow)) {
        contextWindow = Math.min(contextWindow, caps.contextWindow);
        maxContextWindow = Math.max(maxContextWindow, caps.contextWindow);
      }
      if (Number.isFinite(caps?.maxOutput)) maxOutput = Math.min(maxOutput, caps.maxOutput);
    }
  } finally {
    if (name) visiting.delete(name);
  }

  // Context-window mode (rival-ref sweep 2026-11-19): "min" (default)
  // advertises the smallest member's window; "max" the largest;
  // "custom" the stored value. A nested combo already resolved its own
  // mode, so the parent's min/max aggregates the nested effective values.
  const effectiveWindow = resolveComboContextWindow(
    combo?.contextWindowMode, combo?.contextWindow, contextWindow, maxContextWindow
  );

  return {
    contextWindow: effectiveWindow,
    maxOutput: Number.isFinite(maxOutput) ? maxOutput : undefined,
  };
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelFeed — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    // G2 honesty: a DB error must NOT silently fall through to the full
    // static catalog. The GET handlers turn this into a 500, so a client
    // during a DB outage sees an error — not hundreds of model ids that
    // would all fail at request time.
    console.log("Could not fetch providers for /v1/models:", e?.message || e);
    throw new Error("Failed to load provider connections for /v1/models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isProviderDisabled = (alias) =>
    Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes("*");
  const isDisabled = (alias, modelId) =>
    Array.isArray(disabledByAlias[alias]) &&
    (disabledByAlias[alias].includes("*") || disabledByAlias[alias].includes(modelId));

  let savedModels = {};
  try {
    const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
    for (const entry of catalogs.values()) {
      if (entry.routable?.length) {
        const visible = new Set(entry.models.map((m) => m.id));
        for (const id of entry.routable) {
          if (!visible.has(id)) entry.models.push({ id });
        }
      }
    }
    savedModels = catalogModelsByProvider(catalogs);
  } catch (error) {
    console.warn("[models] Failed to load saved catalogs", error.name);
  }

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed
  // in /v1/models — unless the provider was switched off. These providers own
  // no connection rows, so their on/off state lives in settings.providerStrategies
  // and must be read here; skipping it listed every free provider even when the
  // dashboard switch said it was disabled.
  let providerStrategies = {};
  try {
    const { getSettings } = await import("@/lib/localDb");
    providerStrategies = (await getSettings())?.providerStrategies || {};
  } catch { /* fail-open: an unreadable setting must not hide every free model */ }
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (!provider?.noAuth || activeConnectionByProvider.has(id)) continue;
    const override = providerStrategies[id] || {};
    if (override.isActive === false || override.disabled === true) continue;
    activeConnectionByProvider.set(id, {
      id: "noauth",
      provider: id,
      isActive: true,
    });
  }

  const models = [];
  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );

  // Ids servable with zero stored connections (no-auth free lane only).
  // Collected as combos/variants are pushed; the zero-connections branch
  // below keeps exactly these and drops the rest.
  const noAuthServableIds = new Set();

  // Lookup map so aggregateComboCapabilities can recursively resolve nested combos
  const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));

  // Live /v1/models feeds for OpenAI/Anthropic-compatible nodes (Go PR #1261
  // pattern): the gateway's own context_length / max_completion_tokens beat
  // the static pattern tables. Fetched concurrently, cached ~5 min per
  // credential inside the fetcher; any failure leaves the provider out of
  // this map and the static registry decides, exactly as before. Skipped
  // entirely on cross-instance fetches (skipDynamicFetch) so two 9router
  // instances pointed at each other cannot recurse.
  const liveFeedByProvider = new Map();
  if (!skipDynamicFetch) {
    const feedEntries = [...activeConnectionByProvider.entries()].filter(([providerId, conn]) =>
      (isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId))
      && typeof conn?.apiKey === "string" && conn.apiKey !== ""
      && typeof conn?.providerSpecificData?.baseUrl === "string"
      && conn.providerSpecificData.baseUrl.trim() !== ""
    );
    if (feedEntries.length) {
      const settled = await Promise.all(feedEntries.map(async ([providerId, conn]) => {
        try {
          return [providerId, await fetchCompatibleModelFeed(conn)];
        } catch (err) {
          console.log(`Live model feed failed for ${providerId}: ${err?.message || err}`);
          return [providerId, null];
        }
      }));
      for (const [providerId, feed] of settled) if (feed) liveFeedByProvider.set(providerId, feed);
    }
  }

  // Live limits for one combo seat ("alias/model"), resolved through the
  // same alias -> provider map the static path uses. A seat whose provider
  // has no live feed (or a custom prefix the alias map cannot resolve)
  // returns null and the static capabilities decide.
  const liveLimitsForSeat = (seat) => {
    if (typeof seat !== "string") return null;
    const slash = seat.indexOf("/");
    if (slash <= 0) return null;
    const providerId = ALIAS_TO_PROVIDER_ID[seat.slice(0, slash)] || seat.slice(0, slash);
    const feed = liveFeedByProvider.get(providerId);
    return feed ? findLiveLimits(feed.limits, seat.slice(slash + 1)) : null;
  };
  // Seat capabilities with live limits merged over the static ones, so a
  // combo's `capabilities` block and its snake_case limits agree — agent
  // clients reading either shape get the same window.
  const liveSeatCapabilities = (seat) => {
    const base = comboSeatCapabilities(seat);
    const live = liveLimitsForSeat(seat);
    if (!live) return base;
    return {
      ...(base || {}),
      ...(Number.isFinite(live.contextWindow) ? { contextWindow: live.contextWindow } : {}),
      ...(Number.isFinite(live.maxOutput) ? { maxOutput: live.maxOutput } : {}),
    };
  };

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const activeComboMembers = [];
    for (const m of (combo.models || [])) {
      if (!(await isModelDisabled(m, { disabledByAlias, combosByName }))) {
        activeComboMembers.push(m);
      }
    }
    // If every model in the combo is disabled, do not expose this combo on /v1/models
    if (activeComboMembers.length === 0 && (combo.models || []).length > 0) continue;

    // A combo whose every seat is a no-auth free model serves with zero
    // stored connections — keep it listed on a fresh install (it is the
    // zero-config working combo). Anything else is dropped below.
    if (Array.isArray(combo.models) && combo.models.length > 0 && combo.models.every(isNoAuthSeat)) {
      noAuthServableIds.add(combo.name);
    }

    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const comboCaps = aggregateComboCapabilities(activeComboMembers, comboByName, liveSeatCapabilities);
      if (comboCaps) entry.capabilities = comboCaps;
      const { contextWindow, maxOutput } = comboSeatLimits({ ...combo, models: activeComboMembers }, combosByName, { resolveSeatCaps: liveSeatCapabilities });
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
    }
    models.push(entry);
  }

  // Variants are directly routable models too (no backing combo): list
  // each variant name so pickers keep offering direct variant picks.
  // A name that still has a backing combo is skipped (the combo entry
  // above already lists it) so the transition never duplicates ids.
  // Listed regardless of `enabled` — `enabled` only gates prompt
  // injection, not routability (same as their backing combos were).
  // PATCH-ABCE (C): a variant may be backed by a combo name (no "/") —
  // list it too; capabilities come from the combo's first member when
  // the backing is a combo, else from the provider/model.
  if (kindFilter.includes(LLM_KIND)) {
    let variants = {};
    try { variants = (await getInjectVariants()) || {}; } catch { variants = {}; }
    for (const [name, entry] of Object.entries(variants)) {
      if (combosByName.has(name)) continue;
      if (typeof entry?.model !== "string" || !entry.model) continue;
      let alias = "";
      let modelId = entry.model;
      if (entry.model.includes("/")) {
        const slash = entry.model.indexOf("/");
        alias = entry.model.slice(0, slash);
        modelId = entry.model.slice(slash + 1);
      } else {
        // Combo-backed variant: capabilities from the combo's first
        // member (best-effort; a missing combo just lists without caps).
        const comboRow = combosByName.get(entry.model);
        const firstMember = comboRow?.models?.[0];
        if (typeof firstMember === "string" && firstMember.includes("/")) {
          const slash = firstMember.indexOf("/");
          alias = firstMember.slice(0, slash);
          modelId = firstMember.slice(slash + 1);
        }
      }
      if (entry.model.includes("/") && await isModelDisabled(entry.model, { disabledByAlias })) continue;
      let capabilities;
      try {
        capabilities = getCapabilitiesForModel(alias, modelId) || undefined;
      } catch {
        capabilities = undefined;
      }
      models.push({
        id: name,
        object: "model",
        owned_by: "variant",
        ...(capabilities ? { capabilities } : {}),
      });
      if (isNoAuthSeat(entry.model)) noAuthServableIds.add(name);
    }
  }

  // G6 discoverability: `auto:<intent>` targets are routable model ids
  // (see autoRouting.js AUTO_INTENTS and the chat handler's auto branch),
  // but nothing in the model list ever named them, so no client or
  // picker could discover auto-routing from the API. List them with
  // owned_by "auto". This changes listing only — auto-routing scoring
  // and expansion are untouched. Like combos/variants above, they are
  // cleared by the zero-connections branch below, since auto-routing
  // needs at least one stored connection to produce a candidate.
  if (kindFilter.includes(LLM_KIND)) {
    for (const intent of AUTO_INTENTS) {
      models.push({ id: `auto:${intent}`, object: "model", owned_by: "auto" });
    }
  }

  if (connections.length === 0) {
    // G2 honesty: with no stored connections, the full static catalog
    // was a lie — every listed id failed at request time. Drop the
    // combos/variants pushed above too (their seats have no connection
    // to serve through) and fall through to the provider loop below,
    // which iterates only activeConnectionByProvider: with zero stored
    // connections that map holds exactly the no-auth providers, which
    // serve through a virtual connection (see auth.js) and are the
    // only models that can honestly be listed here. A fleet with no
    // no-auth providers therefore returns an empty list.
    //
    // One exception: combos/variants whose every seat is a no-auth free
    // model (e.g. the seeded `free` combo) DO serve with zero stored
    // connections, so keeping them listed is honest — and they are the
    // new user's zero-config first request. auto:* intents are never
    // kept: auto-routing needs at least one stored connection to
    // produce a candidate.
    const kept = models.filter((m) => noAuthServableIds.has(m.id));
    models.length = 0;
    models.push(...kept);
  }

    // Live catalogs resolve concurrently under one shared budget: sequential
    // awaits summed every provider's latency into the /v1/models response.
    // Providers with explicit enabledModels keep their static list (as
    // before) and kind-filtered-out providers are never resolved.
    // On budget expiry, providers without a result fall back to their
    // static lists below; the in-flight fetches finish unobserved.
    const LIVE_RESOLVER_BUDGET_MS = 30000;
    const liveByProvider = new Map();
    const liveEntries = [...activeConnectionByProvider.entries()].filter(([providerId, conn]) => {
      if (!LIVE_MODEL_RESOLVERS[providerId]) return false;
      if (!providerMatchesKinds(providerId, kindFilter)) return false;
      const alias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (conn?.providerSpecificData?.prefix || getProviderAlias(providerId) || alias).trim();
      if (isProviderDisabled(providerId) || isProviderDisabled(alias) || isProviderDisabled(outputAlias)) return false;
      const enabledModels = conn?.providerSpecificData?.enabledModels;
      return !(Array.isArray(enabledModels) && enabledModels.length > 0);
    });
    if (!skipDynamicFetch && liveEntries.length) {
      const settled = await Promise.race([
        Promise.all(liveEntries.map(async ([providerId, conn]) => {
          try {
            const live = await LIVE_MODEL_RESOLVERS[providerId](conn);
            return [providerId, live?.models?.length ? live : null];
          } catch (err) {
            console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
            return [providerId, null];
          }
        })),
        new Promise((resolve) => setTimeout(() => resolve(null), LIVE_RESOLVER_BUDGET_MS)),
      ]);
      if (settled) for (const [providerId, live] of settled) liveByProvider.set(providerId, live);
    }

    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      // Skip providers disabled via the "*" wildcard sentinel before running
      // any live catalog fetch (including noAuth providers such as opencode).
      if (isProviderDisabled(outputAlias) || isProviderDisabled(staticAlias) || isProviderDisabled(providerId)) {
        continue;
      }
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      // Azure deployment pools: every pooled connection contributes its
      // deployment names to the allowlist for all azure connections.
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      // An explicitly emptied allowlist (every model switched off)
      // must stay authoritative instead of falling back to "publish all".
      const hasExplicitEnabledModels =
        conn?.providerSpecificData?.enabledModelsExplicit === true
        || (Array.isArray(enabledModels) && enabledModels.length > 0);
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = buildKindById(providerModels);
      let liveModelKindById = new Map();
      let liveById = new Map();

      // Null-safe: the explicit flag can be set with no array (every model
      // switched off), and `enabledModels.filter` would throw on undefined.
      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              (Array.isArray(enabledModels) ? enabledModels : []).filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
          )
        : providerModels.map((model) => model.id);

      const explicitlyEmptySelection = hasExplicitEnabledModels && rawModelIds.length === 0;
      if (isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch && !explicitlyEmptySelection) {
        const feed = liveFeedByProvider.get(providerId);
        if (feed?.ids?.length) rawModelIds = feed.ids;
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account), resolved concurrently
      // above; saved catalogs from the background sync win when present.
      const saved = savedModels[providerId];
      const live = explicitlyEmptySelection ? null : liveByProvider.get(providerId);
      const liveEffective = live || (explicitlyEmptySelection ? null : (saved?.length ? { models: saved } : null));
      if (liveEffective?.models?.length) {
        rawModelIds = liveEffective.models.map((m) => m.id);
        liveModelKindById = new Map(
          liveEffective.models
            .filter((m) => m?.id)
            .map((m) => {
              // Live catalogs often omit `type`. Keep a known non-LLM
              // static classification (e.g. oc/jev-1.13-free is
              // systemone-only) instead of treating every live id as chat.
              const staticKind = staticModelKindById.get(m.id);
              return [m.id, staticKind && staticKind !== LLM_KIND ? staticKind : modelKind(m)];
            })
        );
        liveById = new Map(liveEffective.models.map((m) => [m.id, m]));
      }

      // Allowlist enforcement, applied AFTER the live catalog override above:
      // that branch replaces rawModelIds wholesale, so seeding the list earlier
      // was silently discarded. An explicit selection on the connection means
      // "publish only these"; empty/absent keeps the old publish-everything
      // behaviour so existing installs are unchanged.
      if (hasExplicitEnabledModels) {
        const allowed = new Set((Array.isArray(enabledModels) ? enabledModels : []).filter((m) => typeof m === "string" && m.trim()));
        rawModelIds = rawModelIds.filter((modelId) => {
          const bare = typeof modelId === "string" && modelId.includes("/")
            ? modelId.slice(modelId.lastIndexOf("/") + 1)
            : modelId;
          return allowed.has(modelId) || allowed.has(bare)
            || allowed.has(`${outputAlias}/${bare}`)
            || allowed.has(`${staticAlias}/${bare}`)
            || allowed.has(`${providerId}/${bare}`);
        });
      }

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId)
          || isDisabled(staticAlias, modelId)
          || isDisabled(providerId, modelId)
          || await isModelDisabled(`${outputAlias}/${modelId}`, { disabledByAlias })) continue;
        // The allowlist must gate the merged list too, not only rawModelIds:
        // custom rows (what "Load models from provider" persists) and alias
        // entries are merged back in below that point, so a selection could be
        // bypassed for exactly the models the loader created.
        if (hasExplicitEnabledModels) {
          const allowed = new Set((Array.isArray(enabledModels) ? enabledModels : []).filter((m) => typeof m === "string" && m.trim()));
          const bare = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
          const permitted = allowed.has(modelId) || allowed.has(bare)
            || allowed.has(`${outputAlias}/${bare}`)
            || allowed.has(`${staticAlias}/${bare}`)
            || allowed.has(`${providerId}/${bare}`);
          if (!permitted) continue;
        }

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const liveModel = liveById.get(modelId);
        const liveCaps = Array.isArray(liveModel?.capabilities) ? null : liveModel?.capabilities;
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        let staticCaps = null;
        if (!liveCaps && !serviceCaps && kind === LLM_KIND) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
        }
        const caps = liveCaps || serviceCaps || staticCaps;
        if (caps) {
          model.capabilities = liveModel && kind === LLM_KIND ? {
            ...caps,
            ...(Number.isFinite(liveModel.contextLength) && { contextWindow: liveModel.contextLength }),
            ...(Number.isFinite(liveModel.maxOutputTokens) && { maxOutput: liveModel.maxOutputTokens }),
            ...(typeof liveModel.isVL === "boolean" && { vision: liveModel.isVL }),
            ...(typeof liveModel.isReasoning === "boolean" && { reasoning: liveModel.isReasoning }),
          } : caps;
        }
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = model.capabilities?.contextWindow;
          let maxOutput = model.capabilities?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
            staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
          }
          // Live feed wins over the static table when the gateway
          // publishes the model: the gateway knows its own truncation
          // point, the pattern table only guesses from the name. A
          // missing feed or a model absent from it keeps today's values.
          const liveLimits = liveFeedByProvider.has(providerId)
            ? findLiveLimits(liveFeedByProvider.get(providerId).limits, modelId)
            : null;
          if (Number.isFinite(liveLimits?.contextWindow)) contextWindow = liveLimits.contextWindow;
          if (Number.isFinite(liveLimits?.maxOutput)) maxOutput = liveLimits.maxOutput;
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          // Keep the nested capabilities block consistent with the
          // published snake_case limits, so agent clients reading either
          // shape get the same window.
          if (caps && liveLimits && (Number.isFinite(liveLimits.contextWindow) || Number.isFinite(liveLimits.maxOutput))) {
            model.capabilities = {
              ...caps,
              ...(Number.isFinite(contextWindow) ? { contextWindow } : {}),
              ...(Number.isFinite(maxOutput) ? { maxOutput } : {}),
            };
          }
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
          const thinkingLevels = getThinkingLevels(providerId, modelId, staticCaps);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Spam/abuse IP blocklist: 403 before any catalog or live-model work.
    // The dashboard login is a different route and is never gated by it.
    const blocked = await enforceBlockedIp(request);
    if (blocked) return blocked;
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const ctx = await getKeyAccessContext(request);
    // Key-scoped cache: restricted keys by key id, unrestricted keys share
    // the single "full" entry (they all see the unfiltered list).
    const cacheKey = ctx?.keyId ? `key:${ctx.keyId}` : "full";
    const cached = getModelsListCache(cacheKey);
    if (cached) {
      return Response.json({ object: "list", data: cached }, {
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
    const data = await filterModelsListForKey(
      ctx,
      await buildModelsList([LLM_KIND], { skipDynamicFetch })
    );
    setModelsListCache(cacheKey, data);
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: "Failed to fetch models", type: "server_error" } },
      { status: 500 }
    );
  }
}
