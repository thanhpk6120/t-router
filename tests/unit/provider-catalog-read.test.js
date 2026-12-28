import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t-router-catalog-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("readProviderCatalogs", () => {
  it("reads a stored provider catalog without throwing", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    adapter.run(
      "INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)",
      ["providerModels", "feed", JSON.stringify({ provider: "feed", models: [{ id: "m1", name: "M1" }] })],
    );
    const { readProviderCatalogs } = await import("@/lib/db/repos/connectionsRepo.js");
    const catalogs = await readProviderCatalogs(new Set(["feed"]));
    expect(catalogs.get("feed")?.models?.[0]?.id).toBe("m1");
  });

  it("returns an empty map for an empty provider set", async () => {
    const { readProviderCatalogs } = await import("@/lib/db/repos/connectionsRepo.js");
    expect((await readProviderCatalogs(new Set())).size).toBe(0);
  });
});
