import type { Release } from '@canaryforge/shared';
import { Loader2, X } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { ApiClientError } from '../lib/api-client.js';

export interface CreateReleaseModalProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly onClose: () => void;
  readonly onCreated: (release: Release) => void;
}

export function CreateReleaseModal({
  open,
  projectId,
  onClose,
  onCreated,
}: CreateReleaseModalProps) {
  const { api } = useAuth();
  const [version, setVersion] = useState('v2');
  const [track, setTrack] = useState<'V1' | 'V2'>('V2');
  const [contextPath, setContextPath] = useState('apps/demo-service');
  const [dockerfilePath, setDockerfilePath] = useState('Dockerfile');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) {
    return null;
  }

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const release = await api.createRelease(projectId, {
        version: version.trim(),
        track,
        buildContext: contextPath.trim() || 'apps/demo-service',
        dockerfilePath: dockerfilePath.trim() || 'Dockerfile',
      });
      onCreated(release);
      onClose();
    } catch (err: unknown) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to create release',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Create Release"
        className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-6 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Create New Release</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close release modal"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-4">
          {error !== null && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="cr-version" className="block text-xs font-medium text-slate-300">
                Version Tag
              </label>
              <input
                id="cr-version"
                required
                value={version}
                onChange={(e) => {
                  setVersion(e.target.value);
                }}
                placeholder="v2"
                className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-cyan-300 outline-none focus:border-cyan-500"
              />
            </div>

            <div>
              <label htmlFor="cr-track" className="block text-xs font-medium text-slate-300">
                Track
              </label>
              <select
                id="cr-track"
                value={track}
                onChange={(e) => {
                  setTrack(e.target.value === 'V1' ? 'V1' : 'V2');
                }}
                className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
              >
                <option value="V1">V1 (Stable)</option>
                <option value="V2">V2 (Canary)</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="cr-context" className="block text-xs font-medium text-slate-300">
              Build Context Path
            </label>
            <input
              id="cr-context"
              required
              value={contextPath}
              onChange={(e) => {
                setContextPath(e.target.value);
              }}
              className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
            />
          </div>

          <div>
            <label htmlFor="cr-dockerfile" className="block text-xs font-medium text-slate-300">
              Dockerfile Path
            </label>
            <input
              id="cr-dockerfile"
              required
              value={dockerfilePath}
              onChange={(e) => {
                setDockerfilePath(e.target.value);
              }}
              className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-60"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Create Release
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
