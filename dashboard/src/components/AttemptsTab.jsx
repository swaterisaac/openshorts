import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Clock, Film, Loader2, Play,
  RefreshCw, RotateCcw, XCircle,
} from 'lucide-react';
import { apiFetch, apiJson } from '../lib/api';

const STATUS_LABEL = {
  queued: 'Queued',
  processing: 'Processing',
  completed: 'Completed',
  failed: 'Failed',
};

const STAGE_LABEL = {
  queued: 'Queued',
  download: 'Download',
  transcribe: 'Transcription',
  analyze: 'AI analysis',
  render: 'Render',
  done: 'Done',
};

const STEP_ORDER = ['source', 'transcript', 'analysis', 'render'];

function StepChip({ label, done, active }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-input border px-2 py-1 text-[11px] lowercase ${
        done
          ? 'border-ok/40 bg-ok/10 text-ok'
          : active
            ? 'border-brass/50 bg-brass/10 text-brass'
            : 'border-rule text-muted opacity-60'
      }`}
    >
      {done ? <CheckCircle2 size={12} /> : active ? <Loader2 size={12} className="animate-spin" /> : <Clock size={12} />}
      {label}
    </span>
  );
}

function statusBadge(status) {
  if (status === 'completed') {
    return <span className="badge-ok inline-flex items-center gap-1"><CheckCircle2 size={12} /> {STATUS_LABEL[status]}</span>;
  }
  if (status === 'failed') {
    return <span className="badge-danger inline-flex items-center gap-1"><XCircle size={12} /> {STATUS_LABEL[status]}</span>;
  }
  if (status === 'processing') {
    return <span className="badge-brass inline-flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> {STATUS_LABEL[status]}</span>;
  }
  return <span className="badge-warn inline-flex items-center gap-1"><Clock size={12} /> {STATUS_LABEL[status] || status}</span>;
}

export default function AttemptsTab({ geminiApiKey, onOpenAttempt }) {
  const [attempts, setAttempts] = useState(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const fetchAttempts = useCallback(async (silent = false) => {
    try {
      if (!silent) setRefreshing(true);
      const d = await apiJson('/api/attempts');
      setAttempts(d.attempts || []);
      if (!silent) setError('');
    } catch (e) {
      if (!silent) setError(e?.detail || e?.message || 'Could not load attempts.');
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, []);

  useEffect(() => { fetchAttempts(); }, [fetchAttempts]);

  const hasActive = (attempts || []).some((a) => a.status === 'queued' || a.status === 'processing');
  useEffect(() => {
    const t = setInterval(() => fetchAttempts(true), hasActive ? 2500 : 6000);
    return () => clearInterval(t);
  }, [fetchAttempts, hasActive]);

  const handleRetry = async (jobId) => {
    if (busy) return;
    setBusy(jobId);
    setActionError('');
    try {
      const headers = {};
      if (geminiApiKey) headers['X-Gemini-Key'] = geminiApiKey;
      const res = await apiFetch(`/api/attempts/${jobId}/retry`, { method: 'POST', headers });
      let data = {};
      try { data = await res.json(); } catch (_) { /* ignore */ }
      if (!res.ok) {
        throw new Error(data?.detail || data?.error || 'Could not start the retry.');
      }
      await fetchAttempts(true);
    } catch (e) {
      setActionError(e?.message || 'Could not start the retry.');
    } finally {
      setBusy(null);
    }
  };

  const fmtDate = (seconds) => {
    if (!seconds) return '';
    try {
      return new Date(seconds * 1000).toLocaleString(undefined, {
        day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
      });
    } catch (_) { return ''; }
  };

  return (
    <div className="h-full overflow-y-auto custom-scrollbar p-4 sm:p-6 md:p-8 max-w-5xl mx-auto animate-fade">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <p className="eyebrow mb-1.5">ATTEMPTS</p>
          <h1 className="font-display lowercase text-2xl text-ink">Clip attempts</h1>
          <p className="text-muted text-sm mt-2 max-w-2xl">
            Each attempt keeps its video, transcript and selected clips. Retry continues from the last completed stage without pasting the link again.
          </p>
        </div>
        <button
          onClick={() => fetchAttempts()}
          disabled={refreshing}
          className="btn-ghost px-3 py-2 text-xs shrink-0"
          title="Refresh"
        >
          {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {error && <p className="text-danger text-sm mb-4">{error}</p>}
      {actionError && <p className="text-danger text-sm mb-4">{actionError}</p>}

      {attempts === null && !error && (
        <div className="flex justify-center py-20"><Loader2 className="animate-spin text-brass" /></div>
      )}

      {attempts && attempts.length === 0 && (
        <div className="card p-10 text-center text-muted">
          <Film size={38} className="mx-auto mb-4 text-muted" />
          <p className="lowercase">No attempts yet. Generate clips from the Clip Generator and they will show up here.</p>
        </div>
      )}

      <div className="space-y-4">
        {(attempts || []).map((a) => {
          const active = a.status === 'queued' || a.status === 'processing';
          const targetStage = a.stage || 'queued';
          const stageIdx = STEP_ORDER.indexOf(
            targetStage === 'download' ? 'source'
              : targetStage === 'transcribe' ? 'transcript'
                : targetStage === 'analyze' ? 'analysis'
                  : targetStage === 'render' ? 'render' : 'render'
          );
          const steps = [
            { key: 'source', label: 'Download' },
            { key: 'transcript', label: 'Transcription' },
            { key: 'analysis', label: 'AI analysis' },
            { key: 'render', label: 'Render' },
          ];
          const logs = a.logs_tail || [];
          const title = a.title || a.url || 'Video';
          return (
            <div key={a.job_id} className="card p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-ink truncate max-w-full" title={title}>{title}</p>
                    {statusBadge(a.status)}
                  </div>
                  {a.url && (
                    <a
                      href={a.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block text-xs text-muted hover:text-brass truncate mt-1"
                      title={a.url}
                    >
                      {a.url}
                    </a>
                  )}
                  <p className="readout mt-1.5">
                    {fmtDate(a.created_at)}
                    {a.job_id ? ` · ${a.job_id.slice(0, 8)}` : ''}
                    {a.clips_count ? ` · ${a.clips_count} clip${a.clips_count === 1 ? '' : 's'}` : ''}
                    {a.retry_of ? ` · retry of ${String(a.retry_of).slice(0, 8)}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {(a.status === 'completed' || active) && onOpenAttempt && (
                    <button
                      onClick={() => onOpenAttempt(a)}
                      className="btn-ghost px-3 py-2 text-xs"
                      title={active ? 'View live progress' : 'Open clips'}
                    >
                      <Play size={14} /> {active ? 'View progress' : 'View clips'}
                    </button>
                  )}
                  {!active && (
                    <button
                      onClick={() => handleRetry(a.job_id)}
                      disabled={!!busy}
                      className="btn-primary px-3 py-2 text-xs"
                      title="Retry from the last completed stage"
                    >
                      {busy === a.job_id
                        ? <><Loader2 size={14} className="animate-spin" /> Retrying…</>
                        : <><RotateCcw size={14} /> Retry</>}
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 mt-3">
                {steps.map((step, idx) => {
                  const arts = a.artifacts || {};
                  const done = step.key === 'render'
                    ? (a.status === 'completed' || (a.clips_count > 0 && !active))
                    : (step.key === 'source' ? !!arts.source
                      : step.key === 'transcript' ? !!arts.transcript
                        : !!arts.analysis);
                  const isActive = active && idx === stageIdx;
                  return <StepChip key={step.key} label={step.label} done={done} active={isActive} />;
                })}
                {active && (
                  <span className="text-xs text-muted ml-1">
                    {STAGE_LABEL[targetStage] || targetStage}
                  </span>
                )}
              </div>

              {a.error && a.status === 'failed' && (
                <div className="mt-3 rounded-input border border-danger/30 bg-danger/5 p-3 text-xs text-ink2">
                  <p className="flex items-center gap-1.5 text-danger font-medium mb-1">
                    <AlertTriangle size={13} /> Error
                  </p>
                  <p className="break-words whitespace-pre-wrap line-clamp-4" title={a.error}>{a.error}</p>
                </div>
              )}

              {logs.length > 0 && (
                <details className="mt-3 group">
                  <summary className="cursor-pointer text-xs text-muted hover:text-ink select-none">
                    View latest logs
                  </summary>
                  <pre className="mt-2 max-h-40 overflow-y-auto custom-scrollbar rounded-input bg-paper3/60 border border-rule p-2.5 text-[11px] leading-relaxed text-muted whitespace-pre-wrap break-words">
                    {logs.join('\n')}
                  </pre>
                </details>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
