import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { hashApiKey } from "../../src/shared/utils/apiKey.js";
import { fallbackCopyText } from "../../src/shared/hooks/useCopyToClipboard.js";

const PLAIN_KEY = "sk-0123456789abcdef-1234567890abcdef-abcd1234";
const LEGACY_HASHED_PLAIN = "sk-legacy-secret-value-9999";
const LEGACY_HASHED = hashApiKey(LEGACY_HASHED_PLAIN);

const store = vi.hoisted(() => ({
  keys: new Map(),
  quota: { enabled: true, limit: 1000, windowHours: 24, absolute: true, resetAt: "2026-11-28T00:00:00.000Z" },
}));

vi.mock("@/lib/localDb", () => ({
  getApiKeys: async () => [...store.keys.values()].map((k) => ({ ...k })),
  createApiKey: async () => ({}),
  getApiKeyById: async (id) => (store.keys.has(id) ? { ...store.keys.get(id) } : null),
  updateApiKey: async (id, data) => {
    const cur = store.keys.get(id);
    if (!cur) return null;
    const next = { ...cur, ...data };
    store.keys.set(id, next);
    return { ...next };
  },
  deleteApiKey: async () => true,
  getApiKeyByKey: async () => null,
  getAllKeyQuotas: async () => ({}),
  getKeyUsageInWindow: async () => 0,
  getAllKeyLimits: async () => ({}),
  getKeyQuota: async () => store.quota,
  getKeyLimits: async () => null,
  setKeyQuota: async (_id, q) => q,
  setKeyLimits: async (_id, l) => l,
  deleteKeyQuota: async () => {},
  deleteKeyLimits: async () => {},
  resetKeyQuota: async () => ({ ...store.quota, resetAt: "2026-11-29T00:00:00.000Z" }),
}));

vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: async () => ({}),
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: async () => "0123456789abcdef",
}));

const { GET: listGET } = await import("../../src/app/api/keys/route.js");
const { GET: detailGET, PUT: detailPUT } = await import("../../src/app/api/keys/[id]/route.js");
const { POST: resetPOST } = await import("../../src/app/api/keys/[id]/reset/route.js");

beforeEach(() => {
  store.keys.clear();
  store.keys.set("k-plain", {
    id: "k-plain",
    name: "Primary",
    key: PLAIN_KEY,
    machineId: "m1",
    isActive: true,
    createdAt: "2026-11-28T00:00:00.000Z",
    access: { restricted: false, allow: [] },
  });
  store.keys.set("k-hashed", {
    id: "k-hashed",
    name: "LegacyHashed",
    key: LEGACY_HASHED,
    machineId: "m1",
    isActive: true,
    createdAt: "2026-11-28T00:00:00.000Z",
    access: { restricted: false, allow: [] },
  });
});

describe("API key routes dashboard payload (/api/keys, /api/keys/[id], /api/keys/[id]/reset)", () => {
  it("GET /api/keys returns plaintext `key` for normal keys and `key: null, isHashed: true` for legacy hashed keys", async () => {
    const res = await listGET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.keys).toHaveLength(2);

    const plain = body.keys.find((k) => k.id === "k-plain");
    expect(plain.key).toBe(PLAIN_KEY);
    expect(plain.keyMasked).toBe("sk-01234***1234");
    expect(plain.last4).toBe("1234");
    expect(plain.isHashed).toBeUndefined();

    const hashed = body.keys.find((k) => k.id === "k-hashed");
    expect(hashed.key).toBeNull();
    expect(hashed.isHashed).toBe(true);
    expect(hashed.keyMasked).toBe("********9999");
    expect(hashed.last4).toBe("9999");
    expect(JSON.stringify(hashed)).not.toContain(LEGACY_HASHED.split(":")[3]);
  });

  it("GET /api/keys/[id] and metadata PUT /api/keys/[id] never leak sha256 digest on legacy hashed keys", async () => {
    const getRes = await detailGET(new Request("http://localhost/api/keys/k-hashed"), {
      params: Promise.resolve({ id: "k-hashed" }),
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.key.key).toBeNull();
    expect(getBody.key.isHashed).toBe(true);
    expect(JSON.stringify(getBody)).not.toContain(LEGACY_HASHED.split(":")[3]);

    const putRes = await detailPUT(
      new Request("http://localhost/api/keys/k-hashed", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "LegacyRenamed" }),
      }),
      { params: Promise.resolve({ id: "k-hashed" }) }
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.key.name).toBe("LegacyRenamed");
    expect(putBody.key.key).toBeNull();
    expect(putBody.key.isHashed).toBe(true);
    expect(JSON.stringify(putBody)).not.toContain(LEGACY_HASHED.split(":")[3]);
  });

  it("PUT /api/keys/[id] with regenerate converts legacy hashed key into a viewable plaintext key", async () => {
    const res = await detailPUT(
      new Request("http://localhost/api/keys/k-hashed", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ regenerate: true }),
      }),
      { params: Promise.resolve({ id: "k-hashed" }) }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.key.key).toBe("string");
    expect(body.key.key).toMatch(/^sk-/);
    expect(body.key.isHashed).toBeUndefined();
  });

  it("POST /api/keys/[id]/reset uses toDashboardApiKeyRecord and never leaks sha256 digest", async () => {
    const res = await resetPOST(new Request("http://localhost/api/keys/k-hashed/reset", { method: "POST" }), {
      params: Promise.resolve({ id: "k-hashed" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.key.key).toBeNull();
    expect(body.key.isHashed).toBe(true);
    expect(body.key.keyMasked).toBe("********9999");
    expect(JSON.stringify(body)).not.toContain(LEGACY_HASHED.split(":")[3]);
  });
});

describe("fallbackCopyText behavioral checks", () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });

  it("returns false for empty or non-string input without touching document", () => {
    expect(fallbackCopyText("")).toBe(false);
    expect(fallbackCopyText(null)).toBe(false);
    expect(fallbackCopyText(undefined)).toBe(false);
  });

  it("executes document.execCommand('copy') synchronously and restores focus", () => {
    const removed = [];
    const focusedBack = vi.fn();
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    globalThis.document = {
      activeElement: { focus: focusedBack },
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn((el) => removed.push(el)),
      },
      createElement: vi.fn(() => textarea),
      execCommand: vi.fn(() => true),
    };

    expect(fallbackCopyText(PLAIN_KEY)).toBe(true);
    expect(textarea.value).toBe(PLAIN_KEY);
    expect(textarea.select).toHaveBeenCalledTimes(1);
    expect(textarea.setSelectionRange).toHaveBeenCalledWith(0, PLAIN_KEY.length);
    expect(globalThis.document.execCommand).toHaveBeenCalledWith("copy");
    expect(removed).toEqual([textarea]);
    expect(focusedBack).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("returns false when document.execCommand('copy') returns false", () => {
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    globalThis.document = {
      activeElement: null,
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
      createElement: vi.fn(() => textarea),
      execCommand: vi.fn(() => false),
    };

    expect(fallbackCopyText(PLAIN_KEY)).toBe(false);
  });
});

describe("useCopyToClipboard behavioral branches", () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("react");
    vi.unstubAllGlobals();
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });

  async function mountHook() {
    vi.resetModules();
    let stateVal = null;
    const refs = [];
    const cleanups = [];
    vi.doMock("react", () => ({
      useState: (init) => {
        stateVal = init;
        return [stateVal, (v) => { stateVal = v; }];
      },
      useCallback: (fn) => fn,
      useRef: (init) => {
        const ref = { current: init };
        refs.push(ref);
        return ref;
      },
      useEffect: (fn) => {
        const c = fn();
        if (typeof c === "function") cleanups.push(c);
      },
    }));
    const { useCopyToClipboard } = await import("../../src/shared/hooks/useCopyToClipboard.js");
    const hook = useCopyToClipboard(2000);
    return {
      copy: hook.copy,
      getCopied: () => stateVal,
      unmount: () => cleanups.forEach((c) => c()),
    };
  }

  function stubDom(execResult = true) {
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    globalThis.document = {
      activeElement: null,
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
      createElement: vi.fn(() => textarea),
      execCommand: vi.fn(() => execResult),
    };
  }

  it("uses synchronous fallback when window.isSecureContext is false and sets copied", async () => {
    stubDom(true);
    const writeText = vi.fn();
    vi.stubGlobal("window", { isSecureContext: false });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { copy, getCopied, unmount } = await mountHook();

    const ok = await copy(PLAIN_KEY, "k1");
    expect(ok).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect(globalThis.document.execCommand).toHaveBeenCalledWith("copy");
    expect(getCopied()).toBe("k1");
    unmount();
  });

  it("falls back to execCommand when navigator.clipboard.writeText rejects", async () => {
    stubDom(true);
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    vi.stubGlobal("window", { isSecureContext: true });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { copy, getCopied, unmount } = await mountHook();

    const ok = await copy(PLAIN_KEY, "k2");
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith(PLAIN_KEY);
    expect(globalThis.document.execCommand).toHaveBeenCalledWith("copy");
    expect(getCopied()).toBe("k2");
    unmount();
  });

  it("keeps copied as null when execCommand returns false", async () => {
    stubDom(false);
    vi.stubGlobal("window", { isSecureContext: false });
    vi.stubGlobal("navigator", {});
    const { copy, getCopied, unmount } = await mountHook();

    const ok = await copy(PLAIN_KEY, "k3");
    expect(ok).toBe(false);
    expect(getCopied()).toBeNull();
    unmount();
  });
});
