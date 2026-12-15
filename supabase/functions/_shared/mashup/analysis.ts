// track_analysis rows (derived analysis cached by audio fingerprint) → TrackProfile.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { parseKey, recognizability } from "./music.ts";
import type { Section, SongMeta, TrackProfile } from "./viral.ts";

export interface BeatGrid { beats: number[]; downbeats: number[]; meter: number }

export interface StemInfo { name: "vocals" | "drums" | "bass" | "other"; rms_db: number; presence: number }

export interface Descriptors {
  loudness_lufs?: number;
  vocal_ratio?: number;      // 0–1, share of energy in the vocal stem
  percussive_ratio?: number; // 0–1
  harmonic_ratio?: number;   // 0–1
  energy?: number;           // 0–1 overall
  hook_times?: number[];     // seconds
}

export interface AnalysisRow {
  fingerprint: string;
  fingerprint_method: string;
  song_id: number | null;
  duration_s: number | null;
  bpm: number | null;
  bpm_confidence: number | null;
  beat_grid: BeatGrid;
  musical_key: string | null;
  camelot: string | null;
  key_confidence: number | null;
  structure: Section[];
  stems: { method?: string; stems?: StemInfo[] };
  descriptors: Descriptors;
  backend: string;
  backend_version: string | null;
  created_at?: string;
}

export async function loadAnalyses(db: SupabaseClient, fingerprints: string[]): Promise<Map<string, AnalysisRow>> {
  const map = new Map<string, AnalysisRow>();
  const unique = [...new Set(fingerprints)];
  if (!unique.length) return map;
  const { data, error } = await db.from("track_analysis").select("*").in("fingerprint", unique);
  if (error) throw new Error(`track_analysis lookup failed: ${error.message}`);
  for (const r of (data ?? []) as AnalysisRow[]) map.set(r.fingerprint, r);
  return map;
}

/** Real analysis wins; song_dna metadata (if linked) fills year/genre/themes/chart. */
export function profileFromAnalysis(a: AnalysisRow, song: SongMeta | null): TrackProfile {
  const key = parseKey(a.musical_key ?? song?.musical_key ?? "C") ?? { pc: 0, mode: "major" as const };
  const sections = (a.structure ?? []).map((s) => ({ ...s, start: Number(s.start), end: Number(s.end), energy: Number(s.energy) }));
  const hooks = a.descriptors?.hook_times?.length
    ? a.descriptors.hook_times
    : sections.filter((s) => s.label === "chorus" || s.label === "drop").map((s) => s.start);
  return {
    ref: `fp:${a.fingerprint.slice(0, 12)}`,
    song_id: song?.id ?? a.song_id,
    title: song?.title ?? null,
    year: song?.year ?? null,
    genre: song?.genre ?? null,
    bpm: Number(a.bpm ?? song?.bpm ?? 120),
    key,
    chart_peak: song?.chart_peak ?? null,
    themes: song?.themes ?? [],
    energy: a.descriptors?.energy ?? song?.energy ?? 0.6,
    duration_s: Number(a.duration_s ?? sections.at(-1)?.end ?? 180),
    hook_times: hooks,
    sections,
  };
}

export const isRecognizable = (p: TrackProfile) => recognizability(p.chart_peak) > 0.6;
