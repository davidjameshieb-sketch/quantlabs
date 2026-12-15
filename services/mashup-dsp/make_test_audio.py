"""Generates synthetic (non-copyrighted) test tracks: drums + bass + chords + a 'vocal' lead, with a quiet verse and loud chorus."""
import sys
import numpy as np
import soundfile as sf

SR = 44100


def track(bpm: float, root_midi: int, minor: bool, bars_per_section=(8, 8, 8, 8, 8), seed=0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    beat = 60 / bpm
    total_bars = sum(bars_per_section)
    n = int(total_bars * 4 * beat * SR)
    out = np.zeros(n)
    t = np.arange(n) / SR
    third = 3 if minor else 4
    loud = np.zeros(n)
    pos = 0
    for i, bars in enumerate(bars_per_section):
        length = int(bars * 4 * beat * SR)
        loud[pos:pos + length] = 1.0 if i % 2 == 1 else 0.45
        pos += length
    hz = lambda m: 440 * 2 ** ((m - 69) / 12)  # noqa: E731
    for b in range(total_bars * 4):
        s = int(b * beat * SR)
        k = np.arange(min(int(0.25 * SR), n - s))
        kick = np.sin(2 * np.pi * (50 + 80 * np.exp(-k / 800)) * k / SR) * np.exp(-k / 4000)
        out[s:s + len(k)] += 0.9 * kick * (1.0 if b % 2 == 0 else 0.4)
        hat = rng.normal(0, 1, len(k)) * np.exp(-k / 600) * 0.15
        out[s:s + len(k)] += hat
    chord = [root_midi, root_midi + third, root_midi + 7]
    pad = sum(np.sin(2 * np.pi * hz(m) * t) for m in chord) * 0.12
    bass = np.sin(2 * np.pi * hz(root_midi - 24) * t) * 0.3
    lead = np.sin(2 * np.pi * hz(root_midi + 12) * t * (1 + 0.003 * np.sin(2 * np.pi * 5 * t))) * 0.18 * (loud > 0.9)
    out = (out + pad + bass) * loud + lead
    return (out / np.abs(out).max() * 0.8).astype(np.float32)


if __name__ == "__main__":
    dest = sys.argv[1]
    sf.write(f"{dest}/a_120_Am.wav", track(120, 57, True, seed=1), SR)
    sf.write(f"{dest}/b_124_C.wav", track(124, 60, False, seed=2), SR)
    sf.write(f"{dest}/c_90_Fsharp.wav", track(90, 54, False, seed=3), SR)
    print("ok")
