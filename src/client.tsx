/**
 * Client entry — the framework's default (node_modules/@tanstack/
 * react-start/src/default-entry/client.tsx) plus ONE option:
 * `onRecoverableError`.
 *
 * Beka 2026-12-13: React error #418 (the server HTML and the first
 * client render disagree) keeps reaching the dashboard — about twenty
 * rows in three weeks, on the home page and on attraction pages, from
 * the iOS app, Safari, Chrome and Edge alike. The production message
 * names no element, so every earlier fix was a guess from reading the
 * code, and none of the states I could reproduce (stored language,
 * interest, text size, light theme) triggers it.
 *
 * React hands `onRecoverableError` the COMPONENT STACK of the node that
 * did not match. It goes to the same /api/client-error log, as route
 * "hydrate", so the next occurrence tells us exactly which component to
 * fix. Without this option React sends the error to window.onerror
 * (route "window:error"), stripped of that stack.
 *
 * Nothing else changes: React still recovers by rendering on the client,
 * which is what users already got.
 */
import { StrictMode, startTransition } from "react";
import { hydrateRoot } from "react-dom/client";
import { StartClient } from "@tanstack/react-start/client";
import { reportClientError } from "@/lib/reportClientError";

/**
 * Chrome and Edge translate a page by wrapping its text in <font>
 * elements (the app never renders one) and tag <html> "translated-ltr".
 * If that happened before hydration, the mismatch is the browser's doing,
 * not ours — worth knowing when we read the row.
 */
function translatedByBrowser(): boolean {
  try {
    const html = document.documentElement;
    return /\btranslated-(ltr|rtl)\b/.test(html.className) || !!document.querySelector("font");
  } catch {
    return false;
  }
}

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <StartClient />
    </StrictMode>,
    {
      onRecoverableError(error, errorInfo) {
        // Keep React's default console output for local debugging.
        console.error(error);
        reportClientError({
          where: "hydrate",
          kind: "js",
          error,
          stack: errorInfo?.componentStack ?? null,
          source: translatedByBrowser() ? "page was machine-translated by the browser" : null,
        });
      },
    },
  );
});
