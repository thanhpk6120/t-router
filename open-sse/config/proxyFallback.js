// Per-provider fallback proxy first-token policy. Shared by the dashboard
// control and the request path so the two cannot drift apart.
export const DEFAULT_PROXY_FALLBACK_TIMEOUT_SECONDS = 10;
export const MAX_PROXY_FALLBACK_TIMEOUT_SECONDS = 300;

/**
 * Normalize a configured first-token timeout. Empty/invalid values fall back
 * to the 10s default; 0 (or negative) disables the policy.
 */
export function resolveProxyFallbackTimeoutSeconds(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_PROXY_FALLBACK_TIMEOUT_SECONDS;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PROXY_FALLBACK_TIMEOUT_SECONDS;
  if (n <= 0) return 0;
  return Math.min(MAX_PROXY_FALLBACK_TIMEOUT_SECONDS, Math.max(1, Math.round(n)));
}

/**
 * Milliseconds to apply for a provider override. Only the "fallback" proxy
 * strategy opts in; every other strategy (or an explicit 0) returns 0.
 */
export function proxyFallbackTimeoutMsForOverride(override) {
  if ((override?.rotateStrategy || "none") !== "fallback") return 0;
  const seconds = resolveProxyFallbackTimeoutSeconds(override?.proxyFallbackTimeoutSeconds);
  return seconds > 0 ? seconds * 1000 : 0;
}
