// Generates the song_dna seed migration from the curated songs-*.txt lists.
// Run: node --experimental-strip-types scripts/song-dna/generate-seed.ts
//
// Titles/artists/years/chart peaks are curated (peaks approximate). BPM, key,
// energy, hook offset and lyric-theme tags are GENERATED deterministically
// from genre profiles + title keywords — approximate placeholders for v1, not
// measured values. Real measurements come from `track_analysis` when users
// upload audio.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { camelotString, hash01, keyName, type MusicalKey, round } from "../../supabase/functions/_shared/mashup/music.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "../../supabase/migrations/20261215000100_song_dna_seed.sql");
const MAX_PER_ARTIST = Number(process.env.MAX_PER_ARTIST ?? 8);
const TARGET = Number(process.env.TARGET ?? 2000);

interface Profile { bpm: [number, number]; minor: number; energy: number; themes: string[]; hook: [number, number] }

const PROFILES: Record<string, Profile> = {
  "rock-and-roll": { bpm: [140, 180], minor: 0.1, energy: 0.7, themes: ["love", "party"], hook: [0, 8] },
  motown: { bpm: [100, 135], minor: 0.25, energy: 0.65, themes: ["love", "longing"], hook: [0, 12] },
  soul: { bpm: [70, 115], minor: 0.4, energy: 0.5, themes: ["love", "longing", "heartbreak"], hook: [5, 25] },
  "classic-rock": { bpm: [95, 140], minor: 0.3, energy: 0.65, themes: ["freedom", "rebellion", "nostalgia"], hook: [0, 20] },
  "hard-rock": { bpm: [105, 150], minor: 0.45, energy: 0.85, themes: ["rebellion", "party", "desire"], hook: [0, 15] },
  metal: { bpm: [90, 180], minor: 0.8, energy: 0.92, themes: ["rebellion", "revenge"], hook: [5, 30] },
  punk: { bpm: [150, 200], minor: 0.3, energy: 0.9, themes: ["rebellion", "freedom"], hook: [0, 10] },
  "new-wave": { bpm: [110, 140], minor: 0.5, energy: 0.65, themes: ["longing", "night", "loneliness"], hook: [0, 15] },
  disco: { bpm: [110, 130], minor: 0.45, energy: 0.8, themes: ["party", "celebration", "night"], hook: [5, 20] },
  funk: { bpm: [95, 120], minor: 0.5, energy: 0.78, themes: ["party", "desire"], hook: [0, 12] },
  pop: { bpm: [90, 130], minor: 0.45, energy: 0.68, themes: ["love", "party", "heartbreak"], hook: [0, 15] },
  "hip-hop": { bpm: [80, 105], minor: 0.75, energy: 0.72, themes: ["money", "empowerment", "party"], hook: [0, 12] },
  "r&b": { bpm: [65, 105], minor: 0.6, energy: 0.55, themes: ["love", "desire", "heartbreak"], hook: [5, 20] },
  electronic: { bpm: [118, 132], minor: 0.65, energy: 0.85, themes: ["party", "night", "freedom"], hook: [10, 30] },
  grunge: { bpm: [85, 130], minor: 0.7, energy: 0.75, themes: ["loneliness", "rebellion"], hook: [0, 20] },
  alternative: { bpm: [90, 140], minor: 0.5, energy: 0.65, themes: ["longing", "nostalgia", "loneliness"], hook: [0, 18] },
  country: { bpm: [75, 125], minor: 0.15, energy: 0.55, themes: ["heartbreak", "nostalgia", "love"], hook: [5, 20] },
  latin: { bpm: [88, 105], minor: 0.65, energy: 0.8, themes: ["desire", "party", "summer"], hook: [0, 15] },
  reggae: { bpm: [70, 90], minor: 0.35, energy: 0.5, themes: ["freedom", "hope", "love"], hook: [5, 20] },
  "k-pop": { bpm: [100, 135], minor: 0.55, energy: 0.82, themes: ["empowerment", "party", "love"], hook: [0, 12] },
  jazz: { bpm: [70, 160], minor: 0.35, energy: 0.4, themes: ["love", "nostalgia", "longing"], hook: [5, 25] },
};

const KEYWORDS: Array<[RegExp, string]> = [
  [/\b(cry|crying|tears?|broken|break(ing)? up|goodbye|without you|lonely|alone|hurt|sorry|miss(ing)? you|gone|heartbreak|blind|lost)\b/i, "heartbreak"],
  [/\b(party|dance|dancing|disco|club|tonight|groove|boogie|shake|jump|celebrat|funk|rock)\b/i, "party"],
  [/\b(revenge|cheat|cheats|liar|enemy|bad blood|karma|kill|hit 'em|payback|irreplaceable|before he)\b/i, "revenge"],
  [/\b(remember|memories|yesterday|old|young|back|home|summer of|glory days|days|nostalg|used to)\b/i, "nostalgia"],
  [/\b(love|heart|baby|kiss|honey|girl|darling|forever|always)\b/i, "love"],
  [/\b(stronger|survive|fighter|independent|power|champion|roar|run the world|respect|unstoppable|invincible|queen|boss)\b/i, "empowerment"],
  [/\b(rebel|fight|riot|anarchy|revolution|war|not gonna take|idiot|sabotage)\b/i, "rebellion"],
  [/\b(free|freedom|fly|run|road|highway|wild|born to)\b/i, "freedom"],
  [/\b(night|midnight|moon|dark|tonight|stars?)\b/i, "night"],
  [/\b(money|cash|rich|gold|diamonds?|benjamins|million|bank)\b/i, "money"],
  [/\b(summer|sun|sunshine|beach|california|island|hot)\b/i, "summer"],
  [/\b(want|need|desire|sexy|fever|touch|body|sugar|toxic|hot)\b/i, "desire"],
  [/\b(dream|hope|believ|heaven|angel|pray|wonderful)\b/i, "hope"],
];

const COMMON_ROOTS = [0, 7, 2, 9, 4, 5, 10, 3, 11, 8, 1, 6];

function generate(title: string, artist: string, genre: string) {
  const p = PROFILES[genre] ?? PROFILES.pop;
  const seed = `${artist}::${title}`;
  const h = (salt: string) => hash01(`${seed}::${salt}`);
  const bpm = round(p.bpm[0] + h("bpm") * (p.bpm[1] - p.bpm[0]), 0);
  const root = COMMON_ROOTS[Math.floor(Math.pow(h("root"), 1.4) * 12)];
  const key: MusicalKey = { pc: root, mode: h("mode") < p.minor ? "minor" : "major" };
  const themes = new Set<string>();
  for (const [re, theme] of KEYWORDS) if (re.test(title)) themes.add(theme);
  if (themes.size < 2) themes.add(p.themes[Math.floor(h("t1") * p.themes.length)]);
  if (themes.size < 2 && h("t2") < 0.6) themes.add(p.themes[Math.floor(h("t3") * p.themes.length)]);
  let energy = p.energy + (bpm - 115) / 400 + (h("energy") - 0.5) * 0.2;
  if (themes.has("party")) energy += 0.06;
  if (themes.has("heartbreak") || themes.has("loneliness")) energy -= 0.08;
  const hook = round(p.hook[0] + h("hook") * (p.hook[1] - p.hook[0]), 1);
  return { bpm, key, themes: [...themes].slice(0, 4), energy: round(Math.max(0.05, Math.min(0.98, energy)), 3), hook };
}

const LINE = /^(.*) \((\d{4})\)(?: #(\d+))?$/;
const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;

interface Parsed { title: string; artist: string; year: string; peak: string | undefined; genre: string; rank: number; order: number }
const parsed: Parsed[] = [];
const seen = new Set<string>();
const perArtist = new Map<string, number>();
const files = readdirSync(HERE).filter((f) => /^songs-\d+\.txt$/.test(f)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));

for (const file of files) {
  let genre = "pop";
  for (const raw of readFileSync(join(HERE, file), "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("@")) { genre = line.slice(1); continue; }
    const sep = line.indexOf(": ");
    if (sep < 0) throw new Error(`${file}: bad line ${line}`);
    const artist = line.slice(0, sep);
    for (const entry of line.slice(sep + 2).split("; ")) {
      const m = LINE.exec(entry.trim());
      if (!m) throw new Error(`${file}: bad entry "${entry}"`);
      const [, title, year, peak] = m;
      const id = `${title.toLowerCase()}|${artist.toLowerCase()}`;
      if (seen.has(id) || (perArtist.get(artist) ?? 0) >= MAX_PER_ARTIST) continue;
      seen.add(id);
      perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
      parsed.push({ title, artist, year, peak, genre, rank: perArtist.get(artist)! - 1, order: parsed.length });
    }
  }
}

// Breadth-first by artist: every artist's signature song first, then 2nd hits, ... until TARGET.
const selected = [...parsed].sort((a, b) => a.rank - b.rank || a.order - b.order).slice(0, TARGET)
  .sort((a, b) => a.order - b.order)
  .map(({ title, artist, year, peak, genre }, i) => {
      const g = generate(title, artist, genre);
      return `(${i + 1}, ${sq(title)}, ${sq(artist)}, ${year}, ${sq(genre)}, ${g.bpm}, ${sq(keyName(g.key))}, ${sq(camelotString(g.key))}, ${peak ?? "NULL"}, ARRAY[${g.themes.map(sq).join(", ")}]::text[], ${g.energy}, ${g.hook})`;
  });
const chunks: string[] = [];
for (let i = 0; i < selected.length; i += 500) {
  chunks.push(`INSERT INTO public.song_dna (id, title, artist, year, genre, bpm, musical_key, camelot, chart_peak, themes, energy, hook_offset_s) VALUES\n${selected.slice(i, i + 500).join(",\n")}\nON CONFLICT DO NOTHING;`);
}
writeFileSync(OUT, `-- GENERATED by scripts/song-dna/generate-seed.ts — do not edit by hand.
-- ${selected.length} songs. Titles/artists/years curated; chart peaks approximate;
-- BPM/key/energy/themes/hook offsets are generated approximations (metadata_source = 'generated_v1').

${chunks.join("\n\n")}

SELECT setval(pg_get_serial_sequence('public.song_dna', 'id'), (SELECT max(id) FROM public.song_dna));
`);
console.log(`parsed ${parsed.length} songs (cap ${MAX_PER_ARTIST}/artist), wrote ${selected.length} → ${OUT}`);
