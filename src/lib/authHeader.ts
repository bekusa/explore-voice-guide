/**
 * `Authorization: Bearer <access token>` for the signed-in user, or an
 * empty object when nobody is signed in. Spread into fetch headers for
 * routes that only do paid work for a real account — /api/tts
 * synthesises new audio only for a signed-in user (Beka 2026-12-20,
 * Lovable security scan). Never throws.
 */
import { supabase } from "@/integrations/supabase/client";

export async function authHeader(): Promise<Record<string, string>> {
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
