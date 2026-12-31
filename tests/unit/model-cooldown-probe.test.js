import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleChatCore: vi.fn(),
  handleSystemoneCore: vi.fn(),
}));

vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("open-sse/handlers/systemoneCore.js", () => ({ handleSystemoneCore: mocks.handleSystemoneCore }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: vi.fn(async (_provider, credentials) => credentials),
  updateProviderCredentials: vi.fn(async () => {}),
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let cooldown;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t-router-cooldown-probe-"));
  process.env.DATA_DIR = tempDir;
  db = await import("@/lib/db/index.js");
  await db.initDb();
  cooldown = await import("@/shared/services/modelCooldown.js");
});

beforeEach(() => {
  mocks.handleChatCore.mockReset();
  mocks.handleSystemoneCore.mockReset();
});

afterAll(async () => {
  await db.closeAdapter();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function connection(provider = "openai", name = "probe") {
  return db.createProviderConnection({ provider, authType: "apikey", name, apiKey: "test" });
}

describe("model cooldown probe", () => {
  it("clears a chat cooldown on a successful JSON probe", async () => {
    const c = await connection("openai", "probe-json");
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }), {
        headers: { "content-type": "application/json" },
      }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-json", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(mocks.handleChatCore).toHaveBeenCalledWith(expect.objectContaining({
      healthCheck: true,
      body: expect.objectContaining({ max_tokens: 1024 }),
    }));
    expect(await cooldown.getBlockedModelConnections("openai", "gpt-probe-json")).toHaveLength(0);
  });

  it("clears a chat cooldown on a valid SSE and an Ollama non-stream response", async () => {
    const c = await connection("openai", "probe-sse");
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-sse", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(mocks.handleChatCore).toHaveBeenCalledWith(expect.objectContaining({ healthCheck: true }));
    expect(await cooldown.getBlockedModelConnections("openai", "gpt-probe-sse")).toHaveLength(0);

    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ message: { role: "assistant", content: "OK" }, done: true }), {
        headers: { "content-type": "application/json" },
      }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-ollama", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(await cooldown.getBlockedModelConnections("openai", "gpt-probe-ollama")).toHaveLength(0);
  });

  it("clears a System One fields cooldown on an extraction response", async () => {
    const c = await connection("openai", "probe-fields");
    mocks.handleSystemoneCore.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ values: { probe: "paid" } }), {
        headers: { "content-type": "application/json" },
      }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "fields-probe", connectionId: c.id, kind: "systemone", status: 429,
      response: new Response(null, { status: 429 }), payloadShape: "fields",
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(mocks.handleSystemoneCore).toHaveBeenCalledWith(expect.objectContaining({
      healthCheck: true,
      body: expect.objectContaining({ fields: expect.any(Object) }),
    }));
    expect(await cooldown.getBlockedModelConnections("openai", "fields-probe")).toHaveLength(0);
  });

  it("accepts a Responses incomplete probe only when it emitted output", async () => {
    const c = await connection("openai", "probe-incomplete");
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "reasoning", summary: [] }],
      }), { headers: { "content-type": "application/json" } }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-incomplete", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(await cooldown.getBlockedModelConnections("openai", "gpt-probe-incomplete")).toHaveLength(0);

    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        output: [],
      }), { headers: { "content-type": "application/json" } }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-filtered", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    expect(await cooldown.getBlockedModelConnections("openai", "gpt-probe-filtered")).toHaveLength(1);
  });

  it("keeps the cooldown when the probe fails", async () => {
    const c = await connection("openai", "probe-fail");
    mocks.handleChatCore.mockResolvedValue({
      success: false,
      response: new Response(null, { status: 503, headers: { "retry-after": "1" } }),
    });
    await cooldown.recordModelCooldown({
      provider: "openai", model: "gpt-probe-fail", connectionId: c.id, kind: "chat", status: 429,
      response: new Response(null, { status: 429 }),
    });
    await cooldown.runModelCooldownAutoPingTick(Date.now() + 600_000);
    const rows = await cooldown.getBlockedModelConnections("openai", "gpt-probe-fail");
    expect(rows).toHaveLength(1);
    expect(rows[0].nextProbeAt).toBeGreaterThan(Date.now());
  });
});
