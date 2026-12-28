import type { Release } from '@canaryforge/shared';
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Hammer,
  Pause,
  Play,
  Plus,
  Rocket,
  ShieldCheck,
  Square,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { useProjectWorkspace } from '../components/AppShell.js';
import { CreateReleaseModal } from '../components/CreateReleaseModal.js';
import { ReleaseLogsModal } from '../components/ReleaseLogsModal.js';
import { ApiClientError, type CanaryRolloutStatus } from '../lib/api-client.js';

const RBAC_TOOLTIP = 'Requires DEVELOPER or ADMIN role';

function rolloutBadgeClass(state: string): string {
  switch (state) {
    case 'CANARY_ACTIVE':
      return 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300';
    case 'PROMOTED':
      return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300';
    case 'PAUSED':
      return 'border-amber-500/40 bg-amber-500/10 text-amber-300';
    case 'ROLLED_BACK':
      return 'border-rose-500/40 bg-rose-500/10 text-rose-300';
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-300';
  }
}

function releaseStatusBadgeClass(status: string): string {
  switch (status) {
    case 'HEALTHY':
    case 'PROMOTED':
      return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300';
    case 'CANARY':
    case 'BUILDING':
    case 'STARTING':
      return 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300';
    case 'BUILT':
      return 'border-amber-500/40 bg-amber-500/10 text-amber-300';
    case 'QUARANTINED':
    case 'FAILED':
      return 'border-rose-500/40 bg-rose-500/10 text-rose-300';
    default:
      return 'border-slate-700 bg-slate-800 text-slate-300';
  }
}

export function OverviewPage() {
  const { api, hasRole } = useAuth();
  const { activeProject } = useProjectWorkspace();
  const canOperate = hasRole('DEVELOPER');

  const [canary, setCanary] = useState<CanaryRolloutStatus | null>(null);
  const [releases, setReleases] = useState<readonly Release[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [banner, setBanner] = useState<{
    readonly kind: 'ok' | 'err';
    readonly text: string;
  } | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [logModal, setLogModal] = useState<{
    readonly open: boolean;
    readonly release: Release | null;
    readonly tab: 'build' | 'container';
  }>({ open: false, release: null, tab: 'build' });

  const refreshData = useCallback(async (): Promise<void> => {
    if (activeProject === null) {
      setCanary(null);
      setReleases([]);
      return;
    }
    const [canaryRes, releasesRes] = await Promise.allSettled([
      api.getCanaryStatus(activeProject.id),
      api.listReleases(activeProject.id),
    ]);
    if (canaryRes.status === 'fulfilled') {
      setCanary(canaryRes.value);
    }
    if (releasesRes.status === 'fulfilled') {
      setReleases(releasesRes.value);
    }
  }, [api, activeProject]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  // Poll silently while rollout or build/start operations are active
  useEffect(() => {
    const hasPending =
      canary?.state === 'CANARY_ACTIVE' ||
      releases.some((r) => r.status === 'BUILDING' || r.status === 'STARTING');
    if (activeProject === null || !hasPending) {
      return;
    }
    const timer = setInterval(() => {
      void refreshData();
    }, 3_000);
    return () => {
      clearInterval(timer);
    };
  }, [activeProject, canary?.state, releases, refreshData]);

  const runAction = async (key: string, fn: () => Promise<string>): Promise<void> => {
    setBusyKey(key);
    setBanner(null);
    try {
      const okMessage = await fn();
      setBanner({ kind: 'ok', text: okMessage });
      await refreshData();
    } catch (err: unknown) {
      setBanner({
        kind: 'err',
        text:
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Action failed',
      });
    } finally {
      setBusyKey(null);
    }
  };

  if (activeProject === null) {
    return (
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-10 text-center">
        <p className="text-sm font-medium text-slate-200">No project selected</p>
        <p className="mt-1 text-xs text-slate-400">
          Create a project using the top bar to manage canary rollouts, builds, and containers.
        </p>
      </div>
    );
  }

  const v1Release =
    releases.find((r) => r.id === activeProject.activeStableReleaseId) ??
    releases.find((r) => r.track === 'V1') ??
    null;
  const v2Release =
    releases.find((r) => r.id === activeProject.activeCanaryReleaseId) ??
    releases.find((r) => r.track === 'V2') ??
    null;

  const stableWeight = canary?.stableWeight ?? 100;
  const canaryWeight = canary?.canaryWeight ?? 0;
  const rolloutState = canary?.state ?? 'IDLE';
  const steps = canary?.steps ?? [
    { weight: 10, holdSeconds: 30 },
    { weight: 25, holdSeconds: 30 },
    { weight: 50, holdSeconds: 30 },
    { weight: 100, holdSeconds: 30 },
  ];

  const renderTrackCard = (label: string, accent: 'emerald' | 'cyan', rel: Release | null) => {
    const borderClass = accent === 'emerald' ? 'border-emerald-500/30' : 'border-cyan-500/30';
    const textClass = accent === 'emerald' ? 'text-emerald-300' : 'text-cyan-300';
    const weight = accent === 'emerald' ? stableWeight : canaryWeight;

    return (
      <div className={`rounded-xl border ${borderClass} bg-slate-900/80 p-5`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {accent === 'emerald' ? (
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
            ) : (
              <Rocket className="h-4 w-4 text-cyan-400" />
            )}
            <span className={`text-xs font-semibold uppercase tracking-wider ${textClass}`}>
              {label}
            </span>
          </div>
          <span className={`telemetry-badge text-2xl font-semibold ${textClass}`}>
            {String(weight)}%
          </span>
        </div>

        {rel === null ? (
          <p className="mt-4 text-xs text-slate-500">No release deployed on this track yet.</p>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="telemetry-badge text-sm font-semibold text-slate-100">
                {rel.version}
              </span>
              <span
                className={`telemetry-badge rounded border px-2 py-0.5 text-[10px] font-semibold ${releaseStatusBadgeClass(rel.status)}`}
              >
                {rel.status}
              </span>
            </div>
            <p className="telemetry-badge text-xs text-slate-400">
              endpoint:{' '}
              {rel.hostPort !== null ? `127.0.0.1:${String(rel.hostPort)}` : 'not assigned'}
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={!canOperate || busyKey !== null}
                title={canOperate ? 'Start container' : RBAC_TOOLTIP}
                onClick={() =>
                  void runAction(`start-${rel.id}`, async () => {
                    await api.startRelease(activeProject.id, rel.id);
                    return `Started container for ${rel.version}`;
                  })
                }
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Play className="h-3 w-3" />
                Start
              </button>
              <button
                type="button"
                disabled={!canOperate || busyKey !== null}
                title={canOperate ? 'Stop container' : RBAC_TOOLTIP}
                onClick={() =>
                  void runAction(`stop-${rel.id}`, async () => {
                    await api.stopRelease(activeProject.id, rel.id);
                    return `Stopped container for ${rel.version}`;
                  })
                }
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Square className="h-3 w-3" />
                Stop
              </button>
              <button
                type="button"
                onClick={() => {
                  setLogModal({ open: true, release: rel, tab: 'container' });
                }}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
              >
                <Terminal className="h-3 w-3" />
                Logs
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header & Rollout Banner */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-semibold text-slate-100">{activeProject.name}</h1>
              <span
                className={`telemetry-badge rounded border px-2 py-0.5 text-[11px] font-semibold ${rolloutBadgeClass(rolloutState)}`}
              >
                {rolloutState}
              </span>
            </div>
            <p className="telemetry-badge mt-1 text-xs text-slate-400">
              slug: {activeProject.slug} · port: {String(activeProject.containerPort)} · health:{' '}
              {activeProject.healthcheckPath}
            </p>
          </div>

          {canary?.latestSlo !== null && canary?.latestSlo !== undefined && (
            <div
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
                canary.latestSlo.healthy
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
              }`}
            >
              {canary.latestSlo.healthy ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertOctagon className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="telemetry-badge">{canary.latestSlo.summary}</span>
            </div>
          )}
        </div>

        {/* Split Traffic Weight Bar */}
        <div className="mt-5">
          <div className="telemetry-badge mb-1.5 flex items-center justify-between text-xs">
            <span className="text-emerald-300">v1 Stable · {String(stableWeight)}%</span>
            <span className="text-cyan-300">v2 Canary · {String(canaryWeight)}%</span>
          </div>
          <div className="flex h-3 w-full overflow-hidden rounded-full border border-slate-800 bg-slate-950">
            <div
              className="h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${String(stableWeight)}%` }}
            />
            <div
              className="h-full bg-cyan-400 transition-all duration-300"
              style={{ width: `${String(canaryWeight)}%` }}
            />
          </div>
        </div>

        {/* Stepper */}
        <div className="mt-5 flex flex-wrap items-center gap-2">
          {steps.map((step, idx) => {
            const isCompleted =
              rolloutState === 'PROMOTED' || (canary !== null && idx < canary.currentStepIndex);
            const isActive = rolloutState === 'CANARY_ACTIVE' && canary?.currentStepIndex === idx;
            return (
              <div key={String(step.weight)} className="flex items-center gap-2">
                <span
                  className={`telemetry-badge rounded-full border px-3 py-1 text-[11px] font-semibold ${
                    isActive
                      ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200'
                      : isCompleted
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : 'border-slate-800 bg-slate-950 text-slate-500'
                  }`}
                >
                  {String(step.weight)}%
                </span>
                {idx < steps.length - 1 && <span className="text-slate-700">→</span>}
              </div>
            );
          })}
        </div>

        {/* Action Bar */}
        <div className="mt-6 flex flex-wrap items-center gap-2.5 border-t border-slate-800 pt-4">
          <button
            type="button"
            disabled={!canOperate || busyKey !== null}
            title={canOperate ? 'Start progressive canary rollout' : RBAC_TOOLTIP}
            onClick={() =>
              void runAction('canary-start', async () => {
                await api.startCanary(activeProject.id);
                return 'Canary rollout started';
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Rocket className="h-3.5 w-3.5" />
            Start Canary Rollout
          </button>

          <button
            type="button"
            disabled={!canOperate || busyKey !== null}
            title={canOperate ? 'Promote v2 canary to 100%' : RBAC_TOOLTIP}
            onClick={() =>
              void runAction('canary-promote', async () => {
                await api.promoteCanary(activeProject.id);
                return 'Canary promoted to 100%';
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            Promote to 100%
          </button>

          {rolloutState === 'PAUSED' ? (
            <button
              type="button"
              disabled={!canOperate || busyKey !== null}
              title={canOperate ? 'Resume paused canary rollout' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('canary-resume', async () => {
                  await api.resumeCanary(activeProject.id);
                  return 'Canary rollout resumed';
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" />
              Resume
            </button>
          ) : (
            <button
              type="button"
              disabled={!canOperate || busyKey !== null}
              title={canOperate ? 'Pause active canary rollout' : RBAC_TOOLTIP}
              onClick={() =>
                void runAction('canary-pause', async () => {
                  await api.pauseCanary(activeProject.id);
                  return 'Canary rollout paused';
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Pause className="h-3.5 w-3.5" />
              Pause
            </button>
          )}

          {!confirmRollback ? (
            <button
              type="button"
              disabled={!canOperate || busyKey !== null}
              title={canOperate ? 'Cut traffic back to 100% v1 and quarantine v2' : RBAC_TOOLTIP}
              onClick={() => {
                setConfirmRollback(true);
              }}
              className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/20 px-4 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              Emergency Rollback
            </button>
          ) : (
            <div className="ml-auto flex items-center gap-2 rounded-lg border border-rose-500/60 bg-rose-950/60 px-3 py-1.5">
              <span className="text-xs font-medium text-rose-200">Rollback to 100% v1?</span>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => {
                  setConfirmRollback(false);
                  void runAction('canary-rollback', async () => {
                    const res = await api.emergencyRollback(
                      activeProject.id,
                      'Operator emergency rollback from Overview',
                    );
                    return `Rolled back in ${String(res.trafficCutoverMs)}ms (incident ${res.incident.id.slice(0, 8)})`;
                  });
                }}
                className="rounded bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-400"
              >
                Confirm Rollback
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmRollback(false);
                }}
                className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
            </div>
          )}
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

      {/* v1 vs v2 Cards */}
      <div className="grid gap-4 md:grid-cols-2">
        {renderTrackCard('Stable v1', 'emerald', v1Release)}
        {renderTrackCard('Canary v2', 'cyan', v2Release)}
      </div>

      {/* Releases & Build Pipeline Table */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/80">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-slate-100">Releases &amp; Build Pipeline</h2>
          </div>
          <button
            type="button"
            disabled={!canOperate}
            title={canOperate ? 'Create a new release' : RBAC_TOOLTIP}
            onClick={() => {
              setCreateOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            Create Release
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase tracking-wider text-slate-400">
              <tr>
                <th className="px-5 py-2.5">Version</th>
                <th className="px-4 py-2.5">Track</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5">Endpoint</th>
                <th className="px-4 py-2.5">Created</th>
                <th className="px-5 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {releases.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-slate-500">
                    No releases yet. Click &ldquo;Create Release&rdquo; to register v1 and v2.
                  </td>
                </tr>
              ) : (
                releases.map((rel) => (
                  <tr key={rel.id} className="hover:bg-slate-800/40">
                    <td className="telemetry-badge px-5 py-3 font-semibold text-slate-100">
                      {rel.version}
                    </td>
                    <td className="telemetry-badge px-4 py-3 text-slate-300">{rel.track}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`telemetry-badge rounded border px-2 py-0.5 text-[10px] font-semibold ${releaseStatusBadgeClass(rel.status)}`}
                      >
                        {rel.status}
                      </span>
                    </td>
                    <td className="telemetry-badge px-4 py-3 text-slate-400">
                      {rel.hostPort !== null ? `127.0.0.1:${String(rel.hostPort)}` : '—'}
                    </td>
                    <td className="telemetry-badge px-4 py-3 text-slate-400">
                      {rel.createdAt.slice(0, 19).replace('T', ' ')}
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={!canOperate || busyKey !== null || rel.status === 'BUILDING'}
                          title={canOperate ? 'Build Docker image' : RBAC_TOOLTIP}
                          onClick={() =>
                            void runAction(`build-${rel.id}`, async () => {
                              await api.buildRelease(activeProject.id, rel.id);
                              setLogModal({ open: true, release: rel, tab: 'build' });
                              return `Triggered Docker build for ${rel.version}`;
                            })
                          }
                          className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-1 text-[11px] text-cyan-300 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Hammer className="h-3 w-3" />
                          Build Image
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setLogModal({ open: true, release: rel, tab: 'build' });
                          }}
                          className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                        >
                          Live Build Logs
                        </button>
                        <button
                          type="button"
                          disabled={!canOperate || busyKey !== null}
                          title={canOperate ? 'Start container' : RBAC_TOOLTIP}
                          onClick={() =>
                            void runAction(`tbl-start-${rel.id}`, async () => {
                              await api.startRelease(activeProject.id, rel.id);
                              return `Started ${rel.version}`;
                            })
                          }
                          className="rounded border border-emerald-500/40 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Start Container
                        </button>
                        <button
                          type="button"
                          disabled={!canOperate || busyKey !== null}
                          title={canOperate ? 'Stop container' : RBAC_TOOLTIP}
                          onClick={() =>
                            void runAction(`tbl-stop-${rel.id}`, async () => {
                              await api.stopRelease(activeProject.id, rel.id);
                              return `Stopped ${rel.version}`;
                            })
                          }
                          className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Stop Container
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setLogModal({ open: true, release: rel, tab: 'container' });
                          }}
                          className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                        >
                          Container Logs
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <CreateReleaseModal
        open={createOpen}
        projectId={activeProject.id}
        onClose={() => {
          setCreateOpen(false);
        }}
        onCreated={(created) => {
          setReleases((prev) => [created, ...prev]);
          setBanner({ kind: 'ok', text: `Created release ${created.version}` });
        }}
      />

      <ReleaseLogsModal
        open={logModal.open}
        projectId={activeProject.id}
        release={logModal.release}
        initialTab={logModal.tab}
        onClose={() => {
          setLogModal({ open: false, release: null, tab: 'build' });
        }}
      />
    </div>
  );
}
