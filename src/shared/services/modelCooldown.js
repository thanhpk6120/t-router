import "open-sse/index.js";

import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getProviderConnectionById } from "@/lib/db/repos/connectionsRepo.js";
import { isInternalApiToken } from "@/lib/auth/internalToken.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { checkAndRefreshToken, updateProviderCredentials } from "@/sse/services/tokenRefresh.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { unwrapClineEnvelope } from "open-sse/shared/clineEnvelope.js";
import {
  MODEL_COOLDOWN_INTERVAL_MS,
  finishModelCooldownProbe,
  getCurrentModelCooldown,
  getNextModelCooldownProbe,
  listDueModelCooldowns,
  listModelCooldowns,
  upsertModelCooldown,
} from "@/lib/db/repos/modelCooldownRepo.js";

const state = globalThis.__routerModelCooldown ??= { running: false, timer: null, wakeAt: Infinity, rescan: false };

function retryAt(value, now = Date.now()) {
  const at = /^\d+$/.test(value || "") ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) && at <= 8.64e15 ? at : now;
}

function nextProbeAt(retryAfter, resetsAtMs) {
  const now = Date.now();
  return Math.max(now + MODEL_COOLDOWN_INTERVAL_MS, retryAt(retryAfter, now), resetsAtMs || 0);
}

export async function isProviderTest(request, apiKey) {
  return request?.headers.get("x-9r-provider-test") === "1" && await isInternalApiToken(apiKey);
}

export async function getBlockedModelConnections(provider, model) {
  const rows = await listModelCooldowns(resolveProviderId(provider), model);
  if (rows.length && !state.timer && !state.running) {
    startModelCooldownAutoPing().catch(() => {});
  }
  return rows;
}

export function modelCooldownResponse(provider, model, rows) {
  const next = Math.max(Date.now() + 1000, rows[0].nextProbeAt);
  const names = rows.map(row => row.connectionId.startsWith("public:") ? "Public" : row.connectionId.slice(0, 8));
  const accounts = `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` (+${names.length - 3})` : ""}`;
  return Response.json({ error: {
    code: "model_cooldown",
    type: "rate_limit_error",
    message: `[${provider}/${model}] temporarily skipped for connection(s) ${accounts}; next health check at ${new Date(next).toISOString()}.`,
  } }, { status: 429, headers: {
    "Retry-After": String(Math.ceil((next - Date.now()) / 1000)),
    "Access-Control-Allow-Origin": "*",
  } });
}

export async function recordModelCooldown({ provider, model, connectionId, kind, result = null, status: directStatus = null, response = null, upstreamModelId = null, payloadShape = null }) {
  const status = result?.upstreamStatus ?? directStatus;
  if (!Number.isInteger(status)) return false;
  const settings = await getSettings().catch(() => null);
  if (!settings?.modelCooldownStatuses?.includes(Number(status))) return false;
  provider = resolveProviderId(provider);
  const at = nextProbeAt(result?.upstreamRetryAfter || response?.headers?.get?.("retry-after"), result?.resetsAtMs);
  const normalizedConnectionId = !connectionId || connectionId === "noauth" || connectionId === "public"
    ? `public:${provider}`
    : connectionId;
  const recorded = await upsertModelCooldown({
    provider, model, connectionId: normalizedConnectionId, kind, status,
    nextProbeAt: at, upstreamModelId, payloadShape, sourceFormat: result?.sourceFormat || null,
  });
  if (recorded) schedule(at);
  return recorded;
}

function validChatJSON(body) {
  const responsesDone = body?.object === "response"
    && (body.status === "completed" || (body.status === "incomplete" && body.incomplete_details?.reason === "max_output_tokens"));
  return !body?.error && (
    body?.choices?.some?.(choice => choice?.message && typeof choice.message === "object") ||
    (body?.type === "message" && Array.isArray(body.content) && body.content.length > 0) ||
    (responsesDone && Array.isArray(body.output) && body.output.length > 0) ||
    (body?.done === true && body?.message && typeof body.message === "object") ||
    (body?.response?.candidates || body?.candidates)?.some?.(candidate => candidate?.content?.parts?.length > 0)
  );
}

function validChatSSE(raw) {
  let terminal = false;
  let hasPayload = false;
  for (const line of raw.split("\n")) {
    if (line.trim() === "event: error") return false;
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { terminal = true; continue; }
    let frame;
    try { frame = JSON.parse(data); } catch { continue; }
    if (frame?.error || ["error", "response.failed"].includes(frame?.type)) return false;
    const incompleteWithOutput = frame?.type === "response.incomplete"
      && frame?.response?.incomplete_details?.reason === "max_output_tokens"
      && Array.isArray(frame.response.output) && frame.response.output.length > 0;
    if (frame?.type === "response.incomplete" && !incompleteWithOutput) return false;
    const choice = frame?.choices?.[0];
    const candidate = (frame?.response?.candidates || frame?.candidates)?.[0];
    if (choice?.finish_reason || candidate?.finishReason || frame?.type === "message_stop" || frame?.type === "response.completed" || incompleteWithOutput) terminal = true;
    if (choice?.delta?.content || choice?.delta?.reasoning_content || choice?.delta?.reasoning || candidate?.content?.parts?.length ||
        frame?.delta?.text || frame?.delta?.thinking || (frame?.type === "response.output_text.delta" && frame.delta) ||
        (frame?.type === "response.completed" && validChatJSON(frame.response)) || incompleteWithOutput) hasPayload = true;
  }
  return terminal && hasPayload;
}

function abortable(signal, timeoutMs) {
  if (typeof AbortSignal.timeout !== "function") return signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

async function probe(row, requestSignal) {
  const settings = await getSettings();
  if (!settings.modelCooldownStatuses.includes(row.status)) return null;
  const publicConnection = row.connectionId === `public:${row.provider}`;
  const connection = publicConnection ? null : await getProviderConnectionById(row.connectionId);
  if (!publicConnection && (!connection || connection.provider !== row.provider)) return null;
  const override = settings.providerStrategies?.[row.provider];
  if (connection?.isActive === false || override?.isActive === false || override?.disabled === true) return nextProbeAt();
  const credentials = await getProviderCredentials(row.provider, null, row.model, {
    ...(connection ? { connections: [connection], preferredConnectionId: row.connectionId } : {}),
    healthCheck: true,
  });
  if (!credentials || credentials.allRateLimited || (credentials.connectionId || `public:${row.provider}`) !== row.connectionId) return nextProbeAt();
  const refreshed = await checkAndRefreshToken(row.provider, credentials);
  if (!await getCurrentModelCooldown(row)) return null;
  const signal = abortable(requestSignal, 30_000);
  const modelInfo = { provider: row.provider, model: row.model };
  const result = row.kind === "systemone"
    ? await handleSystemoneCore({
      body: {
        state: "The invoice was paid.",
        ...(row.payloadShape === "fields"
          ? { fields: { probe: { type: "text", instructions: "Extract the invoice status." } } }
          : { questions: { probe: { type: "noul", instructions: "Was the invoice paid?" } } }),
      },
      modelInfo: { ...modelInfo, upstreamModelId: row.upstreamModelId, payloadShape: row.payloadShape },
      credentials: refreshed, signal, healthCheck: true,
    })
    : await handleChatCore({
      body: { model: `${row.provider}/${row.model}`, messages: [{ role: "user", content: "Reply OK." }], stream: false, max_tokens: 1024 },
      modelInfo, credentials: refreshed, connectionId: credentials.connectionId, healthCheck: true, externalSignal: signal,
      transportFormatOverride: row.sourceFormat, reaEnabled: false, providerOverrides: settings.providerOverrides?.[row.provider],
      onCredentialsRefreshed: credentials.connectionId ? (newCreds) => updateProviderCredentials(credentials.connectionId, {
        ...newCreds, existingProviderSpecificData: credentials.providerSpecificData,
      }) : undefined,
    });
  const response = result?.response;
  if (!result?.success || !response?.ok) {
    await response?.body?.cancel().catch(() => {});
    return nextProbeAt(response?.headers.get("retry-after"));
  }
  const rawText = await response.text();
  const isSSE = (response.headers.get("content-type") || "").includes("text/event-stream")
    || /^\s*(?:data|event):/m.test(rawText);
  if (row.kind === "chat" && isSSE) return validChatSSE(rawText) ? null : nextProbeAt();
  let body;
  try { body = JSON.parse(rawText); } catch { return nextProbeAt(); }
  if (row.kind === "systemone") {
    const answers = body?.answers || body?.result?.answers;
    const values = body?.values || body?.fields || body?.result?.values || body?.result?.fields;
    const valid = !body?.error && body?.success !== false && (answers?.probe != null || values?.probe != null);
    return valid ? null : nextProbeAt();
  }
  return validChatJSON(unwrapClineEnvelope(body, row.provider)) ? null : nextProbeAt();
}

export async function runModelCooldownAutoPingTick(now = Date.now(), signal = null) {
  if (state.running) return;
  state.running = true;
  try {
    for (const row of await listDueModelCooldowns(now)) {
      if (signal?.aborted) break;
      if (!await getCurrentModelCooldown(row)) continue;
      let retry;
      try { retry = await probe(row, signal); } catch {
        if (!signal?.aborted) await finishModelCooldownProbe(row, nextProbeAt());
        continue;
      }
      await finishModelCooldownProbe(row, retry);
    }
  } finally {
    state.running = false;
  }
}

function schedule(at) {
  if (state.running) {
    state.rescan = true;
    return;
  }
  if (state.wakeAt <= at) return;
  clearTimeout(state.timer);
  state.wakeAt = at;
  const delay = Math.min(2_147_483_647, Math.max(0, at - Date.now()));
  state.timer = setTimeout(() => {
    state.timer = null;
    state.wakeAt = Infinity;
    void startModelCooldownAutoPing();
  }, delay);
  state.timer.unref?.();
}

export async function startModelCooldownAutoPing() {
  if (state.running) {
    state.rescan = true;
    return;
  }
  clearTimeout(state.timer);
  state.timer = null;
  state.wakeAt = Infinity;
  state.rescan = false;
  try {
    await runModelCooldownAutoPingTick();
    const next = await getNextModelCooldownProbe();
    if (state.rescan) {
      state.rescan = false;
      if (next !== null) schedule(next);
    } else if (next !== null) {
      schedule(next);
    }
  } catch {
    schedule(Date.now() + MODEL_COOLDOWN_INTERVAL_MS);
  }
}
