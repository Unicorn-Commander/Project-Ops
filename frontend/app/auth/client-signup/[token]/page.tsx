"use client";

import { useParams } from "next/navigation";
import { ClientSignupForm } from "@/components/auth/client-signup-form";

/**
 * Deprecated link form /auth/client-signup/<token>, kept so invitation emails
 * sent before PO157-R2-B3-1 still open. New emails link to
 * /auth/client-signup#token=... instead. The form still POSTs the token in
 * the body, and next.config.ts sets Referrer-Policy: no-referrer here.
 */
export default function LegacyClientSignupPage() {
  const params = useParams();
  const token = (params?.token as string | undefined) || null;
  return <ClientSignupForm token={token} />;
}
