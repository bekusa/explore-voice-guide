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
import { supabaseAdmin } from "@/integrations/supabase/client.server";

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
