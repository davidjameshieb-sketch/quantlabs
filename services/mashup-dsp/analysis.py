"""Track analysis: tempo + beat/downbeat grid, key, structure, stem metadata, loudness."""
from __future__ import annotations

import numpy as np
import librosa
import pyloudnorm as pyln

SR = 22050
NOTES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
# Krumhansl–Kessler key profiles
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def estimate_key(y: np.ndarray, sr: int) -> tuple[str, float]:
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr).mean(axis=1)
    scores = []
    for pc in range(12):
        scores.append((np.corrcoef(np.roll(MAJOR, pc), chroma)[0, 1], NOTES[pc]))
        scores.append((np.corrcoef(np.roll(MINOR, pc), chroma)[0, 1], NOTES[pc] + "m"))
    scores.sort(reverse=True)
    conf = float(np.clip((scores[0][0] - scores[1][0]) * 5 + 0.3, 0, 1))
    return scores[0][1], round(conf, 3)


def beat_grid(y: np.ndarray, sr: int) -> dict:
    onset = librosa.onset.onset_strength(y=y, sr=sr)
    tempo, beats = librosa.beat.beat_track(onset_envelope=onset, sr=sr, units="frames")
    tempo = float(np.atleast_1d(tempo)[0])
    beat_times = librosa.frames_to_time(beats, sr=sr)
    # Downbeat phase: the beat phase (mod 4) with the strongest low-frequency onsets (kick/bass).
    low = librosa.onset.onset_strength(y=y, sr=sr, fmax=200, n_mels=32)
    phase_energy = [float(low[beats[p::4]].sum()) if len(beats) > p else 0.0 for p in range(4)]
    phase = int(np.argmax(phase_energy))
    downbeats = beat_times[phase::4]
    ibi = np.diff(beat_times)
    conf = float(np.clip(1 - (np.std(ibi) / np.mean(ibi)) * 4, 0, 1)) if len(ibi) > 4 else 0.2
    return {
        "bpm": round(tempo, 2),
        "bpm_confidence": round(conf, 3),
        "beats": [round(float(t), 3) for t in beat_times],
        "downbeats": [round(float(t), 3) for t in downbeats],
    }


def structure(y: np.ndarray, sr: int, downbeats: list[float], duration: float) -> list[dict]:
    """Segment on bar-synchronous chroma+MFCC, then label by energy and repetition."""
    if len(downbeats) < 8:
        return [{"label": "verse", "start": 0.0, "end": round(duration, 2), "energy": 0.5}]
    hop = 512
    frames = librosa.time_to_frames(downbeats, sr=sr, hop_length=hop)
    feats = np.vstack([
        librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop),
        librosa.util.normalize(librosa.feature.mfcc(y=y, sr=sr, hop_length=hop, n_mfcc=13), axis=1),
    ])
    sync = librosa.util.sync(feats, frames, aggregate=np.median)
    rms = librosa.util.sync(librosa.feature.rms(y=y, hop_length=hop), frames, aggregate=np.mean)[0]
    k = int(np.clip(round(duration / 22), 4, 12))
    bounds = librosa.segment.agglomerative(sync, k)
    bar_times = [0.0] + list(downbeats) + [duration]
    segs = []
    for i, b in enumerate(bounds):
        e = bounds[i + 1] if i + 1 < len(bounds) else sync.shape[1]
        if e <= b:
            continue
        segs.append({
            "start": bar_times[min(b, len(bar_times) - 1)],
            "end": bar_times[min(e, len(bar_times) - 1)],
            "rms": float(rms[b:e].mean()),
            "vec": sync[:, b:e].mean(axis=1),
        })
    if not segs:
        return [{"label": "verse", "start": 0.0, "end": round(duration, 2), "energy": 0.5}]
    segs[-1]["end"] = duration
    rmax = max(s["rms"] for s in segs) or 1.0
    for s in segs:
        s["energy"] = s["rms"] / rmax
        sims = [float(np.dot(s["vec"], o["vec"]) / (np.linalg.norm(s["vec"]) * np.linalg.norm(o["vec"]) + 1e-9)) for o in segs if o is not s]
        s["repeat"] = sum(1 for x in sims if x > 0.92)
    for i, s in enumerate(segs):
        if i == 0 and s["energy"] < 0.7:
            label = "intro"
        elif i == len(segs) - 1 and s["energy"] < 0.7:
            label = "outro"
        elif s["energy"] > 0.85 and s["repeat"] >= 1:
            label = "chorus"
        elif s["energy"] > 0.9:
            label = "drop"
        elif s["energy"] < 0.55 and 0.4 < (s["start"] / duration) < 0.85:
            label = "bridge"
        else:
            label = "verse"
        s["label"] = label
    return [{"label": s["label"], "start": round(s["start"], 2), "end": round(s["end"], 2), "energy": round(s["energy"], 3)} for s in segs]


def stem_profile(y: np.ndarray, sr: int) -> tuple[dict, dict]:
    """Cheap stem metadata (HPSS + REPET-SIM vocal estimate). Rendering uses full separation."""
    S, phase = librosa.magphase(librosa.stft(y))
    H, P = librosa.decompose.hpss(S)
    filt = np.minimum(H, librosa.decompose.nn_filter(H, aggregate=np.median, metric="cosine", width=int(librosa.time_to_frames(2, sr=sr))))
    vocal = np.maximum(H - filt, 0)
    freqs = librosa.fft_frequencies(sr=sr)
    bass = filt * (freqs[:, None] < 160)
    other = np.maximum(filt - bass, 0)
    total = float((S ** 2).sum()) + 1e-9

    def db(x: np.ndarray) -> float:
        return round(float(10 * np.log10((x ** 2).mean() + 1e-12)), 1)

    parts = {"vocals": vocal, "drums": P, "bass": bass, "other": other}
    stems = [{"name": n, "rms_db": db(x), "presence": round(float((x ** 2).sum() / total), 3)} for n, x in parts.items()]
    ratios = {
        "vocal_ratio": round(float((vocal ** 2).sum() / total), 3),
        "percussive_ratio": round(float((P ** 2).sum() / total), 3),
        "harmonic_ratio": round(float((H ** 2).sum() / total), 3),
    }
    return {"method": "hpss+repet-sim (approx)", "stems": stems}, ratios


def analyze_file(path: str) -> dict:
    y, sr = librosa.load(path, sr=SR, mono=True)
    duration = float(len(y) / sr)
    grid = beat_grid(y, sr)
    key, key_conf = estimate_key(y, sr)
    sections = structure(y, sr, grid["downbeats"], duration)
    stems, ratios = stem_profile(y, sr)
    try:
        lufs = float(pyln.Meter(sr).integrated_loudness(y))
    except ValueError:
        lufs = float("nan")
    hooks = [s["start"] for s in sections if s["label"] in ("chorus", "drop")]
    energy = float(np.clip(np.sqrt(np.mean(y ** 2)) / 0.25, 0, 1))
    return {
        "duration_s": round(duration, 2),
        "bpm": grid["bpm"],
        "bpm_confidence": grid["bpm_confidence"],
        "beat_grid": {"beats": grid["beats"], "downbeats": grid["downbeats"], "meter": 4},
        "key": key,
        "key_confidence": key_conf,
        "structure": sections,
        "stems": stems,
        "descriptors": {"loudness_lufs": round(lufs, 1) if np.isfinite(lufs) else None, "energy": round(energy, 3), "hook_times": hooks, **ratios},
    }
