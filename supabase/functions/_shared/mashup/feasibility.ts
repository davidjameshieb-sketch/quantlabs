// Tempo/key feasibility of placing a track on the harmonic bed's grid + key.
import { bestPitchShift, camelotDistance, round, tempoMatch, type CamelotRelation } from "./music.ts";
import type { TrackProfile } from "./viral.ts";

/** Beyond these, rubberband artifacts / formant damage make the mix unusable. */
export const LIMITS = { stretchWarnPct: 8, stretchRejectPct: 16, shiftWarn: 3, shiftReject: 5 } as const;

export interface TrackCheck {
  index: number;
  verdict: "ok" | "warn" | "reject";
  tempo_ratio: string;
  stretch_pct: number;
  pitch_shift_semitones: number;
  native_relation: CamelotRelation;
  shifted_relation: CamelotRelation;
  reasons: string[];
}

export function checkTrack(home: TrackProfile, t: TrackProfile, index: number): TrackCheck {
  const tm = tempoMatch(home.bpm, t.bpm);
  const shift = bestPitchShift(home.key, t.key);
  const reasons: string[] = [];
  let verdict: TrackCheck["verdict"] = "ok";
  const label = t.title ? `"${t.title}"` : `track ${index + 1}`;
  const stretch = Math.abs(tm.stretchPct);
  if (stretch > LIMITS.stretchRejectPct) {
    verdict = "reject";
    reasons.push(`${label} needs a ${round(stretch, 1)}% time-stretch (${t.bpm}→${home.bpm} BPM, best ratio ${tm.ratio})`);
  } else if (stretch > LIMITS.stretchWarnPct) {
    verdict = "warn";
    reasons.push(`${label} stretches ${round(stretch, 1)}%`);
  }
  const s = Math.abs(shift.semitones);
  if (shift.relation === "clash" || s >= LIMITS.shiftReject) {
    verdict = "reject";
    reasons.push(`${label} can't reach a compatible key without a ${s}-semitone shift`);
  } else if (s >= LIMITS.shiftWarn) {
    if (verdict === "ok") verdict = "warn";
    reasons.push(`${label} pitch-shifts ${shift.semitones > 0 ? "+" : ""}${shift.semitones} st`);
  }
  return {
    index, verdict, tempo_ratio: tm.ratio, stretch_pct: tm.stretchPct, pitch_shift_semitones: shift.semitones,
    native_relation: camelotDistance(home.key, t.key).relation, shifted_relation: shift.relation, reasons,
  };
}
