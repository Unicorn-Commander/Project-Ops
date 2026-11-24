import { redirect } from "next/navigation";
import { clientSignupFragmentHref } from "@/lib/client-signup-token";

/**
 * Older invitation emails linked here. Redirect to the signup page with the
 * token in the URL fragment, so the token leaves the path from here on
 * (PO157-R2-B3-1).
 */
export default async function ContactSignupRedirect({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  redirect(clientSignupFragmentHref(token));
}
