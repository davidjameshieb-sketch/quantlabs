import { Pin as PinIcon } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ROLE_LABEL, type Pin, type Plan, type ShiftRow, type Viral } from "@/lib/mashup/api";

const FACTOR_LABEL: Record<string, string> = {
  moment: "Moment (hook ↔ boundary)", theme_era: "Theme match × era gap", novelty: "Novelty",
  structural_payoff: "Structural payoff", mixability: "Mixability", recognizability: "Recognizability",
};
const TRACK_COLORS = ["bg-emerald-500", "bg-sky-500", "bg-amber-500", "bg-fuchsia-500", "bg-rose-500", "bg-lime-500", "bg-cyan-500", "bg-orange-500", "bg-violet-500", "bg-teal-500"];
export const trackColor = (i: number) => TRACK_COLORS[i % TRACK_COLORS.length];

export function ViralGauge({ viral }: { viral: Viral | null }) {
  const score = viral?.score ?? 0;
  const angle = (score / 100) * 180;
  const r = 70;
  const rad = (Math.PI * (180 - angle)) / 180;
  const x = 90 + r * Math.cos(rad);
  const y = 90 - r * Math.sin(rad);
  return (
    <div className="space-y-3">
      <svg viewBox="0 0 180 100" className="mx-auto w-48" role="img" aria-label={`Viral score ${score}`}>
        <path d="M20 90 A70 70 0 0 1 160 90" fill="none" stroke="hsl(var(--muted))" strokeWidth="14" strokeLinecap="round" />
        {viral && <path d={`M20 90 A70 70 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)}`} fill="none" stroke={score >= 70 ? "hsl(160 84% 45%)" : score >= 45 ? "hsl(45 93% 50%)" : "hsl(0 72% 55%)"} strokeWidth="14" strokeLinecap="round" />}
        <text x="90" y="82" textAnchor="middle" className="fill-foreground text-3xl font-bold">{viral ? Math.round(score) : "–"}</text>
      </svg>
      {viral && (
        <div className="space-y-2">
          {Object.entries(viral.factors).sort((a, b) => b[1].contribution - a[1].contribution).map(([k, f]) => (
            <Tooltip key={k}>
              <TooltipTrigger asChild>
                <div className="space-y-1">
                  <div className="flex justify-between text-xs"><span>{FACTOR_LABEL[k] ?? k}</span><span className="font-mono">{f.contribution.toFixed(1)}</span></div>
                  <Progress value={f.value * 100} className="h-1.5" />
                </div>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs text-xs">{f.detail} (weight {f.weight})</TooltipContent>
            </Tooltip>
          ))}
          <p className="text-[10px] text-muted-foreground">Weights v{viral.weights_version}, re-tuned from export data.</p>
        </div>
      )}
    </div>
  );
}

export function MashupTimeline({ plan, names, pins, onTogglePin }: { plan: Plan; names: string[]; pins: Pin[]; onTogglePin: (p: Pin) => void }) {
  const total = plan.duration_s || 1;
  const isPinned = (track: number, section: number) => pins.some((p) => p.track === track && p.section === section);
  return (
    <div className="space-y-1">
      <div className="relative ml-28 h-5 text-[10px] text-muted-foreground">
        {plan.sections.map((s, i) => (
          <div key={i} className="absolute truncate border-l pl-1" style={{ left: `${(s.start / total) * 100}%`, width: `${((s.end - s.start) / total) * 100}%` }}>{s.label}</div>
        ))}
        <div className="absolute top-0 h-full rounded bg-primary/15 ring-1 ring-primary/50" style={{ left: `${(plan.clip.start_s / total) * 100}%`, width: `${(plan.clip.duration_s / total) * 100}%` }} title="30s clip window" />
      </div>
      {names.map((name, t) => (
        <div key={t} className="flex items-center gap-2">
          <div className="w-[6.5rem] shrink-0 truncate text-xs">
            <span className={cn("mr-1 inline-block h-2 w-2 rounded-full", trackColor(t))} />{name}
          </div>
          <div className="relative h-6 flex-1 rounded bg-muted/40">
            {plan.sections.map((s, si) => {
              const on = s.active.includes(t);
              const pinned = isPinned(t, si);
              return (
                <button
                  key={si} type="button" onClick={() => onTogglePin({ track: t, section: si })}
                  title={`${pinned ? "Unpin" : "Pin"} ${name} in ${s.label} ${si + 1}`}
                  className={cn("absolute top-0 flex h-full items-center justify-center border-r border-background/60 transition-opacity", on ? trackColor(t) : "hover:bg-muted", on ? "opacity-90" : "opacity-100")}
                  style={{ left: `${(s.start / total) * 100}%`, width: `${((s.end - s.start) / total) * 100}%` }}
                >
                  {pinned && <PinIcon className="h-3 w-3 text-white" />}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <p className="pl-28 text-[10px] text-muted-foreground">Click a cell to pin a track into a section. Highlighted band = 30s clip.</p>
    </div>
  );
}

export function ShiftReport({ rows }: { rows: ShiftRow[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow><TableHead>Track</TableHead><TableHead>Role</TableHead><TableHead>Source</TableHead><TableHead className="text-right">Stretch</TableHead><TableHead className="text-right">Pitch</TableHead><TableHead>Target</TableHead></TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.index}>
            <TableCell className="max-w-[160px] truncate">{r.title ?? `Track ${r.index + 1}`}</TableCell>
            <TableCell>{ROLE_LABEL[r.role]}</TableCell>
            <TableCell className="font-mono text-xs">{r.source_bpm} BPM · {r.source_key}</TableCell>
            <TableCell className="text-right font-mono text-xs">{r.stretch_pct > 0 ? "+" : ""}{r.stretch_pct.toFixed(1)}% ({r.tempo_ratio})</TableCell>
            <TableCell className="text-right font-mono text-xs">{r.semitones > 0 ? "+" : ""}{r.semitones} st</TableCell>
            <TableCell className="font-mono text-xs">{r.target_bpm} BPM · {r.target_key}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
