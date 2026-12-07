/** Return fixed labels only: arbitrary constructor names may contain payload data. */
function errorClassLabel(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : '';
  switch (name) {
    case 'PrismaClientKnownRequestError':
      return 'PrismaClientKnownRequestError';
    case 'PrismaClientUnknownRequestError':
      return 'PrismaClientUnknownRequestError';
    case 'PrismaClientValidationError':
      return 'PrismaClientValidationError';
    case 'PrismaClientInitializationError':
      return 'PrismaClientInitializationError';
    case 'AxiosError':
      return 'AxiosError';
    case 'TimeoutError':
      return 'TimeoutError';
    case 'AbortError':
      return 'AbortError';
    case 'Error':
      return 'Error';
    case 'TypeError':
      return 'TypeError';
    case 'RangeError':
      return 'RangeError';
    default:
      return 'OtherError';
  }
}

/** Bounded diagnostics: never read an exception's message, stack or Prisma meta. */
export function webhookErrorMetadata(error: unknown): string {
  const errorClass = errorClassLabel(error);
  const code = (error as { code?: unknown } | null)?.code;
  const prismaCode = typeof code === 'string' && /^P\d{4}$/.test(code) ? code : undefined;
  return `class=${errorClass}${prismaCode ? `, code=${prismaCode}` : ''}`;
}
