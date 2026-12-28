// Shared combo dispatch (9Router Pro, P4-33 consolidation).
// The top-level combo branch, the nested combo branch (a combo member that
// is itself a combo, reached via handleSingleModelChat), and the solo
// capacity-adapter branch in src/sse/handlers/chat.js used to duplicate
// the same four steps: variant name/backing resolution, strategy
// resolution, capacity ordering, and fusion-vs-fallback dispatch with
// capacity-adapter stripping. They diverged once already (the nested
// fusion branch never recorded breaker success); this module is the one
// place that logic lives now. Behaviour is preserved exactly, including
// the nested branch's lack of breaker-success recording — that is an
// explicit option (`recordBreakerSuccess`), not an accidental difference,
// so a future change to it is a deliberate one-line decision.
import { resolveComboStrategy } from "./pairStrategy.js";
import { resolveComboMemberAttemptCap } from "./memberFailover.js";
import { orderModelsByCapacity } from "./capacityOrder.js";
import { resolveSmartChoice } from "./systemoneRouter.js";
import { filterAdapterModels } from "./keyAccess.js";
import { recordProviderSuccess } from "./providerBreaker.js";
import { parseModel, filterActiveComboModels } from "./model.js";
import { getSettings } from "@/lib/localDb";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { handleComboChat, handleFusionChat } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, createCapabilityRanker, CAPABILITY_TIER } from "open-sse/services/capacityAdapter.js";

// Per-combo member pins (P3-28): settings.comboMemberPins[combo][member]
// names the connection that member should use. Stored value may be a bare
// connection id (legacy) or { id, label }; anything else means no pin.
// A missing/unavailable pinned connection falls back to normal selection
// inside getProviderCredentials (preferredConnectionId semantics).
export const memberPinFor = (settingsObj, comboName) => (member) => {
  const pin = settingsObj?.comboMemberPins?.[comboName]?.[member];
  if (typeof pin === "string") return pin;
  return pin?.id || null;
};

// Variant helpers shared by every combo branch: a member that names a
// variant carries its own bare name so its prompt fires; other members
// keep the requested combo name. `variantBacking` judges a variant member
// by its backing model for capacity ordering and breaker attribution.
export function createVariantHelpers(variants, fallbackName) {
  const isVariant = (m) =>
    typeof m === "string" && !m.includes("/") && variants?.[m];
  return {
    memberInjectName: (m) => (isVariant(m) ? m : fallbackName),
    variantBacking: (m) => (isVariant(m) ? variants[m].model || null : null),
  };
}

// Strip tool fields from a panel request: fusion panels judge bare
// answers, so tools/tool_choice must not reach a panel member.
export function stripPanelTools(clientRawRequest) {
  if (!clientRawRequest) return clientRawRequest;
  const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
  return { ...clientRawRequest, body: cleanBody };
}

// Breaker success signal (P3-27): a 2xx through a member closes a
// half-open breaker for that member's provider. `backingOf` maps a member
// string to the model string to parse (variants carry bare names — their
// backing model is what actually served). Never throws, never blocks.
export const memberCallArgs = (third, fourth) => {
  if (typeof third === "function") return { defer: third, signal: fourth || null };
  return { defer: null, signal: third || fourth || null };
};

export const withBreakerSuccess = (fn, backingOf) => async (b, m, ...rest) => {
  const r = await fn(b, m, ...rest);
  try {
    if (r?.ok) {
      const target = (backingOf ? backingOf(m) : null) || m;
      const p = parseModel(target);
      if (p?.provider) recordProviderSuccess(p.provider, p.model);
    }
  } catch { /* breaker bookkeeping must not fail the request */ }
  return r;
};

// P3-28 capacity strategy: reorder by live fleet capacity, then fall
// back in that order — rotation must not reshuffle it, so the combo
// runs as "fallback" over the capacity-ordered list.
export async function applyCapacityStrategy({ comboStrategy, models, getCapacityConnections, variantBacking, log, comboName }) {
  if (comboStrategy !== "capacity") return { effectiveStrategy: comboStrategy, orderedModels: models };
  const orderedModels = orderModelsByCapacity(models, await getCapacityConnections(), { resolveBacking: variantBacking });
  log?.info?.("CHAT", `Combo "${comboName}" capacity order → [${orderedModels.join(", ")}]`);
  return { effectiveStrategy: "fallback", orderedModels };
}

// Full combo dispatch for one combo name. `handleSingleModel` is the raw
// single-model runner with signature
//   (body, member, clientRawRequest, request, apiKey, null, injectName, cap, signal, pin, comboPrompt)
// (i.e. handleSingleModelChat). `recordBreakerSuccess` preserves the one
// deliberate top-level/nested difference: the top-level branch records
// breaker success, the nested branch does not.
// `comboPrompt` (issue #2) is this combo's own prompt, resolved once by
// the caller: { name, entry } where entry is the cleaned prompt entry,
// or null. It is passed through to every member attempt (panel + fallback)
// so the combo prompt fires for all members; a nested combo replaces it
// with its own prompt at its own dispatch call.
export async function dispatchCombo({
  body,
  comboName,
  comboModels,
  settings,
  apiKey,
  keyAccess,
  requiredCapabilities,
  variants,
  clientRawRequest,
  request,
  log,
  sessionId,
  handleSingleModel,
  getCapacityConnections,
  recordBreakerSuccess = true,
  // Nested branch only: a member that names no variant keeps the OUTER
  // requested name (injectModelName) rather than this combo's name, so
  // the outer variant's prompt still fires. Top-level passes nothing
  // and the fallback is the combo name itself.
  variantFallbackName = null,
  // Combo-level prompt injection (issue #2): { name, entry } or null.
  comboPrompt = null,
  // PATCH-ABCE (C): variant→combo resolution depth, threaded to member
  // calls so a variant/combo loop is caught (see chat.js).
  variantDepth = 0,
  // Nested-combo context: ancestor path (cycle guard), combo membership map
  // for capability ranking, and the parent's deferred-last-resort queue.
  comboContext = null,
}) {
  const { memberInjectName, variantBacking } = createVariantHelpers(variants, variantFallbackName || comboName);
  const pinFor = memberPinFor(settings, comboName);
  const cap = () => resolveComboMemberAttemptCap(settings);
  const comboStrategies = settings.comboStrategies || {};

  const parentPath = new Set(comboContext?.path || []);
  const path = new Set(parentPath).add(comboName);
  comboModels = (Array.isArray(comboModels) ? comboModels : [])
    .filter((m) => typeof m === "string" && m && !path.has(m));
  if (comboModels.length === 0) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");
  }

  let comboLookup = comboContext?.comboLookup || null;
  if (!comboLookup && requiredCapabilities?.size && comboModels.some((m) => !m.includes("/"))) {
    try {
      const { getCombos } = await import("@/lib/db/index.js");
      comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
    } catch {
      comboLookup = null;
    }
  }
  const capabilityRank = requiredCapabilities?.size
    ? createCapabilityRanker(requiredCapabilities, comboLookup, path, variantBacking)
    : null;
  const parentDefer = comboContext?.deferUnsupported || null;
  const childContext = (deferUnsupported = null) => ({ path, comboLookup, deferUnsupported });
  const recurse = (b, models, ctx) => dispatchCombo({
    body: b,
    comboName,
    comboModels: models,
    settings,
    apiKey,
    keyAccess,
    requiredCapabilities,
    variants,
    clientRawRequest,
    request,
    log,
    sessionId,
    handleSingleModel,
    getCapacityConnections,
    recordBreakerSuccess,
    variantFallbackName,
    comboPrompt,
    variantDepth,
    comboContext: ctx,
  });

  const activeComboModels = await filterActiveComboModels(comboModels);
  if (activeComboModels.length === 0) {
    log?.warn?.("CHAT", `All models in combo "${comboName}" are disabled`);
    return errorResponse(HTTP_STATUS.NOT_FOUND, `All models in combo "${comboName}" are disabled`);
  }

  const comboStrategy = await resolveComboStrategy(comboName, activeComboModels, settings, apiKey);
  const augmentedModels = await filterAdapterModels(
    keyAccess,
    augmentModelsWithCapacityAdapter(activeComboModels, requiredCapabilities, settings, capabilityRank || variantBacking),
    activeComboModels,
  );
  const activeAugmented = await filterActiveComboModels(augmentedModels);
  if (activeAugmented.length === 0) {
    log?.warn?.("CHAT", `All models in combo "${comboName}" are disabled`);
    return errorResponse(HTTP_STATUS.NOT_FOUND, `All models in combo "${comboName}" are disabled`);
  }
  const adapterAdded = activeAugmented.filter((m) => !activeComboModels.includes(m));
  const { effectiveStrategy, orderedModels } = await applyCapacityStrategy({
    comboStrategy, models: activeAugmented, getCapacityConnections, variantBacking, log, comboName,
  });

  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of activeComboModels) {
      if (parentDefer && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }
    const deferred = new Map(panel.map((m) => [m, null]));
    log?.info?.("CHAT", `Combo "${comboName}" with ${panel.length} models (strategy: fusion)`);
    const panelFn = (b, m, isPanel, signal) => {
      const next = parentDefer && deferred.has(m)
        ? { ...childContext(), deferUnsupported: (attempts) => deferred.set(m, attempts) }
        : childContext();
      return handleSingleModel(
        b, m,
        isPanel ? stripPanelTools(clientRawRequest) : clientRawRequest,
        request, apiKey, null, memberInjectName(m), cap(), signal, pinFor(m), comboPrompt, variantDepth, next,
      );
    };
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: recordBreakerSuccess
          ? withBreakerSuccess(panelFn, (m) => variantBacking(m) || m)
          : panelFn,
        log,
        comboName,
        judgeModel: comboStrategies[comboName]?.judgeModel,
        tuning: comboStrategies[comboName]?.fusionTuning,
      });
    } finally {
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: comboName,
          lastResort: true,
          run: (b) => recurse(b, remaining, { path: parentPath, comboLookup, deferUnsupported: null }),
        });
      }
      if (later.length) parentDefer?.(later);
    }
  }

  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  const comboCfg = comboStrategies[comboName] || {};
  log?.info?.("CHAT", `Combo "${comboName}" with ${orderedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  const inner = (b, m, third, fourth) => {
    const { defer, signal } = memberCallArgs(third, fourth);
    return handleSingleModel(
      b, m, clientRawRequest, request, apiKey, null, memberInjectName(m), cap(), signal, pinFor(m), comboPrompt, variantDepth,
      childContext(defer),
    );
  };
  return handleComboChat({
    body,
    models: orderedModels,
    comboLookup,
    capabilityRank,
    deferUnsupported: parentDefer,
    handleSingleModel: withCapacityAdapterStripping(
      recordBreakerSuccess ? withBreakerSuccess(inner, (m) => variantBacking(m) || m) : inner,
      adapterAdded,
      variantBacking,
    ),
    log,
    comboName,
    comboStrategy: effectiveStrategy,
    comboStickyLimit,
    signal: request?.signal,
    sessionId,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({
        body: b,
        models: m,
        routerModel: comboCfg.routerModel || settings.systemoneRouterModel,
        log,
      })
      : null,
  });
}
