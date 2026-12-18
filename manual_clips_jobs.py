"""Manual clip cutter: YouTube source (cached when possible) -> exact raw cuts.

Each job state lives in ``<job_dir>/.manual.json`` so the dashboard can poll it
from memory or disk after a restart. Cuts are re-encoded (libx264 veryfast
crf 18) from the original source at exact start/end seconds, with no captions,
hooks, reframing or watermark.
"""
import json
import os
import re
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import source_cache
import ytdlp_net
from jsonfile import write_json_atomic

MANUAL_STATE_FILE = ".manual.json"
CLEAN_AUDIO_FILTER = "highpass=f=80,afftdn=nr=18:nf=-35:tn=1"


def vods_dir():
    return (os.environ.get("VODS_DIR") or "").strip()


def clips_dir():
    return (os.environ.get("CLIPS_DIR") or "").strip()


def _link_or_copy(src, dst):
    try:
        if os.path.exists(dst):
            os.remove(dst)
    except OSError:
        pass
    try:
        os.link(src, dst)
    except OSError:
        shutil.copyfile(src, dst)


def parse_timestamp(value):
    """Parse seconds ('12.5') or clock strings ('1:23', '1:02:03.5')."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        secs = float(value)
    else:
        text = str(value or "").strip().replace(",", ".")
        if not text:
            raise ValueError("timestamp is empty")
        if ":" in text:
            parts = text.split(":")
            if len(parts) not in (2, 3):
                raise ValueError(f"invalid timestamp: {value}")
            try:
                if len(parts) == 2:
                    minutes, seconds = parts
                    hours = 0
                    minutes = int(minutes)
                    secs = float(seconds)
                    if minutes < 0 or secs < 0 or secs >= 60:
                        raise ValueError
                else:
                    hours, minutes, seconds = parts
                    hours = int(hours)
                    minutes = int(minutes)
                    secs = float(seconds)
                    if hours < 0 or minutes < 0 or minutes >= 60 or secs < 0 or secs >= 60:
                        raise ValueError
                secs = hours * 3600 + minutes * 60 + secs
            except (TypeError, ValueError):
                raise ValueError(f"invalid timestamp: {value}")
        else:
            try:
                secs = float(text)
            except ValueError:
                raise ValueError(f"invalid timestamp: {value}")
    if secs < 0:
        raise ValueError(f"timestamp cannot be negative: {value}")
    return round(float(secs), 3)


def _sanitize_part(text, fallback, max_len=120):
    raw = str(text or "").strip()
    raw = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", raw)
    raw = re.sub(r"\s+", " ", raw).strip().strip(".")
    if not raw:
        raw = fallback
    return raw[:max_len]


def prepare_manual_request(prefix, clips):
    """Validate and normalize the prefix + clip rows into filenames."""
    if not isinstance(clips, list) or not clips:
        raise ValueError("Add at least one clip.")
    if len(clips) > 200:
        raise ValueError("At most 200 clips per manual job.")
    clean_prefix = _sanitize_part(prefix, "", max_len=80)
    normalized = []
    used = set()
    for i, item in enumerate(clips):
        if not isinstance(item, dict):
            raise ValueError(f"Clip {i + 1} is invalid.")
        try:
            start = parse_timestamp(item.get("start"))
            end = parse_timestamp(item.get("end"))
        except ValueError as e:
            raise ValueError(f"Clip {i + 1}: {e}")
        if end <= start:
            raise ValueError(f"Clip {i + 1}: end must be greater than start.")
        raw_name = str(item.get("name") or "").strip()
        clean_name = _sanitize_part(raw_name, f"clip_{i + 1}", max_len=120)
        if clean_name.lower().endswith(".mp4"):
            clean_name = clean_name[:-4].rstrip(" .") or f"clip_{i + 1}"
        base = f"{clean_prefix}{clean_name}"
        filename = f"{base}.mp4"
        counter = 2
        while filename.lower() in used:
            filename = f"{base}_{counter}.mp4"
            counter += 1
        used.add(filename.lower())
        normalized.append({
            "index": i,
            "name": raw_name or clean_name,
            "start": start,
            "end": end,
            "filename": filename,
            "status": "pending",
            "video_url": None,
            "error": None,
        })
    return {"prefix": str(prefix or "").strip(), "clips": normalized}


def new_manual_state(job_id, url, prefix, clips, source_kind="url",
                     source_name=None, source_file=None, clean_audio=False):
    now = time.time()
    return {
        "job_id": job_id,
        "kind": "manual",
        "url": url,
        "source_kind": source_kind,
        "source_name": source_name,
        "source_file": source_file,
        "clean_audio": bool(clean_audio),
        "prefix": prefix,
        "title": None,
        "status": "queued",
        "stage": "queued",
        "error": None,
        "clips": clips,
        "logs": [],
        "created_at": now,
        "updated_at": now,
        "finished_at": None,
    }


def resolve_vod_path(filename):
    """Return the absolute path of an MP4 in VODS_DIR, rejecting traversal."""
    raw = str(filename or "").strip()
    vdir = vods_dir()
    if not vdir:
        raise ValueError("VODS_DIR is not configured.")
    if not raw or os.path.basename(raw) != raw or not raw.lower().endswith(".mp4"):
        raise ValueError("Choose a valid MP4 from the VODs folder.")
    path = os.path.join(vdir, raw)
    if not os.path.isfile(path) or os.path.getsize(path) <= 0:
        raise ValueError("The selected VOD no longer exists in the VODs folder.")
    return path


def list_vods(limit=200):
    """List MP4 files in VODS_DIR with size, mtime and duration."""
    vdir = vods_dir()
    if not vdir or not os.path.isdir(vdir):
        return []
    items = []
    try:
        names = [
            n for n in os.listdir(vdir)
            if not n.startswith(".") and n.lower().endswith(".mp4")
        ]
    except OSError:
        return []
    for name in sorted(names):
        path = os.path.join(vdir, name)
        try:
            st = os.stat(path)
        except OSError:
            continue
        if not os.path.isfile(path) or st.st_size <= 0:
            continue
        items.append({
            "name": name,
            "size_bytes": st.st_size,
            "mtime": st.st_mtime,
            "duration": _probe_duration(path) or None,
        })
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return items[:limit]


def write_manual_state(job_dir, state):
    state["updated_at"] = time.time()
    write_json_atomic(os.path.join(job_dir, MANUAL_STATE_FILE), state)


def read_manual_state(job_dir):
    try:
        with open(os.path.join(job_dir, MANUAL_STATE_FILE)) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def list_manual_states(output_dir, limit=20):
    items = []
    try:
        names = os.listdir(output_dir)
    except OSError:
        return items
    for name in names:
        if name.startswith("."):
            continue
        job_dir = os.path.join(output_dir, name)
        if not os.path.isdir(job_dir):
            continue
        state = read_manual_state(job_dir)
        if state is not None:
            items.append(state)
    items.sort(key=lambda s: float(s.get("updated_at") or s.get("created_at") or 0),
               reverse=True)
    return items[:limit]


def _log(job_dir, state, message):
    line = f"[{time.strftime('%H:%M:%S')}] {message}"
    logs = state.setdefault("logs", [])
    logs.append(line)
    if len(logs) > 300:
        del logs[:-300]
    write_manual_state(job_dir, state)


def _probe_duration(path):
    try:
        proc = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", path],
            capture_output=True, timeout=30,
        )
        return float(proc.stdout.decode().strip() or 0)
    except Exception:
        return 0.0


def _probe_video_height(path):
    try:
        proc = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=height", "-of", "csv=p=0", path],
            capture_output=True, timeout=30,
        )
        return int(float(proc.stdout.decode().strip() or 0))
    except Exception:
        return 0


def _probe_dimensions(path):
    try:
        proc = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path],
            capture_output=True, timeout=30,
        )
        return proc.stdout.decode().strip() or ""
    except Exception:
        return ""


def _available_max_height(url, extractor_args):
    import yt_dlp
    local_proxy = ytdlp_net.local_proxy_url()
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 15,
        "proxy": local_proxy,
        "source_address": None if local_proxy else ytdlp_net.source_address(),
        "extractor_args": extractor_args,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        formats = (info or {}).get("formats") or []
        heights = [
            int(f.get("height") or 0) for f in formats
            if f.get("vcodec") not in (None, "none") and f.get("height")
        ]
        if info and info.get("height"):
            heights.append(int(info["height"]))
        return max(heights) if heights else 0
    except Exception:
        return 0


def _fetch_source(url, job_dir, on_log):
    """Return (path, title). Prefer a VOD already saved in VODS_DIR, then the
    shared source cache, otherwise download with yt-dlp into VODS_DIR."""
    vdir = vods_dir()
    vid_hint = source_cache.video_id(url)
    import yt_dlp
    from yt_clients import hd_extractor_args

    provider_args = hd_extractor_args(
        os.environ.get("BGUTIL_BASE_URL", "").strip(),
        os.environ.get("BGUTIL_SCRIPT_PATH", "").strip(),
    )
    extractor_args = provider_args or {
        "youtube": {"player_client": ["default", "mweb"]},
    }

    # Find a local candidate (prefer the VODS folder, then the shared cache).
    candidates = []
    if vdir and vid_hint:
        try:
            os.makedirs(vdir, exist_ok=True)
            for name in os.listdir(vdir):
                if name.lower().endswith(".mp4") and f"[{vid_hint}]" in name:
                    path = os.path.join(vdir, name)
                    if os.path.isfile(path) and os.path.getsize(path) > 0:
                        title = (name.split(f"[{vid_hint}]", 1)[0].strip()
                                 or source_cache.sanitize(name))
                        candidates.append(("vods", path, title))
        except OSError:
            pass
    if vid_hint:
        try:
            cache_dir = source_cache.cache_dir()
            cached_media = os.path.join(cache_dir, f"{vid_hint}.mp4") if cache_dir else ""
            if cached_media and os.path.isfile(cached_media):
                meta_path = os.path.join(cache_dir, f"{vid_hint}.json")
                title = vid_hint
                try:
                    with open(meta_path) as f:
                        title = source_cache.sanitize((json.load(f) or {}).get("title") or vid_hint)
                except Exception:
                    pass
                candidates.append(("cache", cached_media, title))
        except Exception:
            pass

    if candidates:
        best = max(candidates, key=lambda c: _probe_video_height(c[1]))
        kind, path, title = best
        cand_h = _probe_video_height(path)
        max_h = _available_max_height(url, extractor_args)
        if max_h and cand_h and cand_h < max_h:
            on_log(f"Existing cached video is {cand_h}p but {max_h}p is available; "
                   "downloading better quality…")
        else:
            if kind == "cache" and vdir:
                try:
                    os.makedirs(vdir, exist_ok=True)
                    target = os.path.join(
                        vdir,
                        f"{source_cache.sanitize(title)} [{vid_hint or 'video'}].mp4",
                    )
                    _link_or_copy(path, target)
                    path = target
                except OSError:
                    pass
            dims = _probe_dimensions(path)
            on_log(f"Using local VOD: {os.path.basename(path)}"
                   + (f" ({dims})" if dims else ""))
            return path, title

    last = {"t": 0.0}

    def _hook(d):
        if d.get("status") == "downloading":
            now = time.time()
            if now - last["t"] >= 2:
                last["t"] = now
                pct = str(d.get("_percent_str") or "").strip()
                speed = str(d.get("_speed_str") or "").strip()
                if pct:
                    on_log(f"Downloading… {pct} {speed}".strip())
        elif d.get("status") == "finished":
            on_log("Download finished.")

    local_proxy = ytdlp_net.local_proxy_url()
    opts = {
        "format": ("bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/"
                   "bestvideo[vcodec^=avc1]+bestaudio/"
                   "bestvideo[ext=mp4]+bestaudio[ext=m4a]/"
                   "bestvideo+bestaudio/best[ext=mp4]/best"),
        "outtmpl": os.path.join(job_dir, "source.%(ext)s"),
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "socket_timeout": 30,
        "retries": 10,
        "fragment_retries": 10,
        "concurrent_fragment_downloads": 8,
        "nocheckcertificate": True,
        "cachedir": False,
        "proxy": local_proxy,
        "source_address": None if local_proxy else ytdlp_net.source_address(),
        "extractor_args": extractor_args,
        "progress_hooks": [_hook],
    }
    on_log("Downloading YouTube video…")
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    title = source_cache.sanitize((info or {}).get("title") or "video")
    source_path = os.path.join(job_dir, "source.mp4")
    if not os.path.isfile(source_path):
        candidates = [
            os.path.join(job_dir, name) for name in os.listdir(job_dir)
            if name.endswith(".mp4") and not name.startswith(".")
        ]
        if not candidates:
            raise RuntimeError("yt-dlp finished but no .mp4 source was found.")
        source_path = max(candidates, key=os.path.getsize)
    vid = (info or {}).get("id") or vid_hint or "video"
    if vdir:
        try:
            os.makedirs(vdir, exist_ok=True)
            final_path = os.path.join(
                vdir, f"{source_cache.sanitize(title)} [{vid}].mp4")
            try:
                os.replace(source_path, final_path)
            except OSError:
                shutil.copyfile(source_path, final_path)
                try:
                    os.remove(source_path)
                except OSError:
                    pass
            source_path = final_path
            dims = _probe_dimensions(final_path)
            on_log(f"Saved VOD: {os.path.basename(final_path)}"
                   + (f" ({dims})" if dims else ""))
        except OSError as e:
            on_log(f"⚠️ Could not save VOD to {vdir}: {e}")
    try:
        source_cache.store(url, source_path, title)
    except Exception:
        pass
    return source_path, title


def _cut_one(source, out_path, start, end, threads=4, clean_audio=False):
    duration = max(0.001, float(end) - float(start))
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-ss", f"{float(start):.3f}", "-t", f"{duration:.3f}",
        "-i", source,
        "-map", "0:v:0", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "fast", "-crf", "17",
        "-threads", str(threads), "-pix_fmt", "yuv420p",
    ]
    if clean_audio:
        cmd.extend(["-af", CLEAN_AUDIO_FILTER, "-c:a", "aac", "-b:a", "192k"])
    else:
        cmd.extend(["-c:a", "aac", "-b:a", "128k"])
    cmd.extend(["-movflags", "+faststart", out_path])
    proc = subprocess.run(cmd, capture_output=True, timeout=3600)
    if proc.returncode != 0 or not os.path.isfile(out_path) or os.path.getsize(out_path) <= 0:
        err = (proc.stderr or b"").decode(errors="ignore")[-300:].strip()
        raise RuntimeError(err or "ffmpeg failed")
    return out_path


def run_manual_job_sync(state, job_dir):
    def log(message):
        _log(job_dir, state, message)

    try:
        source_kind = state.get("source_kind") or ("url" if state.get("url") else "vod")
        log("Starting manual clip job…")
        if source_kind == "url":
            state["status"] = "downloading"
            state["stage"] = "download"
            source_path, title = _fetch_source(state["url"], job_dir, log)
        elif source_kind == "upload":
            state["status"] = "cutting"
            state["stage"] = "cut"
            source_path = os.path.join(job_dir, state.get("source_file") or "source.mp4")
            if not os.path.isfile(source_path) or os.path.getsize(source_path) <= 0:
                raise RuntimeError("The uploaded video file is missing.")
            title = os.path.splitext(state.get("source_name") or "local video")[0]
            dims = _probe_dimensions(source_path)
            log(f"Using uploaded file: {state.get('source_name') or os.path.basename(source_path)}"
                + (f" ({dims})" if dims else ""))
        elif source_kind == "vod":
            state["status"] = "cutting"
            state["stage"] = "cut"
            source_path = resolve_vod_path(state.get("source_name"))
            title = os.path.splitext(state["source_name"])[0]
            dims = _probe_dimensions(source_path)
            log(f"Using local VOD: {state['source_name']}"
                + (f" ({dims})" if dims else ""))
        else:
            raise RuntimeError(f"Unknown source kind: {source_kind}")
        state["title"] = title
        state["source_video"] = os.path.basename(source_path)
        log(f"Source ready: {title}")
        duration = _probe_duration(source_path)
        if duration > 0:
            log(f"Source duration: {duration:.1f}s")
            for clip in state["clips"]:
                if float(clip["end"]) > duration + 0.5:
                    raise RuntimeError(
                        f"Clip {clip['index'] + 1} ends at {clip['end']:.2f}s, "
                        f"past the video duration ({duration:.2f}s)."
                    )

        state["status"] = "cutting"
        state["stage"] = "cut"
        clips = state["clips"]
        cdir = clips_dir()
        if cdir:
            os.makedirs(cdir, exist_ok=True)
        log(f"Cutting {len(clips)} clip(s)…")
        if state.get("clean_audio"):
            log(f"Clean audio enabled: {CLEAN_AUDIO_FILTER}")
        for clip in clips:
            log(f"Cutting clip {clip['index'] + 1}: {clip['name']} "
                f"({clip['start']:.2f}s -> {clip['end']:.2f}s) -> {clip['filename']}")
        failures = []
        workers = max(1, min(4, len(clips)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                pool.submit(
                    _cut_one, source_path,
                    os.path.join(cdir or job_dir, clip["filename"]),
                    clip["start"], clip["end"], 4,
                    bool(state.get("clean_audio")),
                ): clip
                for clip in clips
            }
            for future in as_completed(futures):
                clip = futures[future]
                try:
                    out_path = future.result()
                    if cdir:
                        serve_path = os.path.join(job_dir, clip["filename"])
                        _link_or_copy(out_path, serve_path)
                    clip["status"] = "done"
                    clip["video_url"] = f"/videos/{state['job_id']}/{clip['filename']}"
                    clip["output_path"] = out_path
                    clip["error"] = None
                    log(f"Ready: {clip['filename']}")
                except Exception as e:
                    clip["status"] = "failed"
                    clip["error"] = str(e)
                    failures.append(clip["index"])
                    log(f"Failed clip {clip['index'] + 1} ({clip['filename']}): {e}")
                write_manual_state(job_dir, state)

        if failures:
            state["status"] = "failed"
            state["stage"] = "failed"
            state["error"] = f"{len(failures)} clip(s) failed to render."
        else:
            state["status"] = "completed"
            state["stage"] = "done"
            state["error"] = None
            log(f"Done: {len(clips)} clip(s) ready.")
        state["finished_at"] = time.time()
        write_manual_state(job_dir, state)
        return state
    except Exception as e:
        state["status"] = "failed"
        state["stage"] = "failed"
        state["error"] = str(e)
        state["finished_at"] = time.time()
        log(f"Error: {e}")
        write_manual_state(job_dir, state)
        return state
