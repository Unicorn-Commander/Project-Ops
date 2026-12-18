/**
 * PO-HTML-1: which viewer a document upload gets, decided from its mime type
 * and file name. Kept as a pure, dependency-free function so the security
 * routing (never render a script-capable type inline) is unit-testable without
 * React. The modal maps each kind to exactly one branch.
 */

export type ViewerKind = 'pdf' | 'image' | 'office' | 'csv' | 'markdown' | 'text' | 'download';

const WORD = [
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];
const EXCEL = [
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];
const POWERPOINT = [
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
];
const OFFICE_EXTENSION = /\.(doc[bmx]?|dot[mx]?|xls[bmx]?|xlt[mx]?|xlam?|ppt[mx]?|pot[mx]?|pps[mx]?|ppam?|sld[mx]|thmx)$/i;

/**
 * Types a browser renders as a script-capable document. Storage is a different
 * origin but the SAME SITE as the app, so an inline HTML/SVG frame could read
 * the site's cookies and call the app's APIs: these are never shown inline,
 * whatever branch the rest of the logic would pick — they get the download card.
 */
const SCRIPTABLE = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);

export function viewerKind(mimeType: string, fileName: string): ViewerKind {
  const mime = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  const name = String(fileName ?? '');
  if (SCRIPTABLE.has(mime)) return 'download';
  // The backend serves CSV as an octet-stream attachment.
  if (mime === 'text/csv' || /\.csv$/i.test(name)) return 'csv';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (WORD.includes(mime) || EXCEL.includes(mime) || POWERPOINT.includes(mime)) return 'office';
  if ((!mime || mime === 'application/octet-stream') && OFFICE_EXTENSION.test(name)) return 'office';
  if (mime === 'text/markdown' || /\.(md|markdown)$/i.test(name)) return 'markdown';
  if (mime.startsWith('text/')) return 'text';
  return 'download';
}
