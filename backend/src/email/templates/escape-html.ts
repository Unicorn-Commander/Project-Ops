/**
 * Shared HTML-escape helper for email templates.
 *
 * Interpolated, user-influenced strings (names, titles, free text) MUST pass
 * through this before being placed in the HTML body or an attribute, otherwise
 * a crafted value (e.g. a task title) can inject markup into the email.
 * Mirrors the helper already used by notification.template.ts.
 */
export function esc(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
