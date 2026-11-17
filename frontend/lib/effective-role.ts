/**
 * The caller's EFFECTIVE app role inside the active workspace.
 *
 * `user.role` is the GLOBAL role (one value for every workspace). An
 * Ops-Center org OWNER is no longer a global ADMIN at sign-in: they are STAFF
 * globally and carry their authority in the workspace membership (`OWNER`).
 * The backend mirrors this rule (backend/src/common/workspace/effective-role.ts)
 * in RolesGuard, so what this returns is what the API will accept.
 *
 *  - a global ADMIN stays ADMIN (instance operators);
 *  - a CLIENT is never raised;
 *  - OWNER / ADMIN membership -> ADMIN; MANAGER membership -> MANAGER;
 *  - anything else keeps the global role.
 */
export type AppRole = "ADMIN" | "MANAGER" | "STAFF" | "CLIENT";

const RANK: Record<AppRole, number> = { CLIENT: 0, STAFF: 1, MANAGER: 2, ADMIN: 3 };

function isAppRole(value: unknown): value is AppRole {
  return typeof value === "string" && value in RANK;
}

export function effectiveRole(
  globalRole: string | null | undefined,
  workspaceRole: string | null | undefined,
): AppRole | undefined {
  if (!isAppRole(globalRole)) return undefined;
  if (globalRole === "ADMIN" || globalRole === "CLIENT") return globalRole;
  let raised: AppRole | null = null;
  if (workspaceRole === "OWNER" || workspaceRole === "ADMIN") raised = "ADMIN";
  else if (workspaceRole === "MANAGER") raised = "MANAGER";
  if (raised && RANK[raised] > RANK[globalRole]) return raised;
  return globalRole;
}

export function isManagerOrAdmin(role: string | null | undefined): boolean {
  return role === "ADMIN" || role === "MANAGER";
}
