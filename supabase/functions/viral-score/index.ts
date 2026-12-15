// ═══════════════════════════════════════════════════════════════
// VIRAL SCORE — 0–100 mashup virality estimate with factor breakdown.
// Factors: moment (hook ↔ structural boundary — primary), theme+era gap,
// novelty, structural payoff (energy arc), mixability, recognizability.
// Weights: hand-tuned prior in _shared/mashup/viral.ts (DEFAULT_WEIGHTS),
// re-weighted periodically from render_events by `mashup-reweight`.
// Works from song_dna metadata alone, or uses track_analysis (by audio
// fingerprint) for real hook times + section boundaries when available.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, HttpError, json, readBody, serviceClient } from "../_shared/mashup/http.ts";
import { loadSongs } from "../_shared/mashup/catalog.ts";
import { loadWeights, profileFromSong, viralScore, type TrackProfile } from "../_shared/mashup/viral.ts";
import { loadAnalyses, profileFromAnalysis } from "../_shared/mashup/analysis.ts";

interface TrackRef { song_id?: number; fingerprint?: string; role?: string }
interface ViralRequest { song_ids: number[]; tracks: TrackRef[]; home_index: number }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await readBody<ViralRequest>(req);
    const refs: TrackRef[] = body.tracks ?? (body.song_ids ?? []).map((id) => ({ song_id: Number(id) }));
    if (refs.length < 2 || refs.length > 10) throw new HttpError(400, "Provide 2–10 tracks (song_ids or tracks[])");

    const db = serviceClient();
    const [songs, analyses, weights] = await Promise.all([
      loadSongs(db, refs.flatMap((r) => (r.song_id != null ? [Number(r.song_id)] : []))),
      loadAnalyses(db, refs.flatMap((r) => (r.fingerprint ? [r.fingerprint] : []))),
      loadWeights(db),
    ]);

    const profiles: TrackProfile[] = refs.map((r, i) => {
      const song = r.song_id != null ? songs.get(Number(r.song_id)) ?? null : null;
      const analysis = r.fingerprint ? analyses.get(r.fingerprint) ?? null : null;
      if (analysis) return profileFromAnalysis(analysis, song);
      if (song) return profileFromSong(song);
      throw new HttpError(404, `track ${i}: unknown song_id/fingerprint`);
    });

    let homeIndex = Number.isInteger(body.home_index) ? Number(body.home_index) : refs.findIndex((r) => r.role === "harmonic_bed");
    if (homeIndex < 0 || homeIndex >= profiles.length) homeIndex = 0;

    const result = viralScore(profiles, weights, homeIndex);
    return json({ success: true, ...result, tracks: profiles.map((p) => ({ ref: p.ref, title: p.title, bpm: p.bpm })) });
  } catch (err) {
    return errorResponse("VIRAL-SCORE", err);
  }
});
