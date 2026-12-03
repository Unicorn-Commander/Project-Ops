"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { usePathname, useRouter } from "next/navigation";

import { useWorkspace } from "@/components/workspace-provider";
import { useAuthStore } from "@/lib/store";
import { getAllOrganizations, type Organization } from "@/lib/organizations-api";
import { CLIENT_PARAM, clientStorageKey, initialClientPick } from "@/lib/client-filter";
import { invalidateClientList, loadClientList } from "@/lib/client-list-cache";
import { getStoredWorkspaceId } from "@/lib/workspace";

// F11b: seed the pick synchronously (useState initializer below) so the first
// client-filtered request of a page load already carries it. Seeding only in
// the effect below made that first request go out UNFILTERED, immediately
// followed by a second, filtered one. URL wins over storage (same rule as the
// effect); the effect still re-validates the seed against the client list, so
// a stale or foreign pick is dropped exactly as before. The first paint is
// identical on server and client (the switcher renders "All clients" until
// the client list loads, whatever the pick is), so the synchronous seed does
// not introduce a hydration mismatch.
function seedClientPick(): string | null {
  if (typeof window === "undefined") return null;
  const workspaceId = getStoredWorkspaceId();
  const fromStorage = workspaceId
    ? window.localStorage.getItem(clientStorageKey(workspaceId))
    : null;
  return initialClientPick(window.location.search, fromStorage);
}

interface ClientContextValue {
  clients: Organization[];
  activeClientId: string | null;
  isLoading: boolean;
  setClient: (organizationId: string | null) => void;
  refreshClients: () => void;
}

const ClientContext = createContext<ClientContextValue | undefined>(undefined);

export function ClientProvider({ children }: { children: ReactNode }) {
  const { activeWorkspaceId } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  // N2 r2: the cache key includes the signed-in user. A client-role login
  // sees fewer organizations than staff, so in a single-page session the
  // next user must never be served the previous user's list for the same
  // workspace id.
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const [clients, setClients] = useState<Organization[]>([]);
  const [activeClientId, setActiveClientId] = useState<string | null>(seedClientPick);
  const [isLoading, setIsLoading] = useState(true);
  // N2: bumping this token (via refreshClients) drops the cached list and
  // re-runs the load effect below without waiting for a navigation.
  const [reloadToken, setReloadToken] = useState(0);

  // Seed the remembered pick (per workspace) and the ?client=<id> URL param.
  // URL wins over storage: a shared link carries the filter explicitly.
  //
    // N2: this effect still runs on every navigation (the pick must be
    // re-validated against the URL on each one), but the LIST itself comes from
    // loadClientList: one request per (user, workspace), served from the cache
    // on navigation, refetched on a workspace switch, a signed-in user change
    // or an explicit refresh.
  useEffect(() => {
    setActiveClientId(null);
    setClients([]);
    if (!isAuthenticated || !activeWorkspaceId) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    // F7: only accept the URL pick when it names a client of THIS workspace's
    // list (validated below once the list loads). The storage pick is likewise
    // per-workspace, so a workspace switch never inherits a foreign pick.
    const fromStorage = window.localStorage.getItem(clientStorageKey(activeWorkspaceId));
    setActiveClientId(fromStorage);
    setIsLoading(true);
    loadClientList(userId, activeWorkspaceId, getAllOrganizations)
      .then((list) => {
        if (cancelled) return;
        setClients(list);
        setIsLoading(false);
        const fromUrl = new URLSearchParams(window.location.search).get(CLIENT_PARAM);
        const ids = new Set(list.map((c) => c.id));
        if (fromUrl && ids.has(fromUrl)) {
          setActiveClientId(fromUrl);
        } else {
          // r2 F7: a stale ?client= (another workspace's id, a shared link, or
          // a deleted client) is dropped: clear the pick, remove the per-workspace
          // storage entry, and strip the param from the URL so client-filtered
          // pages do not all 404 under a dead pick.
          if (fromUrl) {
            window.localStorage.removeItem(clientStorageKey(activeWorkspaceId));
            const params = new URLSearchParams(window.location.search);
            params.delete(CLIENT_PARAM);
            const qs = params.toString();
            router.replace(`${pathname}${qs ? `?${qs}` : ""}`);
          }
          setActiveClientId((prev) => (prev && ids.has(prev) ? prev : null));
        }
      })
      .catch(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, userId, activeWorkspaceId, pathname, router, reloadToken]);

  // N2: explicit refresh — drop the cached list and refetch for the current
  // workspace (e.g. after creating or renaming a client).
  const refreshClients = useCallback(() => {
    invalidateClientList();
    setReloadToken((token) => token + 1);
  }, []);

  const setClient = useCallback(
    (organizationId: string | null) => {
      setActiveClientId(organizationId);
      if (activeWorkspaceId) {
        if (organizationId) {
          window.localStorage.setItem(clientStorageKey(activeWorkspaceId), organizationId);
        } else {
          window.localStorage.removeItem(clientStorageKey(activeWorkspaceId));
        }
      }
      // Reflect in the URL so the pick is shareable; keep the rest of the query
      // intact. Router (not window.history) so Next re-renders dependents.
      const params = new URLSearchParams(window.location.search);
      if (organizationId) {
        params.set(CLIENT_PARAM, organizationId);
      } else {
        params.delete(CLIENT_PARAM);
      }
      const qs = params.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ""}`);
    },
    [activeWorkspaceId, pathname, router],
  );

  const value = useMemo<ClientContextValue>(
    () => ({ clients, activeClientId, isLoading, setClient, refreshClients }),
    [clients, activeClientId, isLoading, setClient, refreshClients],
  );

  return <ClientContext.Provider value={value}>{children}</ClientContext.Provider>;
}

export function useClient(): ClientContextValue {
  const context = useContext(ClientContext);
  if (!context) {
    throw new Error("useClient must be used within a ClientProvider");
  }
  return context;
}
