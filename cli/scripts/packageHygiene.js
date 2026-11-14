"use strict";

/**
 * Publish hygiene for the CLI package.
 *
 * npm scans every published version before it becomes installable (publish-time
 * malware scanning), and unusual payloads — a SQLite database, rendered pages,
 * a minified MITM bundle — are exactly what drags that review out for an hour
 * or more instead of the usual ~5-15 minutes.
 *
 * The build used to copy two kinds of runtime state into the tarball:
 *   - `app/cli/.build-home/**` — the throw-away HOME `next build` runs under,
 *     which holds a SQLite DB plus schema-migration backups;
 *   - `app/.next-cli-build/server/route-cache/**` — dashboard pages the running
 *     server writes at request time.
 * Neither belongs in a package. The rule lives here so the build prunes them
 * and the publish gate refuses them, instead of relying on someone remembering.
 */

const FORBIDDEN_PATTERNS = [
  { name: "build-home", re: /(^|\/)\.build-home(\/|$)/ },
  { name: "trouter-home", re: /(^|\/)\.trouter(\/|$)/ },
  { name: "route-cache", re: /(^|\/)route-cache(\/|$)/ },
  { name: "image-cache", re: /(^|\/)cache\/images(\/|$)/ },
  { name: "data-home", re: /(^|\/)data-home(\/|$)/ },
  { name: "sqlite", re: /\.sqlite(-wal|-shm)?$/ },
  { name: "env-file", re: /(^|\/)\.env(\.|$)/ },
  { name: "log-file", re: /\.log$/ },
];

/**
 * @param {Array<string|{path?:string}>} files - entries from `npm pack --json`
 * @returns {{path: string, rule: string}[]} forbidden entries (empty = clean)
 */
function findForbiddenPackageFiles(files) {
  const out = [];
  for (const entry of Array.isArray(files) ? files : []) {
    const filePath = typeof entry === "string" ? entry : entry && entry.path;
    if (typeof filePath !== "string" || !filePath) continue;
    const hit = FORBIDDEN_PATTERNS.find((rule) => rule.re.test(filePath));
    if (hit) out.push({ path: filePath, rule: hit.name });
  }
  return out;
}

module.exports = { FORBIDDEN_PATTERNS, findForbiddenPackageFiles };
