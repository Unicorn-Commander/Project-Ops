import { viewerKind } from './document-viewer-kind.ts';

interface PreviewUrlDocument {
  id: string;
  mimeType: string;
  fileName: string;
}

export async function previewUrlForDocument(
  doc: PreviewUrlDocument,
  fetchBlobUrl: (documentId: string) => Promise<string>,
): Promise<string | null> {
  const kind = viewerKind(doc.mimeType, doc.fileName);
  if (kind === 'download' || kind === 'office' || kind === 'csv') return null;
  return fetchBlobUrl(doc.id);
}
