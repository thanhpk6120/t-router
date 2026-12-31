import { getComboByName, getCustomModels } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { getProviderCredentials, markAccountUnavailable } from "../services/auth.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { recordModelCooldown, getBlockedModelConnections } from "@/shared/services/modelCooldown.js";
import {
  DEFAULT_SYSTEMONE_ROUTER_MODEL,
  DEFAULT_SYSTEMONE_TIMEOUT_MS,
  extractPromptState,
  buildChoiceCriteria,
  parseSystemOneRouteAnswer,
} from "open-sse/services/systemoneRouter.js";

/**
 * Dispatch an in-process System One decision evaluation for a combo request.
 * Resolves the configured router model's provider and credentials, sends the choice
 * query with a short timeout, and returns the parsed routing decision.
 *
 * Never throws: on missing credentials, timeout, or upstream failure, returns null
 * so combo dispatch fails open to standard model ordering.
 *
 * @param {object} opts
 * @param {object} opts.body - Client request body
 * @param {string[]} opts.models - Combo model candidate array
 * @param {string} [opts.routerModel] - System One router model (defaults to oc/jev-1.13-free)
 * @param {object} [opts.log] - Logger
 * @param {number} [opts.timeoutMs=DEFAULT_SYSTEMONE_TIMEOUT_MS] - Hard ceiling for router evaluation
 * @returns {Promise<{ choice: string, confidence: number|null, probabilities: Record<string, number>|null } | null>}
 */
export async function resolveSmartChoice({
  body,
  models,
  routerModel = DEFAULT_SYSTEMONE_ROUTER_MODEL,
  log,
  timeoutMs = DEFAULT_SYSTEMONE_TIMEOUT_MS,
}) {
  if (!Array.isArray(models) || models.length <= 1) return null;

  const targetModel = (typeof routerModel === "string" && routerModel.trim())
    ? routerModel.trim()
    : DEFAULT_SYSTEMONE_ROUTER_MODEL;

  const state = extractPromptState(body);
  if (!state) {
    log?.debug?.("COMBO", "smart-router: empty prompt state, skipping classification");
    return null;
  }

  const criteria = buildChoiceCriteria(models);
  if (Object.keys(criteria).length === 0) return null;

  // A router model may be a System One combo: try its members in order so a
  // failed/timed-out router falls back to the next System One model. Each
  // candidate gets its own timeout — a first-member timeout must not consume
  // the whole budget and skip the fallback members.
  const candidates = await resolveRouterCandidates(targetModel);
  for (const candidate of candidates) {
    const route = await evaluateRouterCandidate(candidate, { state, criteria, log, timeoutMs });
    if (route) return route;
  }
  return null;
}

async function resolveRouterCandidates(targetModel) {
  if (typeof targetModel !== "string" || !targetModel || targetModel.includes("/")) return [targetModel];
  const combo = await getComboByName(targetModel).catch(() => null);
  if (
    combo
    && (!combo.kind || combo.kind === "systemone")
    && Array.isArray(combo.models)
    && combo.models.length > 0
  ) {
    return combo.models;
  }
  return [targetModel];
}

async function resolveCustomSystemoneModel(provider, model) {
  try {
    const entry = REGISTRY.find((r) => r.id === provider || r.alias === provider);
    const acceptedAliases = new Set([provider, entry?.id, entry?.alias, entry?.uiAlias, ...(entry?.aliases || [])].filter(Boolean));
    const customModels = await getCustomModels();
    return customModels.find((c) => c && c.type === "systemone" && acceptedAliases.has(c.providerAlias) && c.id === model) || null;
  } catch {
    return null;
  }
}

async function evaluateRouterCandidate(candidate, { state, criteria, log, timeoutMs }) {
  try {
    const modelInfo = await getModelInfo(candidate);
    if (!modelInfo?.provider) {
      log?.warn?.("COMBO", `smart-router: unrecognized router model "${candidate}"`);
      return null;
    }

    const { provider, model } = modelInfo;
    const customModel = await resolveCustomSystemoneModel(provider, model);
    const customUpstreamModelId = typeof customModel?.upstreamModelId === "string" && customModel.upstreamModelId.trim()
      ? customModel.upstreamModelId.trim()
      : null;
    const customPayloadShape = customModel?.payloadShape || null;
    const modelCooldownRows = await getBlockedModelConnections(provider, model).catch(() => []);
    const modelCooldowns = modelCooldownRows.length ? new Map(modelCooldownRows.map((entry) => [entry.connectionId, entry])) : undefined;
    const credentials = await getProviderCredentials(provider, null, model, { modelCooldowns });
    if (!credentials || credentials.allRateLimited || credentials.modelCooldowns) {
      log?.warn?.("COMBO", `smart-router: no credentials available for router provider "${provider}"`);
      return null;
    }

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    const systemoneBody = {
      model,
      state,
      questions: {
        route: {
          type: "choice",
          instructions: "Which of these configured models is the most appropriate for this request?",
          criteria,
        },
      },
    };

    // D5: the timeout now ABORTS the upstream fetch instead of merely
    // racing past it. Before, Promise.race settled on the timeout while
    // the core fetch kept running (and paying upstream) to completion.
    const controller = new AbortController();
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error(`System One router timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const corePromise = handleSystemoneCore({
      body: systemoneBody,
      modelInfo: {
        provider,
        model,
        ...(customUpstreamModelId ? { upstreamModelId: customUpstreamModelId } : {}),
        ...(customPayloadShape ? { payloadShape: customPayloadShape } : {}),
      },
      credentials: refreshedCredentials,
      log,
      onRequestSuccess: () => {},
      signal: controller.signal,
    });
    // The abort makes corePromise reject after the race already settled
    // on the timeout — swallow that late rejection (it is the intended
    // cancellation, not a new failure) so it never surfaces as unhandled.
    corePromise.catch(() => {});

    let result;
    try {
      result = await Promise.race([corePromise, timeoutPromise]);
    } finally {
      clearTimeout(timeoutId);
    }

    if (!result?.success || !result.response) {
      const recorded = await recordModelCooldown({
        provider,
        model,
        connectionId: credentials.connectionId,
        kind: "systemone",
        result,
        upstreamModelId: customUpstreamModelId,
        payloadShape: customPayloadShape,
      }).catch(() => false);
      if (recorded && credentials.connectionId) {
        try {
          await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs, {
            skipModelLock: true,
            skipAutoRecovery: true,
            forceBookkeeping: true,
          });
        } catch (bookkeepingError) {
          log?.warn?.("COMBO", `smart-router cooldown bookkeeping failed: ${bookkeepingError?.message || bookkeepingError}`);
        }
      }
      await result?.response?.body?.cancel?.().catch(() => {});
      log?.warn?.("COMBO", `smart-router: evaluation failed for "${candidate}" (${result?.status || "error"})`);
      return null;
    }

    const json = await result.response.json();
    const route = parseSystemOneRouteAnswer(json);
    if (!route || !route.choice) {
      log?.warn?.("COMBO", `smart-router: response missing valid route choice from "${candidate}"`);
      return null;
    }

    return route;
  } catch (err) {
    log?.warn?.("COMBO", `smart-router: evaluation aborted for "${candidate}" (${err?.message || String(err)})`);
    return null;
  }
}
