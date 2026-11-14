/**
 * Stale custom-provider node ids — recovery without crossing vendors.
 *
 * A custom node is addressed by id (`openai-compatible-chat-<uuid>`). A saved
 * combo, a long-lived session or a backup can keep an id after the node was
 * deleted and recreated with a new uuid.
 *
 * The old recovery rules ("fall back to any active custom node", "the first
 * active custom node") sent the requested model id to a DIFFERENT vendor with
 * that vendor's API key: upstream answers 404 model_not_found, and a
 * credential is disclosed to an unrelated host. Recovery must therefore land
 * on a node that demonstrably serves the SAME upstream.
 *
 * Same upstream is proven by comparing baseUrl: the surviving (often inactive)
 * connection rows still carry `providerSpecificData.baseUrl` for the deleted
 * id, and the recreated node carries the same baseUrl. When the upstream
 * cannot be proven, the caller must fail the request instead of guessing.
 *
 * Pure on purpose: both call sites (model resolution and credential selection)
 * need the same rule, and a rule this easy to get wrong must be testable
 * without a database.
 */

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * @param {object} input
 * @param {string} input.staleProviderId - the provider id the request targets
 * @param {object[]} input.nodes - provider nodes (id + baseUrl)
 * @param {object[]} input.connections - provider connections (provider + providerSpecificData.baseUrl)
 * @param {string} [input.nodeIdPrefix] - family prefix, e.g. "openai-compatible-chat-"
 * @returns {object|null} the node serving the same upstream, or null
 */
export function resolveSameUpstreamNode({ staleProviderId, nodes = [], connections = [], nodeIdPrefix = "" } = {}) {
  if (typeof staleProviderId !== "string" || !staleProviderId) return null;
  const prefix = String(nodeIdPrefix || "");
  const family = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => node && node.id && (!prefix || String(node.id).startsWith(prefix)),
  );
  // The node still exists: it simply has no active account. That is a "no
  // credentials" condition, never a licence to borrow another provider.
  if (family.some((node) => node.id === staleProviderId)) return null;

  const knownBaseUrl = (Array.isArray(connections) ? connections : [])
    .filter((conn) => conn && conn.provider === staleProviderId)
    .map((conn) => normalizeBaseUrl(conn.providerSpecificData?.baseUrl))
    .find(Boolean);
  if (!knownBaseUrl) return null;

  return family.find(
    (node) => node.id !== staleProviderId && normalizeBaseUrl(node.baseUrl) === knownBaseUrl,
  ) || null;
}
