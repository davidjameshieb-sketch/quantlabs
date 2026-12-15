// ═══════════════════════════════════════════════════════════════
// MASHUP ANALYZE — BPM/downbeats, key, structure (verse/chorus/drop), stem
// metadata for a user-supplied track, via the swappable DSP adapter
// (_shared/mashup/dsp.ts). Results are cached in track_analysis keyed by the
// audio fingerprint (SHA-256 of the file bytes, computed client-side); a
// fingerprint hit skips re-analysis entirely. Only derived analysis persists —
// the uploaded audio lives in the private `mashup-uploads` bucket with a short
// TTL and is never copied into tables.
//
//   action=prepare { fingerprint, content_type }  → cached analysis (if any) + signed upload URL
//   action=analyze { fingerprint, storage_path, song_id?, force? } → analysis (cache-first)
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, HttpError, json, readBody, serviceClient } from "../_shared/mashup/http.ts";
import { getDspAdapter } from "../_shared/mashup/dsp.ts";
import { camelotString, parseKey } from "../_shared/mashup/music.ts";
import type { AnalysisRow } from "../_shared/mashup/analysis.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

interface AnalyzeRequest {
  action: "prepare" | "analyze";
  fingerprint: string;
  content_type: string;
  storage_path: string;
  song_id: number;
  force: boolean;
}

const BUCKET = "mashup-uploads";
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const EXT: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/flac": "flac", "audio/x-flac": "flac", "audio/aac": "aac", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
  "audio/ogg": "ogg", "audio/webm": "webm",
};

async function cached(db: SupabaseClient, fingerprint: string): Promise<AnalysisRow | null> {
  const { data, error } = await db.from("track_analysis").select("*").eq("fingerprint", fingerprint).maybeSingle();
  if (error) throw new Error(`track_analysis lookup failed: ${error.message}`);
  return (data as AnalysisRow | null) ?? null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await readBody<AnalyzeRequest>(req);
    const fingerprint = String(body.fingerprint ?? "").toLowerCase();
    if (!FINGERPRINT_RE.test(fingerprint)) throw new HttpError(400, "fingerprint must be a hex SHA-256 of the audio bytes");
    const db = serviceClient();
    const hit = await cached(db, fingerprint);

    if (body.action === "prepare") {
      const ext = EXT[String(body.content_type ?? "")];
      if (!ext) throw new HttpError(415, `Unsupported audio type ${body.content_type}`);
      const path = `uploads/${fingerprint}.${ext}`;
      const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true });
      if (error || !data) throw new Error(`signed upload URL failed: ${error?.message}`);
      return json({ success: true, cached: hit != null, analysis: hit, upload: { bucket: BUCKET, path: data.path, token: data.token, signed_url: data.signedUrl } });
    }

    if (body.action !== "analyze") throw new HttpError(400, "action must be prepare or analyze");

    if (hit && !body.force) {
      if (body.song_id != null && hit.song_id == null) {
        await db.from("track_analysis").update({ song_id: Number(body.song_id) }).eq("fingerprint", fingerprint);
        hit.song_id = Number(body.song_id);
      }
      console.log(`[MASHUP-ANALYZE] cache hit ${fingerprint.slice(0, 12)}`);
      return json({ success: true, cached: true, analysis: hit });
    }

    const path = String(body.storage_path ?? "");
    if (!path.startsWith(`uploads/${fingerprint}.`)) throw new HttpError(400, "storage_path must be the path returned by prepare");
    const { data: signed, error: signErr } = await db.storage.from(BUCKET).createSignedUrl(path, 600);
    if (signErr || !signed) throw new HttpError(404, `upload not found: ${signErr?.message}`);

    let hints: { bpm?: number; key?: string } | undefined;
    if (body.song_id != null) {
      const { data: song } = await db.from("song_dna").select("bpm,musical_key").eq("id", Number(body.song_id)).maybeSingle();
      if (song) hints = { bpm: Number(song.bpm), key: String(song.musical_key) };
    }

    const adapter = getDspAdapter();
    const started = Date.now();
    // Metadata hints are priors only: real backends re-estimate and may disagree.
    const a = await adapter.analyze({ audio_url: signed.signedUrl, fingerprint, hints });
    const k = parseKey(a.key);
    const row: AnalysisRow = {
      fingerprint,
      fingerprint_method: "sha256",
      song_id: body.song_id != null ? Number(body.song_id) : hit?.song_id ?? null,
      duration_s: a.duration_s,
      bpm: a.bpm,
      bpm_confidence: a.bpm_confidence,
      beat_grid: a.beat_grid,
      musical_key: k ? a.key : null,
      camelot: k ? camelotString(k) : null,
      key_confidence: a.key_confidence,
      structure: a.structure,
      stems: a.stems,
      descriptors: a.descriptors,
      backend: a.backend,
      backend_version: a.backend_version,
    };
    const { error } = await db.from("track_analysis").upsert(row, { onConflict: "fingerprint" });
    if (error) throw new Error(`track_analysis write failed: ${error.message}`);
    console.log(`[MASHUP-ANALYZE] ${adapter.name} analyzed ${fingerprint.slice(0, 12)} in ${Date.now() - started}ms`);
    return json({ success: true, cached: false, analysis: row, backend: adapter.name });
  } catch (err) {
    return errorResponse("MASHUP-ANALYZE", err);
  }
});
