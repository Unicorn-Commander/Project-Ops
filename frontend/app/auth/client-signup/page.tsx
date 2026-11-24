"use client";

import { useEffect, useState } from "react";
import { ClientSignupForm } from "@/components/auth/client-signup-form";
import { takeFragmentToken } from "@/lib/client-signup-token";

/**
 * Client-portal signup for new invitation emails:
 * /auth/client-signup#token=... (PO157-R2-B3-1). The fragment never reaches a
 * server; the page reads it once, clears it from the address bar, and the
 * form POSTs the token in the body.
 */
// PO157-R3-P3-3: take the token as soon as this module loads in the browser,
// before hydration, so the #token= fragment leaves the address bar as early as
// the page can run any code. The effect below hands it to React state (doing
// it in the initial state would make the server and client render differ).
let earlyToken: string | null =
  typeof window === "undefined" ? null : takeFragmentToken(window.location, window.history);

export default function ClientSignupPage() {
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    const fromHash = earlyToken ?? takeFragmentToken(window.location, window.history);
    earlyToken = null;
    if (fromHash) setToken(fromHash);
  }, []);

  return <ClientSignupForm token={token} />;
}
