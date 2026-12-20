/**
 * PO-UPLOAD-ACCEPT-LIST-1: ONE shared list drives the document upload
 * picker's accept attribute, the "Supported" label text and validateFile's
 * client-side type check. Before this, the label said PDF/DOC/DOCX/JPG/PNG
 * while validateFile also allowed TXT, CSV, XLS and XLSX, so a dropped .txt
 * was accepted despite the label. The fix names ALL of them in the label:
 * this list is exactly the set validateFile admitted before this change
 * (F415-1), so the lane neither widens nor narrows what users can upload.
 *
 * The backend POST /documents/upload route does NOT use an allow-list: it
 * refuses a deny-list of browser-rendered types only (DANGEROUS_MIME and
 * DANGEROUS_EXTENSIONS in backend/src/documents/document-keys.ts, the
 * PO-147-F3 decision). This list is the set the UI advertises and picks;
 * document-upload-allowlist.test.ts asserts every type named here is one
 * the server accepts (none of it appears in the server deny-list), so the
 * picker, the label and the server stay in agreement. Widening or narrowing
 * the server's own check is a separate decision.
 */

export interface DocumentUploadType {
  /** Display name, exactly as the label lists it. */
  name: string;
  /** The file.type a browser reports for this kind of file. */
  mime: string;
  /** Dot-lowercase extensions the picker accepts for this type. */
  extensions: readonly string[];
}

export const DOCUMENT_UPLOAD_TYPES: readonly DocumentUploadType[] = [
  { name: 'PDF', mime: 'application/pdf', extensions: ['.pdf'] },
  { name: 'DOC', mime: 'application/msword', extensions: ['.doc'] },
  {
    name: 'DOCX',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extensions: ['.docx'],
  },
  { name: 'XLS', mime: 'application/vnd.ms-excel', extensions: ['.xls'] },
  {
    name: 'XLSX',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extensions: ['.xlsx'],
  },
  { name: 'JPG', mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] },
  { name: 'PNG', mime: 'image/png', extensions: ['.png'] },
  { name: 'TXT', mime: 'text/plain', extensions: ['.txt'] },
  { name: 'CSV', mime: 'text/csv', extensions: ['.csv'] },
] as const;

/** The file input's accept attribute, built from the shared list. */
export const DOCUMENT_UPLOAD_ACCEPT = DOCUMENT_UPLOAD_TYPES.flatMap((t) => t.extensions).join(',');

/** The label's "Supported" text, built from the shared list. */
export const DOCUMENT_UPLOAD_LABEL = DOCUMENT_UPLOAD_TYPES.map((t) => t.name).join(', ');

/** The client-side validator's mime allow-list, built from the shared list. */
export const DOCUMENT_UPLOAD_MIME_TYPES: readonly string[] = DOCUMENT_UPLOAD_TYPES.map(
  (t) => t.mime,
);
