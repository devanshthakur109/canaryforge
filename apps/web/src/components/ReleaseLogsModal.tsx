import type { BuildLogEvent, Release } from '@canaryforge/shared';
import { RefreshCw, Terminal, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { ApiClientError } from '../lib/api-client.js';

export interface ReleaseLogsModalProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly release: Release | null;
  readonly initialTab: 'build' | 'container';
  readonly onClose: () => void;
}

type BuildStreamStatus = 'idle' | 'connecting' | 'streaming' | 'succeeded' | 'failed' | 'error';

interface ContainerLogLine {
  readonly stream: 'stdout' | 'stderr';
  readonly message: string;
}

function logLevelClass(level: BuildLogEvent['level']): string {
  switch (level) {
    case 'error':
    case 'stderr':
      return 'text-rose-300';
    case 'warn':
      return 'text-amber-300';
    case 'system':
    case 'info':
      return 'text-cyan-300';
    default:
      return 'text-slate-200';
  }
}

export function ReleaseLogsModal({
  open,
  projectId,
  release,
  initialTab,
  onClose,
}: ReleaseLogsModalProps) {
  const { api } = useAuth();
  const [activeTab, setActiveTab] = useState<'build' | 'container'>(initialTab);
  const [autoScroll, setAutoScroll] = useState(true);
  const [buildLines, setBuildLines] = useState<readonly BuildLogEvent[]>([]);
  const [buildStatus, setBuildStatus] = useState<BuildStreamStatus>('idle');
  const [buildError, setBuildError] = useState<string | null>(null);
  const [containerLines, setContainerLines] = useState<readonly ContainerLogLine[]>([]);
  const [containerLoading, setContainerLoading] = useState(false);
  const [containerError, setContainerError] = useState<string | null>(null);

  const terminalEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, release?.id, open]);

  useEffect(() => {
    if (autoScroll && terminalEndRef.current !== null) {
      terminalEndRef.current.scrollIntoView({ behavior: 'auto' });
    }
  }, [buildLines, containerLines, autoScroll, activeTab]);

  // Live SSE build logs with clean AbortController teardown
  useEffect(() => {
    if (!open || release === null || activeTab !== 'build') {
      return;
    }

    const controller = new AbortController();
    setBuildLines([]);
    setBuildError(null);
    setBuildStatus('connecting');

    void api
      .streamReleaseBuildLogs(
        projectId,
        release.id,
        (event) => {
          if (event.event === 'log' && event.log !== undefined) {
            const logItem = event.log;
            setBuildStatus('streaming');
            setBuildLines((prev) => [...prev.slice(-999), logItem]);
          } else if (event.event === 'complete') {
            setBuildStatus(event.status === 'FAILED' ? 'failed' : 'succeeded');
          }
        },
        controller.signal,
      )
      .then(() => {
        if (!controller.signal.aborted) {
          setBuildStatus((prev) =>
            prev === 'connecting' || prev === 'streaming' ? 'succeeded' : prev,
          );
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setBuildStatus('error');
        setBuildError(
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Build log stream disconnected',
        );
      });

    return () => {
      controller.abort();
    };
  }, [api, open, projectId, release, activeTab]);

  const fetchContainerLogs = useCallback(async (): Promise<void> => {
    if (release === null) {
      return;
    }
    setContainerLoading(true);
    setContainerError(null);
    try {
      const result = await api.getContainerLogs(projectId, release.id, 200);
      setContainerLines(result.entries);
    } catch (err: unknown) {
      setContainerError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Unable to fetch container logs',
      );
      setContainerLines([]);
    } finally {
      setContainerLoading(false);
    }
  }, [api, projectId, release]);

  useEffect(() => {
    if (!open || release === null || activeTab !== 'container') {
      return;
    }
    void fetchContainerLogs();
  }, [open, release, activeTab, fetchContainerLogs]);

  if (!open || release === null) {
    return null;
  }

  const statusPillClass =
    buildStatus === 'succeeded'
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
      : buildStatus === 'failed' || buildStatus === 'error'
        ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
        : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end bg-slate-950/75 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Logs for release ${release.version}`}
        className="flex h-full w-full max-w-3xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <Terminal className="h-4 w-4 text-cyan-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Release Logs —{' '}
                <span className="telemetry-badge text-cyan-300">{release.version}</span>
              </h2>
              <p className="telemetry-badge text-[11px] text-slate-400">
                track: {release.track} · status: {release.status}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close logs viewer"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/60 px-5 py-2">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab('build');
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'build'
                  ? 'border border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                  : 'border border-transparent text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              Build Logs (SSE)
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('container');
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'container'
                  ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border border-transparent text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              Container Logs
            </button>
          </div>

          <div className="flex items-center gap-3">
            {activeTab === 'build' ? (
              <span
                className={`telemetry-badge rounded border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusPillClass}`}
              >
                {buildStatus}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void fetchContainerLogs()}
                disabled={containerLoading}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-60"
              >
                <RefreshCw className={`h-3 w-3 ${containerLoading ? 'animate-spin' : ''}`} />
                Refresh Logs
              </button>
            )}
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => {
                  setAutoScroll(e.target.checked);
                }}
                className="accent-cyan-500"
              />
              Auto-scroll
            </label>
          </div>
        </div>

        <div className="telemetry-badge flex-1 overflow-y-auto bg-[#05080f] p-4 text-xs leading-relaxed">
          {activeTab === 'build' ? (
            <>
              {buildError !== null && (
                <div className="mb-3 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
                  {buildError}
                </div>
              )}
              {buildLines.length === 0 && buildError === null ? (
                <p className="text-slate-500">Waiting for Docker build log events...</p>
              ) : (
                buildLines.map((item, idx) => (
                  <div
                    key={`${item.streamId}-${String(item.sequence)}-${String(idx)}`}
                    className={logLevelClass(item.level)}
                  >
                    <span className="mr-2 text-slate-600">
                      {String(item.sequence).padStart(3, '0')}
                    </span>
                    <span className="whitespace-pre-wrap break-all">{item.line}</span>
                  </div>
                ))
              )}
            </>
          ) : (
            <>
              {containerError !== null && (
                <div className="mb-3 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-300">
                  {containerError}
                </div>
              )}
              {containerLines.length === 0 && containerError === null && !containerLoading ? (
                <p className="text-slate-500">No container logs available yet.</p>
              ) : (
                containerLines.map((entry, idx) => (
                  <div
                    key={String(idx)}
                    className={entry.stream === 'stderr' ? 'text-rose-300' : 'text-slate-200'}
                  >
                    <span className="mr-2 uppercase text-slate-600">[{entry.stream}]</span>
                    <span className="whitespace-pre-wrap break-all">{entry.message}</span>
                  </div>
                ))
              )}
            </>
          )}
          <div ref={terminalEndRef} />
        </div>
      </div>
    </div>
  );
}
