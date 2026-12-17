"use client";

import { useState, type FormEvent } from "react";
import { Building2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/use-toast";
import { useWorkspace } from "@/components/workspace-provider";
import { cleanWorkspaceName, shouldPromptWorkspaceName } from "@/lib/workspace-name-prompt";
import { renameWorkspace } from "@/lib/workspaces-api";
import { workspaceRenameFailureCopy } from "@/lib/workspace-rename-error";
import { logSafeError } from "@/lib/log-safe-error";
import { logger } from "@/lib/logger";

/**
 * Banner above the dashboard content asking an OWNER or ADMIN to name a
 * workspace that was created without an organization name. Disappears once
 * the workspace is renamed (the refreshed switcher entry drops `needsName`).
 */
export function WorkspaceNamePrompt() {
  const { activeWorkspace, addWorkspace, refreshWorkspaces } = useWorkspace();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  if (!activeWorkspace || !shouldPromptWorkspaceName(activeWorkspace)) return null;

  const cleaned = cleanWorkspaceName(name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!cleaned) return;
    setSaving(true);
    try {
      const renamed = await renameWorkspace(activeWorkspace.workspaceId, cleaned);
      addWorkspace({ ...activeWorkspace, ...renamed, needsName: false });
      await refreshWorkspaces();
      toast({ title: "Workspace named", description: `This workspace is now ${renamed.displayName}.` });
    } catch (e: unknown) {
      // PO-FIRST-SEEN-BATCH-1: never echo the backend message verbatim (e.g.
      // the minimum-role refusal when access changed before the save). Mapped
      // name-specific copy in the toast; raw detail in the console log.
      const detail = (e as { response?: { data?: { message?: unknown } } })
        ?.response?.data?.message;
      logger.error(
        "workspace rename failed: " +
          logSafeError(e) +
          (typeof detail === "string" && detail ? ` (server detail: ${detail})` : ""),
      );
      toast({
        title: "Could not rename the workspace",
        description: workspaceRenameFailureCopy(e),
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      aria-labelledby="workspace-name-prompt-title"
      className="mb-4 flex flex-col gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-sm sm:flex-row sm:items-end"
    >
      <Building2 className="hidden h-4 w-4 shrink-0 text-foreground/60 sm:mb-2.5 sm:block" aria-hidden="true" />
      <div className="flex-1 space-y-1">
        <p id="workspace-name-prompt-title" className="font-semibold">
          Name your workspace
        </p>
        <p className="text-xs text-muted-foreground">
          We did not receive your organization&apos;s name, so this workspace is still called{" "}
          <span className="font-medium">{activeWorkspace.displayName}</span>. Give it a name everyone here will recognize.
        </p>
        <Label htmlFor="workspace-name-input" className="sr-only">
          Workspace name
        </Label>
        <Input
          id="workspace-name-input"
          value={name}
          maxLength={120}
          placeholder="e.g. Acme Studio"
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <Button type="submit" disabled={!cleaned || saving}>
        {saving ? "Saving..." : "Save name"}
      </Button>
    </form>
  );
}
