// Role assignment + render planning (pure, deterministic). mashup-render turns
// the plan into a DSP RenderJobSpec by attaching signed URLs.
//
// Roles: exactly one harmonic_bed (sets home key + tempo + song form), one
// lead_vocal, one drum_foundation; every other track is a section-level
// contributor (hook | bridge | texture | drop). With 2 tracks the bed also
// supplies drums.
import { bestPitchShift, keyName, recognizability, round, tempoMatch } from "./music.ts";
import type { AnalysisRow } from "./analysis.ts";
import type { RenderJobSpec } from "./dsp.ts";
import type { Section, TrackProfile } from "./viral.ts";

export const CORE_ROLES = ["harmonic_bed", "lead_vocal", "drum_foundation"] as const;
export const CONTRIBUTOR_ROLES = ["hook", "bridge", "texture", "drop"] as const;
export type Role = (typeof CORE_ROLES)[number] | (typeof CONTRIBUTOR_ROLES)[number];
export const ALL_ROLES: readonly Role[] = [...CORE_ROLES, ...CONTRIBUTOR_ROLES];
type Stem = "vocals" | "drums" | "bass" | "other";

export interface PlanTrack { index: number; profile: TrackProfile; analysis: AnalysisRow; role?: Role }
export interface Pin { track: number; section: number }

export interface ShiftReport {
  index: number; role: Role; title: string | null; source_bpm: number; source_key: string;
  tempo_ratio: string; stretch_pct: number; semitones: number; target_bpm: number; target_key: string;
}

export interface RenderPlan {
  home_index: number;
  home: { bpm: number; key: string };
  roles: Role[];
  sections: Array<Section & { active: number[] }>;
  duration_s: number;
  clip: { start_s: number; duration_s: number };
  tracks: Omit<RenderJobSpec["tracks"][number], "audio_url">[];
  schedule: RenderJobSpec["schedule"];
  shift_report: ShiftReport[];
}

const d = (a: AnalysisRow) => a.descriptors ?? {};
const ROLE_STEMS: Record<Role, Stem[]> = {
  harmonic_bed: ["bass", "other"], lead_vocal: ["vocals"], drum_foundation: ["drums"],
  hook: ["vocals"], bridge: ["vocals", "other"], texture: ["other"], drop: ["drums", "other"],
};

/** Auto-assigns roles, honouring user overrides. Throws on conflicting core overrides. */
export function assignRoles(tracks: PlanTrack[]): Role[] {
  const roles: (Role | null)[] = tracks.map((t) => t.role ?? null);
  for (const core of CORE_ROLES) {
    if (roles.filter((r) => r === core).length > 1) throw new Error(`Only one track can be ${core}`);
  }
  const free = () => tracks.filter((t) => roles[t.index] == null);
  const isContributor = (r: Role | null) => r != null && (CONTRIBUTOR_ROLES as readonly string[]).includes(r);
  // Overrides can use up every free track; then the bed (mandatory) takes the best contributor-role track.
  // Lead vocal never overrides a user choice: without one the mix renders instrumental.
  const pick = (core: Role, score: (t: PlanTrack) => number, steal = false, required = false) => {
    if (roles.includes(core)) return;
    const pool = free().length ? free() : steal ? tracks.filter((t) => isContributor(roles[t.index])) : [];
    const c = pool.sort((a, b) => score(b) - score(a))[0];
    if (c) roles[c.index] = core;
    else if (required) throw new Error(`No track available for ${core}; change one override`);
  };
  pick("harmonic_bed", (t) => (d(t.analysis).harmonic_ratio ?? 0.5) * (t.analysis.key_confidence ?? 0.5) + 0.1 * (t.analysis.bpm_confidence ?? 0.5), true, true);
  pick("lead_vocal", (t) => (d(t.analysis).vocal_ratio ?? 0.3) * (0.5 + recognizability(t.profile.chart_peak)));
  if (tracks.length >= 3) pick("drum_foundation", (t) => (d(t.analysis).percussive_ratio ?? 0.3) * (t.analysis.bpm_confidence ?? 0.5));
  for (const t of free()) {
    const labels = t.profile.sections.map((s) => s.label);
    const used = (r: Role) => roles.filter((x) => x === r).length;
    const ranked: Array<[Role, number]> = [
      ["drop", (labels.includes("drop") ? 1 : 0) + (d(t.analysis).percussive_ratio ?? 0) - used("drop")],
      ["hook", (d(t.analysis).vocal_ratio ?? 0) * 2 + recognizability(t.profile.chart_peak) - used("hook")],
      ["bridge", (labels.includes("bridge") ? 0.8 : 0.2) - used("bridge")],
      ["texture", (d(t.analysis).harmonic_ratio ?? 0.4) - 0.5 * used("texture")],
    ];
    roles[t.index] = ranked.sort((a, b) => b[1] - a[1])[0][0];
  }
  return roles as Role[];
}

/** Picks the mover's source section to play under a given bed section (same label, cycling). */
function sourceFor(label: Section["label"], src: Section[], occurrence: number, relPos: number): Section | null {
  const wanted = label === "drop" ? ["drop", "chorus"] : label === "prechorus" ? ["prechorus", "verse"] : label === "breakdown" ? ["bridge", "breakdown", "verse"] : [label, label === "bridge" ? "verse" : "chorus"];
  for (const w of wanted) {
    const m = src.filter((s) => s.label === w);
    if (m.length) return m[occurrence % m.length];
  }
  if (!src.length) return null;
  const total = src.at(-1)?.end || 1;
  return src.reduce((best, s) => (Math.abs(s.start / total - relPos) < Math.abs(best.start / total - relPos) ? s : best), src[0]);
}

export function buildPlan(tracks: PlanTrack[], pins: Pin[] = []): RenderPlan {
  if (tracks.length < 2 || tracks.length > 10) throw new Error("mashup-render needs 2–10 tracks");
  const roles = assignRoles(tracks);
  const homeIdx = roles.indexOf("harmonic_bed");
  const bed = tracks[homeIdx].profile;
  const hasDrums = roles.includes("drum_foundation");
  const sections = bed.sections.length ? bed.sections : [{ label: "verse" as const, start: 0, end: bed.duration_s, energy: 0.6 }];
  const duration = sections.at(-1)?.end ?? bed.duration_s;
  const peakIdx = sections.reduce((best, s, i) => (s.energy >= sections[best].energy && (s.start / duration) <= 0.8 ? i : best), 0);

  const shift_report: ShiftReport[] = [];
  const specTracks: RenderPlan["tracks"] = tracks.map((t) => {
    const role = roles[t.index];
    const isHome = t.index === homeIdx;
    const tm = tempoMatch(bed.bpm, t.profile.bpm);
    const shift = isHome ? 0 : bestPitchShift(bed.key, t.profile.key).semitones;
    const rate = isHome ? 1 : bed.bpm / (t.profile.bpm * tm.factor);
    const targetKey = keyName({ pc: (((t.profile.key.pc + shift) % 12) + 12) % 12, mode: t.profile.key.mode });
    shift_report.push({
      index: t.index, role, title: t.profile.title, source_bpm: t.profile.bpm, source_key: keyName(t.profile.key),
      tempo_ratio: isHome ? "1:1" : tm.ratio, stretch_pct: isHome ? 0 : round((rate - 1) * 100, 2), semitones: shift,
      target_bpm: bed.bpm, target_key: targetKey,
    });
    const stems: Stem[] = role === "harmonic_bed" && !hasDrums ? ["bass", "other", "drums"] : ROLE_STEMS[role];
    // Per-stem EQ carving: give the lead vocal 1–5 kHz, keep bass only from the bed, thin contributors.
    const eq: RenderJobSpec["tracks"][number]["eq"] = {
      harmonic_bed: [{ type: "highpass" as const, freq: 30 }, { type: "peak" as const, freq: 2500, gain_db: -3, q: 1 }],
      lead_vocal: [{ type: "highpass" as const, freq: 120 }, { type: "peak" as const, freq: 3000, gain_db: 2, q: 0.9 }],
      drum_foundation: [{ type: "highpass" as const, freq: 30 }],
      hook: [{ type: "highpass" as const, freq: 150 }, { type: "peak" as const, freq: 3500, gain_db: 1.5, q: 1 }],
      bridge: [{ type: "highpass" as const, freq: 180 }],
      texture: [{ type: "highpass" as const, freq: 250 }, { type: "lowpass" as const, freq: 9000 }],
      drop: [{ type: "highpass" as const, freq: 40 }],
    }[role];
    const gain = { harmonic_bed: 0, lead_vocal: 0, drum_foundation: -1, hook: -2, bridge: -3, texture: -7, drop: -1 }[role];
    const sidechain = role === "harmonic_bed" || role === "texture" ? { source: "drums" as const, depth_db: role === "texture" ? 5 : 3 }
      : role === "bridge" ? { source: "vocals" as const, depth_db: 4 } : null;
    return {
      index: t.index, role, stems, stretch_ratio: round(rate, 5), pitch_semitones: shift, gain_db: gain, eq, sidechain,
      source_offset_s: t.analysis.beat_grid?.downbeats?.[0] ?? 0,
    };
  });

  // Section scheduler on the bed's timeline.
  const schedule: RenderPlan["schedule"] = [];
  const active: number[][] = sections.map(() => [homeIdx]);
  const occ = new Map<string, number>();
  const place = (ti: number, si: number, stems: Stem[]) => {
    const s = sections[si];
    const src = ti === homeIdx ? s : sourceFor(s.label, tracks[ti].profile.sections, occ.get(`${ti}:${s.label}`) ?? 0, s.start / duration);
    occ.set(`${ti}:${s.label}`, (occ.get(`${ti}:${s.label}`) ?? 0) + 1);
    if (!src) return;
    // Source time plays back at stretch_ratio, so the section lasts (end - start) / rate on the home timeline.
    // If that is shorter than the bed section, loop the source section rather than spill into the next one.
    const len = (src.end - src.start) / specTracks[ti].stretch_ratio;
    if (len < 0.5) return;
    for (let t = s.start, n = 0; t < s.end - 0.05 && n < 32; n++) {
      const end = Math.min(s.end, t + len);
      schedule.push({ track: ti, stems, start_s: round(t, 3), end_s: round(end, 3), source_start_s: src.start, fade_s: 0.04 });
      t = end;
    }
    if (!active[si].includes(ti)) active[si].push(ti);
  };
  const pinned = new Set(pins.map((p) => `${p.track}:${p.section}`));
  sections.forEach((s, si) => {
    schedule.push({ track: homeIdx, stems: specTracks[homeIdx].stems, start_s: s.start, end_s: s.end, source_start_s: s.start, fade_s: 0.02 });
    const quiet = s.label === "intro" || s.label === "outro" || s.label === "breakdown";
    const pos = s.start / duration;
    for (const t of specTracks) {
      if (t.index === homeIdx) continue;
      const isPinned = pinned.has(`${t.index}:${si}`);
      const on = isPinned || {
        harmonic_bed: false,
        lead_vocal: !quiet,
        drum_foundation: !quiet || s.energy >= 0.5,
        hook: s.label === "chorus" && pos > 0.45,
        bridge: s.label === "bridge" || s.label === "breakdown",
        texture: s.label === "verse" || s.label === "intro",
        drop: si === peakIdx,
      }[t.role as Role];
      if (on) place(t.index, si, t.stems as Stem[]);
    }
  });

  // 30s clip: start 4 bars before the first chorus/drop where another track joins the bed (the mashup moment).
  const bar = (60 / bed.bpm) * 4;
  const isHook = (s: Section) => s.label === "chorus" || s.label === "drop";
  const hookSec = sections.find((s, i) => isHook(s) && active[i].some((t) => t !== homeIdx))
    ?? sections.find((_, i) => active[i].some((t) => t !== homeIdx))
    ?? sections.find(isHook) ?? sections[Math.min(1, sections.length - 1)];
  const clipStart = Math.max(0, Math.min(duration - 30, hookSec.start - 4 * bar));

  return {
    home_index: homeIdx,
    home: { bpm: bed.bpm, key: keyName(bed.key) },
    roles,
    sections: sections.map((s, i) => ({ ...s, active: active[i] })),
    duration_s: round(duration, 2),
    clip: { start_s: round(clipStart, 2), duration_s: Math.min(30, round(duration, 2)) },
    tracks: specTracks,
    schedule,
    shift_report,
  };
}
