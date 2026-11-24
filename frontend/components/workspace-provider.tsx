"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import api from "@/lib/api";
import { logger } from "@/lib/logger";
import { useAuthStore } from "@/lib/store";
import {
  clearWorkspaceLock,
  getWorkspaceLock,
  lockShownFor,
  reconcileWorkspaceLock,
  subscribeWorkspaceLock,
  type WorkspaceLock,
} from "@/lib/workspace-lock";
import {
  WORKSPACE_HEADER_NAME,
  clearWorkspaceStorage,
  clearStoredWorkspaceId,
  getStoredWorkspaceId,
  getStoredWorkspaces,
  resolveActiveWorkspaceId,
  setStoredWorkspaceId,
  setStoredWorkspaces,
  type WorkspaceMembership,
} from "@/lib/workspace";
import {
  clearNoWorkspaceAccess,
  getNoWorkspaceAccess,
  subscribeNoWorkspaceAccess,
} from "@/lib/no-workspace-access";

interface WorkspaceContextValue {
  workspaces: WorkspaceMembership[];
  activeWorkspaceId: string | null;
  activeWorkspace: WorkspaceMembership | null;
  isLoading: boolean;
  /**
   * Set when the backend refused the active workspace as suspended or archived
   * (403 `workspace_suspended` / `workspace_archived`). The dashboard shows a
   * full-page notice instead of empty lists. Cleared on switch and sign-out.
   */
  workspaceLock: WorkspaceLock | null;
  switchWorkspace: (workspaceId: string) => void;
  /**
   * Re-fetch the caller's memberships from `/auth/profile` and re-seed the
   * switcher. Returns the fresh list. Used after creating/joining a workspace
   * or changing one's own membership so the switcher reflects it without a full
   * page reload.
   */
  refreshWorkspaces: () => Promise<WorkspaceMembership[]>;
  /**
   * Optimistically add (or replace) a membership in the switcher — e.g. right
   * after `POST /workspaces` returns the new workspace — so it appears
   * instantly, ahead of the next `/auth/profile` round-trip.
   */
  addWorkspace: (workspace: WorkspaceMembership) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | undefined>(
  undefined,
);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isAuthInitialized = useAuthStore((state) => state.isInitialized);

  // Start EMPTY so the first client render matches the server render (which has
  // no localStorage) — seeding from localStorage in the `useState` initializer
  // ran during render and made the switcher appear on the client but not the
  // server, a hydration mismatch (React #418) in the always-rendered top bar.
  // We re-seed from the localStorage cache in a mount effect below (still
  // synchronous, still ahead of the `/auth/profile` round-trip), so the switcher
  // paints from cache immediately after hydration.
  const [workspaces, setWorkspaces] = useState<WorkspaceMembership[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(true);

  // Seed from the localStorage cache once, after mount. Runs before the
  // `/auth/profile` fetch (which then overwrites with the authoritative list),
  // so the switcher still renders instantly from cache on reload — just on the
  // client only, where localStorage actually exists.
  useEffect(() => {
    const cached = getStoredWorkspaces();
    if (cached.length > 0) {
      setWorkspaces(cached);
    }
    const storedId = getStoredWorkspaceId();
    if (storedId) {
      setActiveWorkspaceId(storedId);
    }
  }, []);

  // Fetch `/auth/profile` (which carries `workspaces[]`), re-seed state +
  // storage, and re-resolve the active workspace. Shared by the auth-state
  // hydration effect and the public `refreshWorkspaces()`.
  const loadWorkspaces = useCallback(async (): Promise<
    WorkspaceMembership[]
  > => {
    const response = await api.get("/auth/profile");
    const next: WorkspaceMembership[] = Array.isArray(
      response.data?.workspaces,
    )
      ? response.data.workspaces
      : [];
    setWorkspaces(next);
    setStoredWorkspaces(next);

    // A non-empty workspace list is proof the user now has access; drop the
    // in-memory "no workspace" flag so the full-page state never outlives a
    // real membership (e.g. after an invite is accepted on another device).
    if (next.length > 0) {
      clearNoWorkspaceAccess();
    }

    const resolved = resolveActiveWorkspaceId(next, getStoredWorkspaceId());
    setActiveWorkspaceId(resolved);
    // A lock recorded before the profile resolved may name a workspace that is
    // no longer active; drop it so the notice cannot stick on the wrong one.
    const lock = getWorkspaceLock();
    if (lock && !reconcileWorkspaceLock(lock, resolved)) {
      clearWorkspaceLock();
    }
    if (resolved) {
      setStoredWorkspaceId(resolved);
    } else {
      clearStoredWorkspaceId();
    }
    return next;
  }, []);

  // Hydrate / clear memberships in response to the auth state. When
  // authenticated we re-fetch `/auth/profile`; when logged out we drop
  // everything from memory + storage so the next user never inherits the
  // previous selection.
  useEffect(() => {
    let cancelled = false;

    // AuthProvider restores the user after mount. An initial false value is
    // not a logout and must not erase the remembered workspace.
    if (!isAuthInitialized) return;

    if (!isAuthenticated) {
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      clearWorkspaceStorage();
      clearWorkspaceLock();
      clearNoWorkspaceAccess();
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    loadWorkspaces()
      .catch((error) => {
        // A failed profile fetch must not wedge the app — fall back to whatever
        // was cached in localStorage (already seeded into state).
        if (!cancelled) {
          logger.warn(
            "⚠️ WorkspaceProvider: failed to load /auth/profile",
            error,
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, isAuthInitialized, loadWorkspaces]);

  // Public refresh: a thin wrapper that swallows nothing (callers may want to
  // surface an error toast) but never throws the app into an unhandled state.
  const refreshWorkspaces = useCallback(async (): Promise<
    WorkspaceMembership[]
  > => {
    try {
      return await loadWorkspaces();
    } catch (error) {
      logger.warn("⚠️ WorkspaceProvider: refreshWorkspaces failed", error);
      return workspaces;
    }
  }, [loadWorkspaces, workspaces]);

  // Optimistic insert: append or replace by workspaceId, persist, and keep the
  // current active selection (creating a workspace doesn't auto-switch).
  const addWorkspace = useCallback((workspace: WorkspaceMembership) => {
    setWorkspaces((current) => {
      const without = current.filter(
        (ws) => ws.workspaceId !== workspace.workspaceId,
      );
      const next = [...without, workspace];
      setStoredWorkspaces(next);
      return next;
    });
  }, []);

  const switchWorkspace = useCallback(
    (workspaceId: string) => {
      const match = workspaces.find((ws) => ws.workspaceId === workspaceId);
      if (!match) {
        return;
      }
      clearWorkspaceLock();
      setActiveWorkspaceId(workspaceId);
      setStoredWorkspaceId(workspaceId);
    },
    [workspaces],
  );

  // The API layer records a lock when a request is refused as suspended or
  // archived. Subscribe so every consumer re-renders when it changes.
  const recordedLock = useSyncExternalStore(
    subscribeWorkspaceLock,
    getWorkspaceLock,
    () => null,
  );
  // A lock applies to the workspace the refused request named, or to no
  // workspace at all when the profile resolved none (the only-workspace-
  // suspended case). Sign-out drops it, so the next user never sees the
  // previous user's notice.
  const workspaceLock =
    isAuthenticated && lockShownFor(recordedLock, activeWorkspaceId)
      ? recordedLock
      : null;

  // SINGLE window.fetch override. axios already carries `X-Workspace-Id` via
  // its request interceptor; this covers any incidental raw fetch (Next.js,
  // third-party libs) and chains the header AFTER any existing Authorization.
  // SSR-guarded and restored on unmount. This is the ONLY window.fetch wrap in
  // the app (blueprint R7 — no double-wrap).
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const originalFetch = window.fetch;

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const workspaceId = getStoredWorkspaceId();
      if (workspaceId) {
        const headers = new Headers(init?.headers ?? {});
        if (!headers.has(WORKSPACE_HEADER_NAME)) {
          headers.set(WORKSPACE_HEADER_NAME, workspaceId);
        }
        init = { ...init, headers };
      }
      return originalFetch(input, init);
    };

    return () => {
      window.fetch = originalFetch;
    };
    // Re-bind when the active workspace changes so a freshly switched id is
    // captured even by callers that read the closure rather than storage.
  }, [activeWorkspaceId]);

  const activeWorkspace = useMemo(
    () =>
      workspaces.find((ws) => ws.workspaceId === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId],
  );

  // Subscribe to the in-memory "no workspace" flag the API response
  // interceptor sets on a 403 `no_workspace_access` refusal. The flag itself
  // is the source of truth for the full-page state; the provider only clears
  // it (see loadWorkspaces) so a user who later gains a workspace never keeps
  // seeing "No workspace yet". Re-renders on change so the dashboard layout
  // swaps to the state as soon as the first refusal arrives.
  useSyncExternalStore(
    subscribeNoWorkspaceAccess,
    getNoWorkspaceAccess,
    () => false,
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      workspaces,
      activeWorkspaceId,
      activeWorkspace,
      isLoading,
      workspaceLock,
      switchWorkspace,
      refreshWorkspaces,
      addWorkspace,
    }),
    [
      workspaces,
      activeWorkspaceId,
      activeWorkspace,
      isLoading,
      workspaceLock,
      switchWorkspace,
      refreshWorkspaces,
      addWorkspace,
    ],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) {
    throw new Error("useWorkspace must be used within a WorkspaceProvider");
  }
  return context;
}
