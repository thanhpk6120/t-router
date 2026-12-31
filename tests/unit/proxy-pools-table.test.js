import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pool-table-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(async () => {
  try {
    const { closeAdapter } = await import("@/lib/db/driver.js");
    await closeAdapter?.();
  } catch {}
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function boot() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  const db = await getAdapter();
  const repo = await import("@/lib/db/repos/proxyPoolsRepo.js");
  return { db, ...repo };
}

function seed(db, rows) {
  const now = new Date().toISOString();
  rows.forEach((row, i) => {
    db.run(
      `INSERT INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.isActive === false ? 0 : 1,
        row.testStatus || "active",
        JSON.stringify({ name: row.name || row.id, proxyUrl: row.proxyUrl || `http://127.0.0.1:${8000 + i}`, ...row.extra }),
        row.createdAt || now,
        row.updatedAt || now,
      ]
    );
  });
}

describe("listProxyPoolsPage", () => {
  it("defaults to createdAt DESC (newest first) in both listProxyPoolsPage and getProxyPools", async () => {
    const { db, listProxyPoolsPage, getProxyPools } = await boot();
    seed(db, [
      { id: "old", name: "Old", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z", extra: { lastLatencyMs: 500 } },
      { id: "mid", name: "Mid", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z", extra: { lastLatencyMs: 120 } },
      { id: "new", name: "New", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", extra: { lastLatencyMs: 300 } },
      { id: "none", name: "None", createdAt: "2026-03-01T00:00:00.000Z", updatedAt: "2026-03-01T00:00:00.000Z" },
    ]);

    const paged = await listProxyPoolsPage({ page: 1, pageSize: 10 });
    expect(paged.proxyPools.map((p) => p.id)).toEqual(["direct", "new", "mid", "none", "old"]);

    const all = await getProxyPools();
    expect(all.map((p) => p.id)).toEqual(["new", "mid", "none", "old", "direct"]);

    const byLatency = await listProxyPoolsPage({ page: 1, pageSize: 10, sort: "lastLatencyMs", dir: "asc" });
    expect(byLatency.proxyPools.filter((p) => p.id !== "direct").map((p) => p.id)).toEqual(["mid", "new", "old", "none"]);
  });
  it("paginates in SQL with global counts, search, status filter and sort", async () => {
    const { db, listProxyPoolsPage } = await boot();
    seed(db, [
      { id: "p1", name: "Alpha", proxyUrl: "http://user:secretpass@alpha-host:8080", testStatus: "error", isActive: true },
      { id: "p2", name: "Bravo", proxyUrl: "http://bravo-host:8080", testStatus: "active", isActive: false },
      { id: "p3", name: "Charlie", proxyUrl: "http://charlie-host:8080", testStatus: "active", isActive: true },
      { id: "p4", name: "Delta", proxyUrl: "http://delta-host:8080", testStatus: "active", isActive: true },
    ]);

    const page1 = await listProxyPoolsPage({ page: 1, pageSize: 2, sort: "name", dir: "asc" });
    expect(page1.proxyPools.map((p) => p.id)).toEqual(["direct", "p1"]);
    expect(page1.total).toBe(5);
    expect(page1.activeCount).toBe(4);
    expect(page1.failedCount).toBe(1);

    const host = await listProxyPoolsPage({ page: 1, pageSize: 50, search: "bravo-host" });
    expect(host.proxyPools.map((p) => p.id)).toEqual(["p2"]);

    const noSecretSearch = await listProxyPoolsPage({ search: "secretpass" });
    expect(noSecretSearch.proxyPools).toEqual([]);

    const failed = await listProxyPoolsPage({ status: "failed" });
    expect(failed.proxyPools.map((p) => p.id)).toEqual(["p1"]);

    const inactive = await listProxyPoolsPage({ status: "inactive" });
    expect(inactive.proxyPools.map((p) => p.id)).toEqual(["p2"]);
  });

  it("bulk activates/deactivates and batch import dedupes existing rows", async () => {
    const { db, createProxyPoolsBatch, setProxyPoolsActive, getProxyPoolById } = await boot();
    const first = await createProxyPoolsBatch([
      { name: "A", proxyUrl: "http://a:1", noProxy: "" },
      { name: "A dup", proxyUrl: "http://a:1", noProxy: "" },
    ]);
    expect(first).toEqual({ created: 1, skipped: 1 });

    const second = await createProxyPoolsBatch([
      { name: "A again", proxyUrl: "http://a:1", noProxy: "" },
      { name: "B", proxyUrl: "http://b:2", noProxy: "" },
    ]);
    expect(second).toEqual({ created: 1, skipped: 1 });

    const pools = db.all("SELECT id FROM proxyPools WHERE id <> 'direct'");
    await setProxyPoolsActive(pools.map((r) => r.id), false);
    const all = db.all("SELECT isActive FROM proxyPools WHERE id <> 'direct'");
    expect(all.every((r) => r.isActive === 0)).toBe(true);
    const pool = await getProxyPoolById(pools[0].id);
    expect(pool.isActive).toBe(false);
  });
});
