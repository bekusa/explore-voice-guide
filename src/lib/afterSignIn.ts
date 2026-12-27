/**
 * Back to the same page after signing in. Beka 2026-12-27: a guest on a
 * place without a guide is asked to sign in so we can write it — landing
 * on the home page afterwards would lose the place they came for.
 *
 * localStorage, not sessionStorage: on Android the sign-in happens in a
 * separate browser tab and the app can be restarted meanwhile. The note
 * expires, and is not deleted on read because several listeners (the
 * /auth page, the app's deep-link handler) each navigate on success.
 */
const KEY = "lokali.afterSignIn";
const MAX_AGE_MS = 15 * 60 * 1000;

export function rememberPageForSignIn(): void {
  try {
    const path = window.location.pathname + window.location.search;
    localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }));
  } catch {
    /* storage unavailable — sign-in simply ends on the home page */
  }
}

/** Where to go once signed in: the remembered page, or home. */
export function pageAfterSignIn(): string {
  try {
    const note = JSON.parse(localStorage.getItem(KEY) ?? "null") as {
      path?: unknown;
      at?: unknown;
    } | null;
    if (
      typeof note?.path === "string" &&
      typeof note.at === "number" &&
      Date.now() - note.at < MAX_AGE_MS &&
      // Our own pages only — never "//other-site".
      /^\/(?![/\\])/.test(note.path)
    ) {
      return note.path;
    }
  } catch {
    /* fall through */
  }
  return "/";
}
