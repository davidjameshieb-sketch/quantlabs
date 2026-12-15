"""Reference DSP backend for the quantlabs mashup engine (HttpDspAdapter target).

Stateless: audio arrives as short-lived signed URLs, is processed in a temp
dir, and is deleted when the request finishes. Only derived analysis (JSON)
and the rendered mix (uploaded to the signed URL we're given) leave this box.
"""
from __future__ import annotations

import os
import tempfile
import threading
import traceback

import httpx
from fastapi import FastAPI, Header, HTTPException
from fastapi.concurrency import run_in_threadpool

from analysis import analyze_file
from render import render_job

VERSION = "mashup-dsp-0.1.0"
TOKEN = os.environ.get("MASHUP_DSP_TOKEN")
ALLOW_ANON = os.environ.get("MASHUP_DSP_ALLOW_ANON") == "1"  # local development only
RENDER_SLOTS = threading.BoundedSemaphore(int(os.environ.get("MASHUP_DSP_MAX_RENDERS", "2")))
app = FastAPI(title="mashup-dsp", version=VERSION)


def auth(authorization: str | None) -> None:
    if not TOKEN:
        if ALLOW_ANON:
            return
        raise HTTPException(503, "MASHUP_DSP_TOKEN not configured")
    if authorization != f"Bearer {TOKEN}":
        raise HTTPException(401, "bad token")


def download(url: str, dest: str) -> str:
    with httpx.stream("GET", url, timeout=120, follow_redirects=True) as r:
        r.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in r.iter_bytes():
                f.write(chunk)
    return dest


@app.get("/health")
def health() -> dict:
    return {"ok": True, "version": VERSION}


@app.post("/analyze")
async def analyze(body: dict, authorization: str | None = Header(default=None)) -> dict:
    auth(authorization)

    def work() -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            result = analyze_file(download(body["audio_url"], os.path.join(tmp, "in")))
        return {**result, "backend": "librosa", "backend_version": VERSION}

    try:
        return await run_in_threadpool(work)
    except httpx.HTTPError as e:
        raise HTTPException(400, f"could not fetch audio: {e}") from e


def run_render(job: dict) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        inputs = {t["index"]: download(t["audio_url"], os.path.join(tmp, f"in{t['index']}")) for t in job["tracks"]}
        out = os.path.join(tmp, "mix." + job["output"]["format"])
        stats = render_job(job, inputs, out)
        with open(out, "rb") as f:
            ctype = "audio/mpeg" if job["output"]["format"] == "mp3" else "audio/wav"
            r = httpx.put(job["output"]["upload_url"], content=f.read(), headers={"Content-Type": ctype, "x-upsert": "true"}, timeout=120)
            r.raise_for_status()
    return {"status": "completed", "output_path": job["output"]["path"], "backend": "librosa+rubberband", **stats}


def render_and_callback(job: dict) -> None:
    cb = job.get("callback")
    try:
        payload = run_render(job)
    except Exception as e:  # noqa: BLE001 — report any failure to the orchestrator
        traceback.print_exc()
        payload = {"status": "failed", "error": str(e)[:500]}
    finally:
        RENDER_SLOTS.release()
    if cb:
        httpx.post(cb["url"], json={"action": "callback", "render_id": job["render_id"], "token": cb["token"], **payload}, timeout=30)


@app.post("/render")
async def render(body: dict, authorization: str | None = Header(default=None)) -> dict:
    auth(authorization)
    if not RENDER_SLOTS.acquire(blocking=False):
        raise HTTPException(429, "render capacity reached, retry shortly")
    if body.get("wait", True):
        try:
            return await run_in_threadpool(run_render, body)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            raise HTTPException(500, f"render failed: {e}") from e
        finally:
            RENDER_SLOTS.release()
    try:
        threading.Thread(target=render_and_callback, args=(body,), daemon=True).start()
    except Exception:
        RENDER_SLOTS.release()
        raise
    return {"status": "accepted", "backend": "librosa+rubberband"}
