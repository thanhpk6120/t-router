import { getInternalApiToken } from "@/lib/auth/internalToken.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getModelMeta } from "open-sse/config/providerModels.js";
import { unwrapClineEnvelope } from "open-sse/shared/clineEnvelope.js";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { getConsistentMachineId } from "@/shared/utils/machineId";

const CLI_TOKEN_SALT = "9r-cli-auth";

function createSilentWavFile() {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const durationMs = 250;
  const sampleCount = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = sampleCount * channels * (bitsPerSample / 8);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bitsPerSample / 8), true);
  view.setUint16(32, channels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  return new Blob([buffer], { type: "audio/wav" });
}

export async function getInternalHeaders(options = {}) {
  // Router keys are hashed at rest, so a stored user key is no longer a
  // usable plaintext credential. Use the server-side internal service
  // token (accepted by validateApiKey, never exposed via API).
  let apiKey = null;
  try {
    apiKey = await getInternalApiToken();
  } catch {}

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  headers["x-9r-cli-token"] = await getConsistentMachineId(CLI_TOKEN_SALT);
  if (options.providerTest === true) headers["x-9r-provider-test"] = "1";
  // Tells the router this call measures ONE model: skip the capacity-adapter
  // fallback (it would answer with a pool model) and skip the modality strip
  // (it would remove the image and report the capability table instead of the
  // model). Without this the probe's verdict can describe a different model.
  headers["x-9r-capability-probe"] = "1";
  return headers;
}

// A 16x16 solid-red PNG. Big enough that providers do not reject it as
// malformed (1x1 is refused by several), small enough to stay in a prompt.
const PROBE_IMAGE_DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4I2JDEmIY1TCqYfhqAAAeBCwQ8YdREQAAAABJRU5ErkJggg==";

// Probe payloads. Every probe is sent straight to one model id (never through a
// combo) so the answer describes THAT model: the combo layer would route an
// image to a different vision model and the result would be a lie.
function buildProbeBody(model, probe) {
  if (probe === "image") {
    return {
      model,
      max_tokens: 256,
      stream: false,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What colour fills this image? Answer with one word." },
          { type: "image_url", image_url: { url: PROBE_IMAGE_DATA_URI } },
        ],
      }],
    };
  }
  if (probe === "thinking") {
    return {
      model,
      // Reasoning models spend budget before answering; a small cap starves it.
      max_tokens: 4096,
      stream: false,
      reasoning_effort: "high",
      messages: [{ role: "user", content: "9.11 and 9.9 - which is larger? Think it through, then answer." }],
    };
  }
  return {
    model,
    // 1024 tokens: reasoning models (ClinePass/kimi-k3, deepseek-v4-pro, etc.) spend
    // their budget on chain-of-thought before emitting an answer. A tiny probe like
    // max_tokens:16 starves the answer and yields a false "no choices" failure.
    // See issue #3010.
    max_tokens: 1024,
    stream: false,
    messages: [{ role: "user", content: "hi" }],
  };
}

// Thinking probe: stream, because a stream is the only place the router keeps
// the reasoning. The non-streaming handler deletes `message.reasoning_content`
// whenever the answer also carries content (clients must not see the chain of
// thought), so a genuinely reasoning model read as "no thinking" unless its
// provider happened to report reasoning_tokens — a false negative the operator
// saw as "this model has no thinking". Reading deltas is also exactly what a
// real client receives.
async function runThinkingProbeStream({ baseUrl, headers, model, budgetMs }) {
  const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...buildProbeBody(model, "thinking"),
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal: AbortSignal.timeout(budgetMs),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    const detail = parsed?.error?.message || parsed?.error || raw;
    return { ok: false, status: res.status, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 400)}` : ""}` };
  }

  const noThinking = "No reasoning output: this model does not expose thinking (or it is disabled for the provider)";

  // A provider (or the router's JSON path) may ignore stream=true.
  if (!(res.headers.get("content-type") || "").includes("text/event-stream")) {
    const raw = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    const message = parsed?.choices?.[0]?.message || {};
    const reasoning = message.reasoning_content || message.reasoning || message.thinking || message.thinking_content;
    const tokens = Number(parsed?.usage?.completion_tokens_details?.reasoning_tokens || parsed?.usage?.reasoning_tokens || 0);
    if (reasoning || tokens > 0) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: noThinking };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reasoning = "";
  let reasoningTokens = 0;
  let streamError = null;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of event.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let parsed;
          try { parsed = JSON.parse(payload); } catch { continue; }
          if (parsed?.error) { streamError = parsed.error?.message || parsed.error; continue; }
          const delta = parsed?.choices?.[0]?.delta || {};
          const piece = delta.reasoning_content || delta.reasoning || delta.thinking_content;
          if (piece) reasoning += piece;
          const tokens = Number(parsed?.usage?.completion_tokens_details?.reasoning_tokens || parsed?.usage?.reasoning_tokens || 0);
          if (tokens > 0) reasoningTokens = tokens;
        }
      }
      // Enough evidence either way — stop paying for the rest of the stream.
      if (reasoning.trim() || reasoningTokens > 0) break;
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }

  if (reasoning.trim() || reasoningTokens > 0) return { ok: true, status: res.status };
  if (streamError) return { ok: false, status: res.status, error: String(streamError).slice(0, 240) };
  return { ok: false, status: res.status, error: noThinking };
}

export async function pingModelByKind(model, kind, baseUrl = `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`, probe = "text", options = {}) {
  const headers = await getInternalHeaders(options);
  const start = Date.now();

  if (kind === "embedding") {
    const res = await fetch(`${baseUrl}/api/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: "test" }),
      signal: AbortSignal.timeout(15000),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }
    const hasEmbedding = Array.isArray(parsed?.data) && parsed.data.length > 0 && Array.isArray(parsed.data[0]?.embedding);
    if (!hasEmbedding) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no embedding data" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "image") {
    const res = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, prompt: "test" }),
      signal: AbortSignal.timeout(15000),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const hasImages = Array.isArray(parsed?.data) && parsed.data.length > 0;
    if (!hasImages) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no image data for this model" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "stt") {
    const form = new FormData();
    const sampleAudio = createSilentWavFile();
    form.append("file", sampleAudio, "test.wav");
    form.append("model", model);

    const res = await fetch(`${baseUrl}/api/v1/audio/transcriptions`, {
      method: "POST",
      headers: Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "content-type")),
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const text = typeof parsed?.text === "string" ? parsed.text : "";
    if (!text.trim()) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no transcription text for this model" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "systemone") {
    const slashIdx = typeof model === "string" ? model.indexOf("/") : -1;
    const rawProvider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
    const rawModelId = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
    const resolvedProvider = rawProvider ? (resolveProviderId(rawProvider) || rawProvider) : "";
    const meta = resolvedProvider ? (getModelMeta(resolvedProvider, rawModelId) || getModelMeta(rawProvider, rawModelId)) : null;
    const isFieldsShape = meta?.payloadShape === "fields";

    const res = await fetch(`${baseUrl}/api/v1/systemone`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        state: "Customer: I was charged twice for my order this morning.",
        ...(isFieldsShape
          ? {
              fields: {
                probe: { type: "text", instructions: "Extract the billing issue reported by the customer." },
              },
            }
          : {
              questions: {
                probe: { type: "noul", instructions: "Is the customer reporting a billing problem?" },
              },
            }),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const answerMap = isFieldsShape
      ? (parsed?.fields || parsed?.values || parsed?.answers || parsed?.result)
      : parsed?.answers;
    const hasAnswers = answerMap && typeof answerMap === "object" && Object.keys(answerMap).length > 0;
    if (!hasAnswers) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: isFieldsShape
          ? "Provider returned no extracted fields for this model"
          : "Provider returned no answers for this model",
      };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (probe === "thinking") {
    const thinking = await runThinkingProbeStream({ baseUrl, headers, model, budgetMs: 90000 });
    return {
      ok: thinking.ok,
      latencyMs: Date.now() - start,
      error: thinking.ok ? null : thinking.error,
      status: thinking.status,
    };
  }

  const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(buildProbeBody(model, probe)),
    // A reasoning probe legitimately takes longer than a bare "hi".
    signal: AbortSignal.timeout(probe === "thinking" ? 90000 : 30000),
  });
  const latencyMs = Date.now() - start;

  const rawText = await res.text().catch(() => "");
  let parsed = null;
  try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

  // Unwrap before the choices checks below. No-op for providers that do not
  // opt in via transport.quirks.clineEnvelope.
  const providerId = resolveProviderId(String(model).split("/")[0]);
  parsed = unwrapClineEnvelope(parsed, providerId);

  if (!res.ok) {
    const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
    return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`, status: res.status };
  }

  const providerStatus = parsed?.status;
  const providerMsg = parsed?.msg || parsed?.message;
  const hasProviderErrorStatus = providerStatus !== undefined
    && providerStatus !== null
    && String(providerStatus) !== "200"
    && String(providerStatus) !== "0";
  if (hasProviderErrorStatus && providerMsg) {
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: `Provider status ${providerStatus}: ${String(providerMsg).slice(0, 240)}`,
    };
  }

  if (parsed?.error) {
    const providerError = parsed?.error?.message || parsed?.error || "Provider returned an error";
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: String(providerError).slice(0, 240),
    };
  }

  const hasChoices = Array.isArray(parsed?.choices) && parsed.choices.length > 0;

  // Soft-pass (issue #3010): a reasoning model may burn its whole budget on
  // chain-of-thought and return finish_reason:"length" with empty content but
  // non-empty reasoning/thinking. That's a successful connection, not a failure.
  const firstChoice = parsed?.choices?.[0] || {};
  const hasReasoning =
    firstChoice.message?.reasoning ||
    firstChoice.message?.reasoning_content ||
    firstChoice.message?.thinking ||
    firstChoice.message?.thinking_content;
  const contentEmpty = !String(firstChoice.message?.content || "").trim();
  if (hasChoices && firstChoice.finish_reason === "length" && contentEmpty && hasReasoning) {
    return { ok: true, latencyMs, error: null, status: res.status, note: "reasoning-only response (length-limited)" };
  }

  if (!hasChoices) {
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: "Provider returned no completion choices for this model",
    };
  }

  // Probe-specific assertions. A 200 with choices is NOT enough for either
  // probe: the router strips unsupported image blocks and unsupported thinking
  // parameters before the upstream call, so a model without vision answers as
  // if no image was attached, and a model without reasoning answers normally.
  // Both would read as "ok" and tell the user the opposite of the truth.
  const answerText = String(firstChoice.message?.content || "").trim();
  if (probe === "image") {
    if (/\[image omitted/i.test(answerText)) {
      return { ok: false, latencyMs, status: res.status, error: "Router removed the image: this model is not marked as vision-capable" };
    }
    // Accept any word for the colour: a correct vision model may answer
    // "crimson", "scarlet", or in another language. Requiring the literal
    // "red" rejected working models.
    const COLOUR_PATTERN = /\b(red|crimson|scarlet|vermilion|rouge|rojo|rot|\u0111\u1ecf)\b/i;
    if (!COLOUR_PATTERN.test(answerText)) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: answerText
          ? `Answered "${answerText.slice(0, 120)}" — the model may not process images`
          : "Empty answer: the image was not processed",
      };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  return { ok: true, latencyMs, error: null, status: res.status };
}
