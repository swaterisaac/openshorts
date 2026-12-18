import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Clock, Download, Film, FolderOpen, HardDrive, Link2,
  Loader2, Plus, RefreshCw, Scissors, Trash2, Upload, X, XCircle,
} from 'lucide-react';
import { apiFetch, apiJson } from '../lib/api';
import { getApiUrl } from '../config';

const STATUS_LABEL = {
  queued: 'Queued',
  downloading: 'Downloading',
  cutting: 'Cutting',
  completed: 'Completed',
  failed: 'Failed',
};

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

function statusBadge(status) {
  if (status === 'completed') {
    return <span className="badge-ok inline-flex items-center gap-1"><CheckCircle2 size={12} /> Completed</span>;
  }
  if (status === 'failed') {
    return <span className="badge-danger inline-flex items-center gap-1"><XCircle size={12} /> Failed</span>;
  }
  if (status === 'downloading' || status === 'cutting') {
    return <span className="badge-brass inline-flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> {STATUS_LABEL[status]}</span>;
  }
  return <span className="badge-warn inline-flex items-center gap-1"><Clock size={12} /> {STATUS_LABEL[status] || status}</span>;
}

function fmtClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function ClipDownloads({ job }) {
  if (!job) return null;
  const clips = job.clips || [];
  return (
    <div className="space-y-1.5 mt-3">
      {clips.map((clip) => (
        <div key={clip.index} className="flex flex-wrap items-center justify-between gap-2 rounded-input border border-rule px-3 py-2 text-xs">
          <div className="min-w-0 flex-1">
            <p className="text-ink2 truncate" title={clip.filename}>{clip.filename || clip.name}</p>
            <p className="readout text-muted mt-0.5">
              {fmtClock(clip.start)} → {fmtClock(clip.end)}
              {clip.error ? ` · ${clip.error}` : ''}
            </p>
          </div>
          {clip.status === 'done' && clip.video_url ? (
            <a
              href={getApiUrl(clip.video_url)}
              download={clip.filename}
              className="btn-ghost px-3 py-1.5 text-xs shrink-0"
            >
              <Download size={13} /> download
            </a>
          ) : clip.status === 'failed' ? (
            <span className="text-danger shrink-0">failed</span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-muted shrink-0">
              <Loader2 size={12} className="animate-spin" /> waiting
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function JobCard({ job }) {
  const [showLogs, setShowLogs] = useState(false);
  const logs = job.logs || [];
  const localSource = job.source_kind === 'upload'
    ? `Uploaded file · ${job.source_name || 'video'}`
    : job.source_kind === 'vod'
      ? `VODs folder · ${job.source_name || 'VOD'}`
      : null;
  return (
    <div className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-ink truncate" title={job.title || job.source_name || job.url}>
            {job.title || job.source_name || job.url || 'Manual clip job'}
          </p>
          {localSource ? (
            <p className="block text-xs text-muted truncate mt-0.5" title={job.source_name || ''}>
              {localSource}
            </p>
          ) : job.url ? (
            <a
              href={job.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block text-xs text-muted hover:text-brass truncate mt-0.5"
            >
              {job.url}
            </a>
          ) : null}
          <p className="readout mt-1">
            {job.job_id ? job.job_id.slice(0, 8) : ''}
            {job.prefix ? ` · prefix: ${job.prefix}` : ''}
            {job.clean_audio ? ' · clean audio' : ''}
            {` · ${(job.clips || []).length} clip${(job.clips || []).length === 1 ? '' : 's'}`}
          </p>
        </div>
        {statusBadge(job.status)}
      </div>
      {job.error && job.status === 'failed' && (
        <p className="mt-3 text-xs text-danger flex items-start gap-1.5">
          <AlertTriangle size={13} className="shrink-0 mt-0.5" /> {job.error}
        </p>
      )}
      <ClipDownloads job={job} />
      {logs.length > 0 && (
        <details className="mt-3" open={showLogs} onToggle={(e) => setShowLogs(e.currentTarget.open)}>
          <summary className="cursor-pointer text-xs text-muted hover:text-ink select-none">Logs</summary>
          <pre className="mt-2 max-h-48 overflow-y-auto custom-scrollbar rounded-input bg-paper3/60 border border-rule p-2.5 text-[11px] leading-relaxed text-muted whitespace-pre-wrap break-words">
            {logs.join('\n')}
          </pre>
        </details>
      )}
    </div>
  );
}

export default function ManualClipsTab() {
  const nextId = useRef(2);
  const fileInputRef = useRef(null);
  const [sourceMode, setSourceMode] = useState('local'); // local | vods | url
  const [url, setUrl] = useState('');
  const [file, setFile] = useState(null);
  const [vods, setVods] = useState([]);
  const [vodsConfigured, setVodsConfigured] = useState(true);
  const [vodsLoading, setVodsLoading] = useState(false);
  const [vodsError, setVodsError] = useState('');
  const [vodFile, setVodFile] = useState('');
  const [prefix, setPrefix] = useState('');
  const [cleanAudio, setCleanAudio] = useState(() => {
    try { return localStorage.getItem('os_manual_clean_audio') === '1'; } catch { return false; }
  });
  const [rows, setRows] = useState([{ id: 1, start: '', end: '', name: '' }]);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [currentJob, setCurrentJob] = useState(null);
  const [history, setHistory] = useState([]);
  const [refreshing, setRefreshing] = useState(false);

  const loadHistory = useCallback(async () => {
    try {
      const data = await apiJson('/api/manual/jobs');
      setHistory(data.jobs || []);
      return data.jobs || [];
    } catch (_) {
      return [];
    }
  }, []);

  const loadVods = useCallback(async () => {
    setVodsLoading(true);
    setVodsError('');
    try {
      const data = await apiJson('/api/manual/vods');
      const list = Array.isArray(data.files) ? data.files : [];
      setVodsConfigured(data.configured !== false);
      setVods(list);
      setVodFile((prev) => (
        prev && list.some((f) => f.name === prev) ? prev : (list[0]?.name || '')
      ));
    } catch (err) {
      setVods([]);
      setVodsError(err?.message || 'Could not load the VODs folder.');
    } finally {
      setVodsLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadHistory().then((jobs) => {
      if (!cancelled && jobs.length > 0) setCurrentJob((prev) => prev || jobs[0]);
    });
    loadVods();
    return () => { cancelled = true; };
  }, [loadHistory, loadVods]);

  // Re-list the VODs folder whenever the user opens that source tab, so a
  // request that failed while the backend was restarting recovers on its own.
  useEffect(() => {
    if (sourceMode === 'vods') loadVods();
  }, [sourceMode, loadVods]);

  const active = currentJob && ['queued', 'downloading', 'cutting'].includes(currentJob.status);
  useEffect(() => {
    if (!currentJob?.job_id || !active) return undefined;
    let cancelled = false;
    const t = setInterval(async () => {
      try {
        const data = await apiJson(`/api/manual/status/${currentJob.job_id}`);
        if (cancelled) return;
        setCurrentJob(data);
        if (!['queued', 'downloading', 'cutting'].includes(data.status)) {
          loadHistory();
        }
      } catch (_) { /* keep polling */ }
    }, 1500);
    return () => { cancelled = true; clearInterval(t); };
  }, [active, currentJob?.job_id, loadHistory]);

  const updateRow = (id, field, value) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, [field]: value } : r)));
  };
  const addRow = () => {
    const id = nextId.current++;
    setRows((prev) => [...prev, { id, start: '', end: '', name: '' }]);
  };
  const removeRow = (id) => {
    setRows((prev) => (prev.length <= 1 ? prev : prev.filter((r) => r.id !== id)));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (sourceMode === 'url' && !url.trim()) {
      setError('Paste a YouTube URL.');
      return;
    }
    if (sourceMode === 'vods' && !vodFile) {
      setError('Choose a video from the VODs folder.');
      return;
    }
    if (sourceMode === 'local' && !file) {
      setError('Choose a local video file.');
      return;
    }
    const clips = rows.map((r) => ({
      start: r.start.trim(), end: r.end.trim(), name: r.name.trim(),
    }));
    if (clips.some((c) => !c.start || !c.end || !c.name)) {
      setError('Every clip row needs start, end and name.');
      return;
    }
    setSubmitting(true);
    try {
      let res;
      if (sourceMode === 'local') {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('prefix', prefix.trim());
        formData.append('clips', JSON.stringify(clips));
        formData.append('clean_audio', cleanAudio ? '1' : '0');
        res = await apiFetch('/api/manual/clips', {
          method: 'POST',
          body: formData,
        });
      } else {
        const payload = sourceMode === 'vods'
          ? { source_kind: 'vod', vod_filename: vodFile, prefix: prefix.trim(), clips, clean_audio: cleanAudio }
          : { source_kind: 'url', url: url.trim(), prefix: prefix.trim(), clips, clean_audio: cleanAudio };
        res = await apiFetch('/api/manual/clips', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      }
      let data = {};
      try { data = await res.json(); } catch (_) { /* ignore */ }
      if (!res.ok) {
        throw new Error(data?.detail || data?.error || 'Could not start the manual clips job.');
      }
      setCurrentJob(data.state || null);
      await loadHistory();
    } catch (err) {
      setError(err?.message || 'Could not start the manual clips job.');
    } finally {
      setSubmitting(false);
    }
  };

  const previousJobs = history.filter((j) => j.job_id !== currentJob?.job_id);

  const openFolder = async (kind) => {
    setError('');
    try {
      const res = await apiFetch('/api/manual/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      let data = {};
      try { data = await res.json(); } catch (_) { /* ignore */ }
      if (!res.ok) throw new Error(data?.detail || 'Could not open the folder.');
      if (!data?.ok) {
        window.open(getApiUrl(`/api/manual/folder/${kind}`), '_blank', 'noopener');
      }
    } catch (err) {
      setError(err?.message || 'Could not open the folder.');
    }
  };

  return (
    <div className="h-full overflow-y-auto custom-scrollbar p-4 sm:p-6 md:p-8 max-w-5xl mx-auto animate-fade">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <p className="eyebrow mb-1.5">MANUAL CLIPS</p>
          <h1 className="font-display lowercase text-2xl text-ink">Manual clips</h1>
          <p className="text-muted text-sm mt-2 max-w-2xl">
            Pick a local file, choose a video from the VODs folder, or paste a YouTube link, then list start/end timestamps with names. Each cut is exported as raw MP4 (no subtitles, hooks or watermark).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => openFolder('clips')}
            className="btn-ghost px-3 py-2 text-xs"
            title="Open the local clips folder"
          >
            <FolderOpen size={14} /> Clips folder
          </button>
          <button
            type="button"
            onClick={() => openFolder('vods')}
            className="btn-ghost px-3 py-2 text-xs"
            title="Open the local VODs folder"
          >
            <FolderOpen size={14} /> VODs folder
          </button>
          <button
            type="button"
            onClick={() => {
              setRefreshing(true);
              Promise.all([loadHistory(), loadVods()]).finally(() => setRefreshing(false));
            }}
            disabled={refreshing}
            className="btn-ghost px-3 py-2 text-xs"
            title="Refresh"
          >
            {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="card p-4 sm:p-6 mb-6 space-y-4">
        <div className="space-y-2">
          <p className="eyebrow">Source video</p>
          <div className="flex gap-4 sm:gap-6 border-b border-rule">
            {[
              { id: 'local', label: 'Upload file', Icon: Upload },
              { id: 'vods', label: 'VODs folder', Icon: HardDrive },
              { id: 'url', label: 'YouTube URL', Icon: Link2 },
            ].map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setSourceMode(id)}
                className={`flex items-center gap-2 pb-3 px-1 -mb-px border-b-2 text-sm lowercase whitespace-nowrap transition-colors ${sourceMode === id
                  ? 'text-ink border-brass'
                  : 'text-muted border-transparent hover:text-ink2'}`}
              >
                <Icon size={16} className={`hidden sm:block ${sourceMode === id ? 'text-brass' : ''}`} />
                {label}
              </button>
            ))}
          </div>

          {sourceMode === 'local' && (
            <div
              className={`border-2 border-dashed rounded-card p-4 sm:p-5 text-center transition-colors ${file ? 'border-brass' : 'border-rule2 hover:border-brass'}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = e.dataTransfer?.files?.[0];
                if (dropped) setFile(dropped);
              }}
            >
              <input
                ref={fileInputRef}
                id="manual-file"
                type="file"
                accept="video/*,.mp4,.mov,.mkv,.webm,.m4v"
                className="hidden"
                onChange={(e) => setFile(e.target.files?.[0] || null)}
              />
              {file ? (
                <div className="flex items-center justify-center gap-3 text-ok min-w-0">
                  <Upload size={18} className="shrink-0" />
                  <span className="font-medium text-ink truncate" title={file.name}>{file.name}</span>
                  <span className="text-xs text-muted shrink-0">{fmtBytes(file.size)}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setFile(null);
                      if (fileInputRef.current) fileInputRef.current.value = '';
                    }}
                    className="p-1 text-muted hover:text-ink hover:bg-paper3 rounded-full transition-colors"
                    aria-label="Remove file"
                  >
                    <X size={16} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-2 text-sm text-ink2 hover:text-brass transition-colors"
                >
                  <Upload size={16} /> Choose a local video file
                  <span className="text-xs text-muted">(or drop it here)</span>
                </button>
              )}
            </div>
          )}

          {sourceMode === 'vods' && (
            <div>
              {vodsLoading && vods.length === 0 ? (
                <p className="text-xs text-muted flex items-center gap-1.5 py-2">
                  <Loader2 size={14} className="animate-spin" /> Loading VODs…
                </p>
              ) : vodsError ? (
                <div className="flex flex-wrap items-center gap-3 text-xs text-danger py-2">
                  <span>Could not load the VODs folder: {vodsError}</span>
                  <button type="button" onClick={loadVods} className="btn-ghost px-3 py-1.5 text-xs">
                    <RefreshCw size={13} /> Retry
                  </button>
                </div>
              ) : !vodsConfigured ? (
                <p className="text-xs text-muted py-2">VODS_DIR is not configured on the server.</p>
              ) : vods.length === 0 ? (
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted py-2">
                  <span>No MP4 files in the VODs folder yet.</span>
                  <button type="button" onClick={() => openFolder('vods')} className="btn-ghost px-3 py-1.5 text-xs">
                    <FolderOpen size={13} /> Open VODs folder
                  </button>
                  <button type="button" onClick={loadVods} className="btn-ghost px-3 py-1.5 text-xs">
                    <RefreshCw size={13} /> Refresh
                  </button>
                </div>
              ) : (
                <>
                  <select
                    id="manual-vod"
                    value={vodFile}
                    onChange={(e) => setVodFile(e.target.value)}
                    className="input-field"
                  >
                    {vods.map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.name}{v.duration ? ` — ${fmtClock(v.duration)}` : ''} · {fmtBytes(v.size_bytes)}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-muted mt-1.5">
                    Read directly from the local VODs folder — no upload or download needed.
                  </p>
                </>
              )}
            </div>
          )}

          {sourceMode === 'url' && (
            <div>
              <label className="sr-only" htmlFor="manual-url">YouTube URL</label>
              <input
                id="manual-url"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=..."
                className="input-field"
              />
            </div>
          )}
        </div>

        <div className="max-w-xs">
          <label className="eyebrow block mb-1.5" htmlFor="manual-prefix">Clip prefix (optional)</label>
          <input
            id="manual-prefix"
            type="text"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            placeholder="GTAVI-1_"
            className="input-field"
          />
        </div>

        <label className="flex items-start gap-2.5 cursor-pointer select-none max-w-2xl">
          <input
            type="checkbox"
            checked={cleanAudio}
            onChange={(e) => {
              const next = e.target.checked;
              setCleanAudio(next);
              try { localStorage.setItem('os_manual_clean_audio', next ? '1' : '0'); } catch (_) { /* ignore */ }
            }}
            className="mt-0.5 accent-brass"
          />
          <span className="text-xs leading-relaxed">
            <span className="text-ink2 font-medium">Clean audio</span>
            <span className="text-muted"> — reduce white noise with a high-pass filter at 80 Hz and spectral denoise (afftdn). Output audio is 192 kbps AAC instead of 128 kbps.</span>
          </span>
        </label>

        <div>
          <div className="flex items-center justify-between gap-2 mb-2">
            <p className="eyebrow">Clips (start / end / name)</p>
            <button type="button" onClick={addRow} className="btn-quiet px-3 py-1.5 text-xs">
              <Plus size={14} /> add clip
            </button>
          </div>
          <div className="space-y-2">
            {rows.map((row, idx) => (
              <div key={row.id} className="grid grid-cols-[1fr_1fr_1.5fr_auto] gap-2 items-center">
                <input
                  type="text"
                  value={row.start}
                  onChange={(e) => updateRow(row.id, 'start', e.target.value)}
                  placeholder="Start (0:10)"
                  className="input-field text-xs"
                  aria-label={`Clip ${idx + 1} start`}
                />
                <input
                  type="text"
                  value={row.end}
                  onChange={(e) => updateRow(row.id, 'end', e.target.value)}
                  placeholder="End (0:35)"
                  className="input-field text-xs"
                  aria-label={`Clip ${idx + 1} end`}
                />
                <input
                  type="text"
                  value={row.name}
                  onChange={(e) => updateRow(row.id, 'name', e.target.value)}
                  placeholder="Clip name (hola)"
                  className="input-field text-xs"
                  aria-label={`Clip ${idx + 1} name`}
                />
                <button
                  type="button"
                  onClick={() => removeRow(row.id)}
                  disabled={rows.length <= 1}
                  className="p-2 rounded-input border border-rule text-muted hover:text-danger disabled:opacity-40"
                  title="Remove clip"
                  aria-label={`Remove clip ${idx + 1}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-muted leading-relaxed">
            Times accept seconds, MM:SS or HH:MM:SS. Output filename is <span className="text-ink2">prefix + name + .mp4</span> (example: prefix <span className="text-ink2">GTAVI-1_</span> and name <span className="text-ink2">hola</span> → <span className="text-ink2">GTAVI-1_hola.mp4</span>).
          </p>
        </div>

        {error && (
          <p className="text-sm text-danger flex items-center gap-1.5">
            <AlertTriangle size={14} /> {error}
          </p>
        )}

        <div className="flex justify-end">
          <button type="submit" disabled={submitting} className="btn-primary px-5 py-2.5 text-sm">
            {submitting
              ? <><Loader2 size={15} className="animate-spin" /> Starting…</>
              : <><Scissors size={15} /> Generate clips</>}
          </button>
        </div>
      </form>

      {currentJob && (
        <div className="mb-8">
          <div className="flex items-center gap-2 mb-3">
            <h2 className="text-sm font-medium text-ink lowercase">Current job</h2>
          </div>
          <JobCard job={currentJob} />
        </div>
      )}

      {previousJobs.length > 0 && (
        <div>
          <div className="flex items-center gap-2 mb-3">
            <Film size={15} className="text-muted" />
            <h2 className="text-sm font-medium text-ink lowercase">Recent manual jobs</h2>
          </div>
          <div className="space-y-3">
            {previousJobs.map((job) => <JobCard key={job.job_id} job={job} />)}
          </div>
        </div>
      )}
    </div>
  );
}
