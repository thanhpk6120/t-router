// System One catalog helpers shared by the models route, connection probes and
// the dashboard pickers. System One providers expose their decision models on a
// per-provider catalog endpoint; this module resolves that URL without duplicating
// registry knowledge at each call site.
import REGISTRY from "../providers/registry/index.js";
import { PROVIDER_MEDIA } from "../providers/index.js";

const entryFor = (providerId) => REGISTRY.find(
  (r) => r.id === providerId || r.alias === providerId || (r.aliases || []).includes(providerId)
) || null;

export function getSystemoneConfig(providerId) {
  const entry = entryFor(providerId);
  return PROVIDER_MEDIA[entry?.id || providerId]?.systemoneConfig || null;
}

export function isSystemoneProvider(providerId) {
  const entry = entryFor(providerId);
  if (!entry) return false;
  const kinds = entry.serviceKinds || ["llm"];
  return kinds.includes("systemone");
}

export function isSystemoneOnlyProvider(providerId) {
  const entry = entryFor(providerId);
  if (!entry) return false;
  const kinds = entry.serviceKinds || ["llm"];
  return kinds.length === 1 && kinds[0] === "systemone";
}

/**
 * Resolve the GET catalog URL a provider exposes for its System One models.
 * Order: explicit `systemoneConfig.modelsUrl` → registry `modelsFetcher.url`
 * → real `systemoneConfig.baseUrl` derivation (`.../systemone` → `.../models`).
 * Returns null when the provider only exposes a templated request URL.
 */
export function resolveSystemoneModelsUrl(providerId, overrideBaseUrl = "") {
  const entry = entryFor(providerId);
  const cfg = PROVIDER_MEDIA[entry?.id || providerId]?.systemoneConfig;
  // A saved host override redirects the catalog to the same gateway.
  const override = String(overrideBaseUrl || "").trim().replace(/\/+$/, "");
  if (override && !override.includes("{accountId}") && !override.includes("{model}")) {
    if (/\/systemone$/i.test(override)) return override.replace(/\/systemone$/i, "/models");
    if (/\/v1$/i.test(override)) return `${override}/models`;
    return `${override}/v1/models`;
  }
  if (cfg?.modelsUrl) return cfg.modelsUrl;
  const fetcherUrl = entry?.modelsFetcher?.url;
  if (fetcherUrl) return fetcherUrl;
  const base = String(cfg?.baseUrl || "").trim();
  if (!base) return null;
  if (base.includes("{accountId}") || base.includes("{model}")) return null;
  const cleaned = base.replace(/\/+$/, "");
  if (/\/systemone$/i.test(cleaned)) return cleaned.replace(/\/systemone$/i, "/models");
  if (/\/v1$/i.test(cleaned)) return `${cleaned}/models`;
  return null;
}

export function parseOpenAIStyleModels(data) {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
}

/**
 * Normalize a raw catalog row into `{ id, name, kind: "systemone" }` and keep
 * only System One rows. Multi-kind providers return their whole catalog; rows
 * whose kind the registry knows outside "systemone" are dropped. Rows the
 * registry does not know are kept for systemone-only providers.
 */
export function filterSystemoneCatalog(models, providerId) {
  const staticModels = (() => {
    try {
      const entry = entryFor(providerId);
      if (!entry) return [];
      return entry.models || [];
    } catch {
      return [];
    }
  })();
  const kindById = new Map(staticModels.map((m) => [m.id, m.kind || m.type]));
  const onlySystemone = isSystemoneOnlyProvider(providerId);
  const out = [];
  const seen = new Set();
  for (const model of Array.isArray(models) ? models : []) {
    const row = typeof model === "string" ? { id: model, name: model } : model;
    const id = row?.id || row?.model || row?.name;
    if (!id || seen.has(id)) continue;
    // The registry kind wins over an upstream `type` (e.g. OpenAI-style rows
    // carry type:"model" which is not a modality).
    const knownKind = kindById.get(id) || row?.kind || row?.type || null;
    if (!onlySystemone) {
      if (knownKind && knownKind !== "systemone") continue;
      if (!knownKind) continue;
    }
    seen.add(id);
    out.push({
      id,
      name: row?.name || row?.display_name || row?.displayName || id,
      ...(row?.upstreamModelId ? { upstreamModelId: row.upstreamModelId } : {}),
      ...(row?.payloadShape ? { payloadShape: row.payloadShape } : {}),
      ...(row?.params ? { params: row.params } : {}),
      kind: "systemone",
    });
  }
  return out;
}
