import { Activity, RefreshCw, ShieldCheck, Rocket } from 'lucide-react';
import { useAuth } from '../auth/AuthContext.js';
import { useProjectWorkspace } from '../components/AppShell.js';
import { MetricChart } from '../components/MetricChart.js';
import { useTelemetryStream } from '../hooks/useTelemetryStream.js';

export function TelemetryPage() {
  const { api } = useAuth();
  const { activeProject } = useProjectWorkspace();
  const stream = useTelemetryStream(api, activeProject?.slug);

  if (activeProject === null) {
    return (
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-10 text-center">
        <p className="text-sm font-medium text-slate-200">No project selected</p>
        <p className="mt-1 text-xs text-slate-400">
          Select or create a project to stream live WebSocket telemetry charts.
        </p>
      </div>
    );
  }

  const statusMeta =
    stream.status === 'connected'
      ? {
          label: 'LIVE',
          cls: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
          dot: 'bg-emerald-400',
        }
      : stream.status === 'connecting' || stream.status === 'reconnecting'
        ? {
            label: 'RECONNECTING',
            cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
            dot: 'bg-amber-400',
          }
        : {
            label: 'OFFLINE',
            cls: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
            dot: 'bg-rose-400',
          };

  const v1 = stream.latest?.v1 ?? null;
  const v2 = stream.latest?.v2 ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <Activity className="h-5 w-5 text-emerald-400" />
            <h1 className="text-xl font-semibold text-slate-100">
              Live Telemetry — {activeProject.slug}
            </h1>
            <span
              className={`telemetry-badge inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-semibold ${statusMeta.cls}`}
            >
              <span className={`h-2 w-2 rounded-full ${statusMeta.dot}`} />
              {statusMeta.label}
            </span>
          </div>
          <p className="telemetry-badge mt-1 text-xs text-slate-400">
            last updated:{' '}
            {stream.lastUpdatedAt !== null
              ? stream.lastUpdatedAt.slice(11, 19)
              : 'awaiting snapshot'}{' '}
            · window: {String(stream.latest?.windowSeconds ?? 60)}s · points:{' '}
            {String(stream.history.length)}/60
          </p>
        </div>

        <button
          type="button"
          onClick={stream.reconnectNow}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Reconnect
        </button>
      </div>

      {/* Side-by-side KPI summary cards */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-emerald-500/30 bg-slate-900/80 p-5">
          <div className="flex items-center gap-2 text-emerald-300">
            <ShieldCheck className="h-4 w-4" />
            <h2 className="text-xs font-semibold uppercase tracking-wider">v1 Stable KPIs</h2>
          </div>
          <div className="telemetry-badge mt-4 grid grid-cols-3 gap-3 text-xs">
            <div>
              <p className="text-slate-500">Requests</p>
              <p className="text-base font-semibold text-slate-100">
                {String(v1?.totalRequests ?? 0)}
              </p>
            </div>
            <div>
              <p className="text-slate-500">4xx / 5xx</p>
              <p className="text-base font-semibold text-emerald-300">
                {String(v1?.error4xxRatePct ?? 0)}% / {String(v1?.error5xxRatePct ?? 0)}%
              </p>
            </div>
            <div>
              <p className="text-slate-500">p50 / p95 / p99</p>
              <p className="text-sm font-semibold text-slate-100">
                {String(v1?.p50Ms ?? 0)} / {String(v1?.p95Ms ?? 0)} / {String(v1?.p99Ms ?? 0)}ms
              </p>
            </div>
            <div>
              <p className="text-slate-500">CPU %</p>
              <p className="text-sm font-semibold text-slate-200">{String(v1?.cpuPct ?? 0)}%</p>
            </div>
            <div>
              <p className="text-slate-500">Memory</p>
              <p className="text-sm font-semibold text-slate-200">
                {String(v1?.memoryMb ?? 0)} MB ({String(v1?.memoryPct ?? 0)}%)
              </p>
            </div>
            <div>
              <p className="text-slate-500">RPS</p>
              <p className="text-sm font-semibold text-emerald-300">{String(v1?.rps ?? 0)}</p>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-cyan-500/30 bg-slate-900/80 p-5">
          <div className="flex items-center gap-2 text-cyan-300">
            <Rocket className="h-4 w-4" />
            <h2 className="text-xs font-semibold uppercase tracking-wider">v2 Canary KPIs</h2>
          </div>
          <div className="telemetry-badge mt-4 grid grid-cols-3 gap-3 text-xs">
            <div>
              <p className="text-slate-500">Requests</p>
              <p className="text-base font-semibold text-slate-100">
                {String(v2?.totalRequests ?? 0)}
              </p>
            </div>
            <div>
              <p className="text-slate-500">4xx / 5xx</p>
              <p
                className={`text-base font-semibold ${(v2?.error5xxRatePct ?? 0) > 5 ? 'text-rose-300' : 'text-cyan-300'}`}
              >
                {String(v2?.error4xxRatePct ?? 0)}% / {String(v2?.error5xxRatePct ?? 0)}%
              </p>
            </div>
            <div>
              <p className="text-slate-500">p50 / p95 / p99</p>
              <p className="text-sm font-semibold text-slate-100">
                {String(v2?.p50Ms ?? 0)} / {String(v2?.p95Ms ?? 0)} / {String(v2?.p99Ms ?? 0)}ms
              </p>
            </div>
            <div>
              <p className="text-slate-500">CPU %</p>
              <p className="text-sm font-semibold text-slate-200">{String(v2?.cpuPct ?? 0)}%</p>
            </div>
            <div>
              <p className="text-slate-500">Memory</p>
              <p className="text-sm font-semibold text-slate-200">
                {String(v2?.memoryMb ?? 0)} MB ({String(v2?.memoryPct ?? 0)}%)
              </p>
            </div>
            <div>
              <p className="text-slate-500">RPS</p>
              <p className="text-sm font-semibold text-cyan-300">{String(v2?.rps ?? 0)}</p>
            </div>
          </div>
        </div>
      </div>

      {/* 4 Live Dual-Series SVG Charts */}
      <div className="grid gap-4 lg:grid-cols-2">
        <MetricChart
          title="Throughput (RPS)"
          unit=" rps"
          history={stream.history}
          v1Selector={(p) => p.v1.rps}
          v2Selector={(p) => (p.v2 !== null ? p.v2.rps : null)}
        />

        <MetricChart
          title="5xx Error Rate (%)"
          unit="%"
          history={stream.history}
          v1Selector={(p) => p.v1.error5xxRatePct}
          v2Selector={(p) => (p.v2 !== null ? p.v2.error5xxRatePct : null)}
          v2Color="#f59e0b"
          thresholdValue={5}
          thresholdLabel="SLO max 5%"
        />

        <MetricChart
          title="Latency p95 & p99 (ms)"
          unit="ms"
          history={stream.history}
          v1Selector={(p) => p.v1.p95Ms}
          v2Selector={(p) => (p.v2 !== null ? p.v2.p95Ms : null)}
          v2SecondarySelector={(p) => (p.v2 !== null ? p.v2.p99Ms : null)}
          v2SecondaryLabel="v2 p99"
          thresholdValue={500}
          thresholdLabel="SLO max 500ms"
        />

        <MetricChart
          title="Container CPU (%) & Memory (MB)"
          unit=""
          history={stream.history}
          v1Selector={(p) => p.v1.cpuPct}
          v2Selector={(p) => (p.v2 !== null ? p.v2.cpuPct : null)}
          v2SecondarySelector={(p) => (p.v2 !== null ? p.v2.memoryMb : null)}
          v1Label="v1 CPU%"
          v2Label="v2 CPU%"
          v2SecondaryLabel="v2 RAM MB"
        />
      </div>
    </div>
  );
}
