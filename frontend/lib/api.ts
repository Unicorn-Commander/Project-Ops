import axios from 'axios';
import { WORKSPACE_HEADER_NAME, getStoredWorkspaceId } from './workspace';
import { loginRedirectHref } from './login-redirect';
import { notifyWorkspaceLocked, workspaceLockOf } from './workspace-lock';
import { isNoWorkspaceAccess, setNoWorkspaceAccess } from './no-workspace-access';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api/v1';

export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Request interceptor: inject the auth token, then chain the active-workspace
// header AFTER it (D4 precedence — the `X-Workspace-Id` header is read by the
// backend WorkspaceMembershipGuard). axios is the single HTTP transport for
// the app, so adding the header here decorates every API request. (A matching
// window.fetch override in WorkspaceProvider covers any incidental raw fetch.)
api.interceptors.request.use(
  (config) => {
    // Only access localStorage if we're in the browser
    if (typeof window !== 'undefined') {
      const token = localStorage.getItem('access_token');
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
      const workspaceId = getStoredWorkspaceId();
      if (workspaceId && !config.headers[WORKSPACE_HEADER_NAME]) {
        config.headers[WORKSPACE_HEADER_NAME] = workspaceId;
      }
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor for handling auth errors
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    // A suspended or archived workspace answers 403 with a stable code and the
    // id of the closed workspace in the problem body. Record that lock so the
    // app shows the full-page notice instead of an empty list. The id comes
    // from the body, not the request header: a request with no workspace
    // header (the profile has no active workspace) is resolved by the backend
    // to the default membership, and the header would name nothing.
    const lock = workspaceLockOf(error);
    if (lock && typeof window !== 'undefined') {
      notifyWorkspaceLocked(lock);
    }
    // A signed-in user with NO workspace membership is refused with 403
    // `no_workspace_access` on every workspace request. Record that once so
    // the dashboard can show the single "No workspace yet" screen instead of
    // a wall of 403s. The flag is in-memory and is cleared by
    // WorkspaceProvider the moment `/auth/profile` returns a non-empty list.
    if (typeof window !== 'undefined' && isNoWorkspaceAccess(error)) {
      setNoWorkspaceAccess();
    }
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      // Handle token refresh or redirect to login
      localStorage.removeItem('access_token');
      localStorage.removeItem('refresh_token');
      localStorage.removeItem('user');
      window.location.href = loginRedirectHref(window.location.pathname);
    }
    return Promise.reject(error);
  }
);

export default api;

/**
 * Body for POST /projects/:projectId/clone (CloneProjectDto).
 * The source workspace is the active workspace: api's request interceptor
 * sets `X-Workspace-Id` the same way every other project call does. Do not
 * put the target workspace in that header — it belongs in `targetWorkspaceId`.
 */
export type CloneDueDateMode = 'keep' | 'shift' | 'clear';

export interface CloneProjectOptions {
  targetWorkspaceId?: string;
  title?: string;
  includeTasks?: boolean;
  resetStatus?: boolean;
  dueDateMode?: CloneDueDateMode;
  /** YYYY-MM-DD. Sent only when dueDateMode is `shift`. */
  startDate?: string;
}

export interface CloneProjectResult {
  project: {
    id: string;
    title: string;
    projectNumber?: string;
    workspaceId?: string;
  };
  taskCount: number;
  dependencyCount: number;
  skipped: {
    dependencies: number;
    assignees: number;
    customFields: number;
  };
}

const CLONE_DUE_DATE_MODES: readonly CloneDueDateMode[] = ['keep', 'shift', 'clear'];

/** Request path + JSON body for a clone. Defaults match the API: copy tasks, reset status, shift dates. */
export function buildCloneProjectRequest(
  projectId: string,
  options: CloneProjectOptions = {},
): { url: string; body: Record<string, unknown> } {
  const id = projectId.trim();
  if (!id) {
    throw new Error('projectId is required');
  }

  const dueDateMode = options.dueDateMode ?? 'shift';
  if (!CLONE_DUE_DATE_MODES.includes(dueDateMode)) {
    throw new Error('dueDateMode must be keep, shift, or clear');
  }

  const body: Record<string, unknown> = {
    includeTasks: options.includeTasks !== false,
    resetStatus: options.resetStatus !== false,
    dueDateMode,
  };

  const title = options.title?.trim();
  if (title) {
    body.title = title;
  }

  const targetWorkspaceId = options.targetWorkspaceId?.trim();
  if (targetWorkspaceId) {
    body.targetWorkspaceId = targetWorkspaceId;
  }

  const startDate = options.startDate?.trim();
  if (dueDateMode === 'shift' && startDate) {
    body.startDate = startDate;
  }

  return { url: `/projects/${id}/clone`, body };
}

/** Clone a project. Throws the axios error on failure; callers show it. */
export async function cloneProject(
  projectId: string,
  options: CloneProjectOptions = {},
): Promise<CloneProjectResult> {
  const request = buildCloneProjectRequest(projectId, options);
  const response = await api.post<CloneProjectResult>(request.url, request.body);
  return response.data;
}