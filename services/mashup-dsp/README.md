# mashup-dsp — reference DSP backend

Python service that the `HttpDspAdapter` in `supabase/functions/_shared/mashup/dsp.ts` calls.
It runs analysis with librosa, separation with Demucs (or an HPSS/REPET fallback), stretching and
pitch-shifting with the rubberband CLI, and loudness with pyloudnorm.
It is stateless: audio arrives as short-lived signed URLs, is processed in a temp dir, and is
deleted when the request ends.

| Endpoint | Purpose |
|---|---|
| `POST /analyze` `{audio_url, fingerprint, hints?}` | BPM, beat/downbeat grid, key, structure, stem metadata, loudness |
| `POST /render` `RenderJobSpec + {wait}` | separate → stretch/shift → schedule → EQ → sidechain → −14 LUFS, then PUT to `output.upload_url`. With `wait=false` it returns `accepted` and POSTs to `callback.url` |
| `GET /health` | liveness |

```bash
docker build -t mashup-dsp services/mashup-dsp
docker run -p 8080:8080 -e MASHUP_DSP_TOKEN=... mashup-dsp
# Edge function secrets: MASHUP_DSP_BACKEND=http MASHUP_DSP_URL=https://<host> MASHUP_DSP_TOKEN=...
```

To test locally without copyrighted audio, `python make_test_audio.py <dir>` writes synthetic tracks.
