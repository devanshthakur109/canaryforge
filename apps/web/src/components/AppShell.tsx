import type { Project } from '@canaryforge/shared';
import {
  Activity,
  AlertOctagon,
  Gauge,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Plus,
  ShieldCheck,
  Sliders,
} from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.js';
import { NewProjectModal } from './NewProjectModal.js';

interface ProjectWorkspaceContextValue {
  readonly projects: readonly Project[];
  readonly activeProject: Project | null;
  readonly refreshProjects: () => Promise<void>;
}

const ProjectWorkspaceContext = createContext<ProjectWorkspaceContextValue>({
  projects: [],
  activeProject: null,
  refreshProjects: () => Promise.resolve(),
});

export function useProjectWorkspace(): ProjectWorkspaceContextValue {
  return useContext(ProjectWorkspaceContext);
}

const NAV_ITEMS = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/traffic', label: 'Traffic & Chaos', icon: Sliders, end: false },
  { to: '/telemetry', label: 'Telemetry & Logs', icon: Activity, end: false },
  { to: '/vault', label: 'Vault & Config', icon: KeyRound, end: false },
  { to: '/incidents', label: 'Incidents', icon: AlertOctagon, end: false },
] as const;

export function AppShell() {
  const { api, user, logout, hasRole } = useAuth();
  const [projects, setProjects] = useState<readonly Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const refreshProjects = useCallback(async (): Promise<void> => {
    try {
      const list = await api.listProjects();
      setProjects(list);
      setActiveProjectId((prev) => {
        if (prev !== null && list.some((p) => p.id === prev)) {
          return prev;
        }
        return list[0]?.id ?? null;
      });
    } catch {
      // Keep existing workspace state on transient fetch error.
    }
  }, [api]);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;

  const roleBadgeClass =
    user?.role === 'ADMIN'
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
      : user?.role === 'DEVELOPER'
        ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
        : 'border-amber-500/40 bg-amber-500/10 text-amber-300';

  return (
    <ProjectWorkspaceContext.Provider value={{ projects, activeProject, refreshProjects }}>
      <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-800 bg-slate-900/95 px-4 backdrop-blur">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-500/40 bg-cyan-500/10 text-cyan-400">
                <Gauge className="h-4 w-4" />
              </div>
              <div className="leading-tight">
                <span className="text-sm font-semibold tracking-tight text-slate-100">
                  CanaryForge
                </span>
                <span className="ml-2 hidden rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 sm:inline">
                  EDGE CONTROL
                </span>
              </div>
            </div>

            <div className="h-5 w-px bg-slate-800" />

            <div className="flex items-center gap-2">
              <select
                aria-label="Active project"
                value={activeProject?.id ?? ''}
                onChange={(e) => {
                  setActiveProjectId(e.target.value || null);
                }}
                className="telemetry-badge rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 outline-none focus:border-cyan-500"
              >
                {projects.length === 0 ? (
                  <option value="">No projects yet</option>
                ) : (
                  projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name} ({project.slug})
                    </option>
                  ))
                )}
              </select>

              {hasRole('DEVELOPER') && (
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1.5 text-xs font-medium text-cyan-300 transition hover:bg-cyan-500/20"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">New Project</span>
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span
              className={`telemetry-badge inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${roleBadgeClass}`}
            >
              <ShieldCheck className="h-3 w-3" />
              {user?.role ?? 'UNKNOWN'}
            </span>
            <span className="hidden text-xs text-slate-400 md:inline">{user?.email}</span>
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Logout</span>
            </button>
          </div>
        </header>

        <div className="flex flex-1">
          <aside className="hidden w-56 shrink-0 border-r border-slate-800 bg-slate-900/50 p-3 md:block">
            <nav className="space-y-1">
              {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                      isActive
                        ? 'border border-cyan-500/30 bg-cyan-500/10 text-cyan-300'
                        : 'border border-transparent text-slate-400 hover:bg-slate-800/70 hover:text-slate-100'
                    }`
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </NavLink>
              ))}
            </nav>
          </aside>

          <main className="flex-1 overflow-y-auto p-6">
            <Outlet />
          </main>
        </div>

        <NewProjectModal
          open={modalOpen}
          onClose={() => {
            setModalOpen(false);
          }}
          onCreated={(created) => {
            setProjects((prev) => [created, ...prev]);
            setActiveProjectId(created.id);
          }}
        />
      </div>
    </ProjectWorkspaceContext.Provider>
  );
}
