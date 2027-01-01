import { getProxyPoolById, getProxyPools } from "@/models";

// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// ─── Proxy pool rotation state (in-memory) ─────────────────────────
const rotateState = new Map(); // providerId → { index }

/**
 * Pick one proxy pool ID from a list based on strategy.
 * round-robin: cycle sequentially (in-memory, resets on restart)
 * random:      uniform random pick
 * none/single: return first entry
 */
function rotationTargetIds(poolIds, allPools = null) {
  if (!poolIds || poolIds.length === 0) return [];
  if (!Array.isArray(allPools) || allPools.length === 0) return poolIds;

  // In mixed mode: prioritize picking rotating proxies first
  const rotatingIds = poolIds.filter((id) => {
    const p = allPools.find((item) => item?.id === id);
    return Boolean(p?.rotateLink || p?.rotateUrl);
  });
  return rotatingIds.length > 0 ? rotatingIds : poolIds;
}

export function pickProxyPoolId(poolIds, strategy, providerId, allPools = null) {
  const targetIds = rotationTargetIds(poolIds, allPools);
  if (targetIds.length === 0) return null;
  if (targetIds.length === 1) return targetIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(providerId) || { index: -1 };
    state.index = (state.index + 1) % targetIds.length;
    rotateState.set(providerId, state);
    return targetIds[state.index];
  }

  if (strategy === "random") {
    return targetIds[Math.floor(Math.random() * targetIds.length)];
  }

  if (strategy === "fallback") {
    return targetIds[0];
  }
  return targetIds[0]; // "none" or unknown
}

/**
 * Restart this provider's rotation cycle: the next pick starts again at the
 * head of the pool.
 *
 * Called when a request that had failed on every proxy succeeded on the
 * second pass — the pool is healthy, so the cursor must not stay parked on the
 * position that walked into the failure.
 */
export function resetProxyRotation(providerId) {
  if (!providerId) return;
  rotateState.delete(providerId);
}

// A proxy that missed the provider's fallback first-token budget is marked
// failed so later requests skip it. The recovery job (and any manual test)
// flips testStatus back to "active" once the proxy answers again.
export async function markProxyPoolFirstTokenTimeout(poolId, timeoutMs, { phase = "connect" } = {}) {
  if (!poolId || poolId === "direct") return;
  // Post-headers TTFT stall means the proxy itself answered 200 OK and only the
  // upstream model stalled; avoid flipping the pool's persistent testStatus to
  // "error" (proxyFetch already demotes it short-term in memory for this host).
  if (phase === "ttft") return;
  const seconds = Math.round(Number(timeoutMs || 0) / 1000);
  try {
    const { updateProxyPool } = await import("../db/repos/proxyPoolsRepo.js");
    await updateProxyPool(poolId, {
      testStatus: "error",
      firstTokenTimeout: true,
      lastError: `First-token timeout after ${seconds || 0}s`,
    });
  } catch {
    // fail-open: marking is bookkeeping, never a reason to break the request
  }
}

function isFailedPool(pool) {
  return pool?.firstTokenTimeout === true;
}

/**
 * Same ordering as pickProxyPoolId, but non-mutating: it reports the pool the
 * NEXT request would go to without advancing the rotation cursor. Used by the
 * dashboard preview — a read-only view must never shift live traffic.
 */
export function peekProxyPoolId(poolIds, strategy, providerId, allPools = null) {
  const targetIds = rotationTargetIds(poolIds, allPools);
  if (targetIds.length === 0) return null;
  if (targetIds.length === 1) return targetIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(providerId) || { index: -1 };
    return targetIds[(state.index + 1) % targetIds.length];
  }
  // random: the next pick is genuinely unknown — report the head of the list
  return targetIds[0];
}

function buildCandidateProxies(primaryPool, otherPools = [], proxySource = "both") {
  const combined = [];
  if (primaryPool && primaryPool.id !== "direct" && primaryPool.proxyUrl !== "direct") {
    const isRotating = Boolean(primaryPool.rotateLink || primaryPool.rotateUrl);
    if (proxySource === "both" || (proxySource === "static" && !isRotating) || (proxySource === "rotating" && isRotating)) {
      combined.push(primaryPool);
    }
  }
  for (const p of otherPools || []) {
    if (p && p.id !== "direct" && p.proxyUrl !== "direct" && !combined.some((x) => x.id === p.id)) {
      const isRotating = Boolean(p.rotateLink || p.rotateUrl);
      if (proxySource === "both" || (proxySource === "static" && !isRotating) || (proxySource === "rotating" && isRotating)) {
        combined.push(p);
      }
    }
  }
  if (combined.length === 0) return [];

  // In mixed ("both") mode: ensure all rotating proxies are at the front
  if (proxySource === "both") {
    combined.sort((a, b) => {
      const aRot = Boolean(a.rotateLink || a.rotateUrl);
      const bRot = Boolean(b.rotateLink || b.rotateUrl);
      if (aRot && !bRot) return -1;
      if (!aRot && bRot) return 1;
      return 0;
    });
  }

  return combined.map((p) => ({
    id: p.id,
    name: p.name || p.id,
    proxyUrl: normalizeString(p.proxyUrl),
    rotateLink: normalizeString(p.rotateLink || p.rotateUrl),
    noProxy: normalizeString(p.noProxy),
    strictProxy: p.strictProxy === true,
    type: p.type || "http",
    isDirect: false,
    vercelRelayUrl: ["vercel", "cloudflare", "deno", "netlify"].includes(p.type) ? normalizeString(p.proxyUrl) : "",
    proxyPool: p,
  })).filter(Boolean);
}

/**
 * Resolve which pool IDs a rotation runs over. A saved selection
 * (providerStrategies proxyPoolIds) restricts rotation to those pools;
 * an empty or absent selection keeps the legacy behavior of rotating
 * across every usable active pool.
 */
export function resolveRotationPoolIds(allPools, selectedIds, proxySource = "both") {
  let sourcePools = (allPools || []).filter((p) => p && p.id && p.proxyUrl && !isFailedPool(p));
  if (proxySource === "static") {
    const staticOnly = sourcePools.filter((p) => !p.rotateLink && !p.rotateUrl);
    if (staticOnly.length > 0) sourcePools = staticOnly;
  } else if (proxySource === "rotating") {
    const rotatingOnly = sourcePools.filter((p) => p.rotateLink || p.rotateUrl);
    if (rotatingOnly.length > 0) sourcePools = rotatingOnly;
  } else if (proxySource === "both") {
    // Rotating proxies first: always prioritize rotating proxies over static ones
    sourcePools.sort((a, b) => {
      const aRot = Boolean(a.rotateLink || a.rotateUrl);
      const bRot = Boolean(b.rotateLink || b.rotateUrl);
      if (aRot && !bRot) return -1;
      if (!aRot && bRot) return 1;
      return 0;
    });
  }

  const hasCustomProxies = sourcePools.some((p) => p.id !== "direct");
  let filtered = sourcePools;
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    if (hasCustomProxies) {
      filtered = sourcePools.filter((p) => p.id !== "direct");
    }
  } else {
    // Saved selection is also the priority order (fallback strategy walks
    // targetIds from index 0). Re-sorting by the pool table's updatedAt order
    // let a recently-tested "direct" pool jump ahead of the configured proxies.
    const byId = new Map(sourcePools.map((p) => [p.id, p]));
    const seen = new Set();
    filtered = [];
    for (const id of selectedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const pool = byId.get(id);
      if (pool) filtered.push(pool);
    }
  }

  if (proxySource === "both") {
    filtered.sort((a, b) => {
      const aRot = Boolean(a.rotateLink || a.rotateUrl);
      const bRot = Boolean(b.rotateLink || b.rotateUrl);
      if (aRot && !bRot) return -1;
      if (!aRot && bRot) return 1;
      return 0;
    });
  }

  // "direct" is the last-resort fallback when any real pool is in the list:
  // fallback walks from index 0, so keeping direct at the end preserves the
  // configured proxies as primary targets.
  const directIndex = filtered.findIndex((p) => p.id === "direct");
  if (directIndex !== -1 && filtered.length > 1) {
    filtered.push(filtered.splice(directIndex, 1)[0]);
  }

  return filtered.map((p) => p.id);
}

/**
 * Normalize legacy proxy configuration.
 */
function normalizeLegacyProxy(providerSpecificData = {}) {
  const connectionProxyEnabled =
    providerSpecificData?.connectionProxyEnabled === true;

  const connectionProxyUrl = normalizeString(
    providerSpecificData?.connectionProxyUrl
  );

  const connectionNoProxy = normalizeString(
    providerSpecificData?.connectionNoProxy
  );

  return {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy,
  };
}

/**
 * Resolve final proxy configuration.
 *
 * Priority:
 * 1. Proxy Pool
 * 2. Legacy Proxy
 * 3. No Proxy
 */
export async function resolveConnectionProxyConfig(
  providerSpecificData = {}
) {
  const proxyPoolIdRaw = normalizeString(
    providerSpecificData?.proxyPoolId
  );

  // "__none__" means explicitly disabled
  const proxyPoolId =
    proxyPoolIdRaw === "__none__" ? "" : proxyPoolIdRaw;

  try {
    const legacy = normalizeLegacyProxy(providerSpecificData);

    let poolStrictProxy = false;

    const proxyIntended = Boolean(
      providerSpecificData?.proxyIntended === true ||
      (proxyPoolId && proxyPoolId !== "__none__") ||
      (legacy.connectionProxyEnabled && legacy.connectionProxyUrl)
    );
    /**
     * -----------------------------
     * Proxy Pool Resolution
     * -----------------------------
     */
    if (proxyPoolId) {
      const proxyPool = await getProxyPoolById(proxyPoolId);

      const proxyUrl = normalizeString(proxyPool?.proxyUrl);
      const noProxy = normalizeString(proxyPool?.noProxy);

      const isValidPool =
        proxyPool &&
        proxyPool.isActive === true &&
        proxyUrl;

      poolStrictProxy = proxyPool?.strictProxy === true;

      // An explicit Direct selection IS the provider's proxy intent: it must
      // leave over the local interface whether or not the Direct pool is
      // switched on (the toggle only governs whether Direct is offered in the
      // picker). It never adopts another pool as a stand-in — and it must be
      // decided BEFORE the isActive gate, which would otherwise turn a
      // switched-off Direct pool into "proxy intended but unresolved" and
      // block the provider.
      if (proxyPoolId === "direct" || proxyPool?.id === "direct" || proxyPool?.type === "direct" || proxyPool?.proxyUrl === "direct") {
        return {
          source: "direct",
          proxyPoolId: "direct",
          proxyPool,
          connectionProxyEnabled: false,
          connectionProxyUrl: "",
          connectionNoProxy: noProxy,
          strictProxy: false,
          isDirect: true,
          directActive: true,
          proxyIntended: true,
          candidateProxies: null,
        };
      }

      if (isValidPool) {
        const proxySource = providerSpecificData?.proxySource || "both";
        const allActivePools = typeof getProxyPools === "function" ? await getProxyPools({ isActive: true }).catch(() => []) : [];
        let otherPools = allActivePools.filter((p) => p && p.id !== proxyPool.id && p.id !== "direct" && p.proxyUrl !== "direct" && !isFailedPool(p));
        if (proxySource === "static") {
          otherPools = otherPools.filter((p) => !p.rotateLink && !p.rotateUrl);
        } else if (proxySource === "rotating") {
          otherPools = otherPools.filter((p) => p.rotateLink || p.rotateUrl);
        }
        if (Array.isArray(providerSpecificData?.providerProxyPoolIds) && providerSpecificData.providerProxyPoolIds.length > 0) {
          const allowed = new Set(providerSpecificData.providerProxyPoolIds);
          otherPools = otherPools.filter((p) => allowed.has(p.id));
        }

        const candidateProxies = buildCandidateProxies(proxyPool, otherPools, proxySource);
        /**
         * Vercel/Cloudflare/Deno/Netlify relay proxies use base URL rewriting
         * instead of HTTP_PROXY environment variables.
         */
        if (proxyPool.type === "vercel" || proxyPool.type === "cloudflare" || proxyPool.type === "deno" || proxyPool.type === "netlify") {
          return {
            source: proxyPool.type,
            proxyPoolId,
            proxyPool,
            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: noProxy,
            strictProxy: proxyPool.strictProxy === true,
            vercelRelayUrl: proxyUrl,
            directActive: false,
            proxyIntended: true,
            proxySource,
            candidateProxies: candidateProxies.length > 0 ? candidateProxies : null,
          };
        }

        /**
         * Standard proxy pool
         */
        return {
          source: "pool",
          proxyPoolId,
          proxyPool,
          connectionProxyEnabled: true,
          connectionProxyUrl: proxyUrl,
          connectionNoProxy: noProxy,
          strictProxy: proxyPool.strictProxy === true,
          directActive: false,
          proxyIntended: true,
          proxySource,
          candidateProxies: candidateProxies.length > 0 ? candidateProxies : null,
        };
      }
    }

    /**
     * -----------------------------
     * Legacy Proxy Fallback
     * -----------------------------
     */
    if (
      legacy.connectionProxyEnabled &&
      legacy.connectionProxyUrl
    ) {
      return {
        source: "legacy",

        proxyPoolId: proxyPoolId || null,
        proxyPool: null,

        strictProxy: poolStrictProxy,
        directActive: false,
        proxyIntended: true,
        ...legacy,
      };
    }

    /**
     * -----------------------------
     * No Proxy Config
     * -----------------------------
     */
    return {
      source: "none",

      proxyPoolId: proxyPoolId || null,
      proxyPool: null,

      strictProxy: poolStrictProxy,
      // A pool was requested but could not be resolved (inactive or gone):
      // direct is not a substitute for it. Only a provider with no proxy
      // intent at all may leave over the local interface.
      directActive: !proxyIntended,
      proxyIntended,
      ...legacy,
    };
  } catch (error) {
    console.error(
      "[resolveConnectionProxyConfig] Failed to resolve proxy config:",
      error
    );

    return {
      source: "error",

      proxyPoolId: proxyPoolId || null,
      proxyPool: null,

      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",

      strictProxy: proxyPoolId ? true : false,
      directActive: true,
      proxyIntended: Boolean(proxyPoolId),
    };
  }
}

export async function resolveProviderLevelProxyPoolId(providerOverride, providerId) {
  if (!providerOverride) return null;
  const picked = providerOverride.proxyPoolId || null;
  if (picked) return picked;
  const strategy = providerOverride.rotateStrategy || "none";
  // A saved pool list with no rotation strategy is not inert: when the
  // list is non-empty, treat it as the provider pool list and use its
  // first usable entry (single-pool behaviour) instead of silently
  // falling back to direct. An empty/absent list still means "no
  // provider-level pool" — it must NOT borrow the first active pool.
  if (strategy === "none" && (!Array.isArray(providerOverride.proxyPoolIds) || providerOverride.proxyPoolIds.length === 0)) return null;
  const allPools = await getProxyPools({ isActive: true });
  const poolIds = resolveRotationPoolIds(allPools, providerOverride.proxyPoolIds, providerOverride.proxySource);
  return pickProxyPoolId(poolIds, strategy, providerId, allPools);
}

export async function resolveEffectiveProxyPoolId(providerOverride, providerId, connectionPoolId) {
  if (connectionPoolId === "__none__") return "__none__";
  const providerPoolId = await resolveProviderLevelProxyPoolId(providerOverride, providerId);
  return providerPoolId || connectionPoolId || null;
}

/**
/**
 * Resolve the full proxy config for a non-inference call site (connection
 * test, live-model listing, quota refresh, usage fetch, auto-ping) with the
 * SAME precedence inference uses in getProviderCredentials: provider-level
 * pool wins, per-connection pool is the fallback, an explicit "__none__"
 * stays DIRECT. `providerOverride` is the settings.providerStrategies
 * entry for this provider ({} when settings could not be loaded).
 */
export async function resolveEffectiveConnectionProxyConfig(providerId, providerSpecificData = {}, providerOverride = null) {
  const effectivePoolId = await resolveEffectiveProxyPoolId(
    providerOverride || {},
    providerId,
    providerSpecificData?.proxyPoolId
  );
  return resolveConnectionProxyConfig({
    ...(providerSpecificData || {}),
    proxyPoolId: effectivePoolId,
  });
}

/**
 * Auto proxy for connection TESTS (T Router): when a connection has
 * no proxy of its own, a test may borrow one from the active standard
 * pools (round-robin) so the test reflects proxied reality instead of
 * the server's direct IP. Best-effort only — callers fall back to a
 * direct test when the borrowed proxy fails its pre-check. Relay pools
 * (vercel/cloudflare/deno/netlify) are never borrowed. Returns a config
 * in the same shape as resolveConnectionProxyConfig, or null.
 */
export async function resolveAutoTestProxy() {
  try {
    const pools = await getProxyPools({ isActive: true });
    const RELAY_TYPES = ["vercel", "cloudflare", "deno", "netlify"];
    const standard = (pools || []).filter(
      (p) => p && normalizeString(p.proxyUrl) && !RELAY_TYPES.includes(p.type)
    );
    if (!standard.length) return null;
    const pickedId = pickProxyPoolId(standard.map((p) => p.id), "round-robin", "__autotest__");
    const pool = standard.find((p) => p.id === pickedId) || standard[0];
    return {
      source: "auto-pool",
      proxyPoolId: pool.id,
      proxyPool: pool,
      connectionProxyEnabled: true,
      connectionProxyUrl: normalizeString(pool.proxyUrl),
      connectionNoProxy: normalizeString(pool.noProxy),
      strictProxy: false,
      autoProxy: true,
    };
  } catch {
    return null;
  }
}
