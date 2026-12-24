/**
 * Who is calling? Resolves the signed-in user from the request's
 * `Authorization: Bearer <access token>` header, verified server-side by
 * Supabase (never trusting a user id from the body). null when there is
 * no token or it is invalid/expired.
 *
 * Same check as /api/account/delete, shared so other routes can gate
 * paid work on a real session (Beka 2026-12-20, Lovable security scan:
 * "Anyone can listen to narrated guides without signing in").
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Is this /api/tts request our own 6-hourly voice test? The
 * `health-check` edge function writes the test's cache key into
 * `health_canary_audio` just before it calls us. Only the service role
 * can write there (RLS on, no policies), so the row is the proof — no
 * shared secret needed. Beka 2026-12-25: closing /api/tts to anonymous
 * callers also locked this test out (401 "signin", false red alarm).
 */
export async function isHealthCheckAudio(cacheKey: string): Promise<boolean> {
  try {
    // The generated Database type does not know the health_* tables.
    const db = supabaseAdmin as unknown as SupabaseClient;
    const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const { data, error } = await db
      .from("health_canary_audio")
      .select("cache_key")
      .eq("cache_key", cacheKey)
      .gte("created_at", since)
      .limit(1);
    return !error && (data?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function requestUserId(request: Request): Promise<string | null> {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!token) return null;
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user.id;
  } catch {
    return null;
  }
}
