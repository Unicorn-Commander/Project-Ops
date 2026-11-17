"use client";

import { useWorkspace } from "@/components/workspace-provider";
import { useAuthStore } from "@/lib/store";
import { effectiveRole, type AppRole } from "@/lib/effective-role";

/**
 * The signed-in user's EFFECTIVE app role in the active workspace: the global
 * `user.role` raised by the active workspace membership (OWNER / ADMIN ->
 * ADMIN, MANAGER -> MANAGER). Use this, not `user.role`, to decide what the
 * caller may do in the current workspace; the backend RolesGuard applies the
 * same rule. `undefined` until the user is known.
 */
export function useEffectiveRole(): AppRole | undefined {
  const user = useAuthStore((state) => state.user);
  const { activeWorkspace } = useWorkspace();
  return effectiveRole(user?.role, activeWorkspace?.role);
}
