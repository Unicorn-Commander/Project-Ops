import { viewerKind } from './document-viewer-kind.ts';

interface PreviewUrlDocument {
  id: string;
  mimeType: string;
  fileName: string;
}

interface PreviewUrlFetchers {
  presignedUrl: (documentId: string) => Promise<string>;
  blobUrl: (documentId: string) => Promise<string>;
}

export async function previewUrlForDocument(
  doc: PreviewUrlDocument,
  fetchers: PreviewUrlFetchers,
  publicStorageOrigin?: string,
): Promise<string | null> {
  const kind = viewerKind(doc.mimeType, doc.fileName);
  if (kind === 'download') return null;
  if (kind !== 'office') return fetchers.blobUrl(doc.id);
  if (!publicStorageOrigin) return null;

  // External viewers fetch the file themselves. Use only the explicitly
  // configured public HTTPS origin before handing off a signed URL.
  try {
    const origin = new URL(publicStorageOrigin);
    if (origin.protocol !== 'https:') return null;
    const url = new URL(await fetchers.presignedUrl(doc.id));
    if (url.origin === origin.origin && !url.username && !url.password) return url.href;
  } catch {
    // A missing or invalid viewer URL leaves the backend download available.
  }
  return null;
}
