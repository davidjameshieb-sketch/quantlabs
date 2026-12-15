// ═══════════════════════════════════════════════════════════════
// MASHUP RENDER — role-based multi-track render orchestration (2–10 tracks).
//   action=plan     { tracks, pins? }                   roles, timeline, shift report, viral score (no DSP)
//   action=render   { tracks, pins?, mode: clip|full, render_id? }
//                   clip → 30s around the hook moment, synchronous (fast iteration)
//                   full → async: DSP calls back with action=callback; poll action=status
//   action=status   { render_id }                       job + short-lived signed download URLs
//   action=export   { render_id, kind: clip|full }      signed download URL + render_events log
//   action=share    { render_id }                       render_events log
//   action=callback { render_id, token, status, ... }   DSP backend completion hook
//   action=cleanup  (admin)                             purge expired renders + stale uploads (TTL)
// Tracks: [{ fingerprint, storage_path, song_id?, role? }] — must be analyzed first (mashup-analyze).
// Audio stays in private buckets with short TTLs; only plans/reports persist.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, HttpError, json, readBody, requireAdmin, requireEnv, serviceClient } from "../_shared/mashup/http.ts";
import { loadSongs } from "../_shared/mashup/catalog.ts";
import { loadAnalyses, profileFromAnalysis } from "../_shared/mashup/analysis.ts";
import { getDspAdapter, type RenderJobSpec } from "../_shared/mashup/dsp.ts";
import { checkTrack } from "../_shared/mashup/feasibility.ts";
import { ALL_ROLES, buildPlan, type Pin, type PlanTrack, type RenderPlan, type Role } from "../_shared/mashup/render-plan.ts";
import { loadWeights, viralScore } from "../_shared/mashup/viral.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

interface TrackInput { fingerprint: string; storage_path: string; song_id?: number; role?: Role }
interface RenderRequest {
  action: "plan" | "render" | "status" | "export" | "share" | "callback" | "cleanup";
  tracks: TrackInput[];
  pins: Pin[];
  mode: "clip" | "full";
  render_id: string;
  kind: "clip" | "full";
  force: boolean;
  token: string;
  status: "completed" | "failed";
  output_path: string;
  measured_lufs: number;
  error: string;
}
interface RenderRow {
  id: string; status: string; mode: string; plan: StoredPlan; shift_report: unknown; viral: { score?: number; weights_version?: number; factors?: unknown };
  clip_path: string | null; full_path: string | null; measured_lufs: number | null; callback_token: string; error: string | null; expires_at: string;
}
interface StoredPlan extends RenderPlan { inputs: TrackInput[]; pins: Pin[] }

const UPLOADS = "mashup-uploads";
const RENDERS = "mashup-renders";
const UPLOAD_TTL_MS = 2 * 3600_000;
const URL_TTL_S = 3600;

async function prepare(db: SupabaseClient, inputs: TrackInput[], pins: Pin[], force: boolean) {
  if (!Array.isArray(inputs) || inputs.length < 2 || inputs.length > 10) throw new HttpError(400, "Provide 2–10 tracks");
  for (const t of inputs) {
    if (!t.fingerprint || !t.storage_path?.startsWith(`uploads/${t.fingerprint}.`)) throw new HttpError(400, "each track needs fingerprint + storage_path from mashup-analyze");
    if (t.role && !ALL_ROLES.includes(t.role)) throw new HttpError(400, `unknown role ${t.role}`);
  }
  const [analyses, songs] = await Promise.all([
    loadAnalyses(db, inputs.map((t) => t.fingerprint)),
    loadSongs(db, inputs.flatMap((t) => (t.song_id != null ? [Number(t.song_id)] : []))),
  ]);
  const tracks: PlanTrack[] = inputs.map((t, index) => {
    const analysis = analyses.get(t.fingerprint);
    if (!analysis) throw new HttpError(409, `track ${index + 1} has not been analyzed yet`);
    const song = songs.get(Number(t.song_id ?? analysis.song_id)) ?? null;
    return { index, analysis, role: t.role, profile: profileFromAnalysis(analysis, song) };
  });
  let plan: RenderPlan;
  try {
    plan = buildPlan(tracks, (pins ?? []).filter((p) => Number.isInteger(p.track) && Number.isInteger(p.section)));
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
  const checks = tracks.filter((t) => t.index !== plan.home_index).map((t) => checkTrack(tracks[plan.home_index].profile, t.profile, t.index));
  const rejected = checks.filter((c) => c.verdict === "reject");
  if (rejected.length && !force) {
    throw new HttpError(422, "Unworkable pairing — run mashup-validate for alternatives, or pass force=true", { checks });
  }
  const viral = viralScore(tracks.map((t) => t.profile), await loadWeights(db), plan.home_index);
  return { plan, checks, viral, tracks };
}

async function signed(db: SupabaseClient, path: string | null) {
  if (!path) return null;
  const { data } = await db.storage.from(RENDERS).createSignedUrl(path, URL_TTL_S);
  return data?.signedUrl ?? null;
}

async function logEvent(db: SupabaseClient, row: RenderRow, event_type: string, metadata: Record<string, unknown> = {}) {
  const { error } = await db.from("render_events").insert({
    event_type, render_id: row.id,
    song_ids: row.plan.inputs.flatMap((t) => (t.song_id != null ? [Number(t.song_id)] : [])),
    fingerprints: row.plan.inputs.map((t) => t.fingerprint),
    roles: Object.fromEntries(row.plan.roles.map((r, i) => [String(i), r])),
    viral_score: row.viral.score ?? null, factors: row.viral.factors ?? {}, weights_version: row.viral.weights_version ?? null,
    metadata: { mode: row.mode, track_count: row.plan.inputs.length, ...metadata },
  });
  if (error) console.error("[MASHUP-RENDER] render_events insert failed:", error.message);
}

async function getRow(db: SupabaseClient, id: string): Promise<RenderRow> {
  const { data, error } = await db.from("mashup_renders").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new HttpError(404, "render not found");
  return data as RenderRow;
}

async function startRender(db: SupabaseClient, row: RenderRow, mode: "clip" | "full"): Promise<RenderRow> {
  const plan = row.plan;
  const urls = await Promise.all(plan.inputs.map(async (t) => {
    const { data, error } = await db.storage.from(UPLOADS).createSignedUrl(t.storage_path, 1800);
    if (error || !data) throw new HttpError(410, `upload for ${t.fingerprint.slice(0, 12)} expired — re-upload the track`);
    return data.signedUrl;
  }));
  const path = `renders/${row.id}/${mode}.mp3`;
  const { data: up, error: upErr } = await db.storage.from(RENDERS).createSignedUploadUrl(path, { upsert: true });
  if (upErr || !up) throw new Error(`output upload URL failed: ${upErr?.message}`);
  const job: RenderJobSpec = {
    render_id: row.id, mode, clip: mode === "clip" ? plan.clip : null, home: plan.home, target_lufs: -14,
    tracks: plan.tracks.map((t) => ({ ...t, audio_url: urls[t.index] })), schedule: plan.schedule,
    output: { upload_url: up.signedUrl, path, format: "mp3" },
    callback: mode === "full" ? { url: `${requireEnv("SUPABASE_URL")}/functions/v1/mashup-render`, token: row.callback_token } : undefined,
  };
  await db.from("mashup_renders").update({ status: "rendering", mode, error: null }).eq("id", row.id);
  await logEvent(db, row, mode === "clip" ? "render_clip" : "render_full");
  try {
    const res = await getDspAdapter().render(job, { wait: mode === "clip" });
    if (res.status === "completed") {
      const patch = { status: "completed", [mode === "clip" ? "clip_path" : "full_path"]: res.output_path ?? path, measured_lufs: res.measured_lufs ?? null };
      await db.from("mashup_renders").update(patch).eq("id", row.id);
      await logEvent(db, row, "render_complete", { kind: mode, measured_lufs: res.measured_lufs, backend: res.backend });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.from("mashup_renders").update({ status: "failed", error: msg.slice(0, 500) }).eq("id", row.id);
    await logEvent(db, row, "render_failed", { kind: mode, error: msg.slice(0, 200) });
    throw new HttpError(502, `render failed: ${msg}`);
  }
  return getRow(db, row.id);
}

async function respond(db: SupabaseClient, row: RenderRow) {
  return json({
    success: true, render_id: row.id, status: row.status, mode: row.mode, error: row.error, expires_at: row.expires_at,
    plan: { ...row.plan, inputs: undefined }, shift_report: row.shift_report, viral: row.viral, measured_lufs: row.measured_lufs,
    clip_url: await signed(db, row.clip_path), full_url: await signed(db, row.full_path),
  });
}

async function cleanup(db: SupabaseClient) {
  const now = Date.now();
  const { data: expired } = await db.from("mashup_renders").select("id,clip_path,full_path").lt("expires_at", new Date(now).toISOString()).neq("status", "expired").limit(500);
  const renderPaths = (expired ?? []).flatMap((r: { clip_path: string | null; full_path: string | null }) => [r.clip_path, r.full_path].filter((p): p is string => !!p));
  if (renderPaths.length) await db.storage.from(RENDERS).remove(renderPaths);
  if (expired?.length) await db.from("mashup_renders").update({ status: "expired", clip_path: null, full_path: null }).in("id", expired.map((r: { id: string }) => r.id));
  const { data: uploads } = await db.storage.from(UPLOADS).list("uploads", { limit: 1000, sortBy: { column: "created_at", order: "asc" } });
  const stale = (uploads ?? []).filter((o) => o.created_at && now - Date.parse(o.created_at) > UPLOAD_TTL_MS).map((o) => `uploads/${o.name}`);
  if (stale.length) await db.storage.from(UPLOADS).remove(stale);
  return { expired_renders: expired?.length ?? 0, removed_render_objects: renderPaths.length, removed_uploads: stale.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await readBody<RenderRequest>(req);
    const db = serviceClient();

    switch (body.action) {
      case "plan": {
        const { plan, checks, viral } = await prepare(db, body.tracks ?? [], body.pins ?? [], true);
        return json({ success: true, plan, checks, viral, shift_report: plan.shift_report });
      }
      case "render": {
        const mode = body.mode === "full" ? "full" : "clip";
        let row: RenderRow;
        if (body.render_id) {
          row = await getRow(db, body.render_id); // e.g. full-length after approving the clip: reuse the plan
          if (row.status === "expired") throw new HttpError(410, "render expired");
        } else {
          const { plan, viral } = await prepare(db, body.tracks ?? [], body.pins ?? [], !!body.force);
          const stored: StoredPlan = { ...plan, inputs: body.tracks ?? [], pins: body.pins ?? [] };
          const { data, error } = await db.from("mashup_renders").insert({ mode, plan: stored, shift_report: plan.shift_report, viral }).select("*").single();
          if (error || !data) throw new Error(`render insert failed: ${error?.message}`);
          row = data as RenderRow;
        }
        return respond(db, await startRender(db, row, mode));
      }
      case "status":
        return respond(db, await getRow(db, String(body.render_id ?? "")));
      case "export": {
        const row = await getRow(db, String(body.render_id ?? ""));
        const kind = body.kind === "full" ? "full" : "clip";
        const url = await signed(db, kind === "full" ? row.full_path : row.clip_path);
        if (!url) throw new HttpError(409, `${kind} render not available`);
        await logEvent(db, row, kind === "full" ? "export_full" : "export_clip");
        return json({ success: true, url, expires_in_s: URL_TTL_S });
      }
      case "share": {
        const row = await getRow(db, String(body.render_id ?? ""));
        await logEvent(db, row, "share");
        return json({ success: true });
      }
      case "callback": {
        const row = await getRow(db, String(body.render_id ?? ""));
        if (!body.token || body.token !== row.callback_token) throw new HttpError(403, "bad callback token");
        const ok = body.status === "completed";
        await db.from("mashup_renders").update(ok
          ? { status: "completed", full_path: body.output_path ?? `renders/${row.id}/full.mp3`, measured_lufs: body.measured_lufs ?? null }
          : { status: "failed", error: String(body.error ?? "unknown").slice(0, 500) }).eq("id", row.id);
        await logEvent(db, row, ok ? "render_complete" : "render_failed", { kind: "full", measured_lufs: body.measured_lufs, error: body.error });
        return json({ success: true });
      }
      case "cleanup":
        requireAdmin(req);
        return json({ success: true, ...(await cleanup(db)) });
      default:
        throw new HttpError(400, "action must be plan | render | status | export | share | callback | cleanup");
    }
  } catch (err) {
    return errorResponse("MASHUP-RENDER", err);
  }
});
