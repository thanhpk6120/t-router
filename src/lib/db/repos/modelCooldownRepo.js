import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";

export const MODEL_COOLDOWN_INTERVAL_MS = 300_000;

export async function listModelCooldowns(provider, model) {
  const db = await getAdapter();
  return db.all(
    "SELECT * FROM modelCooldowns WHERE provider = ? AND model = ? ORDER BY nextProbeAt",
    [provider, model],
  );
}

export async function getNextModelCooldownProbe() {
  const db = await getAdapter();
  return db.get("SELECT MIN(nextProbeAt) AS at FROM modelCooldowns")?.at ?? null;
}

export async function listDueModelCooldowns(now = Date.now()) {
  const db = await getAdapter();
  return db.all("SELECT * FROM modelCooldowns WHERE nextProbeAt <= ? ORDER BY nextProbeAt", [now]);
}

export async function upsertModelCooldown({ connectionId, model, provider, kind, status, nextProbeAt, upstreamModelId = null, payloadShape = null, sourceFormat = null }) {
  const db = await getAdapter();
  return db.transaction(() => {
    db.run(
      `INSERT INTO modelCooldowns(connectionId, model, provider, kind, status, nextProbeAt, version, upstreamModelId, payloadShape, sourceFormat)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connectionId, model) DO UPDATE SET provider = excluded.provider, kind = excluded.kind,
         status = excluded.status, nextProbeAt = MAX(modelCooldowns.nextProbeAt, excluded.nextProbeAt),
         version = excluded.version, upstreamModelId = excluded.upstreamModelId,
         payloadShape = excluded.payloadShape, sourceFormat = excluded.sourceFormat`,
      [connectionId, model, provider, kind, status, nextProbeAt, randomUUID(), upstreamModelId, payloadShape, sourceFormat],
    );
    return true;
  });
}

export async function getCurrentModelCooldown({ connectionId, model, version }) {
  const db = await getAdapter();
  return db.get("SELECT * FROM modelCooldowns WHERE connectionId = ? AND model = ? AND version = ?", [connectionId, model, version]);
}

export async function finishModelCooldownProbe({ connectionId, model, version }, nextProbeAt = null) {
  const db = await getAdapter();
  if (nextProbeAt === null) {
    db.run("DELETE FROM modelCooldowns WHERE connectionId = ? AND model = ? AND version = ?", [connectionId, model, version]);
  } else {
    db.run("UPDATE modelCooldowns SET nextProbeAt = ?, version = ? WHERE connectionId = ? AND model = ? AND version = ?", [nextProbeAt, randomUUID(), connectionId, model, version]);
  }
}
