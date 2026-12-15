import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Download, Loader2, Music2, Share2, Upload, Wand2, X } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { MatrixBrowser } from "@/components/mashup/MatrixBrowser";
import { MashupTimeline, ShiftReport, trackColor, ViralGauge } from "@/components/mashup/Results";
import { WaveformPreview } from "@/components/mashup/WaveformPreview";
import { cn } from "@/lib/utils";
import {
  render, ROLE_LABEL, ROLES, scoring, uploadAndAnalyze,
  type Analysis, type Pin, type RenderState, type Role, type Song, type TrackRef,
} from "@/lib/mashup/api";

const MAX_SLOTS = 10;
type SlotStatus = "empty" | "hashing" | "uploading" | "analyzing" | "ready" | "error";
interface Slot {
  id: string;
  song?: Song;
  file?: File;
  status: SlotStatus;
  error?: string;
  fingerprint?: string;
  storagePath?: string;
  analysis?: Analysis;
  cached?: boolean;
  role?: Role;
}

const newSlot = (song?: Song): Slot => ({ id: crypto.randomUUID(), song, status: "empty" });
const slotName = (s: Slot, i: number) => s.song?.title ?? s.file?.name.replace(/\.[^.]+$/, "") ?? `Track ${i + 1}`;
const STATUS_LABEL: Record<SlotStatus, string> = { empty: "Needs audio", hashing: "Fingerprinting…", uploading: "Uploading…", analyzing: "Analyzing…", ready: "Ready", error: "Error" };

export default function MashupEngine() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const [slots, setSlots] = useState<Slot[]>([newSlot(), newSlot()]);
  const [rights, setRights] = useState(false);
  const [pins, setPins] = useState<Pin[]>([]);
  const [renderState, setRenderState] = useState<RenderState | null>(null);

  const patch = useCallback((id: string, p: Partial<Slot>) => setSlots((prev) => prev.map((s) => (s.id === id ? { ...s, ...p } : s))), []);

  const addSongs = (songs: Song[]) => {
    setSlots((prev) => {
      const next = [...prev];
      for (const song of songs) {
        if (next.some((s) => s.song?.id === song.id)) continue;
        const empty = next.findIndex((s) => !s.song && !s.file);
        if (empty >= 0) next[empty] = { ...next[empty], song };
        else if (next.length < MAX_SLOTS) next.push(newSlot(song));
      }
      return next;
    });
    toast({ title: "Upload your audio", description: `Add your own copy of ${songs.map((s) => `“${s.title}”`).join(", ")} to the matching slot.` });
  };

  const onFile = async (slot: Slot, file: File) => {
    if (!rights) return;
    patch(slot.id, { file, status: "hashing", error: undefined });
    try {
      const res = await uploadAndAnalyze(file, slot.song?.id, (stage) => patch(slot.id, { status: stage }));
      patch(slot.id, { status: "ready", fingerprint: res.fingerprint, storagePath: res.storage_path, analysis: res.analysis, cached: res.cached });
    } catch (e) {
      patch(slot.id, { status: "error", file: undefined, error: e instanceof Error ? e.message : String(e) });
    }
  };

  // Tracks that can be scored (metadata or analysis) vs. rendered (uploaded + analyzed).
  const scoreSlots = useMemo(() => slots.filter((s) => s.song || s.fingerprint), [slots]);
  const scoreRefs = useMemo(() => scoreSlots.map((s) => ({ song_id: s.song?.id, fingerprint: s.fingerprint, role: s.role })), [scoreSlots]);
  const ready = useMemo(() => slots.filter((s) => s.status === "ready" && s.fingerprint && s.storagePath), [slots]);
  const trackRefs: TrackRef[] = useMemo(() => ready.map((s) => ({ fingerprint: s.fingerprint as string, storage_path: s.storagePath as string, song_id: s.song?.id, role: s.role })), [ready]);

  const viral = useQuery({ queryKey: ["mashup-viral", scoreRefs], queryFn: () => scoring.viral(scoreRefs), enabled: scoreRefs.length >= 2 });
  const validation = useMutation({ mutationFn: () => scoring.validate(scoreRefs) });
  const scoreKey = JSON.stringify(scoreRefs);
  const resetValidation = validation.reset;
  useEffect(() => resetValidation(), [scoreKey, resetValidation]);
  const plan = useQuery({ queryKey: ["mashup-plan", trackRefs, pins], queryFn: () => render.plan(trackRefs, pins), enabled: trackRefs.length >= 2, retry: false });

  const clip = useMutation({
    mutationFn: (force: boolean) => render.clip(trackRefs, pins, force),
    onSuccess: (r) => setRenderState(r),
    onError: (e) => toast({ variant: "destructive", title: "Render failed", description: e instanceof Error ? e.message : String(e) }),
  });
  const full = useMutation({
    mutationFn: (id: string) => render.full(id),
    onSuccess: (r) => setRenderState(r),
    onError: (e) => toast({ variant: "destructive", title: "Full render failed", description: e instanceof Error ? e.message : String(e) }),
  });
  // Poll while the async full-length render runs.
  useQuery({
    queryKey: ["mashup-render-status", renderState?.render_id],
    queryFn: async () => { const r = await render.status(renderState?.render_id as string); setRenderState(r); return r; },
    enabled: !!renderState && renderState.status === "rendering",
    refetchInterval: 4000,
  });

  const download = async (kind: "clip" | "full") => {
    if (!renderState) return;
    try {
      window.open(await render.export(renderState.render_id, kind), "_blank", "noopener");
    } catch (e) {
      toast({ variant: "destructive", title: "Export failed", description: e instanceof Error ? e.message : String(e) });
    }
  };
  const share = async () => {
    if (!renderState?.clip_url) return;
    await navigator.clipboard.writeText(renderState.clip_url);
    await render.share(renderState.render_id).catch(() => undefined);
    toast({ title: "Link copied", description: "The link expires within an hour." });
  };

  const removeSlot = (slot: Slot) => {
    const removed = ready.findIndex((r) => r.id === slot.id);
    // Pins index the bed's sections, so removing the bed invalidates all of them.
    if (removed >= 0 && planRoles?.[removed] === "harmonic_bed") setPins([]);
    else if (removed >= 0) setPins((prev) => prev.filter((p) => p.track !== removed).map((p) => (p.track > removed ? { ...p, track: p.track - 1 } : p)));
    setSlots((prev) => {
      const next = prev.filter((s) => s.id !== slot.id);
      while (next.length < 2) next.push(newSlot());
      return next;
    });
  };
  const togglePin = (p: Pin) => setPins((prev) => (prev.some((x) => x.track === p.track && x.section === p.section) ? prev.filter((x) => !(x.track === p.track && x.section === p.section)) : [...prev, p]));
  const busy = slots.some((s) => s.status === "hashing" || s.status === "uploading" || s.status === "analyzing");
  const planRoles = plan.data?.plan.roles;

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Music2 className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-semibold">Mashup Engine</h1>
          <Badge variant="outline" className="hidden sm:inline-flex">metadata graph · your audio</Badge>
        </div>
        <div className="flex gap-1">
          <Button variant="ghost" size="sm" onClick={() => navigate("/command")}>Command</Button>
          <Button variant="ghost" size="sm" onClick={() => navigate("/")}>Senate</Button>
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl gap-4 p-4 lg:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          <MatrixBrowser onPick={addSongs} />

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Tracks ({slots.length}/{MAX_SLOTS})</CardTitle>
              <CardDescription>Upload your own audio for each slot. Roles are auto-assigned; override them here.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
                <Checkbox id="rights" checked={rights} onCheckedChange={(v) => setRights(v === true)} />
                <Label htmlFor="rights" className="text-sm leading-snug">
                  I confirm I have the rights to upload and remix this audio. Uploads are stored privately for 2 hours and renders for 24 hours, then deleted. Only the derived analysis (tempo, key, structure) is kept.
                </Label>
              </div>
              {slots.map((slot, i) => {
                const readyIdx = ready.findIndex((r) => r.id === slot.id);
                const autoRole = readyIdx >= 0 ? planRoles?.[readyIdx] : undefined;
                return (
                  <div key={slot.id} className="space-y-2 rounded-md border p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={cn("h-2.5 w-2.5 rounded-full", trackColor(Math.max(readyIdx, 0)))} />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{slotName(slot, i)}{slot.song && <span className="ml-2 text-xs text-muted-foreground">{slot.song.artist} · {slot.song.year}</span>}</span>
                      <Badge variant={slot.status === "ready" ? "default" : slot.status === "error" ? "destructive" : "secondary"}>
                        {(slot.status === "hashing" || slot.status === "uploading" || slot.status === "analyzing") && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                        {STATUS_LABEL[slot.status]}{slot.cached ? " (cached)" : ""}
                      </Badge>
                      <Select value={slot.role ?? "auto"} onValueChange={(v) => patch(slot.id, { role: v === "auto" ? undefined : (v as Role) })}>
                        <SelectTrigger className="h-8 w-[160px]"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="auto">Auto{autoRole ? ` · ${ROLE_LABEL[autoRole]}` : ""}</SelectItem>
                          {ROLES.map((r) => <SelectItem key={r} value={r}>{ROLE_LABEL[r]}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="Remove track"
                        onClick={() => removeSlot(slot)}><X className="h-4 w-4" /></Button>
                    </div>
                    {slot.file ? <WaveformPreview file={slot.file} /> : (
                      <Label className={cn("flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed p-3 text-sm text-muted-foreground", !rights && "cursor-not-allowed opacity-50")}>
                        <Upload className="h-4 w-4" />{rights ? "Choose audio file (mp3, wav, flac, m4a, ogg)" : "Confirm upload rights above first"}
                        <input type="file" accept="audio/*" className="hidden" disabled={!rights} onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(slot, f); }} />
                      </Label>
                    )}
                    {slot.analysis && (
                      <p className="text-xs text-muted-foreground">
                        Analyzed: {slot.analysis.bpm ?? "?"} BPM · {slot.analysis.musical_key ?? "?"} ({slot.analysis.camelot ?? "?"}) · {slot.analysis.structure.length} sections · {Math.round(slot.analysis.duration_s ?? 0)}s
                      </p>
                    )}
                    {slot.error && <p className="text-xs text-destructive">{slot.error}</p>}
                  </div>
                );
              })}
              <Button variant="outline" size="sm" disabled={slots.length >= MAX_SLOTS} onClick={() => setSlots((prev) => [...prev, newSlot()])}>Add slot</Button>
            </CardContent>
          </Card>

          {plan.data && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Timeline</CardTitle>
                <CardDescription>Home: {plan.data.plan.home.bpm} BPM · {plan.data.plan.home.key}, from the harmonic bed. {Math.round(plan.data.plan.duration_s)}s total.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <MashupTimeline plan={plan.data.plan} names={ready.map((s) => slotName(s, slots.indexOf(s)))} pins={pins} onTogglePin={togglePin} />
                <ShiftReport rows={renderState?.shift_report ?? plan.data.plan.shift_report} />
              </CardContent>
            </Card>
          )}
          {plan.error && <Alert variant="destructive"><AlertTriangle className="h-4 w-4" /><AlertTitle>Can't plan this mashup</AlertTitle><AlertDescription>{plan.error instanceof Error ? plan.error.message : String(plan.error)}</AlertDescription></Alert>}
        </div>

        <aside className="space-y-4">
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">Viral meter</CardTitle></CardHeader>
            <CardContent>
              {scoreRefs.length < 2 ? <p className="text-sm text-muted-foreground">Add at least two tracks to score.</p> : viral.isLoading ? <Loader2 className="mx-auto h-6 w-6 animate-spin" /> : <ViralGauge viral={plan.data?.viral ?? viral.data ?? null} />}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">Check & render</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <Button className="w-full" variant="secondary" disabled={scoreRefs.length < 2 || validation.isPending} onClick={() => validation.mutate()}>
                {validation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-2 h-4 w-4" />}Check compatibility
              </Button>
              {validation.data && (
                <Alert variant={validation.data.verdict === "wont_work" ? "destructive" : "default"}>
                  <AlertTitle>{validation.data.verdict === "works" ? "Works" : validation.data.verdict === "stretch" ? "Works, with heavy processing" : "Won't work"}</AlertTitle>
                  <AlertDescription className="space-y-2 text-xs">
                    <p>{validation.data.message}</p>
                    {validation.data.alternatives.slice(0, 4).map((a) => (
                      <button key={`${a.replaces_index}-${a.song.id}`} type="button" className="block w-full rounded border p-1.5 text-left hover:bg-muted"
                        onClick={() => { const target = scoreSlots[a.replaces_index]?.id; setSlots((prev) => prev.map((s) => (s.id === target ? newSlot(a.song) : s))); }}>
                        Swap in <strong>{a.song.title}</strong>, {a.song.artist} ({a.why})
                      </button>
                    ))}
                  </AlertDescription>
                </Alert>
              )}
              {validation.error && <p className="text-xs text-destructive">{validation.error.message}</p>}

              <Button className="w-full" disabled={!rights || trackRefs.length < 2 || busy || clip.isPending} onClick={() => clip.mutate(false)}>
                {clip.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Wand2 className="mr-2 h-4 w-4" />}Render 30s clip
              </Button>
              {renderState && (
                <div className="space-y-2">
                  <div className="text-xs text-muted-foreground">
                    Status: <span className="font-medium text-foreground">{renderState.status}</span> ({renderState.mode})
                    {renderState.measured_lufs != null && <> · {renderState.measured_lufs} LUFS</>}
                  </div>
                  {renderState.error && <p className="text-xs text-destructive">{renderState.error}</p>}
                  {renderState.clip_url && <WaveformPreview url={renderState.clip_url} height={40} />}
                  <Button className="w-full" variant="secondary" disabled={!renderState.clip_url || renderState.status === "rendering" || full.isPending} onClick={() => full.mutate(renderState.render_id)}>
                    {renderState.status === "rendering" && renderState.mode === "full" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}Render full length
                  </Button>
                  <div className="grid grid-cols-3 gap-2">
                    <Button size="sm" variant="outline" disabled={!renderState.clip_url} onClick={() => void download("clip")}><Download className="mr-1 h-3 w-3" />Clip</Button>
                    <Button size="sm" variant="outline" disabled={!renderState.full_url} onClick={() => void download("full")}><Download className="mr-1 h-3 w-3" />Full</Button>
                    <Button size="sm" variant="outline" disabled={!renderState.clip_url} onClick={() => void share()}><Share2 className="mr-1 h-3 w-3" />Share</Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </aside>
      </main>
    </div>
  );
}
