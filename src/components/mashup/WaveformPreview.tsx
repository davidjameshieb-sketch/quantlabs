import { useEffect, useRef, useState } from "react";
import WaveSurfer from "wavesurfer.js";
import { Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Local-only preview: the File is decoded in the browser, never re-fetched. */
export function WaveformPreview({ file, url, height = 48 }: { file?: File; url?: string; height?: number }) {
  const container = useRef<HTMLDivElement>(null);
  const ws = useRef<WaveSurfer | null>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!container.current || (!file && !url)) return;
    const src = file ? URL.createObjectURL(file) : (url as string);
    const instance = WaveSurfer.create({
      container: container.current, height, url: src, barWidth: 2, barGap: 1, barRadius: 2,
      waveColor: "hsl(215 20% 45%)", progressColor: "hsl(160 84% 45%)", cursorColor: "hsl(160 84% 60%)",
    });
    instance.on("play", () => setPlaying(true));
    instance.on("pause", () => setPlaying(false));
    ws.current = instance;
    return () => {
      instance.destroy();
      if (file) URL.revokeObjectURL(src);
    };
  }, [file, url, height]);

  return (
    <div className="flex items-center gap-2">
      <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0" onClick={() => ws.current?.playPause()} aria-label={playing ? "Pause" : "Play"}>
        {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </Button>
      <div ref={container} className="w-full min-w-0" />
    </div>
  );
}
