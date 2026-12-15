// ═══════════════════════════════════════════════════════════════
// MATRIX BUILD — computes pair_scores (the compatibility graph) from song_dna.
// Metadata only: Camelot distance, tempo ratio, era/genre contrast, novelty.
// Admin-only. Resumable: processes a slice of "home" songs per call and returns
// next_cursor; pass run_all=true to keep going until the wall-clock budget ends.
// Each song keeps its top-K edges (by viral prior, plus top novelty) so the graph
// stays queryable instead of a raw ~2M-pair grid.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, json, num, readBody, requireAdmin, serviceClient } from "../_shared/mashup/http.ts";
import { loadAllSongs, type SongRow } from "../_shared/mashup/catalog.ts";
import { scorePair, type PairScore } from "../_shared/mashup/music.ts";

interface BuildRequest {
  cursor: number; // index into id-ordered song list
  batch_size: number;
  per_song_cap: number;
  novelty_cap: number;
  min_compatibility: number;
  run_all: boolean;
  song_id: number; // rebuild edges for a single song (incremental)
}

const WALL_BUDGET_MS = 110_000;

function edgesFor(home: SongRow, songs: SongRow[], cap: number, noveltyCap: number, minCompat: number): PairScore[] {
  const scored: PairScore[] = [];
  for (const other of songs) {
    if (other.id === home.id) continue;
    const [a, b] = home.id < other.id ? [home, other] : [other, home];
    const s = scorePair(a, b);
    if (s && s.compatibility >= minCompat) scored.push(s);
  }
  const byViral = [...scored].sort((x, y) => y.viral_prior - x.viral_prior).slice(0, cap);
  const byNovelty = [...scored].sort((x, y) => y.novelty - x.novelty).slice(0, noveltyCap);
  const keep = new Map<string, PairScore>();
  for (const s of [...byViral, ...byNovelty]) keep.set(`${s.song_a}:${s.song_b}`, s);
  return [...keep.values()];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    requireAdmin(req);
    const body = await readBody<BuildRequest>(req);
    const db = serviceClient();
    const started = Date.now();

    const batch = num(body.batch_size, 100, 1, 500);
    const cap = num(body.per_song_cap, 120, 10, 1000);
    const noveltyCap = num(body.novelty_cap, 30, 0, 500);
    const minCompat = num(body.min_compatibility, 0.45, 0, 1);
    let cursor = num(body.cursor, 0, 0);

    const songs = await loadAllSongs(db);
    const homes = body.song_id != null ? songs.filter((s) => s.id === Number(body.song_id)) : null;
    if (homes && homes.length === 0) return json({ success: false, error: `song ${body.song_id} not found` }, 404);
    console.log(`[MATRIX-BUILD] ${songs.length} songs, cursor=${cursor}, batch=${batch}, cap=${cap}`);

    let written = 0;
    let processed = 0;
    do {
      const slice = homes ?? songs.slice(cursor, cursor + batch);
      if (slice.length === 0) break;
      const rows = new Map<string, PairScore>();
      for (const home of slice) {
        for (const e of edgesFor(home, songs, cap, noveltyCap, minCompat)) rows.set(`${e.song_a}:${e.song_b}`, e);
      }
      const all = [...rows.values()].map((r) => ({ ...r, computed_at: new Date().toISOString() }));
      for (let i = 0; i < all.length; i += 1000) {
        const { error } = await db.from("pair_scores").upsert(all.slice(i, i + 1000), { onConflict: "song_a,song_b" });
        if (error) throw new Error(`pair_scores upsert failed: ${error.message}`);
      }
      written += all.length;
      processed += slice.length;
      if (homes) break;
      cursor += slice.length;
    } while (body.run_all && cursor < songs.length && Date.now() - started < WALL_BUDGET_MS);

    const done = homes != null || cursor >= songs.length;
    return json({
      success: true,
      processed_songs: processed,
      pairs_written: written,
      next_cursor: done ? null : cursor,
      total_songs: songs.length,
      elapsed_ms: Date.now() - started,
    });
  } catch (err) {
    return errorResponse("MATRIX-BUILD", err);
  }
});
