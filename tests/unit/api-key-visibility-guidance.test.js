import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const viewLaterGuidance = "Store this key securely. You can view or copy it later from the API Keys list.";
const oneTimeGuidance = "This is the only time you will see this key. Store it securely.";
const source = readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js", import.meta.url),
  "utf-8"
);

describe("API key visibility guidance source verification", () => {
  it("explains that a created key can be viewed or copied later from the API Keys list", () => {
    const modal = source.match(/\{.*Created Key Modal.*\}[\s\S]*?<\/Modal>/)?.[0];
    expect(modal).toBeDefined();
    expect(modal).toContain(viewLaterGuidance);
    expect(modal).not.toContain(oneTimeGuidance);
  });

  it("retains the list's reveal and copy controls with fallback for legacy hashed keys", () => {
    expect(source).toContain("visibleKeys.has(key.id) ? key.key : maskKey(key.key, key.keyMasked)");
    expect(source).toContain("onClick={() => toggleKeyVisibility(key.id)}");
    expect(source).toContain("onClick={() => copy(key.key, key.id)}");
    expect(source).toContain("Hashed key — regenerate in Edit to view or copy");
  });

  it.each(["fa", "id", "km", "pt-BR", "th", "zh-CN"])(
    "has translated view-later guidance in %s without the one-time-only string",
    (locale) => {
      const translations = JSON.parse(readFileSync(
        new URL(`../../public/i18n/literals/${locale}.json`, import.meta.url),
        "utf-8"
      ));
      expect(translations).not.toHaveProperty(oneTimeGuidance);
      expect(translations[viewLaterGuidance]).toEqual(expect.any(String));
      expect(translations[viewLaterGuidance].trim()).not.toBe("");
      expect(translations[viewLaterGuidance]).not.toBe(viewLaterGuidance);
    }
  );
});
