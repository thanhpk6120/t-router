// Re-export from open-sse with localDb integration
import { getModelAliases, getComboByName, getProviderNodes, getInjectVariants, getSettings, getProviderConnections } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getProviderAlias, ALIAS_TO_ID, FREE_PROVIDERS, resolveProviderId } from "@/shared/constants/providers";
import { parseModel as parseModelCore, resolveModelAliasFromMap, getModelInfoCore } from "open-sse/services/model.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { resolveSameUpstreamNode } from "@/lib/network/customNodeFallback";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

// Provider-node types, in the same lookup order the per-type queries used
// before (openai-compatible, then anthropic-compatible, then embedding).
const NODE_TYPE_ORDER = ["openai-compatible", "anthropic-compatible", "custom-embedding"];

// Find a user-defined provider node by its prefix, across node types.
// One query over the (small) providerNodes table instead of one per type.
async function findNodeByPrefix(prefix) {
  const nodes = await getProviderNodes().catch(() => []);
  for (const type of NODE_TYPE_ORDER) {
    const matched = (nodes || []).find((node) => node?.prefix === prefix && node?.type === type);
    if (matched) return matched;
  }
  return null;
}

// Fail-open: a DB read failure must never block routing — credential
// selection below reports the real error instead.
async function hasActiveConnections(providerId) {
  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    return Array.isArray(connections) && connections.length > 0;
  } catch {
    return true;
  }
}

function isNoAuthProvider(providerId) {
  return FREE_PROVIDERS[resolveProviderId(providerId)]?.noAuth === true;
}

/**
 * Resolve a parsed `prefix/model` pair to the provider that serves it.
 *
 * Non-reserved prefixes route to a matching node as before. A reserved
 * prefix (a built-in provider id/alias such as `cf`, `dahl`, `glm`,
 * `tokenharbor`) keeps built-in priority — EXCEPT when the built-in
 * provider has no active connections while a node with that prefix
 * does (A1): /v1/models advertises the node as `tokenharbor/<model>`,
 * so routing it to the credential-less built-in id 404d every request
 * even though the node's keys were live. The node must itself hold
 * active connections: a bare node with no keys never steals the prefix,
 * so the `cf` built-in-first case keeps routing to `cloudflare-ai`.
 */
async function resolveProviderModel(parsed) {
  const node = await findNodeByPrefix(parsed.providerAlias);
  if (!node) return { provider: parsed.provider, model: parsed.model };

  if (!RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
    return { provider: node.id, model: parsed.model };
  }

  const [builtinHasConnections, nodeHasConnections] = await Promise.all([
    hasActiveConnections(parsed.provider),
    hasActiveConnections(node.id),
  ]);
  if (!builtinHasConnections && nodeHasConnections) {
    return { provider: node.id, model: parsed.model };
  }
  return { provider: parsed.provider, model: parsed.model };
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

/**
 * Resolve model alias from localDb
 */
export async function resolveModelAlias(alias) {
  const aliases = await getModelAliases();
  return resolveModelAliasFromMap(alias, aliases);
}

/**
 * Get full model info (parse or resolve).
 *
 * The returned object is `{ provider, model }` plus, on the bare-alias
 * path only, `noCredentials: true` when the resolved provider holds no
 * active connections and is not a no-auth free provider (B5 prefix
 * guard) — chat.js refuses those at resolution time instead of
 * grinding through rate limits and credential selection to 404.
 * Other handlers ignore the extra field.
 */
export async function getModelInfo(modelStr) {
  const parsed = parseModel(modelStr);

  if (!parsed.isAlias) {
    // Stale/deleted custom node ids in modelStr (e.g.
    // openai-compatible-chat-<old-uuid>/<model>): recover ONLY onto the node
    // that serves the same upstream. Routing to "the first active custom node"
    // sent the model id to an unrelated vendor — upstream 404 model_not_found,
    // with that vendor's key. Unknown upstream ⇒ keep the id so the caller
    // reports "No active credentials" instead of guessing.
    const staleFamilyPrefix = parsed.provider?.startsWith("openai-compatible-chat-")
      ? "openai-compatible-chat-"
      : (parsed.provider?.startsWith("anthropic-compatible-chat-")
        ? "anthropic-compatible-chat-"
        : (parsed.provider?.startsWith("custom-") ? "custom-" : null));
    if (staleFamilyPrefix) {
      const allNodes = await getProviderNodes().catch(() => []);
      // A node that still exists needs no recovery — and must never borrow
      // another provider's account. Read the (larger) connection table only
      // once the id is provably stale.
      if (!allNodes.some((n) => n?.id === parsed.provider)) {
        const allConns = await getProviderConnections().catch(() => []);
        const sameUpstreamNode = resolveSameUpstreamNode({
          staleProviderId: parsed.provider,
          nodes: allNodes,
          connections: allConns,
          nodeIdPrefix: staleFamilyPrefix,
        });
        if (sameUpstreamNode) {
          return { provider: sameUpstreamNode.id, model: parsed.model };
        }
      }
    }

    return resolveProviderModel(parsed);
  }

  // Check if this is a combo name before resolving as alias
  // This prevents combo names from being incorrectly routed to providers
  const combo = await getComboByName(parsed.model);
  if (combo) {
    // Return null provider to signal this should be handled as combo
    // The caller (handleChat) will detect this and handle it as combo
    return { provider: null, model: parsed.model };
  }

  // Alias path: resolve the raw target first so the node-aware
  // resolution above sees the target's own provider prefix. Aliases
  // used to resolve via resolveModelAliasFromMap only, with no node
  // check — an alias pointing at `tokenharbor/<model>` 404d, unlike
  // combos/variants which are converted at save time.
  const aliases = await getModelAliases().catch(() => ({}));
  const rawTarget = aliases?.[parsed.model];
  let resolved;
  if (typeof rawTarget === "string" && rawTarget.includes("/")) {
    resolved = await resolveProviderModel(parseModel(rawTarget));
  } else if (rawTarget && typeof rawTarget === "object" && rawTarget.provider && rawTarget.model) {
    resolved = await resolveProviderModel(parseModel(`${rawTarget.provider}/${rawTarget.model}`));
  } else {
    // Built-in aliases (e.g. grok-build) and bare-name inference live
    // in the core resolver.
    resolved = await getModelInfoCore(modelStr, getModelAliases);
  }
  resolved = fallbackToClaudeOAuth(resolved);

  // B5 prefix guard: a bare model alias whose resolved provider has no
  // credentials is refused at resolution time. No-auth free providers
  // serve through a virtual connection, so they are never flagged.
  if (resolved?.provider && !isNoAuthProvider(resolved.provider)) {
    const hasConnections = await hasActiveConnections(resolveProviderId(resolved.provider));
    if (!hasConnections) return { ...resolved, noCredentials: true };
  }
  return resolved;
}

// A bare `claude-*` id infers provider "anthropic" (API key). When no anthropic
// connection is active but a Claude OAuth connection is, use "claude" instead of
// failing with "No active credentials for provider: anthropic" (same idea as the
// Codex-only gpt-* rules in open-sse/services/model.js).
async function fallbackToClaudeOAuth(info) {
  if (info?.provider !== "anthropic") return info;
  const hasActive = async (provider) =>
    (await getProviderConnections({ provider, isActive: true })).length > 0;
  if (await hasActive("anthropic")) return info;
  if (!(await hasActive("claude"))) return info;
  return { ...info, provider: "claude" };
}

/**
 * Check if model is a combo and get models list
 * @returns {Promise<string[]|null>} Array of models or null if not a combo
 */
export async function getComboModels(modelStr) {
  // Only check if it's not in provider/model format
  if (modelStr.includes("/")) return null;

  const combo = await getComboByName(modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return combo.models;
  }
  return null;
}

/**
 * Check if a model (direct model, alias, variant, or combo) is disabled.
 * @param {string} modelStr
 * @param {object} [options]
 * @param {object} [options.disabledByAlias] - Pre-fetched disabled models map to avoid repeated DB calls
 * @param {Set<string>} [options.visiting] - Cycle guard for combos/aliases
 * @returns {Promise<boolean>}
 */
export async function isModelDisabled(modelStr, options = {}) {
  if (!modelStr || typeof modelStr !== "string") return false;
  const visiting = options.visiting || new Set();
  if (visiting.has(modelStr)) return false;
  visiting.add(modelStr);

  const disabledByAlias = options.disabledByAlias || (await getDisabledModels().catch(() => ({})));

  // 1. Check if modelStr is a combo
  let combo = null;
  if (options.combosByName) {
    combo = options.combosByName.get ? options.combosByName.get(modelStr) : options.combosByName[modelStr];
  } else if (!modelStr.includes("/")) {
    combo = await getComboByName(modelStr).catch(() => null);
  }
  if (combo && Array.isArray(combo.models) && combo.models.length > 0) {
    // A combo is considered disabled if ALL its members are disabled
    for (const member of combo.models) {
      const memberDisabled = await isModelDisabled(member, { ...options, visiting: new Set(visiting) });
      if (!memberDisabled) return false;
    }
    return true;
  }

  // 2. Check if modelStr is an inject variant
  let variants = options.variants;
  if (!variants) {
    try { variants = await getInjectVariants(); } catch { variants = {}; }
  }
  if (variants && typeof variants === "object" && variants[modelStr]) {
    const targetModel = variants[modelStr]?.model;
    if (targetModel && typeof targetModel === "string") {
      return isModelDisabled(targetModel, { ...options, visiting });
    }
  }

  // 3. Check if modelStr is a model alias
  const aliases = options.aliases || (await getModelAliases().catch(() => ({})));
  if (aliases && typeof aliases === "object" && aliases[modelStr]) {
    const target = aliases[modelStr];
    if (target && typeof target === "string" && target !== modelStr) {
      return isModelDisabled(target, { ...options, visiting });
    }
  }

  // 4. Parse model info (provider, alias, modelId)
  const parsed = parseModel(modelStr);
  const candidateKeys = new Set();
  if (parsed.providerAlias) {
    candidateKeys.add(parsed.providerAlias);
    const resolvedId = ALIAS_TO_ID?.[parsed.providerAlias];
    if (resolvedId) candidateKeys.add(resolvedId);
  }
  if (parsed.provider) {
    candidateKeys.add(parsed.provider);
    try {
      const alias = getProviderAlias(parsed.provider);
      if (alias) candidateKeys.add(alias);
    } catch {}
  }

  // If this might be a custom provider node prefix
  if (!parsed.isAlias && !RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
    try {
      const nodes = await getProviderNodes().catch(() => []);
      const matchedNode = (nodes || []).find((node) => node.prefix === parsed.providerAlias || node.id === parsed.providerAlias);
      if (matchedNode) {
        if (matchedNode.id) candidateKeys.add(matchedNode.id);
        if (matchedNode.prefix) candidateKeys.add(matchedNode.prefix);
      }
    } catch {}
  }

  const modelId = parsed.model;
  for (const key of candidateKeys) {
    const list = disabledByAlias[key];
    if (Array.isArray(list) && list.includes(modelId)) {
      return true;
    }
  }

  return false;
}

/**
 * Filter an array of combo models, removing any that are disabled or whose
 * provider is disabled or has all accounts disabled.
 * @param {string[]} models
 * @param {object} [options]
 * @returns {Promise<string[]>}
 */
export async function filterActiveComboModels(models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const disabledByAlias = options.disabledByAlias || (await getDisabledModels().catch(() => ({})));
  const settings = options.settings || (await getSettings().catch(() => ({})));
  let connections = options.connections;
  if (!connections) {
    try {
      connections = await getProviderConnections();
    } catch {
      connections = [];
    }
  }

  const results = await Promise.all(
    models.map(async (m) => {
      // 1. Model explicitly disabled in disabledModels
      const disabled = await isModelDisabled(m, { disabledByAlias, settings, connections });
      if (disabled) return null;

      // 2. Check provider status
      const info = await getModelInfo(m).catch(() => null);
      const rawProvider = info?.provider || parseModel(m)?.provider;
      if (rawProvider) {
        const providerId = resolveProviderId(rawProvider);

        // a. Provider disabled in settings (strategies or overrides)
        const strat = settings?.providerStrategies?.[providerId] || settings?.providerStrategies?.[rawProvider] || {};
        const over = settings?.providerOverrides?.[providerId] || settings?.providerOverrides?.[rawProvider] || {};
        if (strat.disabled === true || strat.isActive === false || over.disabled === true || over.isActive === false) {
          return null;
        }

        // b. All accounts in provider disabled (only when provider has registered accounts)
        if (!FREE_PROVIDERS[providerId]?.noAuth && Array.isArray(connections) && connections.length > 0) {
          const provConns = connections.filter((c) => c.provider === providerId || c.provider === rawProvider);
          if (provConns.length > 0) {
            const hasActiveAccount = provConns.some((c) => c.isActive === true || c.isActive === 1);
            if (!hasActiveAccount) {
              return null; // All accounts for this provider are disabled
            }
          }
        }
      }

      return m;
    })
  );
  return results.filter(Boolean);
}
