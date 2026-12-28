import { Flame, Play, RotateCcw, Sliders, Square, Zap } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { useProjectWorkspace } from '../components/AppShell.js';
import { useTelemetryStream } from '../hooks/useTelemetryStream.js';
import { ApiClientError, type LoadSessionStatus } from '../lib/api-client.js';

const RBAC_TOOLTIP = 'Requires DEVELOPER or ADMIN role';
const WEIGHT_PRESETS: readonly (readonly [number, number])[] = [
  [100, 0],
  [90, 10],
  [75, 25],
  [50, 50],
  [0, 100],
];

export function TrafficChaosPage() {
  const { api, hasRole } = useAuth();
  const { activeProject } = useProjectWorkspace();
  const canOperate = hasRole('DEVELOPER');
  const stream = useTelemetryStream(api, activeProject?.slug);

  const [v2Weight, setV2Weight] = useState(0);
  const [loadRps, setLoadRps] = useState(30);
  const [loadDuration, setLoadDuration] = useState(15);
  const [loadConcurrency, setLoadConcurrency] = useState(5);
  const [loadPath, setLoadPath] = useState('/api/work');
  const [forceVersion, setForceVersion] = useState<'auto' | 'v1' | 'v2'>('auto');
  const [loadStatus, setLoadStatus] = useState<LoadSessionStatus | null>(null);

  const [chaosVersion, setChaosVersion] = useState<'v1' | 'v2'>('v2');
  const [errorRatePct, setErrorRatePct] = useState(0);
  const [latencyMs, setLatencyMs] = useState(0);
  const [memoryMb, setMemoryMb] = useState(0);
  const [failHealth, setFailHealth] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{
    readonly kind: 'ok' | 'err';
    readonly text: string;
  } | null>(null);

  const refreshControls = useCallback(async (): Promise<void> => {
    if (activeProject === null) {
      return;
    }
    const [canaryRes, loadRes] = await Promise.allSettled([
      api.getCanaryStatus(activeProject.id),
      api.getLoadStatus(activeProject.id),
    ]);
    if (canaryRes.status === 'fulfilled') {
      setV2Weight(canaryRes.value.canaryWeight);
    }
    if (loadRes.status === 'fulfilled') {
      setLoadStatus(loadRes.value);
    }
  }, [api, activeProject]);

  useEffect(() => {
    void refreshControls();
  }, [refreshControls]);

  useEffect(() => {
    if (activeProject === null || loadStatus?.running !== true) {
      return;
    }
    const timer = setInterval(() => {
      void api
        .getLoadStatus(activeProject.id)
        .then((next) => {
          setLoadStatus(next);
        })
        .catch(() => undefined);
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [api, activeProject, loadStatus?.running]);

  const runAction = async (key: string, fn: () => Promise<string>): Promise<void> => {
    setBusy(key);
    setBanner(null);
    try {
      const msg = await fn();
      setBanner({ kind: 'ok', text: msg });
    } catch (err: unknown) {
      setBanner({
        kind: 'err',
        text:
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Operation failed',
      });
    } finally {
      setBusy(null);
    }
  };

  if (activeProject === null) {
    return (
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-10 text-center">
        <p className="text-sm font-medium text-slate-200">No project selected</p>
        <p className="mt-1 text-xs text-slate-400">
          Select or create a project to manage traffic splits, load bursts, and chaos injection.
        </p>
      </div>
    );
  }

  const v1Weight = 100 - v2Weight;

  return (
    <div className="space-y-6">
      {/* Mini Live Telemetry Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/90 px-5 py-3">
        <div className="flex items-center gap-2.5">
          <Sliders className="h-4 w-4 text-cyan-400" />
          <h1 className="text-sm font-semibold text-slate-100">
            Traffic &amp; Chaos Console — {activeProject.slug}
          </h1>
        </div>
        <div className="telemetry-badge flex flex-wrap items-center gap-4 text-xs">
          <span
            className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${
              stream.status === 'connected'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
            }`}
          >
            WS {stream.status.toUpperCase()}
          </span>
          <span className="text-emerald-300">
            v1: {String(stream.latest?.v1.rps ?? 0)} rps /{' '}
            {String(stream.latest?.v1.error5xxRatePct ?? 0)}% 5xx
          </span>
          <span
            className={
              (stream.latest?.v2?.error5xxRatePct ?? 0) > 5 ? 'text-rose-300' : 'text-cyan-300'
            }
          >
            v2: {String(stream.latest?.v2?.rps ?? 0)} rps /{' '}
            {String(stream.latest?.v2?.error5xxRatePct ?? 0)}% 5xx /{' '}
            {String(stream.latest?.v2?.p95Ms ?? 0)}ms p95
          </span>
        </div>
      </div>

      {banner !== null && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-2.5 text-xs ${
            banner.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Manual Traffic Split */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-100">Manual Traffic Split</h2>
          <div className="telemetry-badge flex items-center gap-3 text-xs">
            <span className="text-emerald-300">v1 Stable: {String(v1Weight)}%</span>
            <span className="text-cyan-300">v2 Canary: {String(v2Weight)}%</span>
          </div>
        </div>

        <div className="mt-4 flex h-3 w-full overflow-hidden rounded-full border border-slate-800 bg-slate-950">
          <div className="h-full bg-emerald-500" style={{ width: `${String(v1Weight)}%` }} />
          <div className="h-full bg-cyan-400" style={{ width: `${String(v2Weight)}%` }} />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-4">
          <input
            aria-label="v2 Canary Traffic Weight"
            type="range"
            min={0}
            max={100}
            step={1}
            value={v2Weight}
            disabled={!canOperate}
            onChange={(e) => {
              setV2Weight(Number.parseInt(e.target.value, 10));
            }}
            className="min-w-[200px] flex-1 accent-cyan-400 disabled:opacity-50"
          />
          <div className="flex flex-wrap gap-1.5">
            {WEIGHT_PRESETS.map(([pV1, pV2]) => (
              <button
                key={`${String(pV1)}/${String(pV2)}`}
                type="button"
                disabled={!canOperate}
                title={canOperate ? `Set ${String(pV1)}% v1 / ${String(pV2)}% v2` : RBAC_TOOLTIP}
                onClick={() => {
                  setV2Weight(pV2);
                }}
                className={`telemetry-badge rounded border px-2.5 py-1 text-[11px] font-medium transition ${
                  v2Weight === pV2
                    ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                } disabled:cursor-not-allowed disabled:opacity-40`}
              >
                {String(pV1)}/{String(pV2)}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={!canOperate || busy !== null}
            title={canOperate ? 'Apply traffic weights to edge proxy' : RBAC_TOOLTIP}
            onClick={() =>
              void runAction('weights', async () => {
                await api.updateTraffic(activeProject.id, v1Weight, v2Weight);
                return `Applied traffic split: ${String(v1Weight)}% v1 / ${String(v2Weight)}% v2`;
              })
            }
            className="rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Apply Weights
          </button>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Load Generator */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="flex items-center gap-2 text-emerald-400">
            <Zap className="h-4 w-4" />
            <h2 className="text-sm font-semibold text-slate-100">Built-in Load Generator</h2>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400">RPS (1–100)</span>
              <input
                type="number"
                min={1}
                max={100}
                value={loadRps}
                onChange={(e) => {
                  setLoadRps(Number.parseInt(e.target.value, 10) || 1);
                }}
                className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Duration (1–60s)</span>
              <input
                type="number"
                min={1}
                max={60}
                value={loadDuration}
                onChange={(e) => {
                  setLoadDuration(Number.parseInt(e.target.value, 10) || 1);
                }}
                className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Concurrency (1–25)</span>
              <input
                type="number"
                min={1}
                max={25}
                value={loadConcurrency}
                onChange={(e) => {
                  setLoadConcurrency(Number.parseInt(e.target.value, 10) || 1);
                }}
                className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Force Version</span>
              <select
                value={forceVersion}
                onChange={(e) => {
                  const val = e.target.value;
                  setForceVersion(val === 'v1' || val === 'v2' ? val : 'auto');
                }}
                className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="auto">auto (weighted)</option>
                <option value="v1">v1</option>
                <option value="v2">v2</option>
              </select>
            </label>
            <label className="col-span-2 space-y-1">
              <span className="text-slate-400">Target Path</span>
              <input
                value={loadPath}
                onChange={(e) => {
                  setLoadPath(e.target.value);
                }}
                className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>
          </div>

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={!canOperate || busy !== null || loadStatus?.running === true}
              title={canOperate ? 'Start load burst' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('load-start', async () => {
                  const next = await api.startLoad(activeProject.id, {
                    path: loadPath.trim() || '/api/work',
                    durationSeconds: loadDuration,
                    rps: loadRps,
                    concurrency: loadConcurrency,
                    forceVersion,
                  });
                  setLoadStatus(next);
                  return `Started load burst (${String(loadRps)} rps for ${String(loadDuration)}s)`;
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" />
              Start Load Burst
            </button>
            <button
              type="button"
              disabled={!canOperate || busy !== null || loadStatus?.running !== true}
              title={canOperate ? 'Stop load burst' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('load-stop', async () => {
                  const next = await api.stopLoad(activeProject.id);
                  setLoadStatus(next);
                  return 'Stopped active load burst';
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Square className="h-3.5 w-3.5" />
              Stop Burst
            </button>
          </div>

          {loadStatus !== null && (
            <div className="telemetry-badge mt-4 grid grid-cols-4 gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-[11px]">
              <div>
                <span className="text-slate-500">sent</span>
                <p className="font-semibold text-slate-100">{String(loadStatus.sentRequests)}</p>
              </div>
              <div>
                <span className="text-slate-500">completed</span>
                <p className="font-semibold text-slate-100">
                  {String(loadStatus.completedRequests)}
                </p>
              </div>
              <div>
                <span className="text-slate-500">2xx</span>
                <p className="font-semibold text-emerald-300">{String(loadStatus.status2xx)}</p>
              </div>
              <div>
                <span className="text-slate-500">4xx / 5xx</span>
                <p className="font-semibold text-rose-300">
                  {String(loadStatus.status4xx)} / {String(loadStatus.status5xx)}
                </p>
              </div>
              <div>
                <span className="text-slate-500">avgMs</span>
                <p className="font-semibold text-cyan-300">{String(loadStatus.avgLatencyMs)}</p>
              </div>
              <div>
                <span className="text-slate-500">p95Ms</span>
                <p className="font-semibold text-amber-300">{String(loadStatus.p95LatencyMs)}</p>
              </div>
              <div>
                <span className="text-slate-500">netErr</span>
                <p className="font-semibold text-rose-300">{String(loadStatus.networkErrors)}</p>
              </div>
              <div>
                <span className="text-slate-500">state</span>
                <p className="font-semibold text-slate-200">
                  {loadStatus.running ? 'RUNNING' : 'IDLE'}
                </p>
              </div>
            </div>
          )}
        </section>

        {/* Chaos Injection Panel */}
        <section className="rounded-xl border border-rose-500/30 bg-slate-900/80 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-rose-400">
              <Flame className="h-4 w-4" />
              <h2 className="text-sm font-semibold text-slate-100">Chaos Fault Injection</h2>
            </div>
            <select
              aria-label="Chaos Target Version"
              value={chaosVersion}
              onChange={(e) => {
                setChaosVersion(e.target.value === 'v1' ? 'v1' : 'v2');
              }}
              className="telemetry-badge rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100"
            >
              <option value="v2">Target: v2 Canary</option>
              <option value="v1">Target: v1 Stable</option>
            </select>
          </div>

          <button
            type="button"
            disabled={!canOperate || busy !== null}
            title={canOperate ? 'Inject 100% 5xx failures into v2 canary' : RBAC_TOOLTIP}
            onClick={() =>
              void runAction('chaos-bad-v2', async () => {
                setChaosVersion('v2');
                setErrorRatePct(100);
                setLatencyMs(0);
                setMemoryMb(0);
                setFailHealth(false);
                await api.setChaos(activeProject.id, {
                  version: 'v2',
                  errorRate: 1,
                  latencyMs: 0,
                  memoryMb: 0,
                  failHealth: false,
                });
                return 'Injected 100% 5xx chaos into v2 canary';
              })
            }
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg border border-rose-500/60 bg-rose-500/20 px-4 py-2.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Flame className="h-4 w-4" />
            Simulate Bad v2 Deploy (100% 5xx)
          </button>

          <div className="mt-4 space-y-3 text-xs">
            <label className="block space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-400">Error Rate</span>
                <span className="telemetry-badge text-rose-300">{String(errorRatePct)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={errorRatePct}
                onChange={(e) => {
                  setErrorRatePct(Number.parseInt(e.target.value, 10));
                }}
                className="w-full accent-rose-400"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Latency (0–5000ms)</span>
                <input
                  type="number"
                  min={0}
                  max={5000}
                  value={latencyMs}
                  onChange={(e) => {
                    setLatencyMs(Number.parseInt(e.target.value, 10) || 0);
                  }}
                  className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Memory Leak (0–128MB)</span>
                <input
                  type="number"
                  min={0}
                  max={128}
                  value={memoryMb}
                  onChange={(e) => {
                    setMemoryMb(Number.parseInt(e.target.value, 10) || 0);
                  }}
                  className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
                />
              </label>
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={failHealth}
                onChange={(e) => {
                  setFailHealth(e.target.checked);
                }}
                className="accent-rose-500"
              />
              Fail `/health` probe (HTTP 503)
            </label>
          </div>

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={!canOperate || busy !== null}
              title={canOperate ? 'Apply chaos settings' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('chaos-apply', async () => {
                  await api.setChaos(activeProject.id, {
                    version: chaosVersion,
                    errorRate: errorRatePct / 100,
                    latencyMs,
                    memoryMb,
                    failHealth,
                  });
                  return `Applied chaos settings to ${chaosVersion}`;
                })
              }
              className="rounded-lg bg-rose-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Apply Chaos
            </button>
            <button
              type="button"
              disabled={!canOperate || busy !== null}
              title={canOperate ? 'Reset chaos flags to healthy' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('chaos-reset', async () => {
                  await api.resetChaos(activeProject.id, chaosVersion);
                  setErrorRatePct(0);
                  setLatencyMs(0);
                  setMemoryMb(0);
                  setFailHealth(false);
                  return `Reset chaos flags on ${chaosVersion}`;
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Chaos
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
