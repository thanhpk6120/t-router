"use client";

import { useState, useCallback, useRef, useEffect } from "react";

export function fallbackCopyText(text) {
  if (typeof text !== "string" || text.length === 0) return false;
  if (typeof document === "undefined" || !document.body) return false;
  const previousFocus =
    typeof document.activeElement?.focus === "function"
      ? document.activeElement
      : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  let ok = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
    if (previousFocus && typeof previousFocus.focus === "function") {
      try { previousFocus.focus({ preventScroll: true }); } catch {}
    }
  }
  return ok;
}

/**
 * Hook for copy to clipboard with feedback
 * @param {number} resetDelay - Time in ms before resetting copied state (default: 2000)
 * @returns {{ copied: string|null, copy: (text: string, id?: string) => Promise<boolean> }}
 */
export function useCopyToClipboard(resetDelay = 2000) {
  const [copied, setCopied] = useState(null);
  const timeoutRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, []);

  const markCopied = useCallback((id) => {
    if (!mountedRef.current) return;
    setCopied(id);
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
    }
    timeoutRef.current = setTimeout(() => {
      if (mountedRef.current) setCopied(null);
    }, resetDelay);
  }, [resetDelay]);

  const copy = useCallback(async (text, id = "default") => {
    if (typeof text !== "string" || text.length === 0) return false;

    const canUseClipboardApi =
      typeof window !== "undefined" &&
      window.isSecureContext !== false &&
      Boolean(navigator?.clipboard?.writeText);

    if (!canUseClipboardApi) {
      const ok = fallbackCopyText(text);
      if (ok) markCopied(id);
      return ok;
    }

    try {
      await navigator.clipboard.writeText(text);
      markCopied(id);
      return true;
    } catch {
      const ok = fallbackCopyText(text);
      if (ok) markCopied(id);
      return ok;
    }
  }, [markCopied]);

  return { copied, copy };
}

