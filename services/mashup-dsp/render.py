"""Render a resolved RenderJobSpec: separate → stretch/shift → schedule → EQ → duck → -14 LUFS."""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

import numpy as np
import librosa
import pyloudnorm as pyln
import soundfile as sf
from scipy.signal import lfilter

SR = 44100
STEMS = ("vocals", "drums", "bass", "other")


# ── Stem separation ───────────────────────────────────────────────

def separate(path: str, workdir: str) -> dict[str, np.ndarray]:
    """Demucs (htdemucs) when installed; otherwise an HPSS/REPET approximation."""
    if shutil.which("demucs") and os.environ.get("MASHUP_DSP_DISABLE_DEMUCS") != "1":
        out = os.path.join(workdir, "demucs")
        subprocess.run(["demucs", "-n", "htdemucs", "-o", out, path], check=True, capture_output=True)
        base = os.path.join(out, "htdemucs", os.path.splitext(os.path.basename(path))[0])
        return {s: librosa.load(os.path.join(base, f"{s}.wav"), sr=SR, mono=True)[0] for s in STEMS}
    y, _ = librosa.load(path, sr=SR, mono=True)
    D = librosa.stft(y)
    S, phase = librosa.magphase(D)
    H, P = librosa.decompose.hpss(S, margin=2.0)
    rep = np.minimum(H, librosa.decompose.nn_filter(H, aggregate=np.median, metric="cosine", width=int(librosa.time_to_frames(2, sr=SR))))
    mask_v = librosa.util.softmask(np.maximum(H - rep, 0), 2 * rep, power=2)
    freqs = librosa.fft_frequencies(sr=SR)[:, None]
    vocals = S * mask_v
    music = np.maximum(S - vocals - P, 0)
    bass = music * (freqs < 160)
    other = music * (freqs >= 160)
    inv = lambda M: librosa.istft(M * phase, length=len(y))  # noqa: E731
    return {"vocals": inv(vocals), "drums": inv(P), "bass": inv(bass), "other": inv(other)}


# ── Time-stretch + pitch-shift (rubberband CLI) ───────────────────

def stretch_shift(x: np.ndarray, rate: float, semitones: float, workdir: str, tag: str) -> np.ndarray:
    if abs(rate - 1) < 1e-4 and semitones == 0:
        return x
    src, dst = os.path.join(workdir, f"{tag}_in.wav"), os.path.join(workdir, f"{tag}_out.wav")
    sf.write(src, x, SR)
    # rubberband -t is a TIME ratio (duration multiplier) = 1 / playback rate.
    subprocess.run(["rubberband", "-q", "-t", f"{1 / rate:.6f}", "-p", f"{semitones:.3f}", src, dst], check=True, capture_output=True)
    return sf.read(dst)[0].astype(np.float32)


# ── EQ (RBJ biquads) ──────────────────────────────────────────────

def biquad(kind: str, f0: float, gain_db: float = 0.0, q: float = 0.707) -> tuple[np.ndarray, np.ndarray]:
    A = 10 ** (gain_db / 40)
    w0 = 2 * np.pi * f0 / SR
    alpha = np.sin(w0) / (2 * q)
    c = np.cos(w0)
    if kind == "highpass":
        b = [(1 + c) / 2, -(1 + c), (1 + c) / 2]; a = [1 + alpha, -2 * c, 1 - alpha]
    elif kind == "lowpass":
        b = [(1 - c) / 2, 1 - c, (1 - c) / 2]; a = [1 + alpha, -2 * c, 1 - alpha]
    elif kind == "peak":
        b = [1 + alpha * A, -2 * c, 1 - alpha * A]; a = [1 + alpha / A, -2 * c, 1 - alpha / A]
    elif kind in ("lowshelf", "highshelf"):
        sq = 2 * np.sqrt(A) * alpha
        s = 1 if kind == "lowshelf" else -1
        b = [A * ((A + 1) - s * (A - 1) * c + sq), s * 2 * A * ((A - 1) - s * (A + 1) * c), A * ((A + 1) - s * (A - 1) * c - sq)]
        a = [(A + 1) + s * (A - 1) * c + sq, -s * 2 * ((A - 1) + s * (A + 1) * c), (A + 1) + s * (A - 1) * c - sq]
    else:
        raise ValueError(f"unknown filter {kind}")
    return np.array(b) / a[0], np.array(a) / a[0]


def apply_eq(x: np.ndarray, bands: list[dict]) -> np.ndarray:
    for band in bands:
        b, a = biquad(band["type"], band["freq"], band.get("gain_db", 0.0), band.get("q", 0.707))
        x = lfilter(b, a, x)
    return x


# ── Sidechain ─────────────────────────────────────────────────────

def envelope(x: np.ndarray, attack_ms: float = 5, release_ms: float = 120) -> np.ndarray:
    b, a = biquad("lowpass", 150)
    rect = np.abs(lfilter(b, a, x))
    hop = 256
    frames = librosa.util.frame(np.pad(rect, (0, hop)), frame_length=hop, hop_length=hop).max(axis=0)
    at, rl = np.exp(-hop / (SR * attack_ms / 1000)), np.exp(-hop / (SR * release_ms / 1000))
    env = np.zeros_like(frames)
    for i in range(1, len(frames)):
        coef = at if frames[i] > env[i - 1] else rl
        env[i] = coef * env[i - 1] + (1 - coef) * frames[i]
    env /= env.max() + 1e-9
    return np.interp(np.arange(len(x)), np.arange(len(env)) * hop, env)


# ── Render ────────────────────────────────────────────────────────

def render_job(job: dict, inputs: dict[int, str], out_path: str) -> dict:
    clip = job.get("clip")
    timeline_len = (clip["duration_s"] if clip else max(s["end_s"] for s in job["schedule"])) + 0.05
    t0 = clip["start_s"] if clip else 0.0
    n = int(timeline_len * SR)
    buses: dict[tuple[int, str], np.ndarray] = {}

    with tempfile.TemporaryDirectory() as work:
        processed: dict[int, dict[str, np.ndarray]] = {}
        for tr in job["tracks"]:
            stems = separate(inputs[tr["index"]], work)
            g = 10 ** (tr.get("gain_db", 0) / 20)
            processed[tr["index"]] = {
                s: g * apply_eq(stretch_shift(stems[s], tr["stretch_ratio"], tr["pitch_semitones"], work, f"t{tr['index']}{s}"), tr.get("eq", []))
                for s in tr["stems"]
            }

        fade_n = lambda f: max(1, int(f * SR))  # noqa: E731
        for seg in job["schedule"]:
            start, end = max(seg["start_s"], t0), min(seg["end_s"], t0 + timeline_len)
            if end <= start:
                continue
            tr = next(t for t in job["tracks"] if t["index"] == seg["track"])
            rate = tr["stretch_ratio"]
            for stem in seg["stems"]:
                audio = processed[seg["track"]].get(stem)
                if audio is None:
                    continue
                # source_start_s is in the track's ORIGINAL time; convert to stretched time.
                src0 = int(((seg["source_start_s"]) / rate + (start - seg["start_s"])) * SR)
                length = int((end - start) * SR)
                chunk = audio[max(0, src0): max(0, src0) + length].copy()
                if not len(chunk):
                    continue
                f = min(fade_n(seg.get("fade_s", 0.05)), len(chunk) // 2)
                ramp = np.linspace(0, 1, f)
                chunk[:f] *= ramp
                chunk[-f:] *= ramp[::-1]
                bus = buses.setdefault((seg["track"], stem), np.zeros(n, dtype=np.float32))
                dst = int((start - t0) * SR)
                bus[dst: dst + len(chunk)] += chunk[: n - dst]

        drums = sum((b for (i, s), b in buses.items() if s == "drums"), np.zeros(n, dtype=np.float32))
        vocals = sum((b for (i, s), b in buses.items() if s == "vocals"), np.zeros(n, dtype=np.float32))
        env = {"drums": envelope(drums) if drums.any() else None, "vocals": envelope(vocals, 10, 250) if vocals.any() else None}
        mix = np.zeros(n, dtype=np.float32)
        for (i, stem), bus in buses.items():
            tr = next(t for t in job["tracks"] if t["index"] == i)
            sc = tr.get("sidechain")
            if sc and stem not in ("drums", "vocals") and env.get(sc["source"]) is not None:
                bus = bus * 10 ** (-sc["depth_db"] * env[sc["source"]] / 20)
            mix += bus

    meter = pyln.Meter(SR)
    target = float(job.get("target_lufs", -14))
    ceiling = 10 ** (-1 / 20)  # -1 dBFS safety ceiling (soft limiter)
    for _ in range(3):  # gain → limit, repeated so limiting doesn't leave us under target
        loud = meter.integrated_loudness(mix) if np.abs(mix).max() > 0 else -70.0
        if not np.isfinite(loud) or loud <= -70 or abs(loud - target) < 0.2:
            break
        mix = mix * 10 ** ((target - loud) / 20)
        if np.abs(mix).max() > ceiling:
            mix = np.tanh(mix / ceiling) * ceiling
    measured = meter.integrated_loudness(mix) if np.abs(mix).max() > 0 else -70.0

    wav = out_path + ".wav"
    sf.write(wav, mix, SR)
    if job["output"]["format"] == "mp3":
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-b:a", "256k", out_path], check=True)
        os.remove(wav)
    else:
        os.replace(wav, out_path)
    return {"duration_s": round(n / SR, 2), "measured_lufs": round(float(measured), 2)}
