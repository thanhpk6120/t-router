import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { resolveComboMemberAttemptCap, createAttemptLimiter, accountExhaustedResponse } from "../services/memberFailover.js";
import { getComboByName, getSettings, getCustomModels } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { getKeyAccessContext, enforceKeyAccess } from "../services/keyAccess.js";
import { handleSystemoneCore, validateSystemonePayload } from "open-sse/handlers/systemoneCore.js";
import { handleComboChat } from "open-sse/services/combo.js";
import { noteLeastBusyRelease } from "open-sse/services/leastBusy.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";
import { withKeyAdmission } from "../services/keyAdmission.js";
import { recordModalityUsage } from "../services/modalityUsage.js";
import { clientMetaFromRequest } from "@/lib/spamAbuse.js";
import { requestIdFromRequest, attachRequestId } from "../utils/requestId.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { recordModelCooldown, getBlockedModelConnections, isProviderTest, modelCooldownResponse } from "@/shared/services/modelCooldown.js";

/**
 * Handle System One (Jev) decision requests for the Next.js server.
 * Follows the same auth + account-fallback pattern as handleEmbeddings.
 *
 * @param {Request} request
 */
export async function handleSystemone(request) {
  const requestId = requestIdFromRequest(request);
  const response = await withKeyAdmission(request, () => handleSystemoneImpl(request, requestId));
  return attachRequestId(response, requestId);
}

async function handleSystemoneImpl(request, requestId = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("SYSTEMONE", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const url = new URL(request.url);
  const modelStr = body.model;

  log.request("POST", `${url.pathname} | ${modelStr}`);

  // Log API key (masked)
  const apiKey = extractApiKey(request);
  if (apiKey) {
    log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("SYSTEMONE", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }
  if (body.state === undefined || body.state === null) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: state");
  }

  const preferredConnectionId = request.headers.get("x-connection-id") || null;
  const ctx = { apiKey, settings, preferredConnectionId, endpoint: url.pathname, request, requestId, providerTest: await isProviderTest(request, apiKey) };

  // Per-key access control: requested target, before combo expansion/credential lookup.
  const keyAccessDenied = await enforceKeyAccess(await getKeyAccessContext(request), modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Combo expansion: a kind="systemone" combo name routes through its members
  // with the same fallback/round-robin strategies as other media kinds.
  if (!modelStr.includes("/")) {
    const combo = await getComboByName(modelStr).catch(() => null);
    if (combo && combo.kind === "systemone" && Array.isArray(combo.models) && combo.models.length > 0) {
      const comboStrategies = settings.comboStrategies || {};
      const comboStrategy = comboStrategies[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
      const comboStickyLimit = settings.comboStickyRoundRobinLimit;
      log.info("SYSTEMONE", `Combo "${modelStr}" with ${combo.models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: combo.models,
        handleSingleModel: (b, m) => handleSingleSystemone(b, m, ctx),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        signal: request.signal,
      });
    }
  }

  return handleSingleSystemone(body, modelStr, ctx);
}

async function handleSingleSystemone(body, modelStr, { apiKey, settings, preferredConnectionId, endpoint, request, requestId, providerTest } = {}) {
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    log.warn("SYSTEMONE", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Resolve optional custom-model upstreamModelId (e.g. Cloudflare decision models registered via /api/models/custom).
  let customUpstreamModelId = null;
  try {
    const entry = REGISTRY.find((r) => r.id === provider || r.alias === provider);
    const acceptedAliases = new Set([provider, entry?.id, entry?.alias, entry?.uiAlias, ...(entry?.aliases || [])].filter(Boolean));
    const customModels = await getCustomModels();
    const hit = customModels.find(
      (c) => c && c.type === "systemone" && acceptedAliases.has(c.providerAlias) && c.id === model
        && typeof c.upstreamModelId === "string" && c.upstreamModelId.trim()
    );
    if (hit) customUpstreamModelId = hit.upstreamModelId.trim();
  } catch {
    // DB unreadable: fall back to static registry metadata
  }

  const payloadError = validateSystemonePayload(body, provider, model);
  if (payloadError) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, payloadError);
  }

  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Credential + fallback loop (mirrors handleEmbeddings)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastUpstreamResponse = null;

  // Bound the account-retry loop: without a cap, a campaign-wide failure
  // grinds the whole pool (chat has had this cap; the modality handlers
  // did not). Null cap = disabled, same as chat.
  const attemptLimiter = createAttemptLimiter(resolveComboMemberAttemptCap(settings, provider, model));

  while (true) {
    const modelCooldownRows = providerTest ? [] : await getBlockedModelConnections(provider, model).catch(() => []);
    const modelCooldowns = modelCooldownRows.length ? new Map(modelCooldownRows.map((entry) => [entry.connectionId, entry])) : undefined;
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId, modelCooldowns });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited || credentials.modelCooldowns) {
      if (credentials?.allRateLimited) {
        return accountExhaustedResponse({
          credentials, excludeSize: excludeConnectionIds.size, lastError, lastStatus,
          scope: `${provider}/${model}`, provider,
          noCredentialsMessage: `No credentials for provider: ${provider}`,
          log, label: "SYSTEMONE", logNoCredentials: true,
        });
      }
      if (lastUpstreamResponse) return lastUpstreamResponse;
      if (credentials?.modelCooldowns && excludeConnectionIds.size === 0) return modelCooldownResponse(provider, model, credentials.modelCooldowns);
      return accountExhaustedResponse({
        credentials, excludeSize: excludeConnectionIds.size, lastError, lastStatus,
        scope: `${provider}/${model}`, provider,
        noCredentialsMessage: `No credentials for provider: ${provider}`,
        log, label: "SYSTEMONE", logNoCredentials: true,
      });
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    const result = await handleSystemoneCore({
      body,
      modelInfo: { provider, model, ...(customUpstreamModelId ? { upstreamModelId: customUpstreamModelId } : {}) },
      credentials: refreshedCredentials,
      log,
      // Client disconnect aborts the upstream fetch (same D5 signal
      // plumbing as the router timeout), instead of leaving it running.
      signal: request.signal,
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
      }
    });

    if (result.success) {
      if (result.usage) {
        saveRequestUsage({
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint,
          ...clientMetaFromRequest(request),
          tokens: {
            ...result.usage,
            total_tokens: result.usage.prompt_tokens + result.usage.completion_tokens,
          },
          status: "success",
          requestId: requestId || undefined,
          meta: { accrual: "reported" },
        }).catch(() => {});
      } else {
        // G9: no reported usage — record a request-only row so the run is
        // visible in usage history; it moves no quota (no figure to count).
        recordModalityUsage({
          provider, model, connectionId: credentials.connectionId, apiKey,
          endpoint, requestId,
          clientMeta: clientMetaFromRequest(request),
          meta: { accrual: "request-only", reason: "provider reports no token usage" },
        });
      }
      return result.response;
    }

    // Single-flight probe skipped: do not penalize or rotate accounts that never
    // sent a request upstream; return immediately so combo/model fallback proceeds.
    if (result.singleFlightSkipped === true) {
      if (credentials.connectionId && credentials.connectionId !== "noauth") {
        noteLeastBusyRelease(credentials.connectionId, true);
      }
      return result.response;
    }

    const effectiveStatus = result.upstreamStatus ?? result.status;
    const skipAuthQuarantine = result.proxyExhausted === true;
    const recorded = !providerTest && await recordModelCooldown({
      provider, model, connectionId: credentials.connectionId, kind: "systemone", result,
      upstreamModelId: customUpstreamModelId, payloadShape: !body.questions && body.fields ? "fields" : "questions",
    }).catch(() => false);
    if (!credentials.connectionId) return result.response;
    if (recorded) {
      lastUpstreamResponse = result.response;
      try {
        await markAccountUnavailable(credentials.connectionId, effectiveStatus, result.error, provider, model, null, {
          skipModelLock: true,
          skipAutoRecovery: true,
          forceBookkeeping: true,
          ...(skipAuthQuarantine ? { skipAuthQuarantine: true } : {}),
        });
      } catch (err) {
        log.warn("AUTH", `cooldown bookkeeping failed for ${credentials.connectionId}: ${err?.message || err}`);
      }
    }
    const shouldFallback = recorded || (await markAccountUnavailable(
      credentials.connectionId, effectiveStatus, result.error, provider, model, null,
      skipAuthQuarantine ? { skipAuthQuarantine: true } : undefined,
    )).shouldFallback;

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      attemptLimiter.recordFailure();
      if (attemptLimiter.exceeded) {
        log.warn("SYSTEMONE", `Attempt cap reached (${attemptLimiter.failures} failed accounts), returning last error`);
      } else {
        continue;
      }
    }

    return result.response;
  }
}
