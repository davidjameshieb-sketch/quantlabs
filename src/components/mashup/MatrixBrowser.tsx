import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { matrix, type Pair, type Song } from "@/lib/mashup/api";

const DECADES = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020];

function SongLine({ s }: { s: Song }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-sm font-medium">{s.title}</div>
      <div className="truncate text-xs text-muted-foreground">{s.artist} · {s.year} · {s.bpm} BPM · {s.key} ({s.camelot})</div>
    </div>
  );
}

function PairRow({ p, onPick }: { p: Pair; onPick: (songs: Song[]) => void }) {
  return (
    <div className="flex items-center gap-3 rounded-md border p-2">
      <div className="grid min-w-0 flex-1 grid-cols-2 gap-3"><SongLine s={p.a} /><SongLine s={p.b} /></div>
      <div className="hidden shrink-0 text-right text-xs sm:block">
        <div className="font-mono">viral {Math.round(p.viral_prior)}</div>
        <div className="text-muted-foreground">{p.camelot_relation} · {p.tempo_ratio} · {p.era_gap}y gap</div>
      </div>
      <Button size="sm" variant="secondary" onClick={() => onPick([p.a, p.b])}><Plus className="mr-1 h-3 w-3" />Use</Button>
    </div>
  );
}

const decadeValue = (v: string) => (v === "any" ? undefined : Number(v));

export function MatrixBrowser({ onPick }: { onPick: (songs: Song[]) => void }) {
  const [tab, setTab] = useState("viral");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [decade, setDecade] = useState("any");
  const [decadeB, setDecadeB] = useState("any");

  const search = useQuery({ queryKey: ["mx-search", term], queryFn: () => matrix.search(term), enabled: tab === "search" && term.length > 1 });
  const viral = useQuery({ queryKey: ["mx-viral", decade, decadeB], queryFn: () => matrix.topViral(decadeValue(decade), decadeValue(decadeB)), enabled: tab === "viral" });
  const surprising = useQuery({ queryKey: ["mx-surprise", decade], queryFn: () => matrix.surprising(decadeValue(decade)), enabled: tab === "surprising" });
  const chains = useQuery({ queryKey: ["mx-chains"], queryFn: () => matrix.chains(), enabled: tab === "chains" });

  const decadeSelect = (value: string, set: (v: string) => void, label: string) => (
    <Select value={value} onValueChange={set}>
      <SelectTrigger className="h-8 w-[130px]"><SelectValue placeholder={label} /></SelectTrigger>
      <SelectContent>
        <SelectItem value="any">{label}: any</SelectItem>
        {DECADES.map((d) => <SelectItem key={d} value={String(d)}>{d}s</SelectItem>)}
      </SelectContent>
    </Select>
  );
  const status = (isLoading: boolean, error: unknown, empty: boolean) =>
    isLoading ? <p className="p-4 text-sm text-muted-foreground">Loading…</p>
      : error ? <p className="p-4 text-sm text-destructive">{error instanceof Error ? error.message : "Query failed"}</p>
        : empty ? <p className="p-4 text-sm text-muted-foreground">No results.</p> : null;

  return (
    <Card>
      <CardHeader className="pb-3"><CardTitle className="text-base">Compatibility matrix</CardTitle></CardHeader>
      <CardContent>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="grid w-full grid-cols-4">
            <TabsTrigger value="viral">Top viral</TabsTrigger>
            <TabsTrigger value="surprising">Surprising</TabsTrigger>
            <TabsTrigger value="chains">Chains</TabsTrigger>
            <TabsTrigger value="search">Search</TabsTrigger>
          </TabsList>
          <TabsContent value="viral" className="space-y-2">
            <div className="flex gap-2">{decadeSelect(decade, setDecade, "Era A")}{decadeSelect(decadeB, setDecadeB, "Era B")}</div>
            <ScrollArea className="h-[360px] pr-2"><div className="space-y-2">
              {status(viral.isLoading, viral.error, !viral.data?.length)}
              {viral.data?.map((p) => <PairRow key={`${p.song_a}-${p.song_b}`} p={p} onPick={onPick} />)}
            </div></ScrollArea>
          </TabsContent>
          <TabsContent value="surprising" className="space-y-2">
            <div className="flex gap-2">{decadeSelect(decade, setDecade, "Era")}</div>
            <ScrollArea className="h-[360px] pr-2"><div className="space-y-2">
              {status(surprising.isLoading, surprising.error, !surprising.data?.length)}
              {surprising.data?.map((p) => <PairRow key={`${p.song_a}-${p.song_b}`} p={p} onPick={onPick} />)}
            </div></ScrollArea>
          </TabsContent>
          <TabsContent value="chains">
            <ScrollArea className="h-[400px] pr-2"><div className="space-y-2">
              {status(chains.isLoading, chains.error, !chains.data?.length)}
              {chains.data?.map((c, i) => (
                <div key={i} className="rounded-md border p-2">
                  <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                    <span>score {c.score.toFixed(2)} · arc {c.arc.score.toFixed(2)} · peak @ {Math.round(c.arc.peak_position * 100)}%</span>
                    <Button size="sm" variant="secondary" onClick={() => onPick(c.songs)}><Plus className="mr-1 h-3 w-3" />Use chain</Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 text-xs">
                    {c.songs.map((s, j) => <span key={s.id}>{j > 0 && "→ "}<Badge variant="outline">{s.title}</Badge></span>)}
                  </div>
                </div>
              ))}
            </div></ScrollArea>
          </TabsContent>
          <TabsContent value="search" className="space-y-2">
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()); }}>
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title or artist…" />
              <Button type="submit" size="icon" variant="secondary" aria-label="Search"><Search className="h-4 w-4" /></Button>
            </form>
            <ScrollArea className="h-[340px] pr-2"><div className="space-y-2">
              {term.length > 1 && status(search.isLoading, search.error, !search.data?.length)}
              {search.data?.map((s) => (
                <div key={s.id} className="flex items-center gap-2 rounded-md border p-2">
                  <div className="min-w-0 flex-1"><SongLine s={s} /></div>
                  <Button size="sm" variant="secondary" onClick={() => onPick([s])}><Plus className="mr-1 h-3 w-3" />Add</Button>
                </div>
              ))}
            </div></ScrollArea>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
