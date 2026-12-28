import type { Incident, IncidentTimelineEvent } from '@canaryforge/shared';
import {
  AlertOctagon,
  ChevronDown,
  ChevronRight,
  Clock,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Webhook,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { useProjectWorkspace } from '../components/AppShell.js';
import type { MockWebhookDeliveryItem } from '../lib/api-client.js';

const RBAC_TOOLTIP = 'Requires DEVELOPER or ADMIN role';

interface ExtendedMetricsSnapshot {
  readonly baselineErrorRatePct?: number;
  readonly canaryErrorRatePct?: number;
  readonly baselineP95Ms?: number;
  readonly canaryP95Ms?: number;
  readonly sampleCount?: number;
  readonly trafficCutoverMs?: number;
  readonly rollbackDurationMs?: number;
  readonly v2LogExcerpt?: readonly string[];
  readonly thresholds?: {
    readonly maxErrorRatePct?: number;
    readonly maxP95LatencyMs?: number;
  } | null;
}

function readSnapshot(incident: Incident): ExtendedMetricsSnapshot {
  return incident.metricsSnapshot;
}

function timelineDotColor(phase: IncidentTimelineEvent['phase']): string {
  switch (phase) {
    case 'DETECTED':
      return 'bg-amber-400';
    case 'TRAFFIC_SHIFTED':
    case 'RESOLVED':
    case 'WEBHOOK_DISPATCHED':
      return 'bg-emerald-400';
    case 'CANARY_QUARANTINED':
      return 'bg-cyan-400';
    case 'WEBHOOK_FAILED':
    case 'PROXY_SYNC_FAILED':
    case 'ROLLBACK_INITIATED':
    default:
      return 'bg-rose-400';
  }
}

export function IncidentsPage() {
  const { api, hasRole } = useAuth();
  const { activeProject } = useProjectWorkspace();
  const canOperate = hasRole('DEVELOPER');

  const [incidents, setIncidents] = useState<readonly Incident[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<Incident | null>(null);
  const [deliveries, setDeliveries] = useState<readonly MockWebhookDeliveryItem[]>([]);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadAll = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const deliveriesPromise = api.listMockWebhookDeliveries().catch(() => []);
      if (activeProject === null) {
        setIncidents([]);
        setSelectedId(null);
        setSelectedDetail(null);
        setDeliveries(await deliveriesPromise);
        return;
      }
      const [incidentList, deliveryList] = await Promise.all([
        api.listIncidents(activeProject.id).catch(() => []),
        deliveriesPromise,
      ]);
      setIncidents(incidentList);
      setDeliveries(deliveryList);
      setSelectedId((prev) => {
        if (prev !== null && incidentList.some((i) => i.id === prev)) {
          return prev;
        }
        return incidentList[0]?.id ?? null;
      });
    } finally {
      setLoading(false);
    }
  }, [api, activeProject]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (activeProject === null || selectedId === null) {
      setSelectedDetail(null);
      return;
    }
    const fallback = incidents.find((i) => i.id === selectedId) ?? null;
    setSelectedDetail(fallback);
    let cancelled = false;
    void api
      .getIncident(activeProject.id, selectedId)
      .then((detail) => {
        if (!cancelled) {
          setSelectedDetail(detail);
        }
      })
      .catch(() => {
        // Keep list summary fallback if detail fetch fails transiently.
      });
    return () => {
      cancelled = true;
    };
  }, [api, activeProject, selectedId, incidents]);

  const handleClearWebhooks = async (): Promise<void> => {
    try {
      await api.clearMockWebhookDeliveries();
      setDeliveries([]);
      setExpandedDeliveryId(null);
    } catch {
      // Ignore transient clear failures.
    }
  };

  if (activeProject === null) {
    return (
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-10 text-center">
        <p className="text-sm font-medium text-slate-200">No project selected</p>
        <p className="mt-1 text-xs text-slate-400">
          Select or create a project to inspect incident post-mortems and webhook deliveries.
        </p>
      </div>
    );
  }

  const activeSnap = selectedDetail !== null ? readSnapshot(selectedDetail) : null;
  const cutoverMs = activeSnap?.trafficCutoverMs ?? activeSnap?.rollbackDurationMs ?? null;
  const logLines = activeSnap?.v2LogExcerpt ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <AlertOctagon className="h-5 w-5 text-rose-400" />
          <h1 className="text-xl font-semibold text-slate-100">
            Incidents &amp; Post-Mortems — {activeProject.slug}
          </h1>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Master-Detail Explorer */}
      <div className="grid gap-6 lg:grid-cols-12">
        <aside className="space-y-2.5 lg:col-span-4">
          {incidents.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-center text-xs text-slate-500">
              No rollback incidents recorded for this project yet.
            </div>
          ) : (
            incidents.map((incident) => {
              const snap = readSnapshot(incident);
              const isManual = incident.triggerReason === 'MANUAL_EMERGENCY';
              const isSelected = incident.id === selectedId;
              const pillMs = snap.trafficCutoverMs ?? snap.rollbackDurationMs;
              return (
                <button
                  key={incident.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(incident.id);
                  }}
                  className={`w-full rounded-xl border p-4 text-left transition ${
                    isSelected
                      ? 'border-rose-500/60 bg-rose-950/20'
                      : 'border-slate-800 bg-slate-900/70 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`telemetry-badge rounded border px-2 py-0.5 text-[10px] font-semibold ${
                        isManual
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                          : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                      }`}
                    >
                      {isManual ? 'MANUAL_EMERGENCY' : 'AUTO_SLO_BREACH'}
                    </span>
                    {pillMs !== undefined && (
                      <span
                        className={`telemetry-badge rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                          pillMs < 1_000
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                            : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                        }`}
                      >
                        {String(pillMs)}ms
                      </span>
                    )}
                  </div>
                  <p className="telemetry-badge mt-2 text-[11px] font-medium text-cyan-300">
                    {incident.triggerReason}
                  </p>
                  <p className="mt-1 line-clamp-2 text-xs text-slate-300">{incident.summary}</p>
                  <p className="telemetry-badge mt-2 text-[10px] text-slate-500">
                    {incident.detectedAt.slice(0, 19).replace('T', ' ')}
                  </p>
                </button>
              );
            })
          )}
        </aside>

        <section className="lg:col-span-8">
          {selectedDetail === null ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-10 text-center text-xs text-slate-500">
              Select an incident to inspect its post-mortem report, recovery timeline, and v2 logs.
            </div>
          ) : (
            <div className="space-y-5 rounded-xl border border-slate-800 bg-slate-900/80 p-6">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="telemetry-badge rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
                      {selectedDetail.triggerReason}
                    </span>
                    <span className="telemetry-badge rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300">
                      {selectedDetail.status}
                    </span>
                  </div>
                  <h2 className="mt-2 text-base font-semibold text-slate-100">
                    {selectedDetail.summary}
                  </h2>
                  {selectedDetail.rootCause !== null && (
                    <p className="telemetry-badge mt-1 text-xs text-slate-400">
                      root cause: {selectedDetail.rootCause}
                    </p>
                  )}
                </div>

                <div className="telemetry-badge text-right text-xs">
                  <p className="text-emerald-300">
                    cutover: <strong>{cutoverMs !== null ? `${String(cutoverMs)}ms` : '—'}</strong>
                  </p>
                  <p className="mt-1 text-slate-400">
                    total:{' '}
                    {activeSnap?.rollbackDurationMs !== undefined
                      ? `${String(activeSnap.rollbackDurationMs)}ms`
                      : '—'}
                  </p>
                  <p
                    className={`mt-1 ${selectedDetail.webhookDelivered ? 'text-emerald-300' : 'text-amber-300'}`}
                  >
                    webhook: {selectedDetail.webhookDelivered ? 'delivered' : 'failed'} (
                    {String(selectedDetail.webhookAttempts)} tries)
                  </p>
                </div>
              </div>

              {/* Metrics Comparison */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="telemetry-badge rounded-lg border border-emerald-500/30 bg-slate-950/70 p-4 text-xs">
                  <p className="font-semibold uppercase tracking-wider text-emerald-300">
                    v1 Baseline
                  </p>
                  <p className="mt-2 text-slate-300">
                    5xx Error Rate:{' '}
                    <strong>{String(activeSnap?.baselineErrorRatePct ?? 0)}%</strong>
                  </p>
                  <p className="mt-1 text-slate-300">
                    p95 Latency: <strong>{String(activeSnap?.baselineP95Ms ?? 0)}ms</strong>
                  </p>
                </div>

                <div className="telemetry-badge rounded-lg border border-rose-500/30 bg-slate-950/70 p-4 text-xs">
                  <p className="font-semibold uppercase tracking-wider text-rose-300">
                    v2 Breached Canary
                  </p>
                  <p className="mt-2 text-slate-300">
                    5xx Error Rate: <strong>{String(activeSnap?.canaryErrorRatePct ?? 0)}%</strong>
                    {activeSnap?.thresholds?.maxErrorRatePct !== undefined && (
                      <span className="ml-2 text-slate-500">
                        (max {String(activeSnap.thresholds.maxErrorRatePct)}%)
                      </span>
                    )}
                  </p>
                  <p className="mt-1 text-slate-300">
                    p95 Latency: <strong>{String(activeSnap?.canaryP95Ms ?? 0)}ms</strong>
                    {activeSnap?.thresholds?.maxP95LatencyMs !== undefined && (
                      <span className="ml-2 text-slate-500">
                        (max {String(activeSnap.thresholds.maxP95LatencyMs)}ms)
                      </span>
                    )}
                  </p>
                </div>
              </div>

              {/* Recovery Timeline */}
              <div>
                <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  <Clock className="h-3.5 w-3.5 text-cyan-400" />
                  Recovery Timeline
                </div>
                <ol className="space-y-2.5 border-l border-slate-800 pl-4">
                  {selectedDetail.timeline.map((event, idx) => (
                    <li key={`${event.phase}-${String(idx)}`} className="relative text-xs">
                      <span
                        className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full ${timelineDotColor(event.phase)}`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="telemetry-badge font-semibold text-slate-200">
                          {event.phase}
                        </span>
                        <span className="telemetry-badge text-[10px] text-slate-500">
                          {event.timestamp.slice(11, 23)}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-400">{event.message}</p>
                    </li>
                  ))}
                </ol>
              </div>

              {/* v2 Container Log Excerpt */}
              <div>
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  <Terminal className="h-3.5 w-3.5 text-amber-400" />
                  Captured v2 Container Log Excerpt
                </div>
                <pre className="telemetry-badge max-h-48 overflow-auto rounded-lg border border-slate-800 bg-[#05080f] p-3 text-[11px] leading-relaxed text-slate-300">
                  {logLines.length > 0
                    ? logLines.join('\n')
                    : 'No v2 container logs were captured for this incident.'}
                </pre>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Local Mock Webhook Inspector */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-cyan-400">
            <Webhook className="h-4 w-4" />
            <h2 className="text-sm font-semibold text-slate-100">
              Local Mock Webhook Alert Inspector ({String(deliveries.length)})
            </h2>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh
            </button>
            <button
              type="button"
              disabled={!canOperate || deliveries.length === 0}
              title={canOperate ? 'Clear captured webhook deliveries' : RBAC_TOOLTIP}
              onClick={() => void handleClearWebhooks()}
              className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" />
              Clear Buffer
            </button>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          {deliveries.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-800 bg-slate-950/50 p-5 text-center text-xs text-slate-500">
              No local webhook alert deliveries captured yet.
            </p>
          ) : (
            deliveries.map((delivery) => {
              const isExpanded = expandedDeliveryId === delivery.id;
              return (
                <div
                  key={delivery.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/70"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedDeliveryId(isExpanded ? null : delivery.id);
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs hover:bg-slate-800/40"
                  >
                    <div className="flex items-center gap-2.5">
                      {isExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                      )}
                      <span className="telemetry-badge font-medium text-slate-200">
                        {delivery.headers['x-canaryforge-event'] ?? 'canary.alert'}
                      </span>
                      <span
                        className={`telemetry-badge inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                          delivery.signature !== null
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                            : 'border-slate-700 text-slate-400'
                        }`}
                      >
                        <ShieldCheck className="h-2.5 w-2.5" />
                        {delivery.signature !== null ? 'HMAC-SHA256 Signed' : 'Unsigned'}
                      </span>
                    </div>
                    <span className="telemetry-badge text-[10px] text-slate-500">
                      {delivery.receivedAt.slice(0, 19).replace('T', ' ')}
                    </span>
                  </button>
                  {isExpanded && (
                    <pre className="telemetry-badge overflow-x-auto border-t border-slate-800 bg-[#05080f] p-3 text-[11px] text-cyan-200">
                      {JSON.stringify(delivery.payload, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
