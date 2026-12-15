// ═══════════════════════════════════════════════════════════════
// MASHUP REWEIGHT — periodic feedback loop for viral-score weights.
// Each render_clip event carries the factor snapshot it was scored with.
// Label = 1 if that render was later exported or shared, else 0. For each
// factor we take the point-biserial correlation r with the label and nudge
// the weight multiplicatively: w' ∝ w · exp(η · r), clamped and
// renormalised; the moment factor stays the largest (primary signal).
// Runs weekly via pg_cron (see 20261215000400_mashup_feedback_loop.sql).
// POST { dry_run?, lookback_days?, min_samples?, eta? } — admin only.
// ═══════════════════════════════════════════════════════════════
import { corsHeaders, errorResponse, json, num, readBody, requireAdmin, serviceClient } from "../_shared/mashup/http.ts";
import { loadWeights, normalizeWeights, type ViralFactor, type Weights } from "../_shared/mashup/viral.ts";
import { round } from "../_shared/mashup/music.ts";

interface ReweightRequest { dry_run: boolean; lookback_days: number; min_samples: number; eta: number }
interface EventRow { event_type: string; render_id: string | null; factors: Record<string, { value?: number }> | null }

const POSITIVE = new Set(["export_clip", "export_full", "share"]);
const W_MIN = 0.02;
const W_MAX = 0.5;
const PAGE = 1000;

function pointBiserial(xs: number[], ys: number[]): number {
  const n = xs.length;
  const pos = xs.filter((_, i) => ys[i] === 1);
  const neg = xs.filter((_, i) => ys[i] === 0);
  if (!pos.length || !neg.length) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  if (sd < 1e-9) return 0;
  const m1 = pos.reduce((a, b) => a + b, 0) / pos.length;
  const m0 = neg.reduce((a, b) => a + b, 0) / neg.length;
  return ((m1 - m0) / sd) * Math.sqrt((pos.length / n) * (neg.length / n));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    requireAdmin(req);
    const body = await readBody<ReweightRequest>(req);
    const lookback = num(body.lookback_days, 30, 1, 365);
    const minSamples = num(body.min_samples, 40, 5, 100000);
    const eta = num(body.eta, 1, 0.05, 4);
    const db = serviceClient();
    const since = new Date(Date.now() - lookback * 86400_000).toISOString();

    const events: EventRow[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from("render_events").select("event_type,render_id,factors")
        .in("event_type", ["render_clip", ...POSITIVE]).gte("created_at", since).order("created_at").range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      events.push(...((data ?? []) as EventRow[]));
      if (!data || data.length < PAGE) break;
    }

    const positives = new Set(events.filter((e) => POSITIVE.has(e.event_type) && e.render_id).map((e) => e.render_id as string));
    const samples = new Map<string, Record<string, { value?: number }>>();
    for (const e of events) {
      if (e.event_type === "render_clip" && e.render_id && e.factors && !samples.has(e.render_id)) samples.set(e.render_id, e.factors);
    }
    const ids = [...samples.keys()];
    const labels = ids.map((id) => (positives.has(id) ? 1 : 0));
    const nPos = labels.reduce<number>((a, b) => a + b, 0);
    const current = await loadWeights(db);
    const base = { sample_size: ids.length, positives: nPos, lookback_days: lookback, current_version: current.version };

    if (ids.length < minSamples || nPos < 5 || ids.length - nPos < 5) {
      return json({ success: true, skipped: true, reason: `need ≥${minSamples} rendered clips with ≥5 exported and ≥5 not`, ...base });
    }

    const factors = Object.keys(current.weights) as ViralFactor[];
    const correlation = {} as Record<ViralFactor, number>;
    const proposed = {} as Weights;
    for (const f of factors) {
      const xs = ids.map((id) => Number(samples.get(id)?.[f]?.value ?? 0));
      correlation[f] = round(pointBiserial(xs, labels), 4);
      proposed[f] = Math.min(W_MAX, Math.max(W_MIN, current.weights[f] * Math.exp(eta * correlation[f])));
    }
    let next = normalizeWeights(proposed);
    const topOther = Math.max(...factors.filter((f) => f !== "moment").map((f) => next[f]));
    if (next.moment < topOther) next = normalizeWeights({ ...next, moment: topOther + 0.01 });

    const stats = { ...base, correlation, export_rate: round(nPos / ids.length, 4), eta };
    if (body.dry_run) return json({ success: true, dry_run: true, weights: next, previous: current.weights, stats });

    const version = current.version + 1;
    const { error: offErr } = await db.from("mashup_score_weights").update({ active: false }).eq("active", true);
    if (offErr) throw new Error(offErr.message);
    const { error: insErr } = await db.from("mashup_score_weights").insert({ version, weights: next, active: true, sample_size: ids.length, stats });
    if (insErr) throw new Error(insErr.message);
    console.log(`[MASHUP-REWEIGHT] v${version} from ${ids.length} renders (${nPos} exported)`);
    return json({ success: true, version, weights: next, previous: current.weights, stats });
  } catch (err) {
    return errorResponse("MASHUP-REWEIGHT", err);
  }
});
