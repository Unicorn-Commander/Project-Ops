import { create } from 'zustand';
import { User, Project } from '@/types';
import { clearWorkspaceStorage } from '@/lib/workspace';
import { invalidateClientList } from '@/lib/client-list-cache';

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isInitialized: boolean;
  setUser: (user: User | null) => void;
  logout: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isInitialized: false,
  setUser: (user) =>
    set((state) => {
      // PO-PICK-FU-N2 r2: a different signed-in user must never inherit the
      // previous user's cached client list (a client-role login sees fewer
      // organizations than staff). AuthProvider re-runs setUser with the
      // SAME user on every navigation, so only invalidate on an id change.
      if (state.user?.id !== user?.id) invalidateClientList();
      return { user, isAuthenticated: !!user, isInitialized: true };
    }),
  logout: () => {
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('user');
    // Drop the selected/cached workspace so the next user never inherits it.
    clearWorkspaceStorage();
    // PO-PICK-FU-N2 r2: sign-out is a client-side router.push (no full page
    // reload), so drop the cached client list here too.
    invalidateClientList();
    set({ user: null, isAuthenticated: false, isInitialized: true });
  },
}));

interface ProjectState {
  projects: Project[];
  selectedProject: Project | null;
  setProjects: (projects: Project[]) => void;
  addProject: (projectItem: Project) => void;
  updateProject: (id: string, updates: Partial<Project>) => void;
  setSelectedProject: (projectItem: Project | null) => void;
}

export const useProjectStore = create<ProjectState>((set) => ({
  projects: [],
  selectedProject: null,
  setProjects: (projects) => set({ projects }),
  addProject: (projectItem) => set((state) => ({ projects: [...state.projects, projectItem] })),
  updateProject: (id, updates) =>
    set((state) => ({
      projects: state.projects.map((c) => (c.id === id ? { ...c, ...updates } : c)),
    })),
  setSelectedProject: (projectItem) => set({ selectedProject: projectItem }),
}));
