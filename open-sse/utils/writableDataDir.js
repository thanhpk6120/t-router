// Resolve a writable data directory: DATA_DIR first, then ~/.trouter, then
// tmpdir. Some installs point DATA_DIR at root-owned paths (e.g. /var/lib) that
// the server process cannot write browser profiles or runtime installs into.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cached = null;

function expandDataDir(value) {
  if (!value) return value;
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(1));
  }
  return value;
}

export function getWritableDataDir() {
  if (cached) return cached;
  const candidates = [
    expandDataDir(process.env.DATA_DIR),
    path.join(os.homedir(), ".trouter"),
    path.join(os.tmpdir(), "trouter"),
  ].filter(Boolean);
  for (const base of candidates) {
    try {
      fs.mkdirSync(base, { recursive: true });
      fs.accessSync(base, fs.constants.W_OK);
      cached = base;
      return base;
    } catch {
      // Not writable — try the next candidate.
    }
  }
  cached = process.cwd();
  return cached;
}
