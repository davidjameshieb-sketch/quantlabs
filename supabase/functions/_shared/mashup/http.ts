// Shared HTTP + Supabase plumbing for mashup edge functions (mirrors the
// corsHeaders/json/service-role pattern used across supabase/functions/).
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-admin-token, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

export function errorResponse(tag: string, err: unknown): Response {
  if (err instanceof HttpError) return json({ success: false, error: err.message, details: err.details }, err.status);
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[${tag}] error:`, message);
  return json({ success: false, error: message }, 500);
}

export function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new HttpError(500, `${name} not configured`);
  return v;
}

export function serviceClient(): SupabaseClient {
  return createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"));
}

export async function readBody<T>(req: Request): Promise<Partial<T>> {
  if (req.method === "GET") {
    const params = Object.fromEntries(new URL(req.url).searchParams.entries());
    return params as Partial<T>;
  }
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as Partial<T>;
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

/** Admin-only endpoints (matrix-build, reweight). Accepts MASHUP_ADMIN_TOKEN or the service-role key. */
export function requireAdmin(req: Request): void {
  const token = req.headers.get("x-admin-token") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const allowed = [Deno.env.get("MASHUP_ADMIN_TOKEN"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")].filter(Boolean);
  if (!token || !allowed.includes(token)) throw new HttpError(401, "Admin token required");
}

export function num(v: unknown, fallback: number, min = -Infinity, max = Infinity): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
