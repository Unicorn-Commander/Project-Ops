/** Bounded diagnostics: never read an exception's message, stack or Prisma meta. */
export function webhookErrorMetadata(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : '';
  const errorClass = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'UnknownError';
  const code = (error as { code?: unknown } | null)?.code;
  const prismaCode = typeof code === 'string' && /^P\d{4}$/.test(code) ? code : undefined;
  return `class=${errorClass}${prismaCode ? `, code=${prismaCode}` : ''}`;
}
