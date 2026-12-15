// song_dna access helpers shared by matrix-* / viral-score / validate.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SongLike } from "./music.ts";

export interface SongRow extends SongLike {
  title: string;
  artist: string;
  decade: number;
  camelot: string;
  hook_offset_s: number | null;
}

export const SONG_COLUMNS = "id,title,artist,year,decade,genre,bpm,musical_key,camelot,chart_peak,themes,energy,hook_offset_s";

const normalize = (r: SongRow): SongRow => ({
  ...r,
  bpm: Number(r.bpm),
  energy: Number(r.energy),
  hook_offset_s: r.hook_offset_s == null ? null : Number(r.hook_offset_s),
});

export async function loadAllSongs(db: SupabaseClient): Promise<SongRow[]> {
  const out: SongRow[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await db.from("song_dna").select(SONG_COLUMNS).order("id").range(from, from + page - 1);
    if (error) throw new Error(`song_dna load failed: ${error.message}`);
    const rows = (data ?? []) as SongRow[];
    out.push(...rows.map(normalize));
    if (rows.length < page) return out;
  }
}

export async function loadSongs(db: SupabaseClient, ids: number[]): Promise<Map<number, SongRow>> {
  const unique = [...new Set(ids)].filter((x) => Number.isInteger(x));
  const map = new Map<number, SongRow>();
  for (let i = 0; i < unique.length; i += 300) {
    const { data, error } = await db.from("song_dna").select(SONG_COLUMNS).in("id", unique.slice(i, i + 300));
    if (error) throw new Error(`song_dna lookup failed: ${error.message}`);
    for (const r of (data ?? []) as SongRow[]) map.set(r.id, normalize(r));
  }
  return map;
}

export function songSummary(s: SongRow) {
  return {
    id: s.id, title: s.title, artist: s.artist, year: s.year, genre: s.genre, bpm: s.bpm,
    key: s.musical_key, camelot: s.camelot, chart_peak: s.chart_peak, themes: s.themes, energy: s.energy,
  };
}
