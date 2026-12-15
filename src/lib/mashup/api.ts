// Typed client for the mashup edge functions. Audio is uploaded straight from
// the browser to a private, short-TTL bucket via a signed URL; only derived
// analysis is persisted server-side.
import { supabase } from "@/integrations/supabase/client";

export const ROLES = ["harmonic_bed", "lead_vocal", "drum_foundation", "hook", "bridge", "texture", "drop"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_LABEL: Record<Role, string> = {
  harmonic_bed: "Harmonic bed", lead_vocal: "Lead vocal", drum_foundation: "Drums",
  hook: "Hook", bridge: "Bridge", texture: "Texture", drop: "Drop",
};

export interface Song {
  id: number; title: string; artist: string; year: number; genre: string; bpm: number;
  key: string; camelot: string; chart_peak: number | null; themes: string[]; energy: number;
}
export interface Pair {
  song_a: number; song_b: number; compatibility: number; novelty: number; viral_prior: number;
  camelot_relation: string; tempo_ratio: string; stretch_pct: number; pitch_shift_semitones: number;
  era_gap: number; theme_overlap: string[]; a: Song; b: Song;
}
export interface Chain { score: number; arc: { score: number; peak_position: number }; transitions: number[]; songs: Song[] }

export interface Section { label: string; start: number; end: number; energy: number }
export interface Analysis {
  fingerprint: string; song_id: number | null; duration_s: number | null; bpm: number | null; musical_key: string | null;
  camelot: string | null; structure: Section[]; descriptors: Record<string, unknown>;
}
export interface Factor { value: number; weight: number; contribution: number; detail: string }
export interface Viral {
  score: number; weights_version: number; factors: Record<string, Factor>;
  arc?: { score: number; peak_position: number };
  moments?: Array<{ hook_ref: string; hook_time: number; boundary_ref: string; boundary_time: number; offset_beats: number }>;
}
export interface TrackCheck { index: number; verdict: "ok" | "warn" | "reject"; tempo_ratio: string; stretch_pct: number; pitch_shift_semitones: number; reasons: string[] }
export interface Alternative { replaces_index: number; song: Song; compatibility: number; viral_prior: number; stretch_pct: number; pitch_shift_semitones: number; why: string }
export interface Validation { ok: boolean; verdict: "works" | "stretch" | "wont_work"; message: string; home_index: number; checks: TrackCheck[]; alternatives: Alternative[] }
export interface ShiftRow { index: number; role: Role; title: string | null; source_bpm: number; source_key: string; tempo_ratio: string; stretch_pct: number; semitones: number; target_bpm: number; target_key: string }
export interface Plan {
  home_index: number; home: { bpm: number; key: string }; roles: Role[]; duration_s: number;
  clip: { start_s: number; duration_s: number }; sections: Array<Section & { active: number[] }>; shift_report: ShiftRow[];
}
export interface RenderState {
  render_id: string; status: "planned" | "rendering" | "completed" | "failed" | "expired"; mode: "clip" | "full"; error: string | null;
  plan: Plan; shift_report: ShiftRow[]; viral: Viral; measured_lufs: number | null; clip_url: string | null; full_url: string | null; expires_at: string;
}
export interface TrackRef { fingerprint: string; storage_path: string; song_id?: number; role?: Role }
export interface Pin { track: number; section: number }

async function call<T>(fn: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T & { success?: boolean; error?: string }>(fn, { body });
  if (error) {
    let msg = error.message;
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === "function") {
      try { msg = ((await ctx.json()) as { error?: string }).error ?? msg; } catch { /* keep default */ }
    }
    throw new Error(msg);
  }
  if (!data) throw new Error(`${fn}: empty response`);
  if (data.success === false) throw new Error(data.error ?? `${fn} failed`);
  return data;
}

export const matrix = {
  search: (q: string) => call<{ songs: Song[] }>("matrix-query", { mode: "search", q }).then((r) => r.songs),
  topViral: (decade?: number, decade_b?: number) => call<{ pairs: Pair[] }>("matrix-query", { mode: "top_viral", decade, decade_b, limit: 25 }).then((r) => r.pairs),
  surprising: (decade?: number) => call<{ pairs: Pair[] }>("matrix-query", { mode: "surprising", decade, limit: 25 }).then((r) => r.pairs),
  neighbors: (song_id: number) => call<{ pairs: Pair[] }>("matrix-query", { mode: "neighbors", song_id, limit: 25 }).then((r) => r.pairs),
  chains: (start_song_id?: number, length = 4) => call<{ chains: Chain[] }>("matrix-query", { mode: "chains", start_song_id, length, limit: 6 }).then((r) => r.chains),
};

export async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash → (cache check + signed upload) → upload → analyze (skipped on fingerprint hit). */
export async function uploadAndAnalyze(file: File, songId: number | undefined, onStage: (s: "hashing" | "uploading" | "analyzing") => void) {
  onStage("hashing");
  const fingerprint = await sha256(file);
  const prep = await call<{ cached: boolean; analysis: Analysis | null; upload: { path: string; token: string } }>("mashup-analyze", {
    action: "prepare", fingerprint, content_type: file.type || "audio/mpeg",
  });
  onStage("uploading");
  const { error } = await supabase.storage.from("mashup-uploads").uploadToSignedUrl(prep.upload.path, prep.upload.token, file, { contentType: file.type || "audio/mpeg" });
  if (error) throw new Error(`upload failed: ${error.message}`);
  if (prep.cached && prep.analysis) return { fingerprint, storage_path: prep.upload.path, analysis: prep.analysis, cached: true };
  onStage("analyzing");
  const res = await call<{ analysis: Analysis; cached: boolean }>("mashup-analyze", { action: "analyze", fingerprint, storage_path: prep.upload.path, song_id: songId });
  return { fingerprint, storage_path: prep.upload.path, analysis: res.analysis, cached: res.cached };
}

export const scoring = {
  viral: (tracks: Array<{ song_id?: number; fingerprint?: string; role?: Role }>) => call<Viral>("viral-score", { tracks }),
  validate: (tracks: Array<{ song_id?: number; fingerprint?: string; role?: Role }>) => call<Validation>("mashup-validate", { tracks }),
};

export const render = {
  plan: (tracks: TrackRef[], pins: Pin[]) => call<{ plan: Plan; viral: Viral; checks: TrackCheck[] }>("mashup-render", { action: "plan", tracks, pins }),
  clip: (tracks: TrackRef[], pins: Pin[], force = false) => call<RenderState>("mashup-render", { action: "render", mode: "clip", tracks, pins, force }),
  full: (render_id: string) => call<RenderState>("mashup-render", { action: "render", mode: "full", render_id }),
  status: (render_id: string) => call<RenderState>("mashup-render", { action: "status", render_id }),
  export: (render_id: string, kind: "clip" | "full") => call<{ url: string }>("mashup-render", { action: "export", render_id, kind }).then((r) => r.url),
  share: (render_id: string) => call<{ success: boolean }>("mashup-render", { action: "share", render_id }),
};
