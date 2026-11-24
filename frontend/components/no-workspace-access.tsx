"use client";

import { useRouter, usePathname } from "next/navigation";
import { Building2, LogOut } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useAuthStore } from "@/lib/store";
import { loginRedirectHref } from "@/lib/login-redirect";
import {
  NO_WORKSPACE_ACCESS_NOTICE,
  clearNoWorkspaceAccess,
  opsCenterPlanHref,
} from "@/lib/no-workspace-access";

/**
 * Full-page state shown in place of the dashboard content when the caller has
 * signed in but has NO workspace membership: the backend refuses every
 * workspace request with 403 `no_workspace_access`, so the page would
 * otherwise render as a wall of 403s. This is the one screen for that case:
 * a clear title, one sentence with the next step, an Ops-Center plan link
 * when the build was given an Ops-Center origin, and a Sign out button.
 *
 * Sign out uses the same dance as the dashboard user menu (drop the token,
 * go to the login page) and additionally clears the in-memory flag so the
 * next user never inherits "No workspace yet".
 */
export function NoWorkspaceAccess() {
  const router = useRouter();
  const pathname = usePathname();
  const { logout } = useAuthStore();

  const planHref = opsCenterPlanHref(
    process.env.NEXT_PUBLIC_OPS_CENTER_URL,
  );

  const handleSignOut = () => {
    clearNoWorkspaceAccess();
    logout();
    router.push(loginRedirectHref(pathname));
  };

  return (
    <div
      role="alert"
      className="mx-auto mt-16 flex max-w-lg flex-col items-center gap-4 rounded-lg border bg-card p-8 text-center shadow-sm"
    >
      <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        <Building2 className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
      </span>
      <h1 className="text-xl font-semibold">{NO_WORKSPACE_ACCESS_NOTICE.title}</h1>
      <p className="text-sm text-muted-foreground">
        {NO_WORKSPACE_ACCESS_NOTICE.message}
      </p>

      <div className="mt-2 flex w-full flex-col gap-2">
        {planHref && (
          <a
            href={planHref}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-muted"
          >
            Check your plan in Ops-Center
          </a>
        )}
        <Button
          variant="outline"
          className="w-full justify-center gap-2"
          onClick={handleSignOut}
        >
          <LogOut className="h-4 w-4" aria-hidden="true" />
          Sign out
        </Button>
      </div>
    </div>
  );
}
