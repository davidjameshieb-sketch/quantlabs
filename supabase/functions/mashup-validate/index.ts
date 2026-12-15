// ═══════════════════════════════════════════════════════════════
// MASHUP VALIDATE — pre-render feasibility check. Rejects pairings with
// extreme tempo or key conflicts (relative to the harmonic bed) and answers
// "this won't work, but this will": a better bed choice from the same tracks
// and/or nearest workable replacement songs from pair_scores.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, HttpError, json, readBody, serviceClient } from "../_shared/mashup/http.ts";
import { loadSongs, songSummary, type SongRow } from "../_shared/mashup/catalog.ts";
import { loadAnalyses, profileFromAnalysis, type AnalysisRow } from "../_shared/mashup/analysis.ts";
import { ALL_ROLES, assignRoles, type Role } from "../_shared/mashup/render-plan.ts";
import { profileFromSong, type TrackProfile } from "../_shared/mashup/viral.ts";
import { checkTrack, type TrackCheck } from "../_shared/mashup/feasibility.ts";
import { clamp01, eraContrast, genreContrast, round, themeOverlap } from "../_shared/mashup/music.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

interface TrackRef { song_id?: number; fingerprint?: string; role?: string }
interface ValidateRequest { song_ids: number[]; tracks: TrackRef[]; home_index: number }

interface Alternative {
  replaces_index: number;
  song: ReturnType<typeof songSummary>;
  compatibility: number;
  viral_prior: number;
  stretch_pct: number;
  pitch_shift_semitones: number;
  similarity: number;
  why: string;
}

function evaluate(profiles: TrackProfile[], home: number): TrackCheck[] {
  return profiles.map((p, i) => (i === home ? null : checkTrack(profiles[home], p, i))).filter((c): c is TrackCheck => c !== null);
}

/** Replacement candidates for `rejected`, drawn from the bed song's pair_scores edges, ranked by similarity to what the user wanted. */
async function replacements(db: SupabaseClient, homeSong: SongRow, rejected: SongRow | null, idx: number, exclude: Set<number>): Promise<Alternative[]> {
  const { data, error } = await db.from("pair_scores")
    .select("song_a,song_b,compatibility,viral_prior,stretch_pct,pitch_shift_semitones")
    .or(`song_a.eq.${homeSong.id},song_b.eq.${homeSong.id}`).gte("compatibility", 0.75)
    .order("viral_prior", { ascending: false }).limit(200);
  if (error) throw new Error(`pair_scores lookup failed: ${error.message}`);
  const rows = (data ?? []) as Array<{ song_a: number; song_b: number; compatibility: number; viral_prior: number; stretch_pct: number; pitch_shift_semitones: number }>;
  const songs = await loadSongs(db, rows.map((r) => (r.song_a === homeSong.id ? r.song_b : r.song_a)));
  const out: Alternative[] = [];
  for (const r of rows) {
    const other = songs.get(r.song_a === homeSong.id ? r.song_b : r.song_a);
    if (!other || exclude.has(other.id)) continue;
    // Stored stretch/shift are relative to song_a as home; only trust them when the bed is song_a.
    const check = checkTrack(profileFromSong(homeSong), profileFromSong(other), idx);
    if (check.verdict === "reject") continue;
    const similarity = rejected
      ? clamp01(0.4 * (1 - genreContrast(rejected.genre, other.genre)) + 0.3 * (1 - eraContrast(rejected.year, other.year)) + 0.3 * themeOverlap(rejected.themes, other.themes))
      : 0.5;
    out.push({
      replaces_index: idx, song: songSummary(other), compatibility: Number(r.compatibility), viral_prior: Number(r.viral_prior),
      stretch_pct: check.stretch_pct, pitch_shift_semitones: check.pitch_shift_semitones, similarity: round(similarity, 3),
      why: rejected ? `closest to "${rejected.title}" (${rejected.genre}, ${rejected.year}) that fits the bed` : "strong fit with the bed",
    });
  }
  return out.sort((a, b) => (b.similarity * 0.6 + (b.viral_prior / 100) * 0.4) - (a.similarity * 0.6 + (a.viral_prior / 100) * 0.4)).slice(0, 5);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await readBody<ValidateRequest>(req);
    const refs: TrackRef[] = body.tracks ?? (body.song_ids ?? []).map((id) => ({ song_id: Number(id) }));
    if (refs.length < 2 || refs.length > 10) throw new HttpError(400, "Provide 2–10 tracks");
    const db = serviceClient();
    const [songs, analyses] = await Promise.all([
      loadSongs(db, refs.flatMap((r) => (r.song_id != null ? [Number(r.song_id)] : []))),
      loadAnalyses(db, refs.flatMap((r) => (r.fingerprint ? [r.fingerprint] : []))),
    ]);
    const profiles = refs.map((r, i) => {
      const song = r.song_id != null ? songs.get(Number(r.song_id)) ?? null : null;
      const a = r.fingerprint ? analyses.get(r.fingerprint) : undefined;
      if (a) return profileFromAnalysis(a, song);
      if (song) return profileFromSong(song);
      throw new HttpError(404, `track ${i}: unknown song_id or un-analyzed fingerprint`);
    });

    let home = Number.isInteger(body.home_index) ? Number(body.home_index) : refs.findIndex((r) => r.role === "harmonic_bed");
    if ((home < 0 || home >= profiles.length) && refs.every((r) => r.fingerprint && analyses.has(r.fingerprint))) {
      // Same auto-assignment as mashup-render, so validate and render agree on the bed.
      try {
        home = assignRoles(refs.map((r, index) => ({
          index, profile: profiles[index], analysis: analyses.get(r.fingerprint as string) as AnalysisRow,
          role: r.role && (ALL_ROLES as readonly string[]).includes(r.role) ? (r.role as Role) : undefined,
        }))).indexOf("harmonic_bed");
      } catch { home = -1; }
    }
    if (home < 0 || home >= profiles.length) home = 0;

    const checks = evaluate(profiles, home);
    const rejected = checks.filter((c) => c.verdict === "reject");
    const verdict = rejected.length ? "wont_work" : checks.some((c) => c.verdict === "warn") ? "stretch" : "works";

    // "…but this will": 1) a different bed from the same tracks, 2) replacement songs.
    let better_home: { index: number; checks: TrackCheck[] } | null = null;
    const alternatives: Alternative[] = [];
    if (rejected.length) {
      for (let h = 0; h < profiles.length; h++) {
        if (h === home) continue;
        const c = evaluate(profiles, h);
        if (!c.some((x) => x.verdict === "reject")) {
          if (!better_home || c.filter((x) => x.verdict === "warn").length < better_home.checks.filter((x) => x.verdict === "warn").length) better_home = { index: h, checks: c };
        }
      }
      const homeSong = profiles[home].song_id != null ? songs.get(profiles[home].song_id as number) ?? null : null;
      if (homeSong) {
        const exclude = new Set(profiles.flatMap((p) => (p.song_id != null ? [p.song_id] : [])));
        for (const r of rejected) {
          const want = profiles[r.index].song_id != null ? songs.get(profiles[r.index].song_id as number) ?? null : null;
          alternatives.push(...await replacements(db, homeSong, want, r.index, exclude));
        }
      }
    }

    const message = verdict === "works" ? "This works — all tracks sit comfortably on the bed's key and grid."
      : verdict === "stretch" ? "This works with noticeable processing (large stretch or pitch shift)."
      : `This won't work: ${rejected.map((r) => r.reasons.join("; ")).join(" | ")}.` +
        (better_home ? ` But it will with track ${better_home.index + 1} as the harmonic bed.` : "") +
        (alternatives.length ? ` Or swap in: ${alternatives.slice(0, 3).map((a) => `"${a.song.title}"`).join(", ")}.` : "");

    await db.from("render_events").insert({
      event_type: verdict === "wont_work" ? "validate_reject" : "validate_pass",
      song_ids: profiles.flatMap((p) => (p.song_id != null ? [p.song_id] : [])),
      fingerprints: refs.flatMap((r) => (r.fingerprint ? [r.fingerprint] : [])),
      metadata: { verdict, home_index: home, rejected: rejected.map((r) => r.index) },
    });

    return json({ success: true, ok: verdict !== "wont_work", verdict, message, home_index: home, checks, better_home, alternatives });
  } catch (err) {
    return errorResponse("MASHUP-VALIDATE", err);
  }
});
