import type { Project } from '@canaryforge/shared';
import { Loader2, X } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useAuth } from '../auth/AuthContext.js';
import { ApiClientError } from '../lib/api-client.js';

export interface NewProjectModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (project: Project) => void;
}

function toSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

export function NewProjectModal({ open, onClose, onCreated }: NewProjectModalProps) {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [containerPort, setContainerPort] = useState('3000');
  const [healthcheckPath, setHealthcheckPath] = useState('/health');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) {
    return null;
  }

  const handleNameChange = (value: string): void => {
    setName(value);
    if (!slugEdited) {
      setSlug(toSlug(value));
    }
  };

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    const parsedPort = Number.parseInt(containerPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
      setError('Container port must be an integer between 1 and 65535.');
      return;
    }

    setSubmitting(true);
    try {
      const created = await api.createProject({
        name: name.trim(),
        slug: slug.trim(),
        containerPort: parsedPort,
        healthcheckPath: healthcheckPath.trim() || '/health',
      });
      setName('');
      setSlug('');
      setSlugEdited(false);
      onCreated(created);
      onClose();
    } catch (err: unknown) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to create project',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Create New Project</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close modal"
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

          <div>
            <label htmlFor="np-name" className="block text-xs font-medium text-slate-300">
              Project Name
            </label>
            <input
              id="np-name"
              required
              value={name}
              onChange={(e) => {
                handleNameChange(e.target.value);
              }}
              placeholder="Payments Service"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
            />
          </div>

          <div>
            <label htmlFor="np-slug" className="block text-xs font-medium text-slate-300">
              Slug
            </label>
            <input
              id="np-slug"
              required
              value={slug}
              onChange={(e) => {
                setSlugEdited(true);
                setSlug(e.target.value);
              }}
              placeholder="payments-service"
              className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-cyan-300 outline-none focus:border-cyan-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="np-port" className="block text-xs font-medium text-slate-300">
                Container Port
              </label>
              <input
                id="np-port"
                type="number"
                min={1}
                max={65535}
                value={containerPort}
                onChange={(e) => {
                  setContainerPort(e.target.value);
                }}
                className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
              />
            </div>
            <div>
              <label htmlFor="np-health" className="block text-xs font-medium text-slate-300">
                Healthcheck Path
              </label>
              <input
                id="np-health"
                value={healthcheckPath}
                onChange={(e) => {
                  setHealthcheckPath(e.target.value);
                }}
                className="telemetry-badge mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
              />
            </div>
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
              Create Project
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
