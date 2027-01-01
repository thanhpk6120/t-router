"use client";

import { useEffect, useState } from "react";
import { revealApiKeyById } from "@/shared/utils/fetchFirstApiKey";

// CLI tool cards hold a `key:<id>` reference for hashed-at-rest keys (apply
// routes resolve it server-side). Manual-config previews need the raw value,
// so reveal lazily for the selected key only; plain keys pass through.
export function useRevealedApiKey(value) {
  const id = typeof value === "string" && value.startsWith("key:") ? value.slice(4) : "";
  const [resolved, setResolved] = useState(null);

  useEffect(() => {
    if (!id) return undefined;
    let alive = true;
    revealApiKeyById(id).then((key) => {
      if (alive && key) setResolved({ id, key });
    });
    return () => { alive = false; };
  }, [id]);

  if (!id) return value;
  // Unresolved/failed: "" so cards fall back to their placeholder branch
  // instead of showing the raw `key:<id>` reference in a config snippet.
  return resolved?.id === id ? resolved.key : "";
}
