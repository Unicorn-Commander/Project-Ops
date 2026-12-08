/**
 * PO-OFFICE-PREVIEW-1: which URL a document preview gets. The external
 * Office/Google viewers fetch the file themselves, so an Office document
 * must get the short-lived presigned https URL from
 * GET /documents/:id/download-url; a blob: URL made in the browser is
 * unreachable for a remote viewer and renders a blank preview. Every other
 * inline viewer keeps the authenticated blob path. The fetchers are injected
 * so the routing is a pure function, unit-testable without React or a DOM.
 */
import { viewerKind } from './document-viewer-kind.ts';

export interface PreviewUrlDocument {
  id: string;
  mimeType: string;
  fileName: string;
}

export interface PreviewUrlFetchers {
  presignedUrl: (documentId: string) => Promise<string>;
  blobUrl: (documentId: string) => Promise<string>;
}

export async function previewUrlForDocument(
  doc: PreviewUrlDocument,
  fetchers: PreviewUrlFetchers,
): Promise<string> {
  if (viewerKind(doc.mimeType, doc.fileName) === 'office') {
    return fetchers.presignedUrl(doc.id);
  }
  return fetchers.blobUrl(doc.id);
}
