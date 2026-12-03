/**
 * Resolves once the page shows a sign of a person: a tap, click, key or
 * scroll-wheel turn. Never resolves in an automated browser.
 *
 * Beka 2026-12-03 ("რაღაცა შეტევას გავს"): on 2 December the Google
 * Places daily limit (300 searches) ran out. One lookup every 30–50 s for
 * about four hours, random places from every continent, "cities" like
 * "Explore" or a country name — crawlers following the "open in the app"
 * links on /explore/ pages. They render the page, so every visit fired
 * the paid Google lookup (/api/place-details) and, for a name nobody had
 * searched before, a Sonnet attractions list. They never touch the page.
 *
 * Paid background calls that only enrich the page wait for this. A person
 * on a phone touches the screen to scroll within a second or two (and the
 * tap that opened the page already counts, because listening starts as
 * soon as this module loads); on a computer the wheel or a key does the
 * same. A crawler that loads the page and leaves never triggers them.
 *
 * Deliberately not "scroll": a crawler scrolling programmatically to load
 * lazy content fires scroll events too. Wheel, touch and keys are real
 * input, and `isTrusted` rules out events a script dispatches.
 */

const EVENTS = ["pointerdown", "touchstart", "keydown", "wheel"] as const;

let resolved = false;
let pending: Promise<void> | null = null;
let release: (() => void) | null = null;

function automated(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.webdriver === true;
  } catch {
    return false;
  }
}

function onInput(e: Event): void {
  if (!e.isTrusted) return;
  resolved = true;
  for (const ev of EVENTS) window.removeEventListener(ev, onInput, true);
  release?.();
}

function start(): void {
  if (pending) return;
  if (typeof window === "undefined" || automated()) {
    // Server render or automation: never resolves, so nothing paid runs.
    pending = new Promise<void>(() => {});
    return;
  }
  pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const ev of EVENTS) {
    window.addEventListener(ev, onInput, { capture: true, passive: true });
  }
}

// Listen from the first moment in the browser, so a tap on an earlier
// screen of the app already counts when a later screen asks.
if (typeof window !== "undefined") start();

/** True once a person has touched, clicked, typed or turned the wheel. */
export function humanSeen(): boolean {
  return resolved;
}

export function whenHuman(): Promise<void> {
  if (resolved) return Promise.resolve();
  start();
  return pending as Promise<void>;
}
