/**
 * Object-key helpers for Document storage. All workspaces share one MinIO
 * bucket, so object keys are built by the server only.
 */

export const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB in bytes

const SAFE_EXTENSION = /^[a-z0-9]{1,10}$/;

/** Lower-cased extension of a client file name, or 'bin' if not [a-z0-9]{1,10}. */
export function safeExtension(fileName: string | undefined | null): string {
  const name = String(fileName ?? '');
  if (!name.includes('.')) return 'bin';
  const ext = name.split('.').pop()!.toLowerCase();
  return SAFE_EXTENSION.test(ext) ? ext : 'bin';
}
