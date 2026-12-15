// Mashup engine — music theory + pairwise scoring primitives.
// Pure TypeScript (no Deno/Node APIs) so it runs in edge functions, the seed
// generator (node --experimental-strip-types), and `deno test`.

export const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"] as const;

export type Mode = "major" | "minor";

export interface MusicalKey {
  pc: number; // pitch class 0–11 (C = 0)
  mode: Mode;
}

export interface Camelot {
  num: number; // 1–12
  letter: "A" | "B"; // A = minor, B = major
}

const PC_ALIASES: Record<string, number> = {
  C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4, "E#": 5, F: 5,
  "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11,
};

/** Parses 'F#m', 'F# minor', 'Bb', 'A major', 'Am' or Camelot ('8A'). */
export function parseKey(input: string): MusicalKey | null {
  const s = input.trim();
  const camelot = /^(\d{1,2})([AB])$/i.exec(s);
  if (camelot) {
    const num = Number(camelot[1]);
    if (num < 1 || num > 12) return null;
    return fromCamelot({ num, letter: camelot[2].toUpperCase() as "A" | "B" });
  }
  const m = /^([A-G])([#b]?)\s*(m|min|minor|maj|major)?$/i.exec(s);
  if (!m) return null;
  const name = m[1].toUpperCase() + (m[2] ?? "");
  const pc = PC_ALIASES[name];
  if (pc === undefined) return null;
  const q = (m[3] ?? "").toLowerCase();
  const mode: Mode = q === "m" || q === "min" || q === "minor" ? "minor" : "major";
  return { pc, mode };
}

export function keyName(k: MusicalKey): string {
  return NOTE_NAMES[((k.pc % 12) + 12) % 12] + (k.mode === "minor" ? "m" : "");
}

// Camelot number for C major is 8B; each +7 semitones (fifth) is +1 on the wheel.
export function toCamelot(k: MusicalKey): Camelot {
  const majorPc = k.mode === "major" ? k.pc : (k.pc + 3) % 12; // relative major
  const num = ((((majorPc * 7) % 12) + 12) % 12 + 7) % 12 + 1;
  return { num, letter: k.mode === "major" ? "B" : "A" };
}

export function fromCamelot(c: Camelot): MusicalKey {
  const majorPc = ((((c.num - 8) * 7) % 12) + 12) % 12;
  return c.letter === "B" ? { pc: majorPc, mode: "major" } : { pc: (majorPc + 9) % 12, mode: "minor" };
}

export function camelotString(k: MusicalKey): string {
  const c = toCamelot(k);
  return `${c.num}${c.letter}`;
}

export type CamelotRelation = "same" | "relative" | "adjacent" | "diagonal" | "clash";

export interface HarmonicDistance {
  steps: number; // wheel steps 0–6, +1 if the letter differs and numbers differ
  relation: CamelotRelation;
}

export function camelotDistance(a: MusicalKey, b: MusicalKey): HarmonicDistance {
  const ca = toCamelot(a);
  const cb = toCamelot(b);
  const diff = Math.abs(ca.num - cb.num);
  const wheel = Math.min(diff, 12 - diff);
  const sameLetter = ca.letter === cb.letter;
  if (wheel === 0) return { steps: sameLetter ? 0 : 1, relation: sameLetter ? "same" : "relative" };
  if (wheel === 1) return { steps: sameLetter ? 1 : 2, relation: sameLetter ? "adjacent" : "diagonal" };
  return { steps: Math.min(6, wheel + (sameLetter ? 0 : 1)), relation: "clash" };
}

export function transpose(k: MusicalKey, semitones: number): MusicalKey {
  return { pc: (((k.pc + semitones) % 12) + 12) % 12, mode: k.mode };
}

const RELATION_SCORE: Record<CamelotRelation, number> = {
  same: 1, relative: 0.92, adjacent: 0.88, diagonal: 0.62, clash: 0.2,
};

/**
 * Smallest pitch shift (−6..+6 semitones) that moves `mover` into a key that is
 * same/relative/adjacent to `home`. Large vocal shifts sound artificial, so the
 * score decays with |shift|.
 */
export function bestPitchShift(home: MusicalKey, mover: MusicalKey): {
  semitones: number; relation: CamelotRelation; score: number;
} {
  let best = { semitones: 0, relation: camelotDistance(home, mover).relation, score: -1 };
  for (let s = -6; s <= 6; s++) {
    const rel = camelotDistance(home, transpose(mover, s)).relation;
    const score = RELATION_SCORE[rel] - 0.07 * Math.abs(s) - (Math.abs(s) > 3 ? 0.08 * (Math.abs(s) - 3) : 0);
    if (score > best.score || (score === best.score && Math.abs(s) < Math.abs(best.semitones))) {
      best = { semitones: s, relation: rel, score };
    }
  }
  return { ...best, score: clamp01(best.score) };
}

export interface TempoMatch {
  ratio: "1:1" | "2:1" | "1:2" | "3:2" | "2:3";
  factor: number; // multiplier applied to the mover's BPM before stretching
  stretchPct: number; // signed percent time-stretch applied to the mover
  score: number;
}

const TEMPO_RATIOS: Array<{ ratio: TempoMatch["ratio"]; factor: number; penalty: number }> = [
  { ratio: "1:1", factor: 1, penalty: 0 },
  { ratio: "2:1", factor: 2, penalty: 0.06 },
  { ratio: "1:2", factor: 0.5, penalty: 0.06 },
  { ratio: "3:2", factor: 1.5, penalty: 0.15 },
  { ratio: "2:3", factor: 2 / 3, penalty: 0.15 },
];

/** Max comfortable stretch before artifacts dominate (rubberband on full mixes). */
export const MAX_COMFORT_STRETCH_PCT = 12;

export function tempoMatch(homeBpm: number, moverBpm: number): TempoMatch {
  let best: TempoMatch | null = null;
  for (const r of TEMPO_RATIOS) {
    const stretchPct = (homeBpm / (moverBpm * r.factor) - 1) * 100;
    const score = clamp01(1 - Math.abs(stretchPct) / MAX_COMFORT_STRETCH_PCT - r.penalty);
    if (!best || score > best.score || (score === best.score && Math.abs(stretchPct) < Math.abs(best.stretchPct))) {
      best = { ratio: r.ratio, factor: r.factor, stretchPct: round(stretchPct, 2), score: round(score, 3) };
    }
  }
  return best as TempoMatch;
}

// ── Genre + era ───────────────────────────────────────────────────

export const GENRE_FAMILY: Record<string, string> = {
  pop: "pop", "k-pop": "pop", "dance-pop": "pop", "teen-pop": "pop",
  rock: "rock", "classic-rock": "rock", "hard-rock": "rock", metal: "rock", punk: "rock",
  alternative: "rock", indie: "rock", grunge: "rock",
  "hip-hop": "urban", rap: "urban", "r&b": "urban", soul: "urban", funk: "urban", motown: "urban",
  disco: "dance", electronic: "dance", house: "dance", edm: "dance", "synth-pop": "dance", "new-wave": "dance",
  country: "roots", folk: "roots", blues: "roots", "rock-and-roll": "roots", jazz: "roots", reggae: "roots",
  latin: "latin", reggaeton: "latin",
};

export function genreContrast(a: string, b: string): number {
  if (a === b) return 0;
  const fa = GENRE_FAMILY[a] ?? a;
  const fb = GENRE_FAMILY[b] ?? b;
  return fa === fb ? 0.45 : 1;
}

export function eraContrast(yearA: number, yearB: number): number {
  return clamp01(Math.abs(yearA - yearB) / 40);
}

// ── Lyric themes ──────────────────────────────────────────────────

export const THEMES = [
  "heartbreak", "love", "party", "revenge", "nostalgia", "empowerment", "rebellion",
  "freedom", "longing", "desire", "celebration", "loneliness", "hope", "money", "summer", "night",
] as const;
export type Theme = (typeof THEMES)[number];

// Contrasting themes that read as intentional irony when mashed (e.g. "sad banger").
const COMPLEMENTARY: Array<[string, string]> = [
  ["heartbreak", "party"], ["revenge", "love"], ["loneliness", "celebration"],
  ["nostalgia", "rebellion"], ["longing", "freedom"], ["heartbreak", "empowerment"],
];

export function themeOverlap(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  const inter = a.filter((t) => sb.has(t)).length;
  return inter / new Set([...a, ...b]).size;
}

export function themeComplement(a: readonly string[], b: readonly string[]): number {
  for (const [x, y] of COMPLEMENTARY) {
    if ((a.includes(x) && b.includes(y)) || (a.includes(y) && b.includes(x))) return 1;
  }
  return 0;
}

/** Shared theme = coherent story; complementary theme = ironic contrast. Both go viral. */
export function themeAffinity(a: readonly string[], b: readonly string[]): number {
  return clamp01(Math.max(themeOverlap(a, b) * 1.6, themeComplement(a, b) * 0.8));
}

/** Chart peak → recognizability (0–1). Unknown peaks get a neutral prior. */
export function recognizability(chartPeak: number | null | undefined): number {
  if (chartPeak == null) return 0.45;
  return clamp01(1 - Math.log10(chartPeak) / Math.log10(200) * 0.85);
}

// ── Pair scoring ─────────────────────────────────────────────────

export interface SongLike {
  id: number;
  year: number;
  genre: string;
  bpm: number;
  musical_key: string;
  chart_peak: number | null;
  themes: string[];
  energy: number;
}

export interface PairScore {
  song_a: number;
  song_b: number;
  harmonic_distance: number;
  camelot_relation: CamelotRelation;
  pitch_shift_semitones: number;
  harmonic_score: number;
  tempo_ratio: TempoMatch["ratio"];
  stretch_pct: number;
  tempo_score: number;
  era_gap: number;
  genre_contrast: number;
  era_genre_contrast: number;
  theme_overlap: number;
  compatibility: number;
  novelty: number;
  viral_prior: number;
}

/** Scores a pair with `a` as the harmonic/tempo home and `b` as the mover. Returns null for unparseable keys. */
export function scorePair(a: SongLike, b: SongLike): PairScore | null {
  const ka = parseKey(a.musical_key);
  const kb = parseKey(b.musical_key);
  if (!ka || !kb) return null;
  const dist = camelotDistance(ka, kb);
  const shift = bestPitchShift(ka, kb);
  const tempo = tempoMatch(a.bpm, b.bpm);
  const gContrast = genreContrast(a.genre, b.genre);
  const eContrast = eraContrast(a.year, b.year);
  const egContrast = 0.6 * eContrast + 0.4 * gContrast;
  const harmonic = Math.max(RELATION_SCORE[dist.relation], shift.score);
  const compatibility = clamp01(0.55 * harmonic + 0.45 * tempo.score);
  // Novelty is only high when contrast AND compatibility are both high.
  const novelty = clamp01(egContrast * Math.pow(compatibility, 1.5));
  const affinity = themeAffinity(a.themes, b.themes);
  const recog = (recognizability(a.chart_peak) + recognizability(b.chart_peak)) / 2;
  // Squared blend keeps the top of the range discriminative (few pairs should sit near 100).
  const viralPrior = 100 * Math.pow(clamp01(0.35 * compatibility + 0.25 * novelty + 0.2 * affinity + 0.2 * recog), 1.6);
  return {
    song_a: a.id,
    song_b: b.id,
    harmonic_distance: dist.steps,
    camelot_relation: dist.relation,
    pitch_shift_semitones: shift.semitones,
    harmonic_score: round(harmonic, 3),
    tempo_ratio: tempo.ratio,
    stretch_pct: tempo.stretchPct,
    tempo_score: tempo.score,
    era_gap: Math.abs(a.year - b.year),
    genre_contrast: round(gContrast, 3),
    era_genre_contrast: round(egContrast, 3),
    theme_overlap: round(themeOverlap(a.themes, b.themes), 3),
    compatibility: round(compatibility, 3),
    novelty: round(novelty, 3),
    viral_prior: round(viralPrior, 2),
  };
}

// ── Utils ────────────────────────────────────────────────────────

export function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

export function round(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Deterministic 32-bit FNV-1a hash → [0, 1). */
export function hash01(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 4294967296;
}
