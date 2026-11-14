// Publish hygiene for the CLI package.
//
// Regression lock for the release accident that shipped runtime state:
// `0.5.119-pro.26-t.12` carried 81 rendered-dashboard cache files because it was
// packed from the live app directory, and every build also copied the throw-away
// `.build-home` (a SQLite DB plus migration backups) into the tarball. npm scans
// published versions before they become installable, so that payload both slows
// the review down and leaks nothing anyone needs.
//
// Run from tests/:
//   npx vitest run unit/npm-package-hygiene.test.js
import fs from "node:fs";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { findForbiddenPackageFiles } = require("../../cli/scripts/packageHygiene.js");

const read = (rel) => fs.readFileSync(new URL("../../" + rel, import.meta.url), "utf8");

describe("findForbiddenPackageFiles", () => {
  it("flags runtime state and databases", () => {
    const files = [
      { path: "app/cli/.build-home/.trouter/db/data.sqlite" },
      { path: "app/cli/.build-home/.trouter/db/backups/schema-3-to-6/data.sqlite" },
      { path: "app/.next-cli-build/server/route-cache/APP_PAGE/x/$/dashboard/profile.html" },
      { path: "app/data-home/profile.json" },
      { path: "app/.env.local" },
      { path: "app/t-router.log" },
    ];
    const hits = findForbiddenPackageFiles(files).map((h) => h.path);
    expect(hits).toEqual(files.map((f) => f.path));
  });

  it("leaves legitimate runtime files alone", () => {
    const files = [
      { path: "cli.js" },
      { path: "app/custom-server.js" },
      { path: "app/.next-cli-build/server/app/api/v1/chat/completions/route.js" },
      // A name that merely contains the word is not the cache directory.
      { path: "app/node_modules/next/dist/server/lib/route-cache-key.js" },
      { path: "app/node_modules/sql.js/dist/sql-wasm.wasm" },
      { path: "src/mitm/server.js" },
      { path: "app/.next-cli-build/static/chunks/1234.js" },
    ];
    expect(findForbiddenPackageFiles(files)).toEqual([]);
  });

  it("tolerates junk input", () => {
    expect(findForbiddenPackageFiles(null)).toEqual([]);
    expect(findForbiddenPackageFiles([null, undefined, 42, ""])).toEqual([]);
  });
});

describe("release tooling gates the tarball", () => {
  it("the build prunes runtime state", () => {
    const build = read("cli/scripts/build-cli.js");
    expect(build).toContain("prunePublishJunk");
    expect(build).toContain("PUBLISH_JUNK_DIR_NAMES");
    expect(build).toContain("Pruning runtime state from the package");
  });

  it("pack and publish run the verifier before touching the registry", () => {
    const pkg = JSON.parse(read("cli/package.json"));
    expect(pkg.scripts["publish:cli"]).toContain("verify-package.js");
    expect(pkg.scripts["pack:cli"]).toContain("verify-package.js");
    expect(pkg.scripts["verify:package"]).toBe("node scripts/verify-package.js");
    // Verify must come before the publish/pack command, not after.
    const publish = pkg.scripts["publish:cli"];
    expect(publish.indexOf("verify-package.js")).toBeLessThan(publish.indexOf("npm publish"));
  });
});

describe("prunePublishJunk", () => {
  it("removes build-time HOME, route-cache, sqlite and logs while keeping runtime files", () => {
    const require2 = createRequire(import.meta.url);
    const { prunePublishJunk } = require2("../../cli/scripts/build-cli.js");
    const os = require2("node:os");
    const path = require2("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "trouter-prune-"));
    try {
      fs.mkdirSync(path.join(root, "cli", ".build-home", ".trouter", "db"), { recursive: true });
      fs.writeFileSync(path.join(root, "cli", ".build-home", ".trouter", "db", "data.sqlite"), "db");
      fs.mkdirSync(path.join(root, ".next-cli-build", "server", "route-cache", "page"), { recursive: true });
      fs.writeFileSync(path.join(root, ".next-cli-build", "server", "route-cache", "page", "profile.html"), "<html/>");
      fs.mkdirSync(path.join(root, ".next-cli-build", "cache"), { recursive: true });
      fs.writeFileSync(path.join(root, ".next-cli-build", "cache", "blob"), "cache");
      fs.writeFileSync(path.join(root, "stray.log"), "log");
      fs.writeFileSync(path.join(root, "server.js"), "// runtime file");
      fs.mkdirSync(path.join(root, "src", "mitm"), { recursive: true });
      fs.writeFileSync(path.join(root, "src", "mitm", "server.js"), "// mitm");

      const result = prunePublishJunk(root, ".next-cli-build");

      expect(result.removedDirs).toBeGreaterThanOrEqual(3); // .build-home, route-cache, cache
      expect(result.removedFiles).toBeGreaterThanOrEqual(1); // stray.log
      expect(fs.existsSync(path.join(root, "cli", ".build-home"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".next-cli-build", "server", "route-cache"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".next-cli-build", "cache"))).toBe(false);
      expect(fs.existsSync(path.join(root, "stray.log"))).toBe(false);
      expect(fs.readFileSync(path.join(root, "server.js"), "utf8")).toBe("// runtime file");
      expect(fs.existsSync(path.join(root, "src", "mitm", "server.js"))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

