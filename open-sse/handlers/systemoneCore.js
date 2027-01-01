import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { PROVIDER_MEDIA } from "../providers/index.js";
import { getModelMeta, getModelUpstreamId } from "../config/providerModels.js";
import { generateSessionId } from "../executors/opencode-zen.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { getProxyFailureInfo } from "../utils/proxyProvenance.js";
import { buildCredentialProxyOptions, maskProxyUrl } from "../utils/proxyOptions.js";

const OPENCODE_PROVIDERS = new Set(["opencode", "opencode-zen"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate System One request payload at the trust boundary.
 * Decision models (Clef, Jev, Drex) take `questions`; extraction models such as
 * Cloudflare `@cf/cloudflare/clairic` declare `payloadShape: "fields"` and take
 * `fields` instead. Unregistered custom models accept either map shape.
 */
export function validateSystemonePayload(body, provider, model, customPayloadShape = null) {
  if (!body || body.state === undefined || body.state === null) {
    return "Missing required field: state";
  }
  const meta = provider && model ? getModelMeta(provider, model) : null;
  const shape = customPayloadShape || meta?.payloadShape || (meta ? "questions" : null);
  if (shape === "fields") {
    if (!isPlainObject(body.fields)) {
      return "Missing required field: fields";
    }
    return null;
  }
  if (shape === "questions") {
    if (!isPlainObject(body.questions)) {
      return "Missing required field: questions";
    }
    return null;
  }
  if (!isPlainObject(body.questions) && !isPlainObject(body.fields)) {
    return "Missing required field: questions";
  }
  return null;
}

/**
 * Resolve the System One URL. A saved host override is joined with the registry
 * `path` (e.g. "/v1/systemone") without doubling a "/v1" or "/v1/systemone" the
 * user already included. Without `path`, the override is used as a full URL.
 */
export function buildSystemoneUrl(override, cfg) {
  const base = override?.trim();
  if (!base) return cfg?.baseUrl;
  if (!cfg?.path) return base;
  const host = base.replace(/\/+$/, "");
  const path = cfg.path.replace(/\/+$/, "");
  if (host.endsWith(path)) return host;
  const prefix = path.slice(0, path.lastIndexOf("/"));
  if (prefix && host.endsWith(prefix)) return host + path.slice(prefix.length);
  return host + path;
}

/**
 * Core System One (Jev) handler — native decision payload pass-through.
 * URL/headers come from the registry's systemoneConfig; body and JSON response
 * are forwarded untouched (decision models have no chat translation layer), except that
 * Cloudflare's { result } envelope is unwrapped.
 *
 * @returns {Promise<{ success: boolean, response: Response, usage?: object, status?: number, error?: string }>}
 */
export async function handleSystemoneCore({
  body,
  modelInfo,
  credentials,
  log,
  onRequestSuccess,
  // External abort signal (D5): the System One router timeout and the
  // dashboard handler's client-disconnect signal both flow through here.
  // Without it, a timed-out router evaluation kept its upstream fetch
  // running to completion (Promise.race only settled the race, it never
  // cancelled the work). Combined with the existing connect timeout so
  // neither deadline is lost.
  signal = null,
  healthCheck = false,
}) {
  const { provider, model, upstreamModelId: customUpstreamModelId, payloadShape: customPayloadShape } = modelInfo;
  const cfg = PROVIDER_MEDIA[provider]?.systemoneConfig;
  let targetUrl = buildSystemoneUrl(credentials?.providerSpecificData?.baseUrl, cfg);
  if (!targetUrl) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support System One.`
    );
  }
  // Cloudflare-style endpoints embed the account and model in the path.
  if (targetUrl.includes("{accountId}")) {
    const accountId = credentials?.providerSpecificData?.accountId;
    if (!accountId) {
      return createErrorResult(
        HTTP_STATUS.BAD_REQUEST,
        `Provider '${provider}' requires accountId in providerSpecificData.`
      );
    }
    targetUrl = targetUrl.replace("{accountId}", accountId);
  }
  if (targetUrl.includes("{model}")) {
    targetUrl = targetUrl.replace(/\{model\}/g, model);
  }

  // Validate input at the trust boundary; field/question schema details are upstream's job.
  const payloadError = validateSystemonePayload(body, provider, model, customPayloadShape);
  if (payloadError) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, payloadError);
  }

  // noAuth free lanes carry accessToken "public" from the credential stub.
  const token = credentials?.apiKey || credentials?.accessToken;
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(cfg.headers || {}),
    // Zen lanes expect the official client session header; other providers don't need it.
    ...(OPENCODE_PROVIDERS.has(provider) ? { "x-opencode-session": generateSessionId() } : {}),
  };
  // Cloudflare validates the body model as a short selector (e.g. "clef", "clef-omni", "clairic"), not the full id.
  const customSelector = typeof customUpstreamModelId === "string" && customUpstreamModelId.trim()
    ? customUpstreamModelId.trim()
    : null;
  const requestBody = { ...body, model: customSelector || getModelUpstreamId(provider, model) || model };

  log?.debug?.("SYSTEMONE", `${provider.toUpperCase()} | ${model}`);

  const proxyOptions = {
    ...buildCredentialProxyOptions(credentials, provider),
    // Isolate System One cooldown from chat so healthy System One models
    // (e.g. jev-1.13-free) do not clear or inherit chat 429 cooldowns on the same host.
    cooldownScope: "systemone",
  };
  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    log?.info?.("PROXY", `${provider}/${model} · ${credentials?.connectionName || "unknown"} · proxy ${maskProxyUrl(proxyOptions.connectionProxyUrl).replace(/^https?:\/\//, "")}`);
  }

  let providerResponse;
  try {
    const timeoutSignal = typeof AbortSignal?.timeout === "function"
      ? AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS)
      : null;
    const fetchSignal = signal
      ? (timeoutSignal && typeof AbortSignal?.any === "function"
        ? AbortSignal.any([signal, timeoutSignal])
        : signal)
      : timeoutSignal;
    providerResponse = await proxyAwareFetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      ...(fetchSignal ? { signal: fetchSignal } : {}),
    }, proxyOptions);
  } catch (error) {
    if (healthCheck) return { success: false };
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("SYSTEMONE", `Fetch error: ${errMsg}`);
    const errResult = createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
    const proxyFailure = getProxyFailureInfo(error);
    if (proxyFailure?.singleFlightSkipped) {
      errResult.singleFlightSkipped = true;
    } else if (Number.isInteger(proxyFailure?.uniformStatus)) {
      // Do not propagate uniformStatus from singleFlightSkipped: it belongs to
      // another in-flight request (possibly a different model on the same host).
      errResult.upstreamStatus = proxyFailure.uniformStatus;
      errResult.proxyExhausted = true;
      if (proxyFailure.retryAfter) errResult.upstreamRetryAfter = proxyFailure.retryAfter;
    }
    return errResult;
  }

  if (healthCheck) return { success: providerResponse.ok, response: providerResponse };

  if (!providerResponse.ok) {
    const { statusCode, message } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("SYSTEMONE", `Provider error: ${errMsg}`);
    const retryAfter = providerResponse.headers.get("retry-after");
    return {
      ...createErrorResult(statusCode, errMsg, undefined, retryAfter ? { "retry-after": retryAfter } : null),
      upstreamStatus: providerResponse.status,
      upstreamRetryAfter: retryAfter,
    };
  }

  let responseBody;
  try {
    responseBody = await providerResponse.json();
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
  }

  // Cloudflare's REST API wraps the answer as { result: {...}, success, errors, messages }.
  // Callers speak System One, so hand them the inner result like any other provider's.
  if (responseBody?.result?.answers && !responseBody.answers) {
    responseBody = responseBody.result;
  }

  if (onRequestSuccess) await onRequestSuccess();

  const usage = responseBody?.usage;
  return {
    success: true,
    usage: usage
      ? { prompt_tokens: usage.input_tokens || 0, completion_tokens: usage.output_tokens || 0 }
      : null,
    response: new Response(JSON.stringify(responseBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
