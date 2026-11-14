// Model picker selection identity.
//
// Regression lock: a combo member is stored in the routable node-id form
// (anthropic-compatible-chat-<uuid>/model), while the picker renders a custom
// node's chips under its prefix (td/model). Comparing raw strings left
// already-selected models unticked — and a click on such a chip appended a
// second form instead of removing the stored one.
//
// Run from tests/:
//   npx vitest run unit/model-select-selection-identity.test.js
import fs from "node:fs";
import { describe, it, expect } from "vitest";
import { canonicalModelValue } from "../../src/shared/utils/selectableModels.js";

const modalSource = fs.readFileSync(
  new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url),
  "utf8",
);

const NODES = [
  { id: "anthropic-compatible-chat-2c95b9e1", prefix: "td" },
  { id: "openai-compatible-chat-7234c49e", prefix: "ap" },
  { id: "openai-compatible-chat-382d9a15", prefix: "vl" },
  { id: "openai-compatible-chat-dup-1", prefix: "dup" },
  { id: "openai-compatible-chat-dup-2", prefix: "dup" },
];

describe("canonicalModelValue — one address per model", () => {
  it("resolves a custom-node prefix to its routable node id", () => {
    expect(canonicalModelValue("td/DeepSeek-V4-Pro", NODES)).toBe(
      "anthropic-compatible-chat-2c95b9e1/DeepSeek-V4-Pro",
    );
    expect(canonicalModelValue("ap/gpt-6.1-sol", NODES)).toBe(
      "openai-compatible-chat-7234c49e/gpt-6.1-sol",
    );
  });

  it("treats the stored node-id form and the rendered prefix form as the same selection", () => {
    expect(canonicalModelValue("td/DeepSeek-V4-Pro", NODES)).toBe(
      canonicalModelValue("anthropic-compatible-chat-2c95b9e1/DeepSeek-V4-Pro", NODES),
    );
    expect(canonicalModelValue("vl/deepseek-v4.1-flash-req", NODES)).toBe(
      canonicalModelValue("openai-compatible-chat-382d9a15/deepseek-v4.1-flash-req", NODES),
    );
  });

  it("leaves node ids, provider ids, bare combo names and unknown prefixes untouched", () => {
    expect(canonicalModelValue("openrouter/deepseek/deepseek-v4.1-flash", NODES)).toBe(
      "openrouter/deepseek/deepseek-v4.1-flash",
    );
    expect(canonicalModelValue("openai-compatible-chat-2c95b9e1/x", NODES)).toBe(
      "openai-compatible-chat-2c95b9e1/x",
    );
    expect(canonicalModelValue("claude-sonnet-5", NODES)).toBe("claude-sonnet-5");
    expect(canonicalModelValue("unknown/model", NODES)).toBe("unknown/model");
  });

  it("never guesses an ambiguous prefix", () => {
    expect(canonicalModelValue("dup/model", NODES)).toBe("dup/model");
  });

  it("keeps different providers apart even when the model id matches", () => {
    expect(canonicalModelValue("ap/gpt-6.1-sol", NODES)).not.toBe(
      canonicalModelValue("vl/gpt-6.1-sol", NODES),
    );
  });

  it("tolerates junk input", () => {
    expect(canonicalModelValue(null, NODES)).toBeNull();
    expect(canonicalModelValue("", NODES)).toBe("");
    expect(canonicalModelValue(undefined, NODES)).toBeUndefined();
    expect(canonicalModelValue("td/model", null)).toBe("td/model");
    expect(canonicalModelValue("td/model", [null, undefined])).toBe("td/model");
  });
});

describe("ModelSelectModal — selection is never a raw string compare", () => {
  it("checks picks through the canonical helper", () => {
    expect(modalSource).toContain("canonicalModelValue");
    expect(modalSource).toContain("const isAddedValue");
    expect(modalSource).not.toMatch(/addedModelValues\.includes\(/);
  });

  it("hands the parent the stored value on deselect (single and batch)", () => {
    expect(modalSource).toContain("const withStoredValue");
    expect(modalSource).toContain("onDeselect(withStoredValue(model));");
    expect(modalSource).toContain("onDeselectBatch(visibleAdded.map(withStoredValue));");
  });

  it("highlights a single-select row through the same identity", () => {
    expect(modalSource).toMatch(
      /canonicalModelValue\(selectedModel, providerNodes\) === canonicalModelValue\(model\.value, providerNodes\)/,
    );
  });
});
