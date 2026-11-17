"use client";

import { Building2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/components/workspace-provider";
import { workspaceLockNotice, type WorkspaceLock } from "@/lib/workspace-lock";

/**
 * Full-page notice shown in place of the dashboard content when the active
 * workspace is suspended or archived. The backend refuses every workspace
 * request with a stable code, so the page would otherwise render empty lists
 * with no explanation. If the user has another ACTIVE workspace (a membership
 * the switcher lists), they can switch to it from here.
 */
export function WorkspaceLockNotice({ lock }: { lock: WorkspaceLock }) {
  const { workspaces, activeWorkspaceId, switchWorkspace } = useWorkspace();
  const notice = workspaceLockNotice(lock.code);
  // The other memberships the caller still has. The list comes from
  // /auth/profile, which the backend keeps answering while a workspace is
  // suspended, so this is the switcher list without the locked one.
  const alternatives = workspaces.filter((ws) => ws.workspaceId !== activeWorkspaceId);

  return (
    <div
      role="alert"
      className="mx-auto mt-16 flex max-w-lg flex-col items-center gap-4 rounded-lg border bg-card p-8 text-center shadow-sm"
    >
      <h1 className="text-xl font-semibold">{notice.title}</h1>
      <p className="text-sm text-muted-foreground">{notice.message}</p>

      {alternatives.length > 0 && (
        <div className="mt-2 flex w-full flex-col gap-2">
          <p className="text-sm font-medium">Switch to another workspace</p>
          {alternatives.map((ws) => (
            <Button
              key={ws.workspaceId}
              variant="outline"
              className="w-full justify-start gap-2"
              onClick={() => switchWorkspace(ws.workspaceId)}
            >
              <Building2 className="h-4 w-4" aria-hidden="true" />
              <span className="truncate">{ws.displayName}</span>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
