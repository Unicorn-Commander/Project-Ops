'use client';

interface PDFViewerProps {
  fileUrl: string;
}

export function PDFViewer({ fileUrl }: PDFViewerProps) {
  return (
    <div className="w-full h-full">
      {/* PO-HTML-1: sandboxed. The browser PDF viewer needs allow-scripts to
          render, but never allow-same-origin, so the frame stays origin-isolated
          from the app even though it runs the viewer's own scripts. */}
      <iframe
        src={fileUrl}
        sandbox="allow-scripts"
        className="w-full h-full border-0"
        title="PDF Document"
      />
    </div>
  );
}
