"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  isSsoAttemptBlocked,
  resolveLandingTarget,
  ssoLoginUrl,
  SSO_ATTEMPT_STORAGE_KEY,
} from "@/lib/landing-redirect";

/**
 * AuthedRedirect — sends a signed-in visitor who lands on the marketing root
 * straight to the app's default screen, with no click.
 *
 * It reads the existing session from localStorage (the same source AuthProvider
 * hydrates from) and renders nothing, so a signed-out visitor sees the
 * marketing page exactly as before and there is no hydration mismatch. Only the
 * root is affected; deep links keep opening their own screen.
 *
 * SSO entry: a first-time visitor arriving from the Ops-Center Apps tile has no
 * local session, so the redirect above never fires. When the URL carries
 * `sso=1` and there is no session, we start the existing "Sign in with SSO"
 * flow right away (a full navigation to the backend Keycloak entry point, since
 * it is cross-origin). A timestamp in sessionStorage caps this at one
 * automatic attempt per 2-minute window, so a visitor who comes back still
 * signed out is not looped and simply sees the page as before.
 */
export function AuthedRedirect() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const ssoRequested =
      new URLSearchParams(window.location.search).get("sso") === "1";
    const ssoAttempted = isSsoAttemptBlocked(
      sessionStorage.getItem(SSO_ATTEMPT_STORAGE_KEY),
      Date.now(),
    );
    const target = resolveLandingTarget(
      pathname ?? "/",
      {
        hasToken: !!localStorage.getItem("access_token"),
        hasUser: !!localStorage.getItem("user"),
      },
      { requested: ssoRequested, attempted: ssoAttempted },
    );
    if (!target) return;
    if (target === ssoLoginUrl()) {
      sessionStorage.setItem(SSO_ATTEMPT_STORAGE_KEY, String(Date.now()));
      window.location.assign(target);
    } else {
      router.replace(target);
    }
  }, [pathname, router]);

  return null;
}
