/**
 * "Is this guest a person?" — Cloudflare Turnstile, asked ONLY when a
 * guest is about to have a new list written by Claude. Beka 2026-12-27:
 * "4 გააკეთე თუ არ ანელებს". Cached lists, signed-in users and every
 * other route never meet it, so nothing they do gets slower.
 *
 * Off until both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY exist in
 * Lovable Project Secrets. If Cloudflare itself does not answer, or the
 * secret is wrong, the guest is let through: the daily guest limit
 * (ai_daily_limits) still caps the cost.
 */
import { logError } from "@/lib/errorLog.server";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** null = go ahead; otherwise the public site key the browser needs for the check. */
export async function guestCheckNeeded(token: string | null): Promise<string | null> {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secret) return null;
  if (!token || token.length > 2048) return siteKey;
  try {
    const res = await fetch(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    const out = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    if (out.success) return null;
    const codes = out["error-codes"] ?? [];
    if (codes.some((c) => c.endsWith("-input-secret") || c === "internal-error")) {
      await logError({
        service: "turnstile",
        route: "/api/attractions",
        kind: "bad-response",
        message: `Turnstile could not check a guest: ${codes.join(", ")}`,
      });
      return null;
    }
    return siteKey;
  } catch {
    return null;
  }
}
