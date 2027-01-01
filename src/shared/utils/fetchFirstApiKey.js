// Dashboard helpers for API keys whose plaintext is hashed at rest.
// /api/keys returns `key: null` + `keyMasked` for them; the reveal route
// hands back the raw value for a dashboard session on demand.

const revealCache = new Map(); // keyId -> Promise<rawKey or "">

/**
 * Reveal one hashed key by id. Memoized per page session so re-renders and
 * card remounts do not spend the reveal throttle or add audit rows twice.
 */
export function revealApiKeyById(id) {
  if (!id) return Promise.resolve("");
  if (!revealCache.has(id)) {
    const promise = fetch(`/api/keys/${id}/reveal`, { method: "POST" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => data?.key || "")
      .catch(() => "")
      // Failures (410/503/throttle) are not cached forever: evict so a later
      // selection or remount can retry instead of pinning the reference.
      .then((key) => {
        if (!key) revealCache.delete(id);
        return key;
      });
    revealCache.set(id, promise);
  }
  return revealCache.get(id);
}

/** Reveal the first active API key's raw value (dashboard example snippets). */
export async function fetchFirstApiKey() {
  const res = await fetch("/api/keys", { cache: "no-store" });
  if (!res.ok) return "";
  const data = await res.json().catch(() => null);
  const record = (data?.keys || []).find((k) => k?.isActive !== false && k?.id);
  if (!record) return "";
  return record.key || revealApiKeyById(record.id);
}
