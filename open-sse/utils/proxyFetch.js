import { createHash } from "crypto";
import { Readable } from "stream";
import {
  MEMORY_CONFIG,
  FETCH_CONNECT_TIMEOUT_MS,
  FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  STALE_SOCKET_ERROR_CODES,
  NON_STALE_SOCKET_ERROR_CODES,
  STALE_SOCKET_ERROR_SUBSTRINGS,
  resolveKeepAliveTimeouts,
  isFreshSocketReplayEnabled,
} from "../config/runtimeConfig.js";
import { dbg } from "./debugLog.js";
import { ensureClaudeCliVersion, applyClaudeCliVersion } from "./claudeCliVersion.js";
import { tagProxyUsed, tagProxyFailure } from "./proxyProvenance.js";
import { gateFirstToken } from "./ttftGate.js";

const CLAUDE_UA_PROBE = /claude-cli\/\d/;
function hasClaudeCliHeader(headers) {
  if (!headers) return false;
  const values = headers instanceof Headers ? [...headers.values()] : Array.isArray(headers) ? headers.map((h) => h[1]) : Object.values(headers);
  return values.some((v) => typeof v === "string" && CLAUDE_UA_PROBE.test(v));
}

export function isStaleSocketError(error) {
  if (!error || error.name === "AbortError" || isTlsCertError(error)) return false;
  const code = error?.cause?.code || error?.code || "";
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

// Always fetch through the package's own undici instance so fetch and the
// Agents below come from the same copy — dispatcher options are only guaranteed
// to match within one undici version.
let undiciFetch = null;
async function rawFetch(url, options) {
  undiciFetch ??= (await import("undici")).fetch;
  return undiciFetch(url, options);
}

// Only a *patched instance of this module* is unsafe to call back into: the
// chain patchedFetch -> proxyAwareFetch -> fetchWithTlsFallback -> patchedFetch
// recurses until the stack overflows, and after a dev hot-reload the global
// holds a different instance's patchedFetch, so an identity check against the
// local function is not enough. Every patchedFetch carries this tag instead.
// Any other function on globalThis.fetch (a test mock, an undici install,
// another library's wrapper) is real I/O and is used as-is.
function isOwnPatchedFetch(fn) {
  return typeof fn === "function" && fn.__trouterProxyPatched === true;
}

// Resolved at call time, not module load: tests replace globalThis.fetch
// after import, and a cached reference would bypass the mock.
const systemFetch = globalThis.__trouterSystemFetch || (typeof globalThis.fetch === "function" && !isOwnPatchedFetch(globalThis.fetch) ? globalThis.fetch : undefined);
if (!globalThis.__trouterSystemFetch && systemFetch) {
  globalThis.__trouterSystemFetch = systemFetch;
}

function resolveBaseFetch() {
  const g = globalThis.fetch;
  if (g && g !== systemFetch && !isOwnPatchedFetch(g) && g.__nextPatched !== true) {
    return g;
  }
  return rawFetch;
}

resolveBaseFetch();
const proxyDispatchers = new Map();
const directDispatchers = new Map();

// Short-lived per-(targetHost, proxyKey) cooldown so static proxies that just
// returned a rotate status (429/403/502/503) or failed to connect are demoted
// behind healthy candidates — scoped to targetHost so a 429 from one upstream
// (e.g. opencode.ai) never penalizes the same proxy for another provider.
const PROXY_HOST_COOLDOWN_MAX_ENTRIES = 2000;
const PROXY_HOST_COOLDOWN_DEFAULT_MS = 30_000;
const PROXY_HOST_COOLDOWN_ERROR_MS = 45_000;
const PROXY_HOST_COOLDOWN_MIN_MS = 5_000;
const PROXY_HOST_COOLDOWN_MAX_MS = 120_000;
const ALL_COOLED_DOWN_PROBE_LIMIT = 2;
const proxyHostCooldowns = new Map(); // `${scope}\0${targetHost}\0${proxyKey}` -> expiresAtMs
const inFlightPoolProbes = new Map(); // `${scope}\0${targetHost}\0${poolSetKey}` -> true
const poolLastExhausted = new Map(); // `${scope}\0${targetHost}\0${poolSetKey}` -> { at, expiresAt, lastStatus, uniformStatus, retryAfter }
const POOL_EXHAUSTED_MAX_ENTRIES = 500;
const POOL_EXHAUSTED_TTL_MS = PROXY_HOST_COOLDOWN_DEFAULT_MS + 10_000;

function candidateSetKey(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const ids = candidates
    .map((c) => proxyIdentityKey(c?.proxyUrl || c?.vercelRelayUrl || ""))
    .filter(Boolean)
    .sort();
  if (!ids.length) return "";
  return createHash("sha256").update(ids.join(",")).digest("hex").slice(0, 16);
}

function getRoutingLatencyStore() {
  if (!(globalThis.__trouterProxyRoutingLatency instanceof Map)) {
    globalThis.__trouterProxyRoutingLatency = new Map();
  }
  return globalThis.__trouterProxyRoutingLatency;
}

function recordRoutingProxyLatency(poolId, latencyMs) {
  const id = normalizeString(poolId);
  const ms = Math.round(Number(latencyMs));
  if (!id || !Number.isFinite(ms) || ms < 0) return;
  const store = getRoutingLatencyStore();
  if (store.size >= LIVE_LATENCY_MAX_ENTRIES && !store.has(id)) {
    store.delete(store.keys().next().value);
  }
  store.delete(id);
  store.set(id, { ms, at: new Date().toISOString() });
}

function recordPoolExhausted(scopeHostKey, meta, ttlMs = POOL_EXHAUSTED_TTL_MS) {
  if (!scopeHostKey) return;
  const now = Date.now();
  if (poolLastExhausted.size >= POOL_EXHAUSTED_MAX_ENTRIES && !poolLastExhausted.has(scopeHostKey)) {
    for (const [k, v] of poolLastExhausted) {
      if (!v || v.expiresAt <= now) poolLastExhausted.delete(k);
    }
    if (poolLastExhausted.size >= POOL_EXHAUSTED_MAX_ENTRIES) {
      poolLastExhausted.delete(poolLastExhausted.keys().next().value);
    }
  }
  poolLastExhausted.delete(scopeHostKey);
  poolLastExhausted.set(scopeHostKey, { at: now, expiresAt: now + Math.max(5_000, ttlMs), ...(meta || {}) });
}

function getPoolExhausted(scopeHostKey, now = Date.now()) {
  if (!scopeHostKey) return null;
  const entry = poolLastExhausted.get(scopeHostKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    poolLastExhausted.delete(scopeHostKey);
    return null;
  }
  return entry;
}

function proxyIdentityKey(proxyUrl) {
  const normalized = normalizeProxyUrl(proxyUrl) || normalizeString(proxyUrl);
  if (!normalized) return "";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

function normalizeCooldownScope(proxyOptions, options) {
  const raw = normalizeString(proxyOptions?.cooldownScope ?? options?.cooldownScope);
  return raw || "default";
}

function cooldownKey(targetHost, proxyUrl, scope = "default") {
  const id = proxyIdentityKey(proxyUrl);
  if (!targetHost || !id) return "";
  return `${scope || "default"}\0${targetHost}\0${id}`;
}

function getProxyHostCooldownExpiry(targetHost, proxyUrl, now = Date.now(), scope = "default") {
  if (!targetHost || !proxyUrl) return 0;
  const key = cooldownKey(targetHost, proxyUrl, scope);
  if (!key) return 0;
  const expiresAt = proxyHostCooldowns.get(key);
  if (!expiresAt) return 0;
  if (expiresAt <= now) {
    proxyHostCooldowns.delete(key);
    return 0;
  }
  return expiresAt;
}

function markProxyHostCooldown(targetHost, proxyUrl, ttlMs = PROXY_HOST_COOLDOWN_DEFAULT_MS, scope = "default") {
  if (!targetHost || !proxyUrl) return;
  const key = cooldownKey(targetHost, proxyUrl, scope);
  if (!key) return;
  const now = Date.now();
  const clampedMs = Math.min(
    PROXY_HOST_COOLDOWN_MAX_MS,
    Math.max(PROXY_HOST_COOLDOWN_MIN_MS, Number(ttlMs) || PROXY_HOST_COOLDOWN_DEFAULT_MS)
  );
  if (proxyHostCooldowns.size >= PROXY_HOST_COOLDOWN_MAX_ENTRIES) {
    for (const [k, exp] of proxyHostCooldowns) {
      if (exp <= now) proxyHostCooldowns.delete(k);
    }
    if (proxyHostCooldowns.size >= PROXY_HOST_COOLDOWN_MAX_ENTRIES) {
      proxyHostCooldowns.delete(proxyHostCooldowns.keys().next().value);
    }
  }
  proxyHostCooldowns.delete(key);
  proxyHostCooldowns.set(key, now + clampedMs);
}

function clearProxyHostCooldown(targetHost, proxyUrl, scope = "default") {
  if (!targetHost || !proxyUrl) return;
  const key = cooldownKey(targetHost, proxyUrl, scope);
  if (key) proxyHostCooldowns.delete(key);
}

function clearProxyCooldownForAllHosts(proxyUrl) {
  const id = proxyIdentityKey(proxyUrl);
  if (!id) return;
  const suffix = `\0${id}`;
  for (const key of proxyHostCooldowns.keys()) {
    if (key.endsWith(suffix)) {
      proxyHostCooldowns.delete(key);
    }
  }
  for (const [pKey, entry] of poolLastExhausted.entries()) {
    if (entry?.proxyKeys?.has(id)) {
      poolLastExhausted.delete(pKey);
    }
  }
}

function resolveCooldownMsForStatus(res) {
  const retryAfterRaw = res?.headers?.get?.("retry-after");
  if (retryAfterRaw != null && String(retryAfterRaw).trim() !== "") {
    const secs = Number(String(retryAfterRaw).trim());
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(PROXY_HOST_COOLDOWN_MAX_MS, Math.max(PROXY_HOST_COOLDOWN_MIN_MS, secs * 1000));
    }
  }
  return res?.status >= 500 ? PROXY_HOST_COOLDOWN_ERROR_MS : PROXY_HOST_COOLDOWN_DEFAULT_MS;
}

// Lightweight in-memory latest live latency per proxy pool id (merged with
// SQLite health-check latency by GET /api/proxy-pools so live traffic never
// adds SQLite writes to the hot path).
const LIVE_LATENCY_MAX_ENTRIES = 2000;
function getLiveLatencyStore() {
  if (!(globalThis.__trouterProxyLatency instanceof Map)) {
    globalThis.__trouterProxyLatency = new Map();
  }
  return globalThis.__trouterProxyLatency;
}

export function recordLiveProxyLatency(poolId, latencyMs, source = "live") {
  const id = normalizeString(poolId);
  const ms = Math.round(Number(latencyMs));
  if (!id || !Number.isFinite(ms) || ms < 0) return;
  const store = getLiveLatencyStore();
  if (store.size >= LIVE_LATENCY_MAX_ENTRIES && !store.has(id)) {
    store.delete(store.keys().next().value);
  }
  store.delete(id);
  store.set(id, { ms, at: new Date().toISOString(), source });
}

export function resetProxyHostCooldownsForTests() {
  proxyHostCooldowns.clear();
  inFlightPoolProbes.clear();
  poolLastExhausted.clear();
  if (globalThis.__trouterProxyLatency instanceof Map) {
    globalThis.__trouterProxyLatency.clear();
  }
  if (globalThis.__trouterProxyRoutingLatency instanceof Map) {
    globalThis.__trouterProxyRoutingLatency.clear();
  }
}

export function resetDirectDispatchersForTests() {
  directDispatchers.clear();
  proxyDispatchers.clear();
}

// ─── TLS fingerprinting via got-scraping (browser-like JA3) ───────────────
// Disabled: not in use. Kept commented for future re-enable.
// Restore the original block to re-enable per-host JA3 spoofing.
/*
let _gotScraping = null;
let _gotScrapingChecked = false;
const _gotScrapingLoggedHosts = new Set();

async function getGotScraping() {
  if (_gotScrapingChecked) return _gotScraping;
  _gotScrapingChecked = true;
  try {
    const mod = await import("got-scraping");
    _gotScraping = typeof mod.gotScraping === "function" ? mod.gotScraping : null;
    if (_gotScraping) dbg("TLS", "got-scraping loaded (browser-like JA3 enabled)");
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping unavailable, falling back to native fetch: ${e.message}`);
    _gotScraping = null;
  }
  return _gotScraping;
}

async function gotScrapingFetch(url, options) {
  const gs = await getGotScraping();
  if (!gs) return null;

  const method = (options.method || "GET").toUpperCase();
  const headersInit = options.headers || {};
  const headers = headersInit instanceof Headers
    ? Object.fromEntries(headersInit.entries())
    : { ...headersInit };

  return new Promise((resolve, reject) => {
    let settled = false;
    const stream = gs.stream({
      url,
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : options.body,
      throwHttpErrors: false,
      retry: { limit: 0 },
      timeout: { request: undefined },
      followRedirect: false,
      decompress: true,
    });

    if (options.signal) {
      const onAbort = () => { try { stream.destroy(new Error("aborted")); } catch { } };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    stream.once("response", (res) => {
      if (settled) return;
      settled = true;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) v.forEach((x) => resHeaders.append(k, String(x)));
        else if (v != null) resHeaders.set(k, String(v));
      }
      const body = Readable.toWeb(stream);
      resolve(new Response(body, { status: res.statusCode, statusText: res.statusMessage || "", headers: resHeaders }));
    });

    stream.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function tryGotScrapingFetch(url, options) {
  try {
    const res = await gotScrapingFetch(url, options);
    if (res) {
      try {
        const host = new URL(typeof url === "string" ? url : url.toString()).hostname;
        if (!_gotScrapingLoggedHosts.has(host)) {
          _gotScrapingLoggedHosts.add(host);
          dbg("TLS", `using got-scraping for ${host}`);
        }
      } catch { }
    }
    return res;
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping request failed, fallback to native fetch: ${e.message}`);
    return null;
  }
}
*/

// DNS cache — use Map to avoid prototype pollution via malformed hostnames
const DNS_CACHE = new Map();
const TLS_CERT_ERRORS = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function isTlsCertError(err) {
  const code = err?.cause?.code || err?.code;
  return TLS_CERT_ERRORS.has(code);
}
const MITM_BYPASS_HOSTS = [
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "api.individual.githubcopilot.com",
  "q.us-east-1.amazonaws.com",
  "codewhisperer.us-east-1.amazonaws.com",
  "api2.cursor.sh",
];
const GOOGLE_DNS_SERVERS = ["8.8.8.8", "8.8.4.4"];
const HTTPS_PORT = 443;
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/**
 * Resolve real IP using Google DNS (bypass system DNS)
 */
async function resolveRealIP(hostname) {
  const cached = DNS_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiry) return cached.ip;

  try {
    const dns = await import("dns");
    const { promisify } = await import("util");
    const resolver = new dns.Resolver();
    resolver.setServers(GOOGLE_DNS_SERVERS);
    const resolve4 = promisify(resolver.resolve4.bind(resolver));
    const addresses = await resolve4(hostname);
    DNS_CACHE.set(hostname, { ip: addresses[0], expiry: Date.now() + MEMORY_CONFIG.dnsCacheTtlMs });
    return addresses[0];
  } catch (error) {
    console.warn(`[ProxyFetch] DNS resolve failed for ${hostname}:`, error.message);
    return null;
  }
}

/**
 * Check if request should bypass MITM DNS redirect
 */
function shouldBypassMitmDns(url) {
  try {
    const hostname = new URL(url).hostname;
    return MITM_BYPASS_HOSTS.some(host => hostname.includes(host));
  } catch { return false; }
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;

  let hostname;
  try { hostname = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  const patterns = noProxy.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

/**
 * Get proxy URL from environment
 */
function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  let protocol;
  try { protocol = new URL(targetUrl).protocol; } catch { return null; }

  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy;
  }

  return process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy;
}

/**
 * Normalize proxy URL (allow host:port)
 */
function normalizeProxyUrl(proxyUrl) {
  const normalizedInput = normalizeString(proxyUrl);
  if (!normalizedInput) return null;

  try {

    new URL(normalizedInput);
    return normalizedInput;
  } catch {
    // Allow "127.0.0.1:7890" style values
    return `http://${normalizedInput}`;
  }
}

/** scheme://host:port only — never credentials. */
function safeProxyHost(proxyUrl) {
  try {
    const parsed = new URL(String(proxyUrl));
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "unparseable-proxy-url";
  }
}

/** Destination host only, never the full URL (which may carry a query/path). */
function safeTargetHost(url) {
  try {
    return new URL(typeof url === "string" ? url : url.toString()).host;
  } catch {
    return "unparseable-url";
  }
}

export function resolveConnectionProxyUrl(targetUrl, proxyOptions) {
  const enabled = proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (!enabled) return null;

  const proxyUrlRaw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!proxyUrlRaw) return null;

  const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
  if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  return normalizeProxyUrl(proxyUrlRaw);
}

// Node 22 / OpenSSL 3.6 sends the PQ-hybrid X25519MLKEM768 group by default,
// which some ISP DPI resets; classical groups pass, with NIST fallbacks for older servers.
const TLS_ECDH_CURVE = process.env.TROUTER_TLS_ECDH_CURVE || process.env.NINEROUTER_TLS_ECDH_CURVE || "X25519:P-256:P-384";

// autoSelectFamilyAttemptTimeout = happy eyeballs (RFC 8305): race both address
// families, fall over in 250ms — replaces the old global ipv4first flag, which fixed
// one broken-family network by breaking the other (see claude-code#20240).
// requestTls must stay TLS-options-only (connect-level options belong in `connect`).
const EYEBALLS_CONNECT = { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 };
function buildConnectOptions(insecure) {
  return { ...EYEBALLS_CONNECT, ecdhCurve: TLS_ECDH_CURVE, ...(insecure ? { rejectUnauthorized: false } : {}) };
}

function evictOldest(cacheMap) {
  if (cacheMap.size >= MEMORY_CONFIG.proxyDispatchersMaxSize) {
    const [oldKey, oldDispatcher] = cacheMap.entries().next().value || [];
    if (oldKey) {
      try {
        if (typeof oldDispatcher.close === "function") oldDispatcher.close();
        else if (typeof oldDispatcher.destroy === "function") oldDispatcher.destroy();
      } catch {}
      cacheMap.delete(oldKey);
    }
  }
}

async function getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout) {
  const cached = directDispatchers.get(key);
  if (cached) return cached;
  const { Agent } = await import("undici");
  evictOldest(directDispatchers);
  const agent = new Agent({
    connect: buildConnectOptions(insecure),
    keepAliveTimeout,
    keepAliveMaxTimeout,
  });
  directDispatchers.set(key, agent);
  return agent;
}

export function getDirectDispatcher(insecure = false) {
  const { keepAliveTimeout, keepAliveMaxTimeout } = resolveKeepAliveTimeouts();
  const key = `direct::${insecure ? "insecure" : "secure"}::${keepAliveTimeout}::${keepAliveMaxTimeout}`;
  return getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout);
}

export function getFreshRetryDispatcher(insecure = false) {
  const key = `fresh::${insecure ? "insecure" : "secure"}`;
  return getOrCreateDirectAgent(
    key,
    insecure,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS
  );
}

/**
 * Create proxy or direct dispatcher lazily (undici-compatible)
 */
async function getDispatcher(proxyUrl, insecure = false, forceFreshSocket = false) {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) {
    return forceFreshSocket ? getFreshRetryDispatcher(insecure) : getDirectDispatcher(insecure);
  }

  const key = `${normalized}::${insecure ? "insecure" : "secure"}`;
  if (!proxyDispatchers.has(key)) {
    evictOldest(proxyDispatchers);
    const { ProxyAgent } = await import("undici");
    const dispatcher = new ProxyAgent({
      uri: normalized,
      connect: EYEBALLS_CONNECT,
      requestTls: { ecdhCurve: TLS_ECDH_CURVE, ...(insecure ? { rejectUnauthorized: false } : {}) },
    });
    proxyDispatchers.set(key, dispatcher);
  }

  return proxyDispatchers.get(key);
}
/**
 * Evict and close cached proxy dispatcher on IP rotation so keep-alive connections
 * don't remain pinned to the old exit IP.
 */
export function evictProxyDispatcher(proxyUrl) {
  if (!proxyUrl) return;
  const normalized = normalizeProxyUrl(proxyUrl);
  clearProxyCooldownForAllHosts(normalized || proxyUrl);
  for (const [key, dispatcher] of proxyDispatchers.entries()) {
    if (key.startsWith(`${normalized || "direct"}::`)) {
      try {
        if (typeof dispatcher.close === "function") dispatcher.close();
        else if (typeof dispatcher.destroy === "function") dispatcher.destroy();
      } catch {}
      proxyDispatchers.delete(key);
    }
  }
  try {
    import(/* webpackIgnore: true */ "../services/opencodeTlsClient.js").then((m) => m.resetOpencodeTlsSession(proxyUrl)).catch(() => {});
  } catch {}
}

import { triggerBackgroundRotate, noteFailureRange, isProxyBadOrRefreshing } from "./proxyRotator.js";
export { triggerBackgroundRotate, noteFailureRange, isProxyBadOrRefreshing };

function isBodyReplaySafe(body) {
  return !(body && typeof body.getReader === "function" && body.locked);
}

export async function fetchWithTlsFallback(url, options = {}, proxyUrl = null, forceFreshSocket = false) {
  const fresh = forceFreshSocket === true || options?.forceFreshSocket === true;
  try {
    // Protocol adapters may need Node's HTTP/1 transport on the direct path,
    // or custom TLS impersonation (wreq-js) even when routed through a proxy.
    const directOpts = fresh ? { ...options, forceFreshSocket: true } : options;
    if (!proxyUrl && options.directFetch) return await options.directFetch(url, directOpts);
    if (options.directFetch && options.proxyAwareDirectFetch) {
      return await options.directFetch(url, { ...directOpts, _proxyUrl: proxyUrl }, proxyUrl);
    }
    const dispatcher = await getDispatcher(proxyUrl, false, fresh);
    // Resolve at call time: a test may have replaced globalThis.fetch with a
    // mock after this module loaded, and only our own patched instances must
    // be skipped (see isOwnPatchedFetch).
    const callOptions = dispatcher ? { ...options, dispatcher, _proxyUrl: proxyUrl, _inProxyAware: true } : { ...options, _inProxyAware: true };
    return await resolveBaseFetch()(url, callOptions);
  } catch (err) {
    const isStrictSsl = options.strictTls === true || process.env.STRICT_SSL === "true" || process.env.STRICT_SSL === "1";
    if (!isStrictSsl && isTlsCertError(err)) {
      if (!isBodyReplaySafe(options.body)) {
        throw err;
      }
      // ponytail: in-memory insecure agent fallback for self-signed MITM corporate/antivirus certs
      console.warn(`[ProxyFetch] TLS cert verification failed (${err.cause?.code || err.code}), retrying with insecure TLS: ${url}`);
      const insecureDispatcher = await getDispatcher(proxyUrl, true, fresh);
      return await resolveBaseFetch()(url, { ...options, dispatcher: insecureDispatcher, _proxyUrl: proxyUrl, _inProxyAware: true });
    }

    // Stale keep-alive recovery: a pooled socket died before returning headers. Replay
    // once on the fresh-socket dispatcher instead of waiting out the connect timeout.
    if (
      !proxyUrl
      && !fresh
      && !options.directFetch
      && !options.signal?.aborted
      && isBodyReplaySafe(options.body)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
    ) {
      dbg("FETCH", `stale keep-alive socket (${err.cause?.code || err.code || err.message}), retrying on fresh socket: ${url}`);
      return await fetchWithTlsFallback(url, options, proxyUrl, true);
    }
    throw err;
  }
}

/**
 * Create HTTPS request with manual socket connection (bypass DNS)
 */
async function createBypassRequest(parsedUrl, realIP, options) {
  const httpsModule = await import("https");
  const netModule = await import("net");
  // CJS modules expose exports via .default in ESM dynamic import context
  const https = httpsModule.default ?? httpsModule;
  const net = netModule.default ?? netModule;

  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    // Every exit path clears the timer and detaches the abort listener so a
    // completed request never fires a late abort into a closed socket.
    let settled = false;
    let timer = null;
    const onAbort = () => finish(new Error("fetch connect timeout"));
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { options.signal?.removeEventListener?.("abort", onAbort); } catch {}
      try { socket.destroy(); } catch {}
      if (err) reject(err);
    };

    // This path bypasses undici entirely, so nothing else bounds it: without
    // these three timers a socket that connects but never answers holds the
    // request forever.
    const timeoutMs = options.connectTimeoutMs || 60000;
    timer = setTimeout(() => finish(new Error("fetch connect timeout")), timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) return finish(new Error("aborted"));
      try { options.signal.addEventListener("abort", onAbort, { once: true }); } catch {}
    }
    socket.setTimeout(timeoutMs, () => finish(new Error("fetch connect timeout")));

    socket.connect(HTTPS_PORT, realIP, () => {
      const reqOptions = {
        socket,
        servername: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || "POST",
        headers: {
          ...options.headers,
          Host: parsedUrl.hostname,
        },
      };

      const req = https.request(reqOptions, (res) => {
        if (settled) { try { res.destroy(); } catch {} return; }
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        try { options.signal?.removeEventListener?.("abort", onAbort); } catch {}
        const response = {
          ok: res.statusCode >= HTTP_SUCCESS_MIN && res.statusCode < HTTP_SUCCESS_MAX,
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: new Map(Object.entries(res.headers)),
          body: Readable.toWeb(res),
          text: async () => {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            return Buffer.concat(chunks).toString();
          },
          json: async () => JSON.parse(await response.text()),
        };
        resolve(response);
      });

      req.setTimeout(timeoutMs, () => { try { req.destroy(new Error("fetch connect timeout")); } catch {} });
      req.on("error", (err) => finish(err));
      if (options.body) {
        req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
      }
      req.end();
    });

    socket.on("error", (err) => finish(err));
  });
}

// ─── Per-response proxy provenance ─────────────────────────────────
// The dashboard has to answer "which proxy did THIS request use?", and the
// answer only exists here: the pool is chosen per attempt inside
// proxyAwareFetch and a failed candidate rotates mid-request, so the resolved
// config is not the proxy that carried the bytes.
//
// The tagging mechanism itself lives in ./proxyProvenance.js on purpose — the
// recorder imports it directly, so the dozens of tests that mock this module
// with only { proxyAwareFetch } cannot break it. Re-exported here for callers
// that already reach through proxyFetch.
export { tagProxyUsed, getResponseProxyInfo, tagProxyFailure, getProxyFailureInfo } from "./proxyProvenance.js";

function describeProxyCandidate(candidate, proxyOptions, extra = {}) {
  const proxyUrl = normalizeString(candidate?.proxyUrl);
  const relayUrl = normalizeString(candidate?.vercelRelayUrl);
  const pool = candidate?.proxyPool || proxyOptions?.proxyPool || null;
  const resolvedUrl = proxyUrl || relayUrl;
  if (!resolvedUrl || resolvedUrl === "direct") {
    return { proxied: false, ...extra };
  }
  return {
    proxied: true,
    poolId: normalizeString(candidate?.id) || normalizeString(proxyOptions?.proxyPoolId) || null,
    poolName: normalizeString(candidate?.name) || normalizeString(pool?.name) || null,
    host: safeProxyHost(resolvedUrl),
    type: relayUrl ? (pool?.type || "relay") : (pool?.type || "http"),
    rotateLink: Boolean(candidate?.rotateLink || pool?.rotateLink || pool?.rotateUrl),
    ...extra,
  };
}

function isProxyActiveForProvider(proxyOptions) {
  if (!proxyOptions) return false;
  if (proxyOptions.proxyIntended === true) return true;
  if (proxyOptions.proxyIntended === false) return false;
  if (proxyOptions.source === "none") return false;

  const poolId = normalizeString(proxyOptions.proxyPoolId || proxyOptions.connectionProxyPoolId);
  const hasPoolId = !!poolId && poolId !== "__none__";
  const hasProxyUrl = !!normalizeString(proxyOptions.connectionProxyUrl || proxyOptions.url);
  const hasRelayUrl = !!normalizeString(proxyOptions.vercelRelayUrl);
  const isEnabled = proxyOptions.connectionProxyEnabled === true || proxyOptions.enabled === true;

  return hasPoolId || isEnabled || hasProxyUrl || hasRelayUrl;
}
// ─── Rotate-on-status policy ────────────────────────────────────────
// The list itself and its parser live in config/ so the dashboard control and
// this engine cannot drift apart. See open-sse/config/proxyRotateStatuses.js
// for why 400/404/422 are deliberately excluded from the default set.
import { DEFAULT_PROXY_ROTATE_STATUSES, resolveProxyRotateStatuses } from "../config/proxyRotateStatuses.js";

export { DEFAULT_PROXY_ROTATE_STATUSES, resolveProxyRotateStatuses };

function isRotatingCandidate(candidate) {
  return Boolean(
    candidate?.rotateLink ||
    candidate?.proxyPool?.rotateLink ||
    candidate?.proxyPool?.rotateUrl
  );
}

/**
 * Build the ordered candidate list for one request.
 *
 * Ordering is resolved upstream (buildCandidateProxies puts rotating pools
 * first for `proxySource === "both"`), so this function must NOT re-sort —
 * re-sorting here would silently override the operator's "rotating first" rule
 * and also override the bad-range demotion applied by the caller.
 */
function buildProxyCandidateList(proxyOptions, proxyUrl) {
  if (Array.isArray(proxyOptions?.candidateProxies) && proxyOptions.candidateProxies.length > 0) {
    return proxyOptions.candidateProxies.filter(
      (p) => p && (p.proxyUrl || p.vercelRelayUrl) && p.id !== "direct" && p.proxyUrl !== "direct"
    );
  }
  if (proxyUrl && proxyUrl !== "direct") {
    return [{
      id: normalizeString(proxyOptions?.proxyPoolId) || normalizeString(proxyOptions?.proxyPool?.id) || "",
      proxyUrl,
      rotateLink: proxyOptions?.proxyPool?.rotateLink || proxyOptions?.proxyPool?.rotateUrl || proxyOptions?.rotateLink || "",
      noProxy: proxyOptions?.noProxy || proxyOptions?.connectionNoProxy || "",
      strictProxy: proxyOptions?.strictProxy === true,
      proxyPool: proxyOptions?.proxyPool || null,
      vercelRelayUrl: proxyOptions?.vercelRelayUrl || "",
    }];
  }
  return [];
}

/**
 * Restart the rotation cycle after a second-pass success.
 *
 * The cursor lives in src/lib/network/connectionProxy.js, on the app side of the
 * boundary, so this is a soft call: if the module cannot be resolved (open-sse
 * bundled without it, a test harness, an older install) the request has still
 * succeeded and the only cost is that the next request may not start at the
 * head of the pool. Never throws.
 */
function resetRotationCycle(providerId) {
  if (!providerId) return;
  import(/* webpackIgnore: true */ "../../src/lib/network/connectionProxy.js")
    .then((m) => { try { m.resetProxyRotation?.(providerId); } catch { /* fail-open */ } })
    .catch(() => { /* fail-open */ });
}

function requestBodyStreams(body) {
  if (body && typeof body === "object") return body.stream === true;
  if (typeof body === "string") {
    try { return JSON.parse(body)?.stream === true; } catch { /* not JSON */ }
  }
  return false;
}

async function markProxyFirstTokenFailure(poolId, timeoutMs, opts = {}) {
  if (!poolId) return;
  try {
    const m = await import(/* webpackIgnore: true */ "../../src/lib/network/connectionProxy.js");
    await m.markProxyPoolFirstTokenTimeout?.(poolId, timeoutMs, opts);
  } catch { /* fail-open: bookkeeping must not break the request */ }
}

export async function proxyAwareFetch(url, options = {}, proxyOptions = null) {
  // Keep the spoofed Claude Code version current (new models require a minimum CLI version).
  // Refresh in the background: the request uses the version already known, so an
  // unreachable npm registry can never add latency to the chat path.
  if (hasClaudeCliHeader(options?.headers)) {
    void ensureClaudeCliVersion(rawFetch);
    options = { ...options, headers: applyClaudeCliVersion(options.headers) };
  }
  const targetUrl = typeof url === "string" ? url : url.toString();

  // Vercel relay: forward request via relay headers
  const vercelRelayUrl = normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const relayStartedAt = Date.now();
    const relayPoolId = normalizeString(proxyOptions?.proxyPoolId) || normalizeString(proxyOptions?.proxyPool?.id);
    const parsed = new URL(targetUrl);
    const baseHeaders = options.headers instanceof Headers
      ? Object.fromEntries(options.headers.entries())
      : { ...(options.headers || {}) };
    const relayHeaders = {
      ...baseHeaders,
      "x-relay-target": `${parsed.protocol}//${parsed.host}`,
      "x-relay-path": `${parsed.pathname}${parsed.search}`,
    };
    const relayRes = await resolveBaseFetch()(vercelRelayUrl, { ...options, headers: relayHeaders, _inProxyAware: true });
    if (relayPoolId) recordLiveProxyLatency(relayPoolId, Date.now() - relayStartedAt, "live");
    return tagProxyUsed(relayRes, {
      proxied: true,
      poolId: relayPoolId || null,
      poolName: normalizeString(proxyOptions?.proxyPool?.name) || null,
      host: safeProxyHost(vercelRelayUrl),
      type: proxyOptions?.proxyPool?.type || "relay",
      rotateLink: Boolean(proxyOptions?.proxyPool?.rotateLink || proxyOptions?.proxyPool?.rotateUrl),
    });
  }

  const connectionProxyUrl = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  const envProxyUrl = connectionProxyUrl ? null : normalizeProxyUrl(getEnvProxyUrl(targetUrl));
  const proxyUrl = connectionProxyUrl || envProxyUrl;
  const forceFreshSocket = proxyOptions?.forceFreshSocket === true || options?.forceFreshSocket === true;

  // Protocol adapters that own their transport (wreq-js TLS impersonation)
  // cannot use an undici dispatcher: they must drive the proxy themselves.
  // Only adapters that declare `proxyCapable` opt in — any other adapter
  // ignores the proxy URL and would leave over the direct interface, so they
  // keep the undici path below.
  //
  // The adapter is dispatched PER CANDIDATE inside the rotation loop below, not
  // once here. Returning after a single attempt was the reason a rotating pool
  // behind such an adapter never advanced: the first proxy answered 429, the
  // adapter path returned that 429 straight to the caller, and no other proxy
  // in the pool was ever tried.
  const adapterCapable = options?.directFetch?.proxyCapable === true;

  const isProxyActive = isProxyActiveForProvider(proxyOptions);

  // MITM DNS bypass: for known MITM-intercepted hosts, resolve real IP to avoid DNS spoof.
  // Adapters with a resolved proxy skip it: they own the tunnel, so the undici
  // dispatcher path here is not what carries their bytes.
  if (shouldBypassMitmDns(targetUrl) && !(proxyUrl && adapterCapable)) {
    let mitmFallbackReason = null;
    if (proxyUrl) {
      // Proxy resolves DNS externally (not affected by /etc/hosts) — use proxy directly
      const mitmStartedAt = Date.now();
      const mitmPoolId = normalizeString(proxyOptions?.proxyPoolId) || normalizeString(proxyOptions?.proxyPool?.id);
      try {
        const viaProxy = await fetchWithTlsFallback(url, options, proxyUrl, forceFreshSocket);
        if (mitmPoolId) recordLiveProxyLatency(mitmPoolId, Date.now() - mitmStartedAt, "live");
        return tagProxyUsed(viaProxy, describeProxyCandidate(
          { proxyUrl, proxyPool: proxyOptions?.proxyPool || null, id: mitmPoolId || proxyOptions?.proxyPoolId },
          proxyOptions,
          { type: "mitm-bypass" }
        ));
      } catch (proxyError) {
        if (mitmPoolId && !options.signal?.aborted) {
          recordLiveProxyLatency(mitmPoolId, Date.now() - mitmStartedAt, "live");
        }
        if (proxyOptions?.strictProxy === true) {
          throw tagProxyFailure(
            new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`),
            { strictProxy: true, reason: proxyError.message },
          );
        }
        if (isProxyActive && proxyOptions?.directActive === false) {
          throw tagProxyFailure(
            new Error(`[ProxyFetch] Proxy failed and this provider is configured for proxies only. Refusing direct bypass to prevent IP leak: ${proxyError.message}`),
            { directDisabled: true, reason: proxyError.message },
          );
        }
        console.warn(`[ProxyFetch] Proxy failed, falling back to direct bypass: ${proxyError.message}`);
        mitmFallbackReason = proxyError.message || "proxy failed";
      }
    }
    // No proxy resolved
    if (isProxyActive && proxyOptions?.directActive === false) {
      throw tagProxyFailure(
        new Error(`[ProxyFetch] Proxy is enabled for provider but none resolved; this provider never falls back to direct. Refusing direct MITM bypass to prevent IP leak.`),
        { directDisabled: true, reason: "proxy enabled but none resolved" },
      );
    }
    // No proxy configured, or Direct fallback allowed — manually resolve real IP to bypass DNS spoof
    try {
      const parsedUrl = new URL(targetUrl);
      const realIP = await resolveRealIP(parsedUrl.hostname);
      if (realIP) {
        const bypassRes = await createBypassRequest(parsedUrl, realIP, options);
        return tagProxyUsed(
          bypassRes,
          mitmFallbackReason
            ? { proxied: false, fallbackDirect: true, reason: mitmFallbackReason }
            : { proxied: false, direct: true, type: "mitm-bypass" },
        );
      }
    } catch (error) {
      console.warn(`[ProxyFetch] MITM bypass failed: ${error.message}`);
    }
  }

  // Ordered candidate pool for this request.
  //
  // buildProxyCandidateList preserves upstream ordering: buildCandidateProxies
  // already put rotating pools first for `proxySource === "both"`. The only
  // reordering applied here is a stable demotion of proxies whose exit range is
  // known-bad or currently mid-rotation — healthy candidates keep their
  // relative order, so the operator's "rotating first" rule survives.
  const targetHost = safeTargetHost(targetUrl);
  const cooldownScope = normalizeCooldownScope(proxyOptions, options);
  const scopeHostKey = targetHost ? `${cooldownScope}\0${targetHost}` : "";
  const rotateStrategy = normalizeString(proxyOptions?.rotateStrategy);
  const isRotationStrategy = rotateStrategy === "round-robin" || rotateStrategy === "random";
  const latencyAware = proxyOptions?.latencyAware === true
    || (proxyOptions?.latencyAware !== false && !isRotationStrategy);
  let candidateList = buildProxyCandidateList(proxyOptions, proxyUrl);
  const poolSetKey = candidateSetKey(candidateList);
  const poolProbeKey = scopeHostKey && poolSetKey ? `${scopeHostKey}\0${poolSetKey}` : scopeHostKey;
  let allCoolingDown = false;
  const unhealthyCandidates = new WeakSet();
  if (candidateList.length > 1) {
    const now = Date.now();
    const latencyStore = latencyAware ? getRoutingLatencyStore() : null;
    const withMeta = candidateList.map((c, idx) => {
      const pUrl = c.proxyUrl || c.vercelRelayUrl;
      const poolId = normalizeString(c.id) || normalizeString(c.proxyPool?.id);
      const liveEntry = poolId && latencyStore ? latencyStore.get(poolId) : null;
      const liveLatency = Number.isFinite(liveEntry?.ms) && liveEntry.ms >= 0 ? liveEntry.ms : null;
      const liveAt = liveEntry?.at ? Date.parse(liveEntry.at) : NaN;
      const rawDeclared = latencyAware ? (c.lastLatencyMs ?? c.proxyPool?.lastLatencyMs) : undefined;
      const declaredLatencyRaw = rawDeclared === null || rawDeclared === undefined || rawDeclared === "" ? NaN : Number(rawDeclared);
      const declaredLatency = Number.isFinite(declaredLatencyRaw) && declaredLatencyRaw >= 0 ? declaredLatencyRaw : null;
      const dbAtRaw = c.lastLatencyAt ?? c.proxyPool?.lastLatencyAt ?? c.lastTestedAt ?? c.proxyPool?.lastTestedAt;
      const dbAt = dbAtRaw ? Date.parse(dbAtRaw) : NaN;
      let latencyMs = null;
      if (liveLatency !== null && declaredLatency !== null) {
        if (Number.isFinite(liveAt) && Number.isFinite(dbAt)) {
          latencyMs = liveAt >= dbAt ? liveLatency : declaredLatency;
        } else {
          latencyMs = liveLatency;
        }
      } else if (liveLatency !== null) {
        latencyMs = liveLatency;
      } else if (declaredLatency !== null) {
        latencyMs = declaredLatency;
      }
      return {
        c,
        idx,
        bad: isProxyBadOrRefreshing(pUrl),
        coolExp: getProxyHostCooldownExpiry(targetHost, pUrl, now, cooldownScope),
        rotating: isRotatingCandidate(c),
        latencyMs,
      };
    });
    const preserveRotatingFirst = proxyOptions?.proxySource === "both";
    withMeta.sort((a, b) => {
      const aCool = a.coolExp > 0;
      const bCool = b.coolExp > 0;
      if (a.bad !== b.bad) return a.bad ? 1 : -1;
      if (aCool !== bCool) return aCool ? 1 : -1;
      if (aCool && bCool && a.coolExp !== b.coolExp) return a.coolExp - b.coolExp;
      if (preserveRotatingFirst && a.rotating !== b.rotating) {
        return a.rotating ? -1 : 1;
      }
      if (latencyAware) {
        // Coarse 250ms buckets keep ordering strictly transitive, prevent jitter
        // (0ms vs 1ms) from scrambling stable pools, and keep unmeasured proxies
        // in bucket 0 so a brand-new or skipped proxy is never starved.
        const aBucket = a.latencyMs !== null ? Math.floor(a.latencyMs / 250) : 0;
        const bBucket = b.latencyMs !== null ? Math.floor(b.latencyMs / 250) : 0;
        if (aBucket !== bBucket) return aBucket - bBucket;
      }
      return a.idx - b.idx;
    });
    allCoolingDown = withMeta.every((m) => m.coolExp > 0);
    for (const m of withMeta) {
      if (m.bad || m.coolExp > 0) unhealthyCandidates.add(m.c);
    }
    candidateList = withMeta.map((m) => m.c);
  }

  // Single-flight probe gate: when every proxy is cooling down or the pool
  // was just exhausted (cooldown just expired), allow only ONE request to
  // probe up to ALL_COOLED_DOWN_PROBE_LIMIT candidates; concurrent callers
  // fail-fast immediately so combo/model fallback never triggers a thundering herd.
  const exhaustedEntry = poolProbeKey ? getPoolExhausted(poolProbeKey) : null;
  const isPoolExhausted = poolProbeKey && (allCoolingDown || Boolean(exhaustedEntry));
  const fullPoolProxyKeys = new Set(
    candidateList.map((c) => proxyIdentityKey(c?.proxyUrl || c?.vercelRelayUrl || "")).filter(Boolean)
  );
  let acquiredSingleFlightProbe = false;
  if (candidateList.length > 1 && isPoolExhausted) {
    if (inFlightPoolProbes.has(poolProbeKey)) {
      const prev = exhaustedEntry || {};
      const reason = prev.uniformStatus
        ? `HTTP ${prev.uniformStatus} (pool probe already in flight)`
        : (prev.lastStatus ? `HTTP ${prev.lastStatus} (pool probe already in flight)` : "pool probe already in flight");
      throw tagProxyFailure(
        new Error(`[ProxyFetch] Skipping duplicate probe; another request is probing ${targetHost}: ${reason}`),
        {
          singleFlightSkipped: true,
          candidateCount: 0,
          reason,
          lastStatus: prev.lastStatus ?? null,
          uniformStatus: prev.uniformStatus ?? null,
          ...(prev.retryAfter ? { retryAfter: prev.retryAfter } : {}),
        },
      );
    }
    inFlightPoolProbes.set(poolProbeKey, true);
    acquiredSingleFlightProbe = true;
    if (candidateList.length > ALL_COOLED_DOWN_PROBE_LIMIT) {
      candidateList = candidateList.slice(0, ALL_COOLED_DOWN_PROBE_LIMIT);
    }
  }

  if (candidateList.length > 0) {
    try {
    // Which statuses mean "this exit is spent, move on". Operator-configurable
    // per provider; the default set is 429/403/502/503.
    const rotateStatuses = resolveProxyRotateStatuses(proxyOptions?.proxyRotateStatuses);
    const providerId = normalizeString(proxyOptions?.providerId) || normalizeString(options?.providerId);
    const declaredFirstTokenMs = Number(proxyOptions?.proxyFallbackTimeoutMs);
    const firstTokenTimeoutMs = Number.isFinite(declaredFirstTokenMs) && declaredFirstTokenMs > 0
      ? declaredFirstTokenMs
      : 0;
    const declaredHedgeDelayMs = Number(proxyOptions?.hedgeDelayMs ?? options?.hedgeDelayMs);
    const hedgeDelayMs = Number.isFinite(declaredHedgeDelayMs) && declaredHedgeDelayMs > 0
      ? declaredHedgeDelayMs
      : 0;

    let lastError = null;
    let lastResponse = null;
    let lastRetryAfter = null;
    let hadTransportError = false;
    let hitPhaseDeadline = false;
    let hadNonLocalFailure = false;
    let maxCooldownMs = 0;
    const observedStatuses = [];
    // Only proxies that actually had a rotate link were asked to change their
    // exit IP, so only those have new state worth a second look. A static
    // proxy failed for its reason; retrying it unchanged would just burn the
    // same timeout twice.
    const rotatedCandidates = [];

    // One budget per pass, sliced per candidate. Sharing the caller's single
    // connect signal made every candidate after the first abort instantly (the
    // pool never actually rotated); a fresh full 60s per candidate would
    // instead cost N×60s for one attempt. Split the same budget so live
    // candidates get a real chance and the phase as a whole still ends inside
    // the caller's connect timeout.
    // base.js passes the provider's own connect timeout in options; keep the
    // proxyOptions spelling for callers that set it there.
    const declaredConnectMs = Number.isFinite(options?.connectTimeoutMs)
      ? options.connectTimeoutMs
      : proxyOptions?.connectTimeoutMs;
    const phaseBudgetMs = Number.isFinite(declaredConnectMs) ? declaredConnectMs : FETCH_CONNECT_TIMEOUT_MS;

    const executeCandidateFetch = (candidate, candidateOptions, curProxyUrl) => {
      if (candidate.vercelRelayUrl) {
        const parsed = new URL(targetUrl);
        const baseHeaders = options.headers instanceof Headers
          ? Object.fromEntries(options.headers.entries())
          : { ...(options.headers || {}) };
        const relayHeaders = {
          ...baseHeaders,
          "x-relay-target": `${parsed.protocol}//${parsed.host}`,
          "x-relay-path": `${parsed.pathname}${parsed.search}`,
        };
        return resolveBaseFetch()(candidate.vercelRelayUrl, { ...candidateOptions, headers: relayHeaders, _inProxyAware: true });
      }
      if (adapterCapable) {
        // Transport-owning adapter (wreq-js TLS impersonation): it must
        // drive the proxy itself, so hand it THIS candidate's URL.
        return options.directFetch(
          url,
          { ...candidateOptions, proxyUrl: curProxyUrl, ...(forceFreshSocket ? { forceFreshSocket: true } : {}) },
          curProxyUrl
        );
      }
      return fetchWithTlsFallback(url, candidateOptions, curProxyUrl, forceFreshSocket);
    };

    const runPass = async (candidates, pass) => {
      const phaseDeadline = Date.now() + phaseBudgetMs;
      // First-token fallback only makes sense when there is another proxy to
      // move to, and only for streaming requests: a non-streaming generation
      // has no first token, so its first byte is the whole answer.
      const requestStreams = options?.stream === true || requestBodyStreams(options?.body);
      const firstTokenFallbackEnabled = firstTokenTimeoutMs > 0 && candidates.length > 1;

      for (let i = 0; i < candidates.length; i++) {
        if (options.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        // The whole phase budget is shared; once it is spent, stop instead of
        // aborting an untried candidate and wrongly marking it as failed.
        if (Date.now() >= phaseDeadline) {
          hitPhaseDeadline = true;
          break;
        }
        const candidate = candidates[i];
        const curProxyUrl = normalizeString(candidate.proxyUrl);
        const curRotateLink = candidate.rotateLink || candidate.proxyPool?.rotateLink || candidate.proxyPool?.rotateUrl || "";
        const attemptStartedAt = Date.now();

        // Check noProxy for this candidate
        if (candidate.noProxy && shouldBypassByNoProxy(targetUrl, candidate.noProxy)) {
          continue;
        }

        // Slice what is left across the candidates that remain: handing the
        // first one the whole budget starves the rest and makes rotation a
        // no-op again, which is the bug this phase budget exists to avoid.
        const remaining = phaseDeadline - Date.now();
        const leftCandidates = Math.max(1, candidates.length - i);
        const sliceMs = Math.max(5000, Math.floor(remaining / leftCandidates));
        const candidateBudgetMs = Math.min(remaining, sliceMs);
        // The provider's first-token budget also bounds connect + headers for
        // this candidate, so a slow handshake switches just as a slow model.
        const effectiveBudgetMs = firstTokenFallbackEnabled && requestStreams
          ? Math.min(candidateBudgetMs, firstTokenTimeoutMs)
          : candidateBudgetMs;
        const firstTokenBoundIsBinding = firstTokenFallbackEnabled && requestStreams && firstTokenTimeoutMs <= candidateBudgetMs;
        const cutByPhaseDeadline = remaining < sliceMs && (!firstTokenFallbackEnabled || !requestStreams || remaining < firstTokenTimeoutMs);

        const makeCandidateAttempt = (
          cand,
          candIdx,
          budgetOverrideMs = effectiveBudgetMs,
          boundByFirstToken = firstTokenBoundIsBinding,
          cutByDeadline = cutByPhaseDeadline,
        ) => {
          const ctrl = new AbortController();
          const onOuterAbort = () => { try { ctrl.abort(new Error("aborted")); } catch { /* already */ } };
          if (options.signal) {
            if (options.signal.aborted) { try { ctrl.abort(new Error("aborted")); } catch { /* already */ } }
            else { try { options.signal.addEventListener("abort", onOuterAbort, { once: true }); } catch { /* noop */ } }
          }
          let timedOut = false;
          let timedOutByFirstToken = false;
          const clampedBudgetMs = Math.max(0, Number(budgetOverrideMs) || 0);
          const timer = setTimeout(() => {
            timedOut = true;
            timedOutByFirstToken = boundByFirstToken;
            try { ctrl.abort(new Error("fetch connect timeout")); } catch { /* already */ }
          }, clampedBudgetMs);
          const release = (keepAbort = false) => {
            clearTimeout(timer);
            if (!keepAbort) {
              try { options.signal?.removeEventListener?.("abort", onOuterAbort); } catch { /* noop */ }
            }
          };
          return {
            cand,
            candIdx,
            proxyUrl: normalizeString(cand.proxyUrl),
            rotateLink: cand.rotateLink || cand.proxyPool?.rotateLink || cand.proxyPool?.rotateUrl || "",
            startedAt: Date.now(),
            ctrl,
            release,
            cutByPhaseDeadline: cutByDeadline,
            get timedOut() { return timedOut; },
            get timedOutByFirstToken() { return timedOutByFirstToken; },
          };
        };

        const rememberRotated = (cand = candidate) => {
          if (pass !== 0) return;
          if (!isRotatingCandidate(cand)) return;
          if (rotatedCandidates.some((c) => (c.id && c.id === cand.id) || c.proxyUrl === cand.proxyUrl)) return;
          rotatedCandidates.push(cand);
        };

        const handleRotateStatus = (att, res) => {
          hadNonLocalFailure = true;
          observedStatuses.push(res.status);
          const ra = res?.headers?.get?.("retry-after");
          if (ra) lastRetryAfter = ra;
          if (!att.rotateLink) {
            const cdMs = resolveCooldownMsForStatus(res);
            if (cdMs > maxCooldownMs) maxCooldownMs = cdMs;
            markProxyHostCooldown(targetHost, att.proxyUrl || att.cand.vercelRelayUrl, cdMs, cooldownScope);
          }
          if (att.rotateLink) {
            triggerBackgroundRotate(att.rotateLink, att.proxyUrl, att.cand.proxyPool || att.cand);
          }
          rememberRotated(att.cand);
          lastResponse = res;
          try { att.ctrl.abort(); } catch { /* already */ }
          att.release();
          const nextIdx = att.candIdx + 2;
          console.warn(`[ProxyFetch] Proxy HTTP ${res.status} on ${att.proxyUrl}${att.rotateLink ? " (rotate triggered)" : ""}, ${nextIdx <= candidates.length ? `moving to next candidate proxy (${nextIdx}/${candidates.length})` : `no candidate left in pass ${pass + 1}`}`);
        };

        const handleAttemptError = async (att, proxyError) => {
          att.release();
          if (options.signal?.aborted) throw proxyError;
          hadTransportError = true;
          lastError = proxyError;
          const isSharedBudgetExpiry = (
            (proxyError?.ttftRungExhausted === true && proxyError?.proxyFirstTokenTimeout !== true) ||
            (att.timedOut && att.cutByPhaseDeadline)
          );
          const isLocalDepError = proxyError?.name === "OpencodeTlsUnavailableError";
          if (!isSharedBudgetExpiry && !isLocalDepError) {
            hadNonLocalFailure = true;
          }
          const candidatePoolId = normalizeString(att.cand.id) || normalizeString(att.cand.proxyPool?.id);
          if (candidatePoolId && !isSharedBudgetExpiry && !isLocalDepError) {
            recordLiveProxyLatency(candidatePoolId, Date.now() - att.startedAt, "live");
          }
          if (!att.rotateLink && !isSharedBudgetExpiry && !isLocalDepError) {
            if (PROXY_HOST_COOLDOWN_ERROR_MS > maxCooldownMs) maxCooldownMs = PROXY_HOST_COOLDOWN_ERROR_MS;
            markProxyHostCooldown(targetHost, att.proxyUrl || att.cand.vercelRelayUrl, PROXY_HOST_COOLDOWN_ERROR_MS, cooldownScope);
          }
          const isFirstTokenTimeout = firstTokenFallbackEnabled && (
            proxyError?.proxyFirstTokenTimeout === true ||
            (att.timedOut && att.timedOutByFirstToken)
          );
          if (isFirstTokenTimeout) {
            const poolId = normalizeString(att.cand.id) || normalizeString(att.cand.proxyPool?.id);
            const phase = proxyError?.proxyFirstTokenTimeout === true ? "ttft" : "connect";
            if (phase === "ttft" && att.rotateLink) {
              // Rotating proxies are not persisted as testStatus="error" on
              // post-headers TTFT stall, so still demote them short-term in
              // memory for this host/scope and rotate in background.
              markProxyHostCooldown(targetHost, att.proxyUrl || att.cand.vercelRelayUrl, PROXY_HOST_COOLDOWN_DEFAULT_MS, cooldownScope);
              triggerBackgroundRotate(att.rotateLink, att.proxyUrl, att.cand.proxyPool || att.cand);
              rememberRotated(att.cand);
            }
            console.warn(`[ProxyFetch] Proxy first-token timeout on ${att.proxyUrl} (${firstTokenTimeoutMs}ms, phase=${phase}); moving to next candidate proxy`);
            await markProxyFirstTokenFailure(poolId, firstTokenTimeoutMs, { phase });
            return;
          }
          if (att.rotateLink) {
            triggerBackgroundRotate(att.rotateLink, att.proxyUrl, att.cand.proxyPool || att.cand);
          }
          rememberRotated(att.cand);
          if (att.candIdx + 1 < candidates.length && Date.now() < phaseDeadline) {
            const nextCandidate = candidates[att.candIdx + 1];
            const nextProxyUrl = nextCandidate.proxyUrl || nextCandidate.vercelRelayUrl;
            console.warn(`[ProxyFetch] Proxy failed (${proxyError.message}) on ${att.proxyUrl}, falling back to next active proxy ${nextProxyUrl} (${att.candIdx + 2}/${candidates.length})`);
          }
        };

        const finalizeWinner = async (att, res, headerLatencyMs = null) => {
          const isOkResponse = res && (res.ok ?? (res.status >= 200 && res.status < 300));
          const contentType = (res?.headers?.get?.("content-type") || "").toLowerCase();
          const responseStreams = contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson");
          if (firstTokenFallbackEnabled && isOkResponse && (requestStreams || responseStreams)) {
            const firstTokenRemaining = firstTokenTimeoutMs - (Date.now() - att.startedAt);
            const phaseRemaining = phaseDeadline - Date.now();
            const remainingBudget = Math.min(firstTokenRemaining, phaseRemaining);
            const gateBoundByFirstToken = firstTokenRemaining <= phaseRemaining;
            try {
              res = await gateFirstToken(res, remainingBudget, {
                provider: providerId || "proxy",
                rung: att.candIdx + 1,
                totalRungs: candidates.length,
              });
            } catch (gateError) {
              if (gateError?.ttftRungExhausted && gateBoundByFirstToken) {
                try { att.ctrl.abort(gateError); } catch { /* already */ }
                gateError.proxyFirstTokenTimeout = true;
              }
              throw gateError;
            }
          }
          clearProxyHostCooldown(targetHost, att.proxyUrl || att.cand.vercelRelayUrl, cooldownScope);
          if (poolProbeKey) poolLastExhausted.delete(poolProbeKey);
          if (headerLatencyMs !== null && isOkResponse && (requestStreams || responseStreams)) {
            const winnerPoolId = normalizeString(att.cand.id) || normalizeString(att.cand.proxyPool?.id);
            if (winnerPoolId) recordRoutingProxyLatency(winnerPoolId, headerLatencyMs);
          }
          const via = res?.headers?.get?.("x-9r-proxy-via");
          dbg("PROXY", `PROXY ROUTING VERIFIED | ${safeTargetHost(targetUrl)} | transport=${adapterCapable && !att.cand.vercelRelayUrl ? "adapter" : "undici"} | proxy=${via || safeProxyHost(att.proxyUrl)} | status=${res?.status}`);
          return {
            res: tagProxyUsed(res, describeProxyCandidate(att.cand, proxyOptions, {
              attempts: att.candIdx + 1,
              candidateCount: candidates.length,
              pass: pass + 1,
            })),
          };
        };

        // Pre-header hedged request: when enabled and a healthy second candidate
        // exists (not bypassed by noProxy), fire candidate i+1 if candidate i has
        // not returned headers within hedgeDelayMs. First non-rotate response
        // wins; the loser is aborted immediately before any body is consumed.
        const nextCand = i + 1 < candidates.length ? candidates[i + 1] : null;
        const canHedge = hedgeDelayMs > 0
          && requestStreams
          && !acquiredSingleFlightProbe
          && nextCand
          && !unhealthyCandidates.has(nextCand)
          && !(nextCand.noProxy && shouldBypassByNoProxy(targetUrl, nextCand.noProxy))
          && hedgeDelayMs < effectiveBudgetMs
          && !options.signal?.aborted;

        if (canHedge) {
          const primaryAtt = makeCandidateAttempt(candidate, i);
          const startLeg = (att) => executeCandidateFetch(att.cand, { ...options, signal: att.ctrl.signal }, att.proxyUrl)
            .then((res) => {
              att.release(true);
              const headerLatencyMs = Date.now() - att.startedAt;
              const poolId = normalizeString(att.cand.id) || normalizeString(att.cand.proxyPool?.id);
              if (poolId && !att.ctrl.signal.aborted) {
                recordLiveProxyLatency(poolId, headerLatencyMs, "live");
              }
              return { ok: true, att, res, headerLatencyMs };
            })
            .catch((error) => {
              att.release();
              return { ok: false, att, error };
            });

          const primaryPromise = startLeg(primaryAtt);
          let hedgeTimer = null;
          let hedgeLaunched = false;
          let hedgeAtt = null;
          let hedgePromise = null;

          const firstEvent = await new Promise((resolve) => {
            primaryPromise.then((settled) => {
              if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
              resolve({ type: "primary", settled });
            });
            hedgeTimer = setTimeout(() => {
              hedgeTimer = null;
              resolve({ type: "hedge" });
            }, hedgeDelayMs);
          });

          if (firstEvent.type === "primary") {
            const s = firstEvent.settled;
            if (s.ok) {
              if (s.res && rotateStatuses.includes(s.res.status)) {
                handleRotateStatus(s.att, s.res);
                continue;
              }
              try {
                return await finalizeWinner(s.att, s.res, s.headerLatencyMs);
              } catch (gateErr) {
                await handleAttemptError(s.att, gateErr);
                continue;
              }
            } else {
              await handleAttemptError(s.att, s.error);
              continue;
            }
          }

          if (!options.signal?.aborted) {
            const hedgeRemaining = phaseDeadline - Date.now();
            if (hedgeRemaining > 0) {
              hedgeLaunched = true;
              const hedgeBudgetMs = Math.max(0, Math.min(effectiveBudgetMs, hedgeRemaining));
              const hedgeBoundByFirstToken = firstTokenFallbackEnabled && requestStreams && firstTokenTimeoutMs <= hedgeRemaining && firstTokenTimeoutMs <= effectiveBudgetMs;
              const hedgeCutByDeadline = hedgeRemaining < effectiveBudgetMs && !hedgeBoundByFirstToken;
              hedgeAtt = makeCandidateAttempt(nextCand, i + 1, hedgeBudgetMs, hedgeBoundByFirstToken, hedgeCutByDeadline);
              hedgePromise = startLeg(hedgeAtt);
              i += 1; // Both i and i+1 are now in flight in this iteration.
            } else {
              // Event loop delayed past phaseDeadline; wait for primary only.
              const s = await primaryPromise;
              if (s.ok) {
                if (s.res && rotateStatuses.includes(s.res.status)) {
                  handleRotateStatus(s.att, s.res);
                  continue;
                }
                try {
                  return await finalizeWinner(s.att, s.res, s.headerLatencyMs);
                } catch (gateErr) {
                  await handleAttemptError(s.att, gateErr);
                  continue;
                }
              }
              await handleAttemptError(s.att, s.error);
              continue;
            }
          } else {
            try { primaryAtt.ctrl.abort(new Error("aborted")); } catch { /* already */ }
            primaryAtt.release();
            throw options.signal.reason instanceof Error
              ? options.signal.reason
              : Object.assign(new Error("aborted"), { name: "AbortError" });
          }

          if (hedgeLaunched) {
            const remainingLegs = [primaryPromise, hedgePromise];
            const legResults = new Map();
            let winner = null;
            const pending = new Set(remainingLegs);
            while (pending.size > 0 && !winner) {
              const settled = await Promise.race(
                Array.from(pending).map((p) => p.then((val) => ({ p, val })))
              );
              pending.delete(settled.p);
              legResults.set(settled.val.att, settled.val);
              if (settled.val.ok && !(settled.val.res && rotateStatuses.includes(settled.val.res.status))) {
                winner = settled.val;
                // Abort the losing in-flight leg immediately.
                const loserAtt = settled.val.att === primaryAtt ? hedgeAtt : primaryAtt;
                try { loserAtt.ctrl.abort(new Error("hedged winner")); } catch { /* already */ }
                loserAtt.release();
                // Swallow late loser resolution/rejection and cancel any body stream that resolved right before abort.
                for (const p of pending) {
                  p.then((v) => { if (v?.ok) v.res?.body?.cancel?.().catch?.(() => {}); }).catch(() => {});
                }
                break;
              }
            }
            if (winner) {
              const handledLegs = new Set();
              const processNonWinners = async () => {
                for (const [att, val] of legResults.entries()) {
                  if (att === winner.att || handledLegs.has(att)) continue;
                  handledLegs.add(att);
                  if (val.ok && val.res && rotateStatuses.includes(val.res.status)) {
                    handleRotateStatus(att, val.res);
                  } else if (!val.ok) {
                    await handleAttemptError(att, val.error);
                  }
                }
              };
              await processNonWinners();
              try {
                return await finalizeWinner(winner.att, winner.res, winner.headerLatencyMs);
              } catch (gateErr) {
                await processNonWinners();
                await handleAttemptError(winner.att, gateErr);
                // If the losing leg (either primaryAtt or hedgeAtt) was only aborted
                // because the winner returned headers first, run one non-hedged
                // fallback attempt for it instead of dropping a healthy candidate.
                const loserAtt = winner.att === primaryAtt ? hedgeAtt : primaryAtt;
                if (!legResults.has(loserAtt) && !options.signal?.aborted && Date.now() < phaseDeadline) {
                  const retryRemaining = phaseDeadline - Date.now();
                  const retryBudgetMs = Math.max(0, Math.min(effectiveBudgetMs, retryRemaining));
                  const retryBoundByFirstToken = firstTokenFallbackEnabled && requestStreams && firstTokenTimeoutMs <= retryRemaining && firstTokenTimeoutMs <= effectiveBudgetMs;
                  const retryCutByDeadline = retryRemaining < effectiveBudgetMs && !retryBoundByFirstToken;
                  const retryAtt = makeCandidateAttempt(loserAtt.cand, loserAtt.candIdx, retryBudgetMs, retryBoundByFirstToken, retryCutByDeadline);
                  try {
                    const retryRes = await executeCandidateFetch(loserAtt.cand, { ...options, signal: retryAtt.ctrl.signal }, retryAtt.proxyUrl);
                    retryAtt.release(true);
                    const retryLatencyMs = Date.now() - retryAtt.startedAt;
                    const retryPoolId = normalizeString(loserAtt.cand.id) || normalizeString(loserAtt.cand.proxyPool?.id);
                    if (retryPoolId) recordLiveProxyLatency(retryPoolId, retryLatencyMs, "live");
                    if (retryRes && rotateStatuses.includes(retryRes.status)) {
                      handleRotateStatus(retryAtt, retryRes);
                    } else {
                      return await finalizeWinner(retryAtt, retryRes, retryLatencyMs);
                    }
                  } catch (retryErr) {
                    await handleAttemptError(retryAtt, retryErr);
                  }
                } else if (!legResults.has(loserAtt) && !options.signal?.aborted) {
                  hitPhaseDeadline = true;
                }
                continue;
              }
            }
            // Both legs failed or returned rotate statuses; record both and continue.
            for (const val of legResults.values()) {
              if (val.ok && val.res && rotateStatuses.includes(val.res.status)) {
                handleRotateStatus(val.att, val.res);
              } else if (!val.ok) {
                await handleAttemptError(val.att, val.error);
              }
            }
            continue;
          }
        }

        const primaryAtt = makeCandidateAttempt(candidate, i);
        try {
          const res = await executeCandidateFetch(candidate, { ...options, signal: primaryAtt.ctrl.signal }, curProxyUrl);
          primaryAtt.release(true);

          const attemptLatencyMs = Date.now() - attemptStartedAt;
          const candidatePoolId = normalizeString(candidate.id) || normalizeString(candidate.proxyPool?.id);
          if (candidatePoolId) {
            recordLiveProxyLatency(candidatePoolId, attemptLatencyMs, "live");
          }
          if (res && rotateStatuses.includes(res.status)) {
            handleRotateStatus(primaryAtt, res);
            continue;
          }
          return await finalizeWinner(primaryAtt, res, attemptLatencyMs);
        } catch (proxyError) {
          await handleAttemptError(primaryAtt, proxyError);
          continue;
        }
      }
      return null;
    };

    // Pass 1: the whole ordered pool.
    const firstPass = await runPass(candidateList, 0);
    if (firstPass) {
      return firstPass.res;
    }

    // Pass 2: if every proxy failed, the rotating ones have since been asked
    // for a new exit IP. Give exactly those one more full pass — a fresh exit
    // is a genuinely different attempt, a static proxy is not.
    if (rotatedCandidates.length > 0) {
      console.warn(`[ProxyFetch] All ${candidateList.length} proxies failed; retrying ${rotatedCandidates.length} rotated proxy(ies) once more`);
      const secondPass = await runPass(rotatedCandidates, 1);
      if (secondPass) {
        // Success on a re-tried proxy means the pool is healthy again. Restart
        // the cycle so the next request starts at the head of the pool instead
        // of inheriting the cursor position that led into the failed pass.
        resetRotationCycle(providerId);
        return secondPass.res;
      }
    }

    const lastStatus = lastResponse?.status ?? null;
    const uniformStatus = !hadTransportError
      && observedStatuses.length > 0
      && observedStatuses.every((s) => s === observedStatuses[0])
      ? observedStatuses[0]
      : null;
    if (poolProbeKey && rotatedCandidates.length === 0 && !hitPhaseDeadline && hadNonLocalFailure) {
      const mergedProxyKeys = exhaustedEntry?.proxyKeys?.size
        ? exhaustedEntry.proxyKeys
        : fullPoolProxyKeys;
      const ttlMs = acquiredSingleFlightProbe
        ? Math.min(15_000, maxCooldownMs > 0 ? maxCooldownMs : 15_000)
        : (maxCooldownMs > 0 ? maxCooldownMs + 10_000 : POOL_EXHAUSTED_TTL_MS);
      recordPoolExhausted(
        poolProbeKey,
        {
          lastStatus: lastStatus ?? exhaustedEntry?.lastStatus ?? null,
          uniformStatus: uniformStatus ?? (acquiredSingleFlightProbe ? (exhaustedEntry?.uniformStatus ?? null) : null),
          retryAfter: lastRetryAfter ?? exhaustedEntry?.retryAfter ?? null,
          proxyKeys: mergedProxyKeys,
        },
        ttlMs,
      );
    }
    const statusMeta = {
      lastStatus,
      uniformStatus,
      ...(lastRetryAfter ? { retryAfter: lastRetryAfter } : {}),
    };

    // All candidate proxies in the pool were attempted and failed
    if (proxyOptions?.strictProxy === true) {
      throw tagProxyFailure(
        new Error(`[ProxyFetch] All ${candidateList.length} proxies failed (strictProxy=true): ${lastError?.message || `HTTP ${lastResponse?.status}`}`),
        { strictProxy: true, candidateCount: candidateList.length, reason: lastError?.message || (lastResponse?.status ? `HTTP ${lastResponse.status}` : "all proxies failed"), ...statusMeta },
      );
    }
    if (isProxyActive && proxyOptions?.directActive === false) {
      throw tagProxyFailure(
        new Error(`[ProxyFetch] All ${candidateList.length} configured proxies failed; this provider never falls back to direct. Refusing direct fallback to prevent IP leak: ${lastError?.message || `HTTP ${lastResponse?.status}`}`),
        { directDisabled: true, candidateCount: candidateList.length, reason: lastError?.message || (lastResponse?.status ? `HTTP ${lastResponse.status}` : "all proxies failed"), ...statusMeta },
      );
    }

    // The provider configured proxies, so a direct request is NOT a legitimate
    // rescue: it would silently swap the exit IP the operator chose. Operator
    // rule: "only the configured proxies". Refuse instead of leaking.
    //
    // The only remaining direct fallback below is the env-proxy case
    // (`https_proxy` set globally, no provider-level intent), where direct was
    // always the documented best-effort path.
    if (isProxyActive) {
      const reason = lastError?.message || (lastResponse?.status ? `HTTP ${lastResponse.status}` : "all proxies failed");
      throw tagProxyFailure(
        new Error(`[ProxyFetch] All ${candidateList.length} configured proxies failed; this provider never falls back to a direct connection: ${reason}`),
        { candidateCount: candidateList.length, reason, ...statusMeta },
      );
    }
    console.warn(`[ProxyFetch] All ${candidateList.length} environment proxies failed, falling back to direct: ${lastError?.message || `HTTP ${lastResponse?.status}`}`);
    const directRes = await fetchWithTlsFallback(url, options, null, forceFreshSocket);
    // No provider-level proxy intent (env proxy only) and every proxy failed:
    // this request left over the real IP. Record it as direct WITH the reason —
    // the dashboard must not claim proxy coverage the request did not get.
    return tagProxyUsed(directRes, {
      proxied: false,
      fallbackDirect: true,
      candidateCount: candidateList.length,
      reason: lastError?.message || (lastResponse?.status ? `HTTP ${lastResponse.status}` : "all proxies failed"),
    });
    } finally {
      if (acquiredSingleFlightProbe && poolProbeKey) {
        inFlightPoolProbes.delete(poolProbeKey);
      }
    }
  }
  // Strict mode means "never leave over the direct IP". Reaching here with a
  // proxy configured but unresolved is exactly that case — an inactive or
  // empty pool, or every proxy removed — so refuse instead of silently
  // exposing the real address (#4333). The catch blocks above only cover a
  // proxy that was actually tried.
  //
  // Gate on a proxy being *intended*: callers like the Qoder executor set
  // strictProxy to mean "do not replay this request directly if the proxy
  // fails" (a replayed COSY signature returns 403), not "a proxy is required".
  // With nothing configured they must keep working.
  if (proxyOptions?.strictProxy === true && isProxyActive) {
    throw tagProxyFailure(
      new Error("[ProxyFetch] Proxy required but none resolved (strictProxy=true)"),
      { strictProxy: true, reason: "proxy required but none resolved" },
    );
  }
  if (isProxyActive && proxyOptions?.directActive === false) {
    throw tagProxyFailure(
      new Error("[ProxyFetch] Proxy is enabled for provider but none resolved; this provider never falls back to direct. Refusing direct request to prevent IP leak."),
      { directDisabled: true, reason: "proxy enabled but none resolved" },
    );
  }

  // Provider has no proxy configured — the local interface is the intent, so use native fetch
  const directRes = await fetchWithTlsFallback(url, options, null, forceFreshSocket);
  return tagProxyUsed(directRes, { proxied: false, direct: true });
}

/**
 * Patched global fetch with env-proxy support and MITM DNS bypass
 */
async function patchedFetch(url, options = {}) {
  if (options?._inProxyAware) {
    return rawFetch(url, options);
  }
  return proxyAwareFetch(url, options, null);
}
// Tagged so a re-evaluated module, and any test that swaps globalThis.fetch,
// can tell our wrapper apart from real I/O. Untagged, resolveBaseFetch would
// treat this as the base fetch and recurse into proxyAwareFetch forever.
patchedFetch.__trouterProxyPatched = true;


// Idempotency guard — patch exactly once per process. The identity check
// below is insufficient under hot reload: the fresh module's patchedFetch
// differs from the previous instance's, so the guard passes again and the
// global is wrapped once more. A global flag survives re-evaluation.
if (!globalThis.__trouterProxyFetchPatched) {
  globalThis.__trouterProxyFetchPatched = true;
  globalThis.fetch = patchedFetch;
}

export default patchedFetch;
