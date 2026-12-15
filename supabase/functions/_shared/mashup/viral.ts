// Viral-score + energy-arc model shared by viral-score, matrix-query (chains)
// and mashup-render. Pure functions — no I/O except loadWeights().
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  bestPitchShift, camelotDistance, clamp01, eraContrast, genreContrast, parseKey, recognizability, round,
  tempoMatch, themeAffinity, type MusicalKey,
} from "./music.ts";

// ── Track profile (metadata, analysis, or both) ──────────────────

export type SectionLabel = "intro" | "verse" | "prechorus" | "chorus" | "drop" | "bridge" | "breakdown" | "outro";

export interface Section {
  label: SectionLabel;
  start: number; // seconds
  end: number;
  energy: number; // 0–1
}

export interface TrackProfile {
  ref: string; // song id or fingerprint
  song_id: number | null;
  title: string | null;
  year: number | null;
  genre: string | null;
  bpm: number;
  key: MusicalKey;
  chart_peak: number | null;
  themes: string[];
  energy: number;
  duration_s: number;
  hook_times: number[]; // seconds — onsets of the recognizable hook/lyric line
  sections: Section[];
}

const TEMPLATE: Array<[SectionLabel, number, number]> = [
  // label, bars, relative energy
  ["intro", 8, 0.45], ["verse", 16, 0.6], ["prechorus", 8, 0.75], ["chorus", 16, 0.95],
  ["verse", 16, 0.62], ["chorus", 16, 1.0], ["bridge", 8, 0.55], ["chorus", 16, 1.0], ["outro", 8, 0.4],
];

/** Approximate structure from metadata only: 4/4, standard pop form, scaled by song energy. */
export function estimateSections(bpm: number, energy: number, hookOffset: number | null): { sections: Section[]; hooks: number[] } {
  const bar = (60 / bpm) * 4;
  const sections: Section[] = [];
  let t = 0;
  for (const [label, bars, rel] of TEMPLATE) {
    sections.push({ label, start: round(t, 2), end: round(t + bars * bar, 2), energy: round(clamp01(rel * (0.55 + 0.5 * energy)), 3) });
    t += bars * bar;
  }
  const hooks = sections.filter((s) => s.label === "chorus").map((s) => s.start);
  if (hookOffset != null && hookOffset < (hooks[0] ?? Infinity)) hooks.unshift(hookOffset);
  return { sections, hooks };
}

// ── Energy arc ───────────────────────────────────────────────────

export interface ArcPoint { t: number; energy: number } // t normalized 0–1

export interface ArcBreakdown {
  score: number; // 0–1
  peak_position: number;
  peak_placement: number;
  tension_release: number;
  shape_fit: number;
  hook_early: number;
}

/** Target arc: build to a peak at ~65%, then release. */
export const TARGET_PEAK = 0.65;
export const targetArc = (t: number): number =>
  t <= TARGET_PEAK ? 0.35 + 0.65 * Math.pow(t / TARGET_PEAK, 1.3) : 1 - 0.55 * Math.pow((t - TARGET_PEAK) / (1 - TARGET_PEAK), 1.2);

/** Scores an energy curve: peak at 60–70%, rising tension before / release after, hook within 15s. */
export function scoreArc(points: ArcPoint[], firstHookSeconds: number | null): ArcBreakdown {
  if (points.length === 0) {
    return { score: 0, peak_position: 0, peak_placement: 0, tension_release: 0, shape_fit: 0, hook_early: 0 };
  }
  const pts = [...points].sort((a, b) => a.t - b.t);
  const max = Math.max(...pts.map((p) => p.energy));
  const min = Math.min(...pts.map((p) => p.energy));
  const span = Math.max(1e-6, max - min);
  const peakIdx = pts.findIndex((p) => p.energy === max);
  const peakPos = pts[peakIdx].t;
  const peakPlacement = peakPos >= 0.6 && peakPos <= 0.7 ? 1 : clamp01(1 - (Math.min(Math.abs(peakPos - 0.6), Math.abs(peakPos - 0.7)) / 0.3));

  // Tension/release: steps before the peak should rise, steps after should fall; reward a real release.
  let good = 0;
  let steps = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i].energy - pts[i - 1].energy;
    steps++;
    if ((i <= peakIdx && d >= -0.02) || (i > peakIdx && d <= 0.02)) good++;
  }
  const release = peakIdx < pts.length - 1 ? clamp01((max - pts[pts.length - 1].energy) / 0.25) : 0;
  const tensionRelease = steps === 0 ? 0.5 : 0.7 * (good / steps) + 0.3 * release;

  const rmse = Math.sqrt(pts.reduce((acc, p) => acc + (((p.energy - min) / span) * 0.65 + 0.35 - targetArc(p.t)) ** 2, 0) / pts.length);
  const shapeFit = clamp01(1 - rmse / 0.4);
  const hookEarly = firstHookSeconds == null ? 0.5 : firstHookSeconds <= 15 ? 1 : clamp01(1 - (firstHookSeconds - 15) / 15);

  const score = 0.3 * peakPlacement + 0.25 * tensionRelease + 0.25 * shapeFit + 0.2 * hookEarly;
  return {
    score: round(score, 3), peak_position: round(peakPos, 3), peak_placement: round(peakPlacement, 3),
    tension_release: round(tensionRelease, 3), shape_fit: round(shapeFit, 3), hook_early: round(hookEarly, 3),
  };
}

// ── Viral score ──────────────────────────────────────────────────

export type ViralFactor = "moment" | "theme_era" | "novelty" | "structural_payoff" | "mixability" | "recognizability";
export type Weights = Record<ViralFactor, number>;

/**
 * Hand-tuned initial weights. Moment score is the primary signal.
 * NOTE: these are a prior only — the `mashup-reweight` job periodically re-fits them
 * from `render_events` export/share outcomes and stores new versions in
 * `mashup_score_weights`; loadWeights() serves the latest active version.
 */
export const DEFAULT_WEIGHTS: Weights = {
  moment: 0.34,
  theme_era: 0.2,
  novelty: 0.16,
  structural_payoff: 0.14,
  mixability: 0.1,
  recognizability: 0.06,
};

export interface FactorResult { value: number; weight: number; contribution: number; detail: string }

export interface ViralResult {
  score: number; // 0–100
  factors: Record<ViralFactor, FactorResult>;
  weights_version: number;
  home: string;
  moments: Array<{ hook_ref: string; hook_time: number; boundary_ref: string; boundary_time: number; offset_beats: number }>;
  arc: ArcBreakdown;
}

export interface LoadedWeights { version: number; weights: Weights }

export async function loadWeights(db: SupabaseClient | null): Promise<LoadedWeights> {
  if (!db) return { version: 0, weights: DEFAULT_WEIGHTS };
  const { data, error } = await db.from("mashup_score_weights").select("version,weights")
    .eq("active", true).order("version", { ascending: false }).limit(1).maybeSingle();
  if (error || !data) return { version: 0, weights: DEFAULT_WEIGHTS };
  return { version: Number(data.version), weights: normalizeWeights({ ...DEFAULT_WEIGHTS, ...(data.weights as Partial<Weights>) }) };
}

export function normalizeWeights(w: Weights): Weights {
  const total = Object.values(w).reduce((a, b) => a + Math.max(0, b), 0) || 1;
  return Object.fromEntries(Object.entries(w).map(([k, v]) => [k, round(Math.max(0, v) / total, 4)])) as Weights;
}

/** Time of `t` (mover seconds) on the home grid after tempo-matching the mover. */
const toHome = (t: number, moverBpm: number, factor: number, homeBpm: number) => (t * moverBpm * factor) / homeBpm;

/**
 * Moment score: does a recognizable hook in one track land on a structural boundary
 * (section start, esp. chorus/drop) of the home track once both share a beat grid?
 * The scheduler can offset the hook source by whole bars, so we align the first hook to
 * the best boundary and measure how many subsequent hooks also land (phrase alignment).
 */
export function momentScore(home: TrackProfile, others: TrackProfile[]) {
  const beat = 60 / home.bpm;
  const boundaries = home.sections.map((s) => ({ t: s.start, w: s.label === "chorus" || s.label === "drop" ? 1 : 0.7 }));
  const moments: ViralResult["moments"] = [];
  let best = 0;
  for (const o of others) {
    if (!o.hook_times.length || !boundaries.length) continue;
    const tm = tempoMatch(home.bpm, o.bpm);
    const hooks = o.hook_times.map((h) => toHome(h, o.bpm, tm.factor, home.bpm));
    let bestForTrack = 0;
    let bestMoment: ViralResult["moments"][number] | null = null;
    for (const anchor of boundaries.filter((b) => b.w === 1).slice(0, 3)) {
      const offset = anchor.t - hooks[0];
      let landed = 0;
      let closest = Infinity;
      for (const h of hooks) {
        const t = h + offset;
        const nearest = boundaries.reduce((acc, b) => (Math.abs(b.t - t) < Math.abs(acc.t - t) ? b : acc));
        const dBeats = Math.abs(nearest.t - t) / beat;
        closest = Math.min(closest, dBeats);
        landed += Math.exp(-(dBeats * dBeats) / 2) * nearest.w;
      }
      const align = landed / hooks.length;
      const recog = recognizability(o.chart_peak) * 0.6 + recognizability(home.chart_peak) * 0.4;
      const value = clamp01(align * (0.45 + 0.55 * recog) * (0.6 + 0.4 * tm.score));
      if (value > bestForTrack) {
        bestForTrack = value;
        bestMoment = { hook_ref: o.ref, hook_time: round(o.hook_times[0], 2), boundary_ref: home.ref, boundary_time: round(anchor.t, 2), offset_beats: round(closest, 2) };
      }
    }
    if (bestMoment) moments.push(bestMoment);
    best = Math.max(best, bestForTrack);
  }
  return { value: best, moments };
}

/** Builds the combined energy curve when contributors are layered onto the home track's form. */
export function combinedArc(home: TrackProfile, others: TrackProfile[]): ArcPoint[] {
  const dur = home.sections.at(-1)?.end ?? home.duration_s;
  const lift = others.length ? others.reduce((a, o) => a + o.energy, 0) / others.length : 0;
  return home.sections.map((s) => ({
    t: ((s.start + s.end) / 2) / Math.max(1, dur),
    energy: clamp01(s.energy * (0.85 + 0.15 * lift) + (s.label === "chorus" || s.label === "drop" ? 0.08 * lift : 0)),
  }));
}

export function viralScore(tracks: TrackProfile[], loaded: LoadedWeights, homeIndex = 0): ViralResult {
  if (tracks.length < 2) throw new Error("viral score needs at least two tracks");
  const home = tracks[homeIndex];
  const others = tracks.filter((_, i) => i !== homeIndex);
  const w = loaded.weights;

  const moment = momentScore(home, others);

  let affinity = 0, era = 0, gContrast = 0, mix = 0, minMix = 1;
  for (const o of others) {
    affinity += themeAffinity(home.themes, o.themes);
    era += home.year != null && o.year != null ? eraContrast(home.year, o.year) : 0.3;
    gContrast += home.genre && o.genre ? genreContrast(home.genre, o.genre) : 0.5;
    const harmonic = Math.max(camelotScore(home.key, o.key), bestPitchShift(home.key, o.key).score);
    const m = 0.55 * harmonic + 0.45 * tempoMatch(home.bpm, o.bpm).score;
    mix += m;
    minMix = Math.min(minMix, m);
  }
  const n = others.length;
  affinity /= n; era /= n; gContrast /= n; mix /= n;
  const themeEra = clamp01(affinity * (0.4 + 0.6 * era) + 0.15 * era);
  const contrast = 0.6 * era + 0.4 * gContrast;
  const novelty = clamp01(contrast * Math.pow(mix, 1.5));
  const mixability = clamp01(0.6 * mix + 0.4 * minMix);

  const firstHook = Math.min(...[home, ...others].flatMap((t) => t.hook_times.slice(0, 1)), Infinity);
  const arc = scoreArc(combinedArc(home, others), Number.isFinite(firstHook) ? firstHook : null);
  const recog = tracks.reduce((a, t) => a + recognizability(t.chart_peak), 0) / tracks.length;

  const values: Record<ViralFactor, [number, string]> = {
    moment: [moment.value, moment.moments.length ? `hook lands within ${Math.min(...moment.moments.map((m) => m.offset_beats))} beats of a ${home.ref} boundary` : "no hook/boundary alignment found"],
    theme_era: [themeEra, `theme affinity ${round(affinity, 2)} × era gap ${round(era * 40, 0)}y`],
    novelty: [novelty, `contrast ${round(contrast, 2)} while still mixable`],
    structural_payoff: [arc.score, `peak at ${Math.round(arc.peak_position * 100)}%, hook-early ${arc.hook_early}`],
    mixability: [mixability, `harmonic+tempo fit ${round(mix, 2)} (weakest ${round(minMix, 2)})`],
    recognizability: [recog, `avg chart recognizability ${round(recog, 2)}`],
  };
  const factors = {} as Record<ViralFactor, FactorResult>;
  let total = 0;
  for (const k of Object.keys(values) as ViralFactor[]) {
    const [value, detail] = values[k];
    const contribution = value * w[k];
    total += contribution;
    factors[k] = { value: round(value, 3), weight: w[k], contribution: round(contribution * 100, 2), detail };
  }
  // Unmixable pairs can't go viral no matter how clever: gate by the weakest link.
  const gate = minMix < 0.3 ? 0.5 + minMix : 1;
  return { score: round(clamp01(total * gate) * 100, 1), factors, weights_version: loaded.version, home: home.ref, moments: moment.moments, arc };
}

function camelotScore(a: MusicalKey, b: MusicalKey): number {
  const rel = camelotDistance(a, b).relation;
  return { same: 1, relative: 0.9, adjacent: 0.85, diagonal: 0.6, clash: 0.15 }[rel];
}

// ── Profiles from song_dna rows ──────────────────────────────────

export interface SongMeta {
  id: number; title: string; year: number; genre: string; bpm: number; musical_key: string;
  chart_peak: number | null; themes: string[]; energy: number; hook_offset_s: number | null;
}

export function profileFromSong(s: SongMeta): TrackProfile {
  const key = parseKey(s.musical_key) ?? { pc: 0, mode: "major" as const };
  const { sections, hooks } = estimateSections(s.bpm, s.energy, s.hook_offset_s);
  return {
    ref: `song:${s.id}`, song_id: s.id, title: s.title, year: s.year, genre: s.genre, bpm: s.bpm, key,
    chart_peak: s.chart_peak, themes: s.themes, energy: s.energy, duration_s: sections.at(-1)?.end ?? 210,
    hook_times: hooks, sections,
  };
}
