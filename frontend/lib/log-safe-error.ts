import { isAxiosError } from 'axios';

/**
 * PO-LOGLEAK-1 (PO-LL-2): a raw axios error must never be passed to
 * console.*. Its config.url can be a presigned MinIO upload URL (the
 * signature and credential ride in the query string) and, for every call
 * made through the shared api instance, config.headers carries the
 * `Authorization: Bearer <JWT>` header. Sentry's console instrumentation
 * turns console.error output into breadcrumbs, so a logged raw axios error
 * can ship both to the error tracker.
 *
 * logSafeError renders an error as message + HTTP status only; it never
 * touches config, headers or the response body.
 */
export function logSafeError(error: unknown): string {
  if (isAxiosError(error)) {
    const message = error.message || 'Request failed';
    const status = error.response?.status;
    return status ? `${message} (HTTP ${status})` : message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
