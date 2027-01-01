/**
 * Build the per-request proxy options carried on resolved credentials.
 * Shared by the chat path and the System One path so both honor the same
 * provider/connection proxy configuration.
 */
export function buildCredentialProxyOptions(credentials, provider) {
  return {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    // Strict pools must never silently fall back to a direct connection —
    // honored on the Cursor AgentService h2 path and in proxyFetch (#4333).
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || credentials?.providerSpecificData?.proxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
    directActive: credentials?.providerSpecificData?.directActive !== false,
    isDirect: credentials?.providerSpecificData?.isDirect === true,
    rotateLink: credentials?.providerSpecificData?.rotateLink || "",
    proxyPool: credentials?.providerSpecificData?.proxyPool || null,
    proxyIntended: credentials?.providerSpecificData?.proxyIntended === true,
    proxySource: credentials?.providerSpecificData?.proxySource || credentials?.proxySource || null,
    rotateStrategy: credentials?.providerSpecificData?.rotateStrategy || credentials?.rotateStrategy || null,
    candidateProxies: credentials?.providerSpecificData?.candidateProxies || null,
    ...(typeof (credentials?.providerSpecificData?.latencyAware ?? credentials?.latencyAware) === "boolean"
      ? { latencyAware: credentials?.providerSpecificData?.latencyAware ?? credentials?.latencyAware }
      : {}),
    ...(Number(credentials?.providerSpecificData?.hedgeDelayMs ?? credentials?.hedgeDelayMs) > 0
      ? { hedgeDelayMs: Number(credentials?.providerSpecificData?.hedgeDelayMs ?? credentials?.hedgeDelayMs) }
      : {}),
    // Which upstream statuses rotate the pool (resolveProxyRotateStatuses owns
    // the parsing + defaults). Also carried on the credential root by auth.js.
    proxyRotateStatuses:
      credentials?.providerSpecificData?.proxyRotateStatuses ||
      credentials?.proxyRotateStatuses ||
      null,
    // Only the "fallback" proxy strategy sets a positive first-token budget.
    proxyFallbackTimeoutMs: Number(
      credentials?.providerSpecificData?.proxyFallbackTimeoutMs ??
      credentials?.proxyFallbackTimeoutMs ??
      0
    ) || 0,
    providerId: credentials?.providerId || provider,
  };
}

/** Mask a proxy URL so logs never carry the proxy credentials. */
export function maskProxyUrl(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return proxyUrl;
  }
}
