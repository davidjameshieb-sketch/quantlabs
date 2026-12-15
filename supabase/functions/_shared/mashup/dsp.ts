// ═══════════════════════════════════════════════════════════════
// DSP ADAPTER — the only place mashup edge functions touch audio DSP.
//
// Heavy DSP (beat tracking, key estimation, segmentation, Demucs stem
// separation, rubberband stretching, LUFS normalisation) cannot run inside a
// Deno edge function, so every operation goes through a `DspAdapter`.
// Pick the backend with env MASHUP_DSP_BACKEND:
//
//   http  (default) → HttpDspAdapter: the reference Python service in
//                     services/mashup-dsp (FastAPI + librosa + Demucs +
//                     rubberband + pyloudnorm). Env: MASHUP_DSP_URL, MASHUP_DSP_TOKEN.
//   mock            → MockDspAdapter: deterministic synthetic analysis for local
//                     development/tests only. Results are tagged backend="mock".
//
// To add a backend (e.g. a hosted audio-analysis API): implement DspAdapter,
// map its response into DspAnalysis / RenderAccepted, register it in
// `ADAPTERS`. Nothing else changes — callers only see these types.
//
// Contract: adapters receive short-lived signed URLs to user-supplied audio,
// return DERIVED analysis only, and must not retain audio beyond the request.
// ═══════════════════════════════════════════════════════════════
import { clamp01, hash01, keyName, round } from "./music.ts";
import type { BeatGrid, Descriptors, StemInfo } from "./analysis.ts";
import type { Section, SectionLabel } from "./viral.ts";

export interface AnalyzeInput {
  audio_url: string; // signed, short-lived
  fingerprint: string;
  hints?: { bpm?: number; key?: string; duration_s?: number };
}

export interface DspAnalysis {
  duration_s: number;
  bpm: number;
  bpm_confidence: number;
  beat_grid: BeatGrid;
  key: string; // e.g. "F#m"
  key_confidence: number;
  structure: Section[];
  stems: { method: string; stems: StemInfo[] };
  descriptors: Descriptors;
  backend: string;
  backend_version: string;
}

/** Fully-resolved render plan produced by mashup-render (see render-plan.ts). */
export interface RenderJobSpec {
  render_id: string;
  mode: "clip" | "full";
  clip: { start_s: number; duration_s: number } | null;
  home: { bpm: number; key: string };
  target_lufs: number;
  tracks: Array<{
    index: number;
    audio_url: string;
    role: string;
    stems: Array<"vocals" | "drums" | "bass" | "other">;
    stretch_ratio: number; // playback-rate multiplier applied with rubberband (1 = none)
    pitch_semitones: number;
    gain_db: number;
    eq: Array<{ type: "highpass" | "lowpass" | "peak" | "lowshelf" | "highshelf"; freq: number; gain_db?: number; q?: number }>;
    sidechain: { source: "drums" | "vocals"; depth_db: number } | null;
    source_offset_s: number; // where this track's grid starts in its own audio (first downbeat)
  }>;
  schedule: Array<{ track: number; stems: string[]; start_s: number; end_s: number; source_start_s: number; fade_s: number }>;
  output: { upload_url: string; path: string; format: "mp3" | "wav" };
  callback?: { url: string; token: string };
}

export interface RenderAccepted {
  status: "completed" | "accepted";
  output_path?: string;
  duration_s?: number;
  measured_lufs?: number;
  backend: string;
}

export interface DspAdapter {
  readonly name: string;
  analyze(input: AnalyzeInput): Promise<DspAnalysis>;
  /** Clip renders may complete synchronously; full renders should return "accepted" and call back. */
  render(job: RenderJobSpec, opts: { wait: boolean }): Promise<RenderAccepted>;
}

// ── HTTP (reference Python service) ──────────────────────────────

export class HttpDspAdapter implements DspAdapter {
  readonly name = "http";
  constructor(private baseUrl: string, private token: string | undefined, private timeoutMs = 140_000) {}

  private async post<T>(path: string, body: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`DSP ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }

  analyze(input: AnalyzeInput): Promise<DspAnalysis> {
    return this.post<DspAnalysis>("/analyze", input);
  }

  render(job: RenderJobSpec, opts: { wait: boolean }): Promise<RenderAccepted> {
    return this.post<RenderAccepted>("/render", { ...job, wait: opts.wait }, opts.wait ? this.timeoutMs : 20_000);
  }
}

// ── Mock (dev/test only) ─────────────────────────────────────────

const MOCK_FORM: Array<[SectionLabel, number, number]> = [
  ["intro", 8, 0.4], ["verse", 16, 0.58], ["chorus", 16, 0.9], ["verse", 16, 0.6],
  ["chorus", 16, 0.95], ["bridge", 8, 0.5], ["chorus", 16, 1], ["outro", 8, 0.35],
];

export class MockDspAdapter implements DspAdapter {
  readonly name = "mock";

  analyze(input: AnalyzeInput): Promise<DspAnalysis> {
    const h = (s: string) => hash01(`${input.fingerprint}:${s}`);
    const bpm = input.hints?.bpm ?? round(80 + h("bpm") * 60, 1);
    const key = input.hints?.key ?? keyName({ pc: Math.floor(h("pc") * 12), mode: h("mode") < 0.5 ? "minor" : "major" });
    const beat = 60 / bpm;
    const offset = round(h("off") * beat, 3);
    const structure: Section[] = [];
    let t = offset;
    for (const [label, bars, e] of MOCK_FORM) {
      structure.push({ label, start: round(t, 2), end: round(t + bars * 4 * beat, 2), energy: round(clamp01(e * (0.8 + 0.3 * h(label))), 3) });
      t += bars * 4 * beat;
    }
    const duration = input.hints?.duration_s ?? round(t + 2, 2);
    const beats = Array.from({ length: Math.floor((duration - offset) / beat) }, (_, i) => round(offset + i * beat, 3));
    return Promise.resolve({
      duration_s: duration, bpm, bpm_confidence: 0.5, key, key_confidence: 0.5,
      beat_grid: { beats, downbeats: beats.filter((_, i) => i % 4 === 0), meter: 4 },
      structure,
      stems: { method: "mock", stems: (["vocals", "drums", "bass", "other"] as const).map((name) => ({ name, rms_db: round(-30 + h(name) * 14, 1), presence: round(0.3 + h(name) * 0.7, 2) })) },
      descriptors: { loudness_lufs: round(-14 - h("lufs") * 6, 1), vocal_ratio: round(0.2 + h("v") * 0.5, 2), percussive_ratio: round(0.2 + h("p") * 0.5, 2), harmonic_ratio: round(0.3 + h("hr") * 0.5, 2), energy: round(0.4 + h("e") * 0.5, 2), hook_times: structure.filter((s) => s.label === "chorus").map((s) => s.start) },
      backend: "mock", backend_version: "mock-1",
    });
  }

  render(job: RenderJobSpec): Promise<RenderAccepted> {
    return Promise.resolve({ status: "completed", output_path: job.output.path, duration_s: job.clip?.duration_s ?? 0, measured_lufs: job.target_lufs, backend: "mock" });
  }
}

const ADAPTERS: Record<string, () => DspAdapter> = {
  http: () => {
    const url = Deno.env.get("MASHUP_DSP_URL");
    if (!url) throw new Error("MASHUP_DSP_URL not configured (set MASHUP_DSP_BACKEND=mock for local dev)");
    return new HttpDspAdapter(url, Deno.env.get("MASHUP_DSP_TOKEN"));
  },
  mock: () => new MockDspAdapter(),
};

export function getDspAdapter(): DspAdapter {
  const name = Deno.env.get("MASHUP_DSP_BACKEND") ?? "http";
  const factory = ADAPTERS[name];
  if (!factory) throw new Error(`Unknown MASHUP_DSP_BACKEND "${name}" (known: ${Object.keys(ADAPTERS).join(", ")})`);
  return factory();
}
