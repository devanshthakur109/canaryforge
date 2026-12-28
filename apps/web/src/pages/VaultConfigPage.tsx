import type { ApiErrorDetail, CanaryYamlConfig, SecretMetadata } from '@canaryforge/shared';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  FileCode2,
  KeyRound,
  Lock,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState, type SyntheticEvent } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { useProjectWorkspace } from '../components/AppShell.js';
import { ApiClientError } from '../lib/api-client.js';

const RBAC_TOOLTIP = 'Requires DEVELOPER or ADMIN role';
const SECRET_KEY_REGEX = /^[A-Z_][A-Z0-9_]*$/;

function buildDefaultCanaryYaml(slug: string, containerPort: number): string {
  return [
    'apiVersion: canaryforge.io/v1',
    'service:',
    `  name: ${slug}`,
    `  port: ${String(containerPort)}`,
    '  dockerfile: Dockerfile',
    '  context: apps/demo-service',
    'healthcheck:',
    '  path: /health',
    '  intervalSeconds: 2',
    '  timeoutSeconds: 2',
    '  retries: 10',
    'rollout:',
    '  steps:',
    '    - weight: 10',
    '      holdSeconds: 30',
    '    - weight: 25',
    '      holdSeconds: 30',
    '    - weight: 50',
    '      holdSeconds: 30',
    '    - weight: 100',
    '      holdSeconds: 30',
    '  autoPromote: true',
    '  autoRollback: true',
    'slo:',
    '  maxErrorRatePct: 5',
    '  maxErrorRateDeltaPct: 2',
    '  maxP95LatencyMs: 500',
    '  maxP95LatencyRatio: 2.5',
    '  minSampleRequests: 10',
    '  consecutiveBreaches: 2',
  ].join('\n');
}

export function VaultConfigPage() {
  const { api, hasRole } = useAuth();
  const { activeProject, refreshProjects } = useProjectWorkspace();
  const canOperate = hasRole('DEVELOPER');

  const [secrets, setSecrets] = useState<readonly SecretMetadata[]>([]);
  const [secretKey, setSecretKey] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretDesc, setSecretDesc] = useState('');
  const [showSecretInput, setShowSecretInput] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [secretBusy, setSecretBusy] = useState(false);
  const [secretBanner, setSecretBanner] = useState<{
    readonly kind: 'ok' | 'err';
    readonly text: string;
  } | null>(null);

  const [yamlText, setYamlText] = useState('');
  const [validatedConfig, setValidatedConfig] = useState<CanaryYamlConfig | null>(null);
  const [yamlError, setYamlError] = useState<{
    readonly message: string;
    readonly details: readonly ApiErrorDetail[];
  } | null>(null);
  const [yamlSuccess, setYamlSuccess] = useState<string | null>(null);
  const [yamlBusy, setYamlBusy] = useState(false);

  const loadSecrets = useCallback(async (): Promise<void> => {
    if (activeProject === null) {
      setSecrets([]);
      return;
    }
    try {
      const list = await api.listSecrets(activeProject.id);
      setSecrets(list);
    } catch {
      setSecrets([]);
    }
  }, [api, activeProject]);

  useEffect(() => {
    void loadSecrets();
  }, [loadSecrets]);

  useEffect(() => {
    if (activeProject === null) {
      setYamlText('');
      return;
    }
    setYamlText(
      activeProject.canaryConfigYaml ??
        buildDefaultCanaryYaml(activeProject.slug, activeProject.containerPort),
    );
    setValidatedConfig(null);
    setYamlError(null);
    setYamlSuccess(null);
  }, [activeProject]);

  if (activeProject === null) {
    return (
      <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-10 text-center">
        <p className="text-sm font-medium text-slate-200">No project selected</p>
        <p className="mt-1 text-xs text-slate-400">
          Select or create a project to manage encrypted secrets and canary.yaml configuration.
        </p>
      </div>
    );
  }

  const handleSaveSecret = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setSecretBanner(null);
    const trimmedKey = secretKey.trim();
    if (!SECRET_KEY_REGEX.test(trimmedKey)) {
      setSecretBanner({
        kind: 'err',
        text: 'Secret key must be UPPER_SNAKE_CASE (letters, digits, underscores; start with letter or "_").',
      });
      return;
    }
    if (secretValue.length === 0) {
      setSecretBanner({ kind: 'err', text: 'Secret value must not be empty.' });
      return;
    }

    setSecretBusy(true);
    try {
      const isRotation = secrets.some((s) => s.key === trimmedKey);
      const saved = await api.createSecret(
        activeProject.id,
        trimmedKey,
        secretValue,
        secretDesc.trim() || undefined,
      );
      // Immediately clear plaintext input after submission so it never lingers in memory/DOM.
      setSecretValue('');
      setShowSecretInput(false);
      setSecretKey('');
      setSecretDesc('');
      setSecrets((prev) => {
        const filtered = prev.filter((item) => item.key !== saved.key);
        return [saved, ...filtered].sort((a, b) => a.key.localeCompare(b.key));
      });
      setSecretBanner({
        kind: 'ok',
        text: isRotation
          ? `Rotated secret ${saved.key} (v${String(saved.version)})`
          : `Stored encrypted secret ${saved.key} (v${String(saved.version)})`,
      });
    } catch (err: unknown) {
      setSecretBanner({
        kind: 'err',
        text:
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to save secret',
      });
    } finally {
      setSecretBusy(false);
    }
  };

  const handleDeleteSecret = async (key: string): Promise<void> => {
    setSecretBusy(true);
    setSecretBanner(null);
    try {
      await api.deleteSecret(activeProject.id, key);
      setSecrets((prev) => prev.filter((item) => item.key !== key));
      setConfirmDeleteKey(null);
      setSecretBanner({ kind: 'ok', text: `Deleted secret ${key}` });
    } catch (err: unknown) {
      setSecretBanner({
        kind: 'err',
        text:
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to delete secret',
      });
    } finally {
      setSecretBusy(false);
    }
  };

  const handleValidateYaml = async (): Promise<void> => {
    setYamlBusy(true);
    setYamlError(null);
    setYamlSuccess(null);
    try {
      const result = await api.validateCanaryYaml(yamlText);
      setValidatedConfig(result.config);
      setYamlSuccess('canary.yaml passed strict schema validation.');
    } catch (err: unknown) {
      setValidatedConfig(null);
      if (err instanceof ApiClientError) {
        setYamlError({
          message: err.message,
          details: err.details ?? [],
        });
      } else {
        setYamlError({
          message: err instanceof Error ? err.message : 'YAML validation failed',
          details: [],
        });
      }
    } finally {
      setYamlBusy(false);
    }
  };

  const handleApplyYaml = async (): Promise<void> => {
    setYamlBusy(true);
    setYamlError(null);
    setYamlSuccess(null);
    try {
      await api.putCanaryConfig(activeProject.id, yamlText);
      await refreshProjects();
      setYamlSuccess('Applied canary.yaml configuration to project.');
    } catch (err: unknown) {
      setValidatedConfig(null);
      if (err instanceof ApiClientError) {
        setYamlError({
          message: err.message,
          details: err.details ?? [],
        });
      } else {
        setYamlError({
          message: err instanceof Error ? err.message : 'Failed to apply canary.yaml',
          details: [],
        });
      }
    } finally {
      setYamlBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <KeyRound className="h-5 w-5 text-amber-400" />
          <h1 className="text-xl font-semibold text-slate-100">
            Vault &amp; canary.yaml — {activeProject.slug}
          </h1>
        </div>
        <span className="telemetry-badge inline-flex items-center gap-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
          <Lock className="h-3.5 w-3.5" />
          AES-256-GCM + HKDF · Metadata-Only View
        </span>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        {/* Secrets Vault Panel */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-100">Encrypted Secrets Vault</h2>
            <button
              type="button"
              onClick={() => void loadSecrets()}
              className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh
            </button>
          </div>

          {secretBanner !== null && (
            <div
              role="status"
              className={`mt-3 rounded-lg border px-3 py-2 text-xs ${
                secretBanner.kind === 'ok'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              }`}
            >
              {secretBanner.text}
            </div>
          )}

          <form onSubmit={(e) => void handleSaveSecret(e)} className="mt-4 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">Key (UPPER_SNAKE_CASE)</span>
                <input
                  value={secretKey}
                  disabled={!canOperate}
                  onChange={(e) => {
                    setSecretKey(e.target.value.toUpperCase());
                  }}
                  placeholder="STRIPE_API_KEY"
                  className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 outline-none focus:border-amber-500 disabled:opacity-50"
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">Value</span>
                <div className="relative">
                  <input
                    type={showSecretInput ? 'text' : 'password'}
                    value={secretValue}
                    disabled={!canOperate}
                    onChange={(e) => {
                      setSecretValue(e.target.value);
                    }}
                    placeholder="Enter secret value"
                    autoComplete="off"
                    className="telemetry-badge w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-3 pr-9 text-slate-100 outline-none focus:border-amber-500 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    aria-label={showSecretInput ? 'Hide secret value' : 'Reveal secret value'}
                    onClick={() => {
                      setShowSecretInput((prev) => !prev);
                    }}
                    className="absolute inset-y-0 right-2 flex items-center text-slate-400 hover:text-slate-200"
                  >
                    {showSecretInput ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                value={secretDesc}
                disabled={!canOperate}
                onChange={(e) => {
                  setSecretDesc(e.target.value);
                }}
                placeholder="Optional description (non-sensitive)"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-amber-500 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!canOperate || secretBusy}
                title={canOperate ? 'Encrypt and store secret' : RBAC_TOOLTIP}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" />
                Save Secret
              </button>
            </div>
          </form>

          <div className="mt-5 overflow-x-auto rounded-lg border border-slate-800">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 bg-slate-950/70 text-[11px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-3 py-2">Key</th>
                  <th className="px-3 py-2">Value</th>
                  <th className="px-3 py-2">Ver</th>
                  <th className="px-3 py-2">Updated</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {secrets.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                      No encrypted secrets configured for this project.
                    </td>
                  </tr>
                ) : (
                  secrets.map((secret) => (
                    <tr key={secret.id} className="hover:bg-slate-800/30">
                      <td className="telemetry-badge px-3 py-2.5 font-semibold text-amber-300">
                        {secret.key}
                      </td>
                      <td className="telemetry-badge px-3 py-2.5 text-slate-500">••••••••</td>
                      <td className="telemetry-badge px-3 py-2.5 text-slate-300">
                        v{String(secret.version)}
                      </td>
                      <td className="telemetry-badge px-3 py-2.5 text-slate-400">
                        {secret.updatedAt.slice(0, 10)}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={!canOperate || secretBusy}
                            title={canOperate ? `Rotate ${secret.key}` : RBAC_TOOLTIP}
                            onClick={() => {
                              setSecretKey(secret.key);
                              setSecretValue('');
                              setSecretDesc(secret.description ?? '');
                            }}
                            className="rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Rotate
                          </button>
                          {confirmDeleteKey === secret.key ? (
                            <>
                              <button
                                type="button"
                                disabled={secretBusy}
                                onClick={() => void handleDeleteSecret(secret.key)}
                                className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-400"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteKey(null);
                                }}
                                className="rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300"
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Delete ${secret.key}`}
                              disabled={!canOperate || secretBusy}
                              title={canOperate ? `Delete ${secret.key}` : RBAC_TOOLTIP}
                              onClick={() => {
                                setConfirmDeleteKey(secret.key);
                              }}
                              className="rounded border border-rose-500/40 p-1 text-rose-300 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* canary.yaml Editor Panel */}
        <section className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-cyan-400">
              <FileCode2 className="h-4 w-4" />
              <h2 className="text-sm font-semibold text-slate-100">canary.yaml Live Editor</h2>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={yamlBusy}
                onClick={() => void handleValidateYaml()}
                className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-50"
              >
                Validate YAML
              </button>
              <button
                type="button"
                disabled={!canOperate || yamlBusy}
                title={canOperate ? 'Apply canary.yaml config to project' : RBAC_TOOLTIP}
                onClick={() => void handleApplyYaml()}
                className="rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Apply Config
              </button>
            </div>
          </div>

          <textarea
            aria-label="canary.yaml editor"
            value={yamlText}
            onChange={(e) => {
              setYamlText(e.target.value);
              setYamlSuccess(null);
            }}
            spellCheck={false}
            rows={18}
            className="telemetry-badge mt-4 flex-1 rounded-lg border border-slate-800 bg-[#05080f] p-3.5 text-xs leading-relaxed text-slate-100 outline-none focus:border-cyan-500"
          />

          {yamlError !== null && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200"
            >
              <div className="flex items-center gap-1.5 font-semibold text-rose-300">
                <XCircle className="h-4 w-4 shrink-0" />
                <span>{yamlError.message}</span>
              </div>
              {yamlError.details.length > 0 && (
                <ul className="telemetry-badge mt-2 list-inside list-disc space-y-1 text-[11px] text-rose-200">
                  {yamlError.details.map((detail, idx) => (
                    <li key={`${detail.field}-${String(idx)}`}>
                      <strong>{detail.field}</strong>: {detail.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {yamlSuccess !== null && (
            <div
              role="status"
              className="mt-3 flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>{yamlSuccess}</span>
            </div>
          )}

          {validatedConfig !== null && (
            <div className="telemetry-badge mt-3 rounded-lg border border-emerald-500/30 bg-slate-950/70 p-3 text-[11px]">
              <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                Normalized Config Preview
              </div>
              <p className="text-slate-300">
                service: <span className="text-cyan-300">{validatedConfig.service.name}</span> ·
                port: {String(validatedConfig.service.port)} · autoRollback:{' '}
                {String(validatedConfig.rollout.autoRollback)}
              </p>
              <p className="mt-1 text-slate-300">
                steps:{' '}
                {validatedConfig.rollout.steps
                  .map((s) => `${String(s.weight)}%/${String(s.holdSeconds)}s`)
                  .join(' → ')}
              </p>
              <p className="mt-1 text-slate-300">
                SLO: max5xx {String(validatedConfig.slo.maxErrorRatePct)}% · maxP95{' '}
                {String(validatedConfig.slo.maxP95LatencyMs)}ms · minSamples{' '}
                {String(validatedConfig.slo.minSampleRequests)}
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
