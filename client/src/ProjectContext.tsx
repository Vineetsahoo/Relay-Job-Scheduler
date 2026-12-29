import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api } from './api/client';
import { CreatedProject, Organization, Project } from './api/types';
import { useAuth } from './AuthContext';

interface ProjectContextValue {
  organizations: Organization[];
  projects: Project[];
  activeProject: Project | null;
  setActiveProjectId: (id: string) => void;
  createProject: (name: string, organizationId: string) => Promise<void>;
  /**
   * The signing secret of a project created just now. The API returns it only once, so it is kept
   * here rather than in the dialog that asked for it: that dialog can leave the page when the first
   * project appears.
   */
  newSecret: { name: string; secret: string } | null;
  dismissNewSecret: () => void;
  /** Merges fields into one project already in state (e.g. after a key is created). */
  patchProject: (id: string, patch: Partial<Project>) => void;
  refresh: () => Promise<void>;
  loading: boolean;
}

const ProjectContext = createContext<ProjectContextValue | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const { user, sample } = useAuth();
  const storageKey = sample ? 'sampleProjectId' : 'activeProjectId';
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(
    localStorage.getItem(storageKey)
  );
  const [loading, setLoading] = useState(true);
  const [newSecret, setNewSecret] = useState<ProjectContextValue['newSecret']>(null);

  function setActiveProjectId(id: string) {
    localStorage.setItem(storageKey, id);
    setActiveProjectIdState(id);
  }

  async function refresh() {
    if (!user) return;
    setLoading(true);
    try {
      const orgsRes = await api.get('/api/organizations');
      const orgs: Organization[] = orgsRes.data;
      setOrganizations(orgs);

      let allProjects: Project[] = [];
      for (const org of orgs) {
        const projRes = await api.get(`/api/projects?organization_id=${org.id}`);
        allProjects = allProjects.concat(projRes.data);
      }
      setProjects(allProjects);

      if (allProjects.length > 0 && !allProjects.find((p) => p.id === activeProjectId)) {
        setActiveProjectId(allProjects[0].id);
      }
    } finally {
      setLoading(false);
    }
  }

  async function createProject(name: string, organizationId: string) {
    const { signing_secret, ...project }: CreatedProject = await api.post('/api/projects', { name, organization_id: organizationId });
    setProjects((prev) => [project, ...prev]);
    setActiveProjectId(project.id);
    setNewSecret({ name: project.name, secret: signing_secret });
  }

  function patchProject(id: string, patch: Partial<Project>) {
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }

  useEffect(() => {
    if (user) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;

  return (
    <ProjectContext.Provider
      value={{ organizations, projects, activeProject, setActiveProjectId, createProject, newSecret, dismissNewSecret: () => setNewSecret(null), patchProject, refresh, loading }}
    >
      {children}
    </ProjectContext.Provider>
  );
}

export function useProjects() {
  const ctx = useContext(ProjectContext);
  if (!ctx) throw new Error('useProjects must be used inside ProjectProvider');
  return ctx;
}
