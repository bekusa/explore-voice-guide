/**
 * Browser half of lib/turnstile.server.ts. Loaded only after the server
 * asks for it, so ordinary pages never download Cloudflare's script.
 * Usually invisible; when Cloudflare is unsure, a small tick-box appears
 * at the bottom of the screen.
 */
type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
/** Without a tick-box the answer takes a second or two; this is the give-up point. */
const QUIET_MS = 12_000;
const TICKBOX_MS = 60_000;

const api = () => (window as unknown as { turnstile?: TurnstileApi }).turnstile;
let loading: Promise<void> | null = null;
/** Gives up the check now on screen: a newer request replaces it, so two tick-boxes never stack. */
let dropCurrent: (() => void) | null = null;

function loadScript(): Promise<void> {
  if (api()) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT_URL;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = null;
      s.remove();
      reject(new Error("turnstile script blocked"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/** A one-time token, or null when the check failed, was blocked or took too long. */
export function turnstileToken(siteKey: string): Promise<string | null> {
  dropCurrent?.();
  return new Promise((resolve) => {
    let box: HTMLDivElement | null = null;
    let widget: string | null = null;
    let done = false;
    const finish = (token: string | null) => {
      if (done) return;
      done = true;
      if (dropCurrent === drop) dropCurrent = null;
      clearTimeout(timer);
      // Next tick: Turnstile must not be removed from inside its own callback.
      setTimeout(() => {
        try {
          if (widget) api()?.remove(widget);
        } catch {
          /* already gone */
        }
        box?.remove();
      }, 0);
      resolve(token);
    };
    let timer = setTimeout(() => finish(null), QUIET_MS);
    const drop = () => finish(null);
    dropCurrent = drop;

    loadScript()
      .then(() => {
        const ts = api();
        if (done) return;
        if (!ts) return finish(null);
        box = document.createElement("div");
        box.style.cssText =
          "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:9999";
        document.body.appendChild(box);
        widget = ts.render(box, {
          sitekey: siteKey,
          action: "new-list",
          appearance: "interaction-only",
          retry: "never",
          "response-field": false,
          callback: (token: string) => finish(token),
          "error-callback": () => {
            finish(null);
            return true;
          },
          "unsupported-callback": () => finish(null),
          "timeout-callback": () => finish(null),
          "before-interactive-callback": () => {
            clearTimeout(timer);
            timer = setTimeout(() => finish(null), TICKBOX_MS);
          },
        });
      })
      .catch(() => finish(null));
  });
}
