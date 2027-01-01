/**
 * Resolves the API key to write into a CLI tool config.
 *
 * CLI tool cards send an empty string when no key is explicitly selected
 * (e.g. the existing config already has a provider block but the frontend
 * can't read the stored Authorization header back). The routes previously
 * fell back to the literal placeholder "sk_trouter", which causes 401
 * "Invalid API key" for any deployment with requireApiKey=true (#4399).
 *
 * Resolution order:
 *   1. A `key:<id>` reference (selected hashed-at-rest key) — decrypt the
 *      stored envelope server-side and log the reveal. If the envelope is
 *      missing or cannot be decrypted, fall back to the internal token; the
 *      literal reference is NEVER returned (it would be written into the
 *      tool config as a broken credential).
 *   2. The key supplied by the caller (non-empty string).
 *   3. The server-side internal service token (router keys are hashed at
 *      rest, so a stored user key is no longer usable plaintext).
 *   4. Empty string — the route writes no Authorization header value,
 *      which is fine for requireApiKey=false deployments.
 *
 * The placeholder "sk_trouter" is NEVER written; it was never a real key.
 */

import { getInternalApiToken } from "@/lib/auth/internalToken.js";
import { getApiKeyEncById, decryptStoredApiKey } from "@/lib/db/repos/apiKeysRepo.js";
import { logAdminEvent } from "@/lib/admin/requireAdmin.js";

// Router keys are hashed at rest, so /api/keys returns `key: null` for them.
// The dashboard selects send `key:<id>` instead; real keys cannot contain `:`
// (generated keys are hex, custom keys only [A-Za-z0-9_-]), so it never collides.
const KEY_REF_PREFIX = "key:";

async function internalTokenFallback() {
  // Router keys are hashed at rest, so a stored user key is no longer a
  // usable plaintext credential. Fall back to the server-side internal
  // service token (accepted by validateApiKey, never exposed via API).
  try {
    return await getInternalApiToken();
  } catch {
    return "";
  }
}

/**
 * @param {string|null|undefined} callerKey  Key sent by the frontend.
 * @returns {Promise<string>}
 */
export async function resolveCliApiKey(callerKey) {
  const raw = typeof callerKey === "string" ? callerKey.trim() : "";
  if (raw.startsWith(KEY_REF_PREFIX)) {
    const id = raw.slice(KEY_REF_PREFIX.length);
    const keyEnc = await getApiKeyEncById(id).catch(() => null);
    const decrypted = keyEnc ? decryptStoredApiKey(keyEnc) : null;
    if (!decrypted) return internalTokenFallback();
    await logAdminEvent("api-key-revealed", `Key "${id}" resolved for CLI tool config.`);
    return decrypted;
  }
  if (raw && raw !== "sk_trouter") {
    return raw;
  }
  return internalTokenFallback();
}
