#!/usr/bin/env node
/**
 * T-Router UI + API smoke autotest.
 *
 * Verifies every static page renders in a real browser (no pageerror, no 5xx,
 * no error boundary text) and every static API route answers below 5xx.
 *
 * Auth without a password: mints the dashboard JWT from DATA_DIR/jwt-secret and
 * the CLI token from DATA_DIR/machine-id + DATA_DIR/auth/cli-secret (same values
 * the server itself reads). Never touches user data: read-only requests only.
 *
 * Usage:
 *   node scripts/ui-autotest.mjs --base http://127.0.0.1:20127 [--data-dir /tmp/...]
 *   UI_AUTOTEST_SKIP_BROWSER=1 node scripts/ui-autotest.mjs   # API-only (fast gate)
 *
 * Exit code 0 = all checks passed, 1 = at least one failure, 2 = harness error.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const BASE = (arg("base", process.env.BASE_URL || "http://127.0.0.1:20126")).replace(/\/+$/, "");
const DATA_DIR = arg("data-dir", process.env.DATA_DIR || path.join(os.homedir(), ".trouter"));
const SKIP_BROWSER = process.env.UI_AUTOTEST_SKIP_BROWSER === "1" || process.argv.includes("--api-only");
const STRICT_CONSOLE = process.argv.includes("--strict-console");
const MUTATE = process.argv.includes("--mutate") || process.env.UI_AUTOTEST_MUTATE === "1";
const ARTIFACT_DIR = arg("artifacts", path.join(REPO, "tests", "ui-artifacts"));
const SETTLE_MS = Number(process.env.UI_AUTOTEST_SETTLE_MS || 1800);
const PAGE_TIMEOUT_MS = Number(process.env.UI_AUTOTEST_PAGE_TIMEOUT_MS || 30000);
const API_TIMEOUT_MS = Number(process.env.UI_AUTOTEST_API_TIMEOUT_MS || 20000);
// --only /dashboard/providers,/login re-runs a subset (substring match).
const ONLY = (arg("only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);

const results = [];
const record = (kind, name, ok, detail) => {
  results.push({ kind, name, ok, detail: detail || "" });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`${tag} ${kind} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- route discovery
function discoverPages() {
  const urls = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "page.js") {
        const segs = p
          .slice(path.join(REPO, "src", "app").length)
          .split(path.sep)
          .filter(Boolean);
        if (segs.some((s) => s.startsWith("["))) continue; // dynamic: needs real ids
        const rest = segs.filter((s) => !s.startsWith("(") && s !== "page.js");
        urls.push("/" + rest.join("/"));
      }
    }
  };
  walk(path.join(REPO, "src", "app"));
  return [...new Set(urls)].sort();
}

function discoverApis() {
  const urls = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "route.js") {
        const segs = p
          .slice(path.join(REPO, "src", "app").length)
          .split(path.sep)
          .filter(Boolean);
        if (segs.some((s) => s.startsWith("["))) continue;
        urls.push("/" + segs.filter((s) => s !== "route.js").join("/"));
      }
    }
  };
  walk(path.join(REPO, "src", "app", "api"));
  return [...new Set(urls)].sort();
}

// ---------------------------------------------------------------- auth material
function readIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

async function buildAuth() {
  const jwtSecretFile = path.join(DATA_DIR, "jwt-secret");
  let jwtSecret = process.env.JWT_SECRET || readIfExists(jwtSecretFile);
  if (!jwtSecret) {
    // Fresh staging DATA_DIR: the app generates this file lazily on first
    // sign-in, so a smoke run before any login must seed it the same way.
    fs.mkdirSync(DATA_DIR, { recursive: true });
    jwtSecret = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(jwtSecretFile, jwtSecret, { mode: 0o600 });
  }

  const { SignJWT } = await import("jose");
  const token = await new SignJWT({ authenticated: true, tv: 0 })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(jwtSecret));

  // A fresh DATA_DIR (staging) has no CLI identity yet; the server creates these
  // lazily from the same values, so pre-creating them keeps the token valid.
  const machineIdFile = path.join(DATA_DIR, "machine-id");
  if (!readIfExists(machineIdFile)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(machineIdFile, crypto.randomUUID(), { mode: 0o600 });
  }
  const cliSecretFile = path.join(DATA_DIR, "auth", "cli-secret");
  if (!readIfExists(cliSecretFile)) {
    fs.mkdirSync(path.dirname(cliSecretFile), { recursive: true });
    fs.writeFileSync(cliSecretFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  const rawId = readIfExists(machineIdFile);
  const cliSecret = readIfExists(cliSecretFile);
  const cliToken = rawId && cliSecret
    ? crypto.createHash("sha256").update(rawId + "9r-cli-auth" + cliSecret).digest("hex").slice(0, 16)
    : "";

  return { token, cliToken };
}

// ---------------------------------------------------------------- API checks
async function checkApis(auth) {
  const headers = { cookie: `auth_token=${auth.token}` };
  if (auth.cliToken) headers["x-9r-cli-token"] = auth.cliToken;

  const apis = discoverApis();
  for (const url of apis) {
    const started = Date.now();
    try {
      const res = await fetch(BASE + url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const ms = Date.now() - started;
      // 5xx = broken server path. 405/401/403 = route exists, method/auth mismatch.
      record("api", url, res.status < 500, `status=${res.status} ${ms}ms`);
    } catch (err) {
      record("api", url, false, `error=${err.message}`);
    }
  }
}

async function checkLlmSurface(auth) {
  const headers = { cookie: `auth_token=${auth.token}` };
  if (auth.cliToken) headers["x-9r-cli-token"] = auth.cliToken;
  try {
    const res = await fetch(`${BASE}/v1/models`, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    const body = await res.json().catch(() => null);
    const n = Array.isArray(body?.data) ? body.data.length : 0;
    record("llm", "/v1/models", res.ok && n > 0, `status=${res.status} models=${n}`);
  } catch (err) {
    record("llm", "/v1/models", false, `error=${err.message}`);
  }
}


// Auth must actually work: without this, every API below "passes" with 401.
async function checkAuthSanity(auth) {
  const headers = { cookie: `auth_token=${auth.token}` };
  if (auth.cliToken) headers["x-9r-cli-token"] = auth.cliToken;
  for (const url of ["/api/settings", "/api/keys"]) {
    try {
      const res = await fetch(BASE + url, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      record("auth", url, res.status === 200, `status=${res.status}`);
    } catch (err) {
      record("auth", url, false, `error=${err.message}`);
    }
  }
}

// ---------------------------------------------------------------- browser checks
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/snap/bin/chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return candidates.find((p) => fs.existsSync(p)) || "";
}

const ERROR_MARKERS = [
  "Application error: a server-side exception",
  "Application error: a client-side exception",
  "Unhandled Runtime Error",
  "Internal Server Error",
];

async function checkPages(auth) {
  const { chromium } = await import("playwright-core");
  const executablePath = findChrome();
  if (!executablePath) throw new Error("no chrome/chromium found; set CHROME_PATH");
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  try {
    const host = new URL(BASE).hostname;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addCookies([{ name: "auth_token", value: auth.token, domain: host, path: "/" }]);
    const page = await ctx.newPage();

    const pages = discoverPages().filter((u) => !ONLY.length || ONLY.some((s) => u.includes(s)));
    for (const url of pages) {
      const pageErrors = [];
      const consoleErrors = [];
      const badResponses = [];
      const onPageError = (e) => {
        const frame = (e.stack || "").split("\n")[1] || "";
        pageErrors.push(`${e.message}${frame ? ` ${frame.trim()}` : ""}`);
      };
      const onConsole = (m) => {
        if (m.type() === "error") consoleErrors.push(m.text());
      };
      const onResponse = (r) => {
        if (r.status() >= 500 && r.url().startsWith(BASE)) badResponses.push(`${r.status()} ${r.url()}`);
      };
      page.on("pageerror", onPageError);
      page.on("console", onConsole);
      page.on("response", onResponse);

      let status = 0;
      let bodyText = "";
      let finalPath = "";
      try {
        // networkidle never fires on a dashboard with SSE/long-poll streams, so
        // wait for DOM, then a short settle window while fetches land.
        const resp = await page.goto(BASE + url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
        status = resp ? resp.status() : 0;
        finalPath = new URL(page.url()).pathname;
        await page.waitForTimeout(SETTLE_MS);
        // A redirect (e.g. /login → /dashboard when already signed in) can land
        // between goto and content(); retry once, then fall back to the DOM read.
        bodyText = await page
          .content()
          .catch(async () => {
            await page.waitForLoadState("domcontentloaded").catch(() => {});
            return page.evaluate(() => document.documentElement.outerHTML).catch(() => "");
          })
          .then((html) => String(html).slice(0, 400000));
      } catch (err) {
        page.off("pageerror", onPageError);
        page.off("console", onConsole);
        page.off("response", onResponse);
        record("page", url, false, `nav_error=${err.message.split("\n")[0]}`);
        continue;
      }
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("response", onResponse);

      const problems = [];
      if (status >= 400) problems.push(`status=${status}`);
      // A wrong/expired session silently lands on /login with 200.
      if (url !== "/login" && finalPath === "/login") problems.push("redirected-to-login");
      const marker = ERROR_MARKERS.find((m) => bodyText.includes(m));
      if (marker) problems.push(`marker="${marker}"`);
      // A soft 404 renders inside a 200 page; the title is the cheap tell.
      const title = (bodyText.match(/<title>([^<]*)<\/title>/i) || [])[1] || "";
      if (!title) problems.push("missing-title");
      else if (/404|not found/i.test(title)) problems.push(`title="${title}"`);
      if (pageErrors.length) problems.push(`pageerror=${pageErrors[0].slice(0, 160)}`);
      if (badResponses.length) problems.push(`5xx=${badResponses[0]}`);
      if (STRICT_CONSOLE && consoleErrors.length) problems.push(`console=${consoleErrors[0].slice(0, 160)}`);

      const ok = problems.length === 0;
      record("page", url, ok, ok ? `status=${status}${consoleErrors.length ? ` consoleErrors=${consoleErrors.length}` : ""}` : problems.join(" | "));
      if (!ok) {
        try {
          fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
          const file = path.join(ARTIFACT_DIR, `fail-${url.replace(/[^\w.-]+/g, "_")}.png`);
          await page.screenshot({ path: file, fullPage: true });
          console.log(`     screenshot ${file}`);
        } catch {}
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- backup round-trip
// Seeds a promptInjectStats row through the import API, then exports the DB and
// the Settings backup payload. Catches the export-side "scope bucket missing"
// class of bug on a fresh staging DB (regression: exportDb threw on
// promptInjectStats rows). Mutates data — only for throwaway instances.
async function checkBackupRoundTrip(auth) {
  if (!MUTATE) {
    console.log("SKIP mutate backup round-trip (pass --mutate to enable)");
    return;
  }
  const headers = { "content-type": "application/json", cookie: `auth_token=${auth.token}` };
  if (auth.cliToken) headers["x-9r-cli-token"] = auth.cliToken;
  const marker = { requests: 1, byScope: { global: 1 }, byName: { global: { scope: "global", fires: 1 } } };
  try {
    const imp = await fetch(`${BASE}/api/settings/database`, {
      method: "POST",
      headers,
      body: JSON.stringify({ promptInjectStats: { "2026-01-01": marker } }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    record("mutate", "POST /api/settings/database (seed)", imp.ok, `status=${imp.status}`);
  } catch (err) {
    record("mutate", "POST /api/settings/database (seed)", false, `error=${err.message}`);
    return;
  }
  // The export payload must show the seeded row; the Settings backup card only
  // summarizes counts, so a 200 is the check there (it 500'd on this regression).
  for (const [url, needsSeed] of [[`${BASE}/api/settings/database`, true], [`${BASE}/api/settings/backup`, false]]) {
    try {
      const res = await fetch(String(url), { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      const body = await res.json().catch(() => null);
      const seeded = JSON.stringify(body || "").includes("2026-01-01");
      const ok = res.ok && (!needsSeed || seeded);
      record(
        "mutate",
        `GET ${String(url).replace(BASE, "")} after seed`,
        ok,
        `status=${res.status} seededVisible=${seeded}`,
      );
    } catch (err) {
      record("mutate", `GET ${String(url).replace(BASE, "")} after seed`, false, `error=${err.message}`);
    }
  }
}

// ---------------------------------------------------------------- main
(async () => {
  console.log(`T-Router autotest → ${BASE} (data=${DATA_DIR}, browser=${SKIP_BROWSER ? "off" : "on"})`);
  let auth;
  try {
    auth = await buildAuth();
  } catch (err) {
    console.error(`HARNESS ERROR: ${err.message}`);
    process.exit(2);
  }
  if (!auth.cliToken) console.log("WARN cli token unavailable (machine-id/cli-secret missing) — API checks run with cookie only");

  const SKIP_API = process.argv.includes("--pages-only");
  if (!SKIP_API) {
    await checkApis(auth);
    await checkLlmSurface(auth);
    await checkAuthSanity(auth);
  }
  await checkBackupRoundTrip(auth);
  if (!SKIP_BROWSER) {
    try {
      await checkPages(auth);
    } catch (err) {
      record("harness", "browser", false, err.message);
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed, ${failed.length} failed.`);
  if (failed.length) {
    console.log("Failures:");
    for (const f of failed) console.log(` - ${f.kind} ${f.name}: ${f.detail}`);
  }
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(`HARNESS ERROR: ${err.stack || err.message}`);
  process.exit(2);
});
