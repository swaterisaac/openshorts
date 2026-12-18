# Agent Context — Local OpenShorts Fork (Isaac)

This file documents the **local fork customizations** on top of
[mutonby/openshorts](https://github.com/mutonby/openshorts). Read it before
changing anything in this repo. The upstream `CLAUDE.md` still describes the
original project and its architecture; this file describes what is different
here and how this instance is operated.

## Ground rules for this fork

- The user speaks Spanish in chat, but **all code, UI copy, comments, errors and
  new strings must be written in English** (explicit preference).
- Self-host only (no cloud/billing here). Gemini key lives in the browser's
  `localStorage` (`gemini_key`), never in the repo. Do not write keys to files.
- Clip outputs, prompts and UI options should preserve the user's defaults:
  **raw clips, no burned subtitles, no hooks, no reframe/watermark unless the
  user changes it before generating.**
- Development changes are live-mounted into containers. Do not kill/restart
  while a job is running unless the user asks; restarting `backend` kills active
  jobs (their attempt remains failed on Attempts; retry reuses cached work).
- Do not delete files in `/home/isaac/Vídeos/clips` or `/home/isaac/Vídeos/vods`
  unless explicitly asked.

## How this instance is run

There is no working Docker bridge internet on this machine, so **do not use the
upstream `docker-compose.yml`**. Use:

```bash
cd /home/isaac/Escritorio/repositorios/own/openshorts
docker compose -f docker-compose.host.yml up -d --no-build
# backend .py changes load on process restart:
docker compose -f docker-compose.host.yml restart backend
# compose ENV/volume changes need recreate:
docker compose -f docker-compose.host.yml up -d --no-build --force-recreate backend
```

- Dashboard (Vite dev): **http://localhost:5173** (not 5175; host network).
  Old links like `#app` and `#app?tab=...` redirect to the new hash routes.
- API: `http://localhost:8000`, health: `/health/ready`.
- Containers: `openshorts-backend`, `openshorts-frontend`,
  `openshorts-renderer` (all `network_mode: host`).
- Backend runs as UID 1000 (`user: "1000:1000"`, `HOME=/app`) so bind-mounted
  repo/output files owned by `isaac` are writable. Current files need
  `USER=isaac`/`LOGNAME=isaac` env (image has no passwd entry for 1000).
- If images must be rebuilt, BuildKit needs a host-DNS builder on this PC:
  `docker buildx create --name openshorts-builder --driver docker-container
  --driver-opt network=host --config /tmp/opencode/buildkitd.toml --bootstrap`
  with `[dns] nameservers = ["127.0.0.53"]`, then
  `BUILDX_BUILDER=openshorts-builder docker compose -f docker-compose.host.yml build`.
  (The existing images are already built; code is bind-mounted, so normal code
  edits do not require rebuilding.)
- Frontend build check (do this after UI changes):
  `docker exec openshorts-frontend sh -c 'cd /app && npx vite build'`
- Backend syntax check without writing `__pycache__`:
  `docker exec -u 1000 -e PYTHONDONTWRITEBYTECODE=1 openshorts-backend python -c "import ast; [ast.parse(open(f).read()) for f in ['app.py','main.py']]; print('PY_OK')"`

## Hash routes / views (fork change)

Routing was separated instead of one central `/app` view:

- `#/generator` — clean Clip Generator (idle input). Clicking **Clip Generator**
  always goes here and clears the current view. Old projects stay cached and
  openable from Attempts.
- `#/clips/<job_id>` — one cached project/video results view (reloadable,
  shareable). Starting a job pushes this route automatically; opening an
  attempt navigates here.
- `#/attempts` — local attempts dashboard + retry.
- `#/manual-clips` — manual timestamp-based cutter.
- `#/settings`, `#/thumbnails`, `#/saasshorts`, `#/ai-agent`, `#/ugc-gallery`,
  `#/history`, `#/autopilot` — normal tab routes.
- `dashboard/src/main.jsx` recognizes these app hash routes; `App.jsx` has
  `parseAppHash`/`routeHashForTab` and a unified route effect.

## Features added in this fork

### 1. Attempts dashboard + retry (`Attempts`)
- Backend persisted attempt metadata: `output/<job_id>/.attempt.json`.
- `GET /api/attempts`, `POST /api/attempts/{job_id}/retry`.
- Retry reuses the source video, transcript checkpoint, and Gemini-picked clips
  checkpoint where available (skips download/transcribe/analysis stages).
- Checkpoints in `main.py`: `.transcript_checkpoint.json` and
  `.clips_checkpoint.json` (saved after AI clip selection; loaded on retries).
- UI component: `dashboard/src/components/AttemptsTab.jsx`.
- `SOURCE_CACHE_DIR=/app/output/.cache`, `SOURCE_CACHE_HOURS=168` reuse whole
  downloaded YouTube sources/transcripts across jobs.

### 2. Gemini free-tier throttling
- `gemini_throttle.py` implements a process-wide sliding-window limiter.
- Env: `GEMINI_RPM=10` (free tier is 15/min), `LLM_CONCURRENCY=2`.
- Applied before Gemini calls in `main.py`, `layout_picker.py`,
  `burned_subtitles.py`, `hook_grounding.py`, `gemini_worker.py`.
- `main.py` retries 429s up to 6 times waiting 65 s; other transients still use
  short exponential backoff.

### 3. Clip selection prompt customization + timestamp grounding
- Env/UI configurable instructions: `CLIP_CUSTOM_INSTRUCTIONS`.
  - Default lives in `docker-compose.host.yml` (English): prioritize creator's
    random off-script reactions and own funny/interesting comments; heavily
    penalize main story/cutscenes/NPC dialogue.
  - Dashboard: Advanced options → **clip focus · AI instructions** textarea;
    prefilled from `GET /api/config` (`clipCustomInstructions`) if empty.
  - `gemini_worker.custom_instruction_block()` appends this block to score,
    detail and vision prompts.
- **Crucial bug fix**: `clip_selection.build_transcript_windows` now prefixes
  every transcript line with `[start-end]` seconds. The detail prompt has a
  `TIMESTAMP GROUNDING` rule forcing Gemini to use those exact timestamps for
  clip start/end. Before this, Gemini guessed offsets inside 90s windows and
  clips were cut 5–45s away from the described moment.
- Existing projects keep their old selection/checkpoint until re-run fresh.

### 4. Clip metadata/copy behavior
- `clip_timestamps.py`: `annotate_clip_start_times` appends to both TikTok and
  Instagram descriptions:
  `⏱ Starts at H:MM:SS — minute M:SS into the original video.`
  It replaces an existing timestamp line when re-run. Called in `main.py` after
  analysis and by scripts when fixing old metadata.
- Defaults in compose: `AUTO_CAPTIONS=0`, `AUTO_HOOK=0`.
- Dashboard MediaInput: **burn subtitles on clips** checkbox (off by default,
  stored in `os_captions_v2`), **auto hook titles** off by default
  (`os_auto_hook_v2`).
- Backend `process_endpoint` explicitly accepts `captions=1/0` and
  `auto_hook=1/0`.

### 5. Clip review / delete / detail view
- Clips have persisted `reviewed` boolean in metadata.
  - `POST /api/clips/{job_id}/{clip_index}/reviewed` with `{"reviewed": bool}`.
  - `DELETE /api/clips/{job_id}/{clip_index}` deletes clip files/derivatives and
    renumbers remaining `*_clip_N.mp4` files + metadata so indices stay aligned.
- Results view has two tabs: **Not reviewed** and **Reviewed** (with counts).
- Clip cards: one row per clip; action footer only has **Mark reviewed/Reviewed**,
  **Delete clip**, **Edit clip**, **Download**.
- Clicking a card (or expand button on the video) opens a focused **CLIP DETAIL**
  overlay for that single clip. Escape/outside? currently close button / outside
  click on overlay.
- `ResultCard` pauses video before delete and on unmount cleanup; only calls
  `pause()` in cleanup (StrictMode runs cleanup right after mount; never detach
  `src` there or videos render blank).
- Self-host completed-session URLs are refreshed from `/api/status/{jobId}` on
  restore; stale derived URLs (`subtitled_*`/`hooked_*`) fall back to the clean
  canonical clip via `originalVideoUrl`.

### 6. Manual Clips (manual timestamp cutter)
- New section **Manual Clips** (`#/manual-clips`,
  `dashboard/src/components/ManualClipsTab.jsx`).
- Workflow: choose a source (upload a local video file, pick an MP4 from the
  VODs folder, or paste a YouTube URL), optional prefix (e.g. `GTAVI-1_`),
  rows of Start/End/Name. Output filename is `<prefix><name>.mp4`. Times accept
  seconds, `MM:SS`, `HH:MM:SS`.
- Optional **Clean audio** checkbox (remembered in localStorage
  `os_manual_clean_audio`): sends `clean_audio: true`, and each cut runs
  `highpass=f=80,afftdn=nr=18:nf=-35:tn=1` with 192 kbps AAC output instead of
  128 kbps (`manual_clips_jobs.CLEAN_AUDIO_FILTER`). Stored as `clean_audio` in
  `.manual.json`.
- Backend module `manual_clips_jobs.py`; job state in `output/<job_id>/.manual.json`.
- Endpoints (self-host only):
  - `POST /api/manual/clips` — start job. JSON body:
    `{source_kind: "url", url, prefix, clips}` or
    `{source_kind: "vod", vod_filename, prefix, clips}`;
    multipart/form-data with `file`, `prefix` and JSON `clips` uploads a local
    file (streamed into `output/<job_id>/source.mp4`, max `MANUAL_MAX_UPLOAD_GB`
    / `UPLOADS_MAX_GB`, default 15 GB).
  - `GET /api/manual/status/{job_id}`
  - `GET /api/manual/jobs` — recent manual jobs
  - `GET /api/manual/vods` — list MP4s in `VODS_DIR` (name, size, mtime, duration)
  - `POST /api/manual/open-folder` — request OS file-manager open
  - `GET /api/manual/folder/{clips|vods}` — HTML folder listing fallback
  - `GET /api/manual/file/{clips|vods}/{filename}` — file fallback
- Env/config:
  - `VODS_DIR=/home/isaac/Vídeos/vods` — downloaded full YouTube sources, named
    `Title [videoId].mp4`; reused when present. Quality-aware: if cached VOD
    height is below available YouTube max height, it re-downloads better quality.
  - `CLIPS_DIR=/home/isaac/Vídeos/clips` — output cuts written here; hardlinked
    into job dir so `/videos/{job_id}/{filename}` and dashboard downloads work.
  - `OPEN_FOLDER_BRIDGE=/home/isaac/Vídeos/.open-folder-request`
  - Host folders are bind-mounted into backend:
    `/home/isaac/Vídeos:/home/isaac/Vídeos`.
- Downloader uses best available quality (no 1080p cap),
  `concurrent_fragment_downloads=8`, cuts with
  `ffmpeg -c:v libx264 -preset fast -crf 17 -c:a aac 128k`.
- **Network quirk / Tailscale exit node**:
  - Host uses Tailscale exit node (`exit-scl`); YouTube downloads get 403 or
    hang if routed through it, and the physical interface/IP changes over time
    (currently wlo1 `192.168.1.85`; old `YTDLP_SOURCE_ADDRESS=192.168.157.36`
    is stale).
  - `ytdlp_net.py`:
    - `source_address()` picks first bindable non-loopback/Tailscale/docker IP.
    - `local_proxy_url()` starts a daemon local HTTP CONNECT proxy that binds
      outbound sockets to the physical interface via `SO_BINDTODEVICE`; used by
      `manual_clips_jobs.py` so downloads bypass the exit node.
  - Known gap: `main.py` uses `ytdlp_net.source_address()` but not the local
    proxy yet. If AI clip ingestion fails/hangs while the exit node is active,
    wire `ytdlp_net.local_proxy_url()` into `main._base_opts` /
    `fetch_light_windows` options (and skip `source_address` when proxy set).

### 7. Host folder-opener bridge (this PC only; not in repo)
- `~/.local/bin/openshorts-folder-watcher.sh` polls
  `/home/isaac/Vídeos/.open-folder-request`, touches
  `.open-folder-watcher.beat`, and runs `xdg-open` on the requested folder.
- systemd user unit:
  `~/.config/systemd/user/openshorts-folder-watcher.service` (enabled/active).
- Backend checks the heartbeat (<5s) before writing the request; if watcher is
  not alive it returns `mode: "browser"` and the UI opens the web folder
  listing fallback. If the user moves this fork to another machine, recreate
  the folders/service and adjust compose env/volumes; otherwise folder buttons
  fall back to the browser listing.

## Key files changed/added relative to upstream

Added:
- `docker-compose.host.yml`
- `gemini_throttle.py`
- `clip_timestamps.py`
- `ytdlp_net.py`
- `manual_clips_jobs.py`
- `dashboard/src/components/AttemptsTab.jsx`
- `dashboard/src/components/ManualClipsTab.jsx`
- `AGENTS.md` (this file)
- `transcripts/` (saved SRT/TXT from earlier job — may be excluded/untracked)

Modified:
- `app.py` (attempt metadata/endpoints, retry, delete/reviewed, manual endpoints,
  captions/auto-hook override, config field)
- `main.py` (checkpoints, prompt instructions, timestamps, Gemini throttle,
  source address via `ytdlp_net`)
- `clip_selection.py` (timestamped window text)
- `gemini_worker.py` (custom instruction block, timestamp grounding prompt)
- `layout_picker.py`, `burned_subtitles.py`, `hook_grounding.py` (throttle)
- `dashboard/src/App.jsx` (router/views, grouping tabs, detail overlay, delete/review, no Live Analysis)
- `dashboard/src/main.jsx` (new app hash routes)
- `dashboard/src/components/ResultCard.jsx` (action bar, detail modal trigger, delete/review, video error fallback, pause cleanup)
- `dashboard/src/components/MediaInput.jsx` (clip focus textarea default from API, captions checkbox, auto-hook default off)
- `dashboard/src/components/HistoryTab.jsx` — unchanged upstream; upstream History remains cloud-only
- `dashboard/src/components/ResultCard.jsx` note: old other actions (post/subtitles/hook/dub/reframe/pro) are still in code/modals but removed from the visible footer.
