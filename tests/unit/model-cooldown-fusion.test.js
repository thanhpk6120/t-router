import { describe, expect, it } from "vitest";
import { handleFusionChat } from "open-sse/services/combo.js";

const log = { info() {}, warn() {} };

describe("fusion cooldown response", () => {
  it("returns 429 with Retry-After when every panel member is skipped", async () => {
    const response = await handleFusionChat({
      body: { model: "fusion-test", messages: [{ role: "user", content: "hi" }] },
      models: ["provider/one", "provider/two"],
      handleSingleModel: async () => new Response(
        JSON.stringify({ error: { message: "temporarily skipped", code: "model_cooldown" } }),
        { status: 429, headers: { "retry-after": "37" } },
      ),
      log,
      comboName: "fusion-test",
      judgeModel: "provider/one",
      tuning: { minPanel: 2 },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("37");
    expect((await response.json()).error.code).toBe("model_cooldown");
  });
});
