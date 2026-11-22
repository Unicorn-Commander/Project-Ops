/**
 * Whether the dashboard should prompt the caller to name the active workspace.
 *
 * A workspace created at first sign-in without an organization name gets a
 * placeholder, and the backend marks its switcher entry `needsName`. Only an
 * OWNER or ADMIN of that workspace can rename it, so only they see the prompt.
 */
export function shouldPromptWorkspaceName(
  workspace: { needsName?: boolean; role: string } | null | undefined,
): boolean {
  if (!workspace?.needsName) return false;
  return workspace.role === "OWNER" || workspace.role === "ADMIN";
}

/** Trimmed workspace name, or null when it is blank or over the 120-character limit. */
export function cleanWorkspaceName(input: string): string | null {
  const name = input.trim();
  if (!name || name.length > 120) return null;
  return name;
}
