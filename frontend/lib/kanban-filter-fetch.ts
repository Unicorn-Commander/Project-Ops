/**
 * Kanban filter-data fetch (PO-FIRST-RUN-BATCH-1 P3).
 *
 * GET /users is ADMIN/MANAGER-only on the backend (users.controller.ts
 * @Roles(UserRole.ADMIN, UserRole.MANAGER)), so a STAFF member always gets a
 * 403 there. The page used to fetch /projects and /users inside ONE try/catch
 * and empty BOTH lists in the shared catch, so the 403 silently killed the
 * project filter for every STAFF member too.
 *
 * Each fetch now has its own catch: a failing /users leaves the project list
 * intact (and vice versa). Pure (no React, no module-level api) so
 * lib/kanban-filter-fetch.test.ts can drive it with a stubbed GET, including
 * the 403 case, without network.
 */

export type FilterGet = (
  path: string,
  config?: { params?: Record<string, unknown> },
) => Promise<{ data: any }>;

export interface KanbanFilterData {
  projects: unknown[];
  users: unknown[];
  projectsFailed: boolean;
  usersFailed: boolean;
}

export async function fetchKanbanFilterData(get: FilterGet): Promise<KanbanFilterData> {
  let projects: unknown[] = [];
  let projectsFailed = false;
  try {
    const res = await get("/projects", { params: { page: 1, limit: 1000 } });
    projects = res.data?.projects || res.data?.data || res.data || [];
  } catch {
    projectsFailed = true;
  }

  let users: unknown[] = [];
  let usersFailed = false;
  try {
    const res = await get("/users", { params: { page: 1, limit: 1000 } });
    users = res.data?.data || res.data || [];
  } catch {
    usersFailed = true;
  }

  return { projects, users, projectsFailed, usersFailed };
}
