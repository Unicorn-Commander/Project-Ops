'use client';

interface PDFViewerProps {
  fileUrl: string;
}

export function PDFViewer({ fileUrl }: PDFViewerProps) {
  return (
    <div className="w-full h-full">
      {/* PO-HTML-1: not sandboxed on purpose. Chrome will not render its
          built-in PDF viewer inside a sandboxed frame. The file is served as
          application/pdf with nosniff (#147), so it runs no page script in our
          origin; script-capable types never reach this branch (viewerKind). */}
      <iframe
        src={fileUrl}
        className="w-full h-full border-0"
        title="PDF Document"
      />
    </div>
  );
}
