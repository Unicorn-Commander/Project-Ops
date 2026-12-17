'use client';

import { useEffect, useState } from 'react';

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Download, FileText } from 'lucide-react';
import { PDFViewer } from './pdf-viewer';
import { ImageViewer } from './image-viewer';
import { OfficeViewer } from './office-viewer';
import { MarkdownViewer } from './markdown-viewer';
import { viewerKind } from '@/lib/document-viewer-kind';
import { documentViewUrl } from '@/lib/document-transfer';
import { previewUrlForDocument } from '@/lib/document-preview-url';
import { getDownloadUrl } from '@/lib/upload-service';
import { logSafeError } from '@/lib/log-safe-error';

interface Document {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
}

interface DocumentViewerModalProps {
  document: Document;
  onDownload: () => void;
  onClose: () => void;
}

export function DocumentViewerModal({
  document,
  onDownload,
  onClose,
}: DocumentViewerModalProps) {
  const [fileUrl, setFileUrl] = useState<string | null>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let closed = false;
    let blobUrl: string | undefined;

    previewUrlForDocument(
      document,
      { presignedUrl: getDownloadUrl, blobUrl: documentViewUrl },
      process.env.NEXT_PUBLIC_DOCUMENT_PREVIEW_ORIGIN,
    ).then((url) => {
      if (url?.startsWith('blob:')) blobUrl = url;
      if (closed) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      } else {
        setFileUrl(url);
      }
    }).catch((error: unknown) => {
      if (!closed) {
        console.error('Failed to preview document:', logSafeError(error));
        setFailed(true);
      }
    });

    return () => {
      closed = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [document]);

  // PO-HTML-1: the viewer branch is decided by viewerKind, which refuses to
  // render a script-capable type (text/html, xhtml, svg) inline — those fall
  // through to the download card. See lib/document-viewer-kind.ts.
  const kind = viewerKind(document.mimeType, document.fileName);

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-6xl h-[90vh] p-0 overflow-hidden flex flex-col">
        <DialogHeader className="p-6 pb-4 border-b flex-shrink-0">
          <div className="flex items-center justify-between">
            <DialogTitle className="text-lg font-semibold truncate pr-8">
              {document.fileName}
            </DialogTitle>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={onDownload}>
                <Download className="h-4 w-4 mr-2" />
                Download
              </Button>
            </div>
          </div>
          <DialogDescription className="sr-only">
            Document viewer displaying {document.fileName}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-hidden min-h-0">
          {fileUrl === undefined && (
            <p role="status" className="p-6 text-center text-muted-foreground">
              {failed ? 'Preview unavailable. Download the document to view it.' : 'Loading preview…'}
            </p>
          )}
          {fileUrl && kind === 'pdf' && <PDFViewer fileUrl={fileUrl} />}
          {fileUrl && kind === 'image' && <ImageViewer fileUrl={fileUrl} fileName={document.fileName} />}
          {fileUrl && kind === 'office' && (
            <OfficeViewer fileUrl={fileUrl} fileName={document.fileName} onDownload={onDownload} />
          )}
          {fileUrl && kind === 'markdown' && <MarkdownViewer fileUrl={fileUrl} fileName={document.fileName} />}
          {fileUrl && kind === 'text' && (
            <div className="h-full p-6">
              <iframe
                src={fileUrl}
                sandbox=""
                className="w-full h-full border-0"
                title={document.fileName}
              />
            </div>
          )}
          {fileUrl === null && (
            <div className="flex items-center justify-center h-full">
              <div className="text-center">
                <FileText className="h-16 w-16 mx-auto mb-4 text-muted-foreground/70" />
                <p className="text-muted-foreground mb-2 font-semibold">
                  Preview unavailable
                </p>
                <p className="text-sm text-muted-foreground mb-4">
                  File type: {document.mimeType}
                </p>
                <Button onClick={onDownload}>
                  <Download className="h-4 w-4 mr-2" />
                  Download to view
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
