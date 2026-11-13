"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { resolveLandingTarget } from "@/lib/landing-redirect";

/**
 * AuthedRedirect — sends a signed-in visitor who lands on the marketing root
 * straight to the app's default screen, with no click.
 *
 * It reads the existing session from localStorage (the same source AuthProvider
 * hydrates from) and renders nothing, so a signed-out visitor sees the
 * marketing page exactly as before and there is no hydration mismatch. Only the
 * root is affected; deep links keep opening their own screen.
 */
export function AuthedRedirect() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const target = resolveLandingTarget(pathname ?? "/", {
      hasToken: !!localStorage.getItem("access_token"),
      hasUser: !!localStorage.getItem("user"),
    });
    if (target) router.replace(target);
  }, [pathname, router]);

  return null;
}
