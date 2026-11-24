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
export default function ClientSignupPage() {
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    const fromHash = takeFragmentToken(window.location, window.history);
    if (fromHash) setToken(fromHash);
  }, []);

  return <ClientSignupForm token={token} />;
}
