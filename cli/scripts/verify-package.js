#!/usr/bin/env node
"use strict";

/**
 * Publish gate: refuse to publish a tarball that contains runtime state or a
 * stale app bundle.
 *
 * Run before `npm publish` (see the publish:cli / pack:cli scripts):
 *   node scripts/verify-package.js
 *
 * Checks:
 *   1. the packed file list has no forbidden runtime state (see packageHygiene);
 *   2. `app/package.json` has the same version as `package.json`, so a stale
 *      `app` directory cannot be shipped under a new version number;
 *   3. the core entrypoints are present.
 *
 * It exits non-zero on any violation, which makes the release fail before the
 * registry sees it (a published version cannot be replaced, only burned).
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { findForbiddenPackageFiles } = require("./packageHygiene.js");

const pkgDir = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

function fail(lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

let packed;
try {
  const raw = execFileSync(npmCmd, ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  packed = Array.isArray(parsed) ? parsed[0] : parsed;
} catch (error) {
  fail(["[verify-package] FAILED to read the packed file list", String(error && error.message)]);
}

const files = Array.isArray(packed && packed.files) ? packed.files : [];
const totalBytes = files.reduce((sum, f) => sum + (Number(f && f.size) || 0), 0);
console.log(
  `[verify-package] ${pkg.name}@${pkg.version}: ${files.length} files, ${(totalBytes / 1024 / 1024).toFixed(1)} MB unpacked`,
);

const problems = [];

const forbidden = findForbiddenPackageFiles(files);
for (const hit of forbidden.slice(0, 20)) {
  problems.push(`  - runtime state (${hit.rule}): ${hit.path}`);
}
if (forbidden.length > 20) problems.push(`  … and ${forbidden.length - 20} more`);

const paths = new Set(files.map((f) => f.path));
for (const required of ["cli.js", "app/package.json", "app/custom-server.js"]) {
  if (!paths.has(required)) problems.push(`  - missing required file: ${required}`);
}

const appPkgPath = path.join(pkgDir, "app", "package.json");
if (fs.existsSync(appPkgPath)) {
  try {
    const appPkg = JSON.parse(fs.readFileSync(appPkgPath, "utf8"));
    if (appPkg.version !== pkg.version) {
      problems.push(
        `  - stale app bundle: app/package.json is ${appPkg.version}, package.json is ${pkg.version} (rebuild before publishing)`,
      );
    }
  } catch (error) {
    problems.push(`  - unreadable app/package.json: ${error && error.message}`);
  }
}

if (problems.length > 0) {
  fail(["[verify-package] REFUSING TO PUBLISH:", ...problems]);
}

console.log("[verify-package] OK — no runtime state, app bundle matches the package version");
