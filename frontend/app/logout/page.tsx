"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { LOGOUT_STORAGE_KEYS } from "@/lib/logout-page";

/**
 * PO-LOGOUT-PAGE-1: front-channel-capable sign-out page, GET /logout.
 *
 * Keycloak's front-channel logout loads this URL (with sid= and iss= params)
 * in a hidden iframe on our own origin. There is no server session to end —
 * the session is the JWT in localStorage (frontend/lib/store.ts) — so the page
 * clears exactly what useAuthStore.logout() clears and reports "signed out".
 * sid and iss are accepted and ignored on purpose: there is nothing to match.
 *
 * The page must NEVER redirect: a redirect inside a hidden iframe loops, and
 * a signed-out visitor who opens the page top-level must see the confirmation
 * line, not be bounced to sign-in. Non-browser GETs simply receive this 200
 * HTML (Turbopack forbids a route handler at the same path as a page), and
 * the frame-ancestors header comes from next.config.ts headers().
 */
export default function LogoutPage() {
  // The clearance runs exactly once per page load — in a hidden iframe or top
  // level, signed in or already signed out. Server and client render the
  // identical confirmation line below (no state read during render), so a
  // scripted frame reader sees the signed-out state on first paint and
  // hydration never mismatches.
  const clearedRef = useRef(false);

  useEffect(() => {
    if (clearedRef.current) return;
    clearedRef.current = true;
    try {
      for (const key of LOGOUT_STORAGE_KEYS) {
        localStorage.removeItem(key);
      }
      // useAuthStore.logout() also drops the selected/cached workspace so the
      // next user never inherits it (frontend/lib/store.ts:32). The key
      // mirrors lib/workspace.ts; the two must stay in sync (the test
      // asserts both spellings).
      localStorage.removeItem("projectops.activeWorkspaceId");
      // Defensive: drop the same cookies navigation-auth-redirect.ts clears on
      // a refused sign-in navigation (backend/src/common/filters/
      // navigation-auth-redirect.ts: SESSION_COOKIES = [
      // "__Host-po_kc_state", "po_session"]). A browser cannot clear HttpOnly
      // cookies, so this covers the non-HttpOnly case and documents parity.
      document.cookie = "__Host-po_kc_state=; Path=/; Max-Age=0";
      document.cookie = "po_session=; Path=/; Max-Age=0";
    } catch {
      // Storage or cookie access can throw (opaque origin, private mode). The
      // page still confirms signed out; nothing on this origin re-reads the
      // keys after they are cleared.
    }
  }, []);

  return (
    <main className="mu-canvas flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-lg font-medium">You are signed out of Project-Ops.</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          <Link href="/auth/login" className="text-primary hover:underline">
            Sign in again
          </Link>
        </p>
      </div>
    </main>
  );
}
