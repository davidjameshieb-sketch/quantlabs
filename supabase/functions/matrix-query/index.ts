// ═══════════════════════════════════════════════════════════════
// MATRIX QUERY — graph queries over pair_scores / song_dna.
//   mode=search      { q }                         song lookup (title/artist)
//   mode=top_viral   { decade?, decade_b?, limit } highest viral-prior pairs
//   mode=surprising  { decade?, min_compatibility } high-novelty yet compatible
//   mode=neighbors   { song_id, sort? }            best partners for one song
//   mode=chains      { start_song_id?, length, threshold, decade? }
//     A→B→C… where every transition clears `threshold`, ranked by transition
//     quality AND the chain's energy arc (tension/release, peak ~60–70%,
//     hook in the first 15s) — not pairwise scores alone.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, HttpError, json, num, readBody, serviceClient } from "../_shared/mashup/http.ts";
import { loadSongs, SONG_COLUMNS, songSummary, type SongRow } from "../_shared/mashup/catalog.ts";
import { scoreArc, targetArc, type ArcBreakdown } from "../_shared/mashup/viral.ts";
import { hash01, round } from "../_shared/mashup/music.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

type Mode = "search" | "top_viral" | "surprising" | "neighbors" | "chains";

interface QueryRequest {
  mode: Mode;
  q: string;
  decade: number;
  decade_b: number;
  limit: number;
  song_id: number;
  start_song_id: number;
  sort: "viral" | "novelty" | "compatibility";
  length: number;
  threshold: number;
  min_compatibility: number;
  beam: number;
  seed: string;
}

interface PairRow {
  song_a: number; song_b: number; compatibility: number; novelty: number; viral_prior: number;
  camelot_relation: string; harmonic_distance: number; pitch_shift_semitones: number;
  tempo_ratio: string; stretch_pct: number; era_gap: number; theme_overlap: number;
}

const PAIR_COLUMNS = "song_a,song_b,compatibility,novelty,viral_prior,camelot_relation,harmonic_distance,pitch_shift_semitones,tempo_ratio,stretch_pct,era_gap,theme_overlap";
const SORT_COLUMN = { viral: "viral_prior", novelty: "novelty", compatibility: "compatibility" } as const;

const toNum = (r: PairRow): PairRow => ({
  ...r, compatibility: Number(r.compatibility), novelty: Number(r.novelty), viral_prior: Number(r.viral_prior), stretch_pct: Number(r.stretch_pct),
});

async function decadeIds(db: SupabaseClient, decade: number): Promise<number[]> {
  const { data, error } = await db.from("song_dna").select("id").eq("decade", decade).limit(2000);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r: { id: number }) => r.id);
}

async function hydrate(db: SupabaseClient, pairs: PairRow[]) {
  const songs = await loadSongs(db, pairs.flatMap((p) => [p.song_a, p.song_b]));
  return pairs.flatMap((p) => {
    const a = songs.get(p.song_a);
    const b = songs.get(p.song_b);
    return a && b ? [{ ...toNum(p), a: songSummary(a), b: songSummary(b) }] : [];
  });
}

async function pairQuery(db: SupabaseClient, body: Partial<QueryRequest>, sort: keyof typeof SORT_COLUMN, minCompat: number) {
  const limit = num(body.limit, 25, 1, 100);
  let q = db.from("pair_scores").select(PAIR_COLUMNS).gte("compatibility", minCompat);
  if (body.decade != null) {
    const ids = await decadeIds(db, Number(body.decade));
    if (!ids.length) return [];
    if (body.decade_b != null) {
      // Cross-era: one side in each decade.
      const idsB = await decadeIds(db, Number(body.decade_b));
      if (!idsB.length) return [];
      const [x, y] = [ids.join(","), idsB.join(",")];
      q = q.or(`and(song_a.in.(${x}),song_b.in.(${y})),and(song_a.in.(${y}),song_b.in.(${x}))`);
    } else {
      q = q.or(`song_a.in.(${ids.join(",")}),song_b.in.(${ids.join(",")})`);
    }
  }
  const { data, error } = await q.order(SORT_COLUMN[sort], { ascending: false }).limit(limit);
  if (error) throw new Error(`pair_scores query failed: ${error.message}`);
  return hydrate(db, (data ?? []) as PairRow[]);
}

// ── Chains ───────────────────────────────────────────────────────

interface Chain { ids: number[]; transitions: number[]; score: number; arc: ArcBreakdown }

async function neighborsOf(db: SupabaseClient, ids: number[], threshold: number, perNode: number): Promise<Map<number, PairRow[]>> {
  const list = ids.join(",");
  const { data, error } = await db.from("pair_scores").select(PAIR_COLUMNS)
    .or(`song_a.in.(${list}),song_b.in.(${list})`).gte("compatibility", threshold)
    .order("viral_prior", { ascending: false }).limit(Math.min(5000, ids.length * perNode * 3));
  if (error) throw new Error(`chain expansion failed: ${error.message}`);
  const out = new Map<number, PairRow[]>();
  for (const raw of (data ?? []) as PairRow[]) {
    const r = toNum(raw);
    for (const id of [r.song_a, r.song_b]) {
      if (!ids.includes(id)) continue;
      const arr = out.get(id) ?? [];
      if (arr.length < perNode) arr.push(r);
      out.set(id, arr);
    }
  }
  return out;
}

/** Chain energy arc: each song is an equal-length segment; transitions add tension. */
function chainArc(ids: number[], songs: Map<number, SongRow>): ArcBreakdown {
  const n = ids.length;
  const points = ids.map((id, i) => ({ t: (i + 0.5) / n, energy: songs.get(id)?.energy ?? 0.5 }));
  const firstHook = songs.get(ids[0])?.hook_offset_s ?? null;
  return scoreArc(points, firstHook);
}

/** Beam heuristic for partial chains: how well each song's energy fits the target arc at its FINAL slot. */
function partialArcFit(ids: number[], songs: Map<number, SongRow>, finalLength: number): number {
  const fit = ids.map((id, i) => {
    const want = 0.4 + 0.58 * targetArc((i + 0.5) / finalLength);
    return 1 - Math.min(1, Math.abs((songs.get(id)?.energy ?? 0.5) - want) / 0.4);
  });
  return fit.reduce((a, b) => a + b, 0) / fit.length;
}

function chainScore(transitions: number[], arc: ArcBreakdown): number {
  const mean = transitions.reduce((a, b) => a + b, 0) / Math.max(1, transitions.length);
  const weakest = Math.min(...transitions);
  return round(100 * (0.35 * mean + 0.1 * weakest + 0.55 * arc.score), 1);
}

async function findChains(db: SupabaseClient, body: Partial<QueryRequest>) {
  const length = num(body.length, 4, 3, 8);
  const threshold = num(body.threshold, 0.65, 0.3, 0.98);
  const beam = num(body.beam, 12, 2, 40);
  const limit = num(body.limit, 10, 1, 25);

  let seeds: number[];
  if (body.start_song_id != null) {
    seeds = [Number(body.start_song_id)];
  } else {
    // Openers: top-20 hits with an early hook (≤15s) and mid energy, leaving headroom to build.
    let q = db.from("song_dna").select("id").lte("hook_offset_s", 15).lte("chart_peak", 20)
      .gte("energy", 0.4).lte("energy", 0.8).limit(400);
    if (body.decade != null) q = q.eq("decade", Number(body.decade));
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    // Deterministic per `seed` (defaults to today) so results rotate daily but are reproducible.
    const salt = String(body.seed ?? new Date().toISOString().slice(0, 10));
    seeds = (data ?? []).map((r: { id: number }) => r.id)
      .sort((a: number, b: number) => hash01(`${salt}:${a}`) - hash01(`${salt}:${b}`)).slice(0, beam);
  }
  if (!seeds.length) return [];

  const songs = await loadSongs(db, seeds);
  let frontier: Chain[] = seeds.map((id) => ({ ids: [id], transitions: [], score: 0, arc: chainArc([id], songs) }));
  const finished: Chain[] = [];

  for (let depth = 1; depth < length && frontier.length; depth++) {
    const tails = [...new Set(frontier.map((c) => c.ids.at(-1) as number))];
    const nbrs = await neighborsOf(db, tails, threshold, 25);
    const newIds = [...nbrs.values()].flat().flatMap((p) => [p.song_a, p.song_b]).filter((id) => !songs.has(id));
    for (const [id, s] of await loadSongs(db, newIds)) songs.set(id, s);

    const next: Chain[] = [];
    for (const c of frontier) {
      const tail = c.ids.at(-1) as number;
      for (const p of nbrs.get(tail) ?? []) {
        const nxt = p.song_a === tail ? p.song_b : p.song_a;
        if (c.ids.includes(nxt) || !songs.has(nxt)) continue;
        const ids = [...c.ids, nxt];
        const transitions = [...c.transitions, p.compatibility];
        const arc = chainArc(ids, songs);
        const complete = ids.length === length;
        // Complete chains: full arc evaluation. Partial: transitions + fit to the target arc slots.
        const score = complete ? chainScore(transitions, arc)
          : round(100 * (0.45 * (transitions.reduce((a, b) => a + b, 0) / transitions.length) + 0.55 * partialArcFit(ids, songs, length)), 1);
        next.push({ ids, transitions, arc, score });
      }
    }
    next.sort((a, b) => b.score - a.score);
    // Diversity: cap chains per tail so the beam doesn't collapse onto one hub song.
    const perTail = new Map<number, number>();
    frontier = next.filter((c) => {
      const t = c.ids.at(-1) as number;
      const k = (perTail.get(t) ?? 0) + 1;
      perTail.set(t, k);
      return k <= 2;
    }).slice(0, beam * 4);
    if (depth === length - 1) finished.push(...frontier);
  }

  // Diversity in the final list: at most one chain per opening transition.
  const seenOpenings = new Set<string>();
  const distinct = finished.sort((a, b) => b.score - a.score).filter((c) => {
    const k = `${c.ids[0]}>${c.ids[1]}`;
    if (seenOpenings.has(k)) return false;
    seenOpenings.add(k);
    return true;
  });
  return distinct.slice(0, limit).map((c) => ({
    score: c.score,
    arc: c.arc,
    transitions: c.transitions.map((t) => round(t, 3)),
    songs: c.ids.map((id) => songSummary(songs.get(id) as SongRow)),
  }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await readBody<QueryRequest>(req);
    const db = serviceClient();
    const mode: Mode = body.mode ?? "top_viral";

    switch (mode) {
      case "search": {
        const q = String(body.q ?? "").trim().replace(/[%,()]/g, " ");
        if (q.length < 2) throw new HttpError(400, "q must be at least 2 characters");
        const { data, error } = await db.from("song_dna").select(SONG_COLUMNS)
          .or(`title.ilike.%${q}%,artist.ilike.%${q}%`).order("chart_peak", { ascending: true, nullsFirst: false })
          .limit(num(body.limit, 20, 1, 50));
        if (error) throw new Error(error.message);
        return json({ success: true, mode, songs: ((data ?? []) as SongRow[]).map(songSummary) });
      }
      case "top_viral":
        return json({ success: true, mode, pairs: await pairQuery(db, body, "viral", num(body.min_compatibility, 0.5, 0, 1)) });
      case "surprising":
        return json({ success: true, mode, pairs: await pairQuery(db, body, "novelty", num(body.min_compatibility, 0.65, 0, 1)) });
      case "neighbors": {
        if (body.song_id == null) throw new HttpError(400, "song_id is required");
        const id = Number(body.song_id);
        const sort = body.sort && body.sort in SORT_COLUMN ? body.sort : "viral";
        const { data, error } = await db.from("pair_scores").select(PAIR_COLUMNS)
          .or(`song_a.eq.${id},song_b.eq.${id}`).order(SORT_COLUMN[sort], { ascending: false }).limit(num(body.limit, 25, 1, 100));
        if (error) throw new Error(error.message);
        return json({ success: true, mode, song_id: id, pairs: await hydrate(db, (data ?? []) as PairRow[]) });
      }
      case "chains":
        return json({ success: true, mode, chains: await findChains(db, body) });
      default:
        throw new HttpError(400, `unknown mode ${String(mode)}`);
    }
  } catch (err) {
    return errorResponse("MATRIX-QUERY", err);
  }
});
