"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useToast } from "@/components/ui/use-toast";
import api from "@/lib/api";
import {
  Upload,
  FileText,
  Download,
  Trash2,
  File,
  Image,
  FileSpreadsheet,
  Eye,
  FolderOpen,
  Plus,
  HardDrive,
  Files,
} from "lucide-react";
import UploadDocumentsModal from "@/components/modals/upload-documents-modal";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { DocumentViewerModal } from "@/components/documents/document-viewer-modal";
import { iconWellClass } from "@/lib/badge-styles";
import { projectColorClasses } from "@/lib/project-colors";
import { ListToolbar, FilterOption } from "@/components/ui/list-toolbar";
import { compareValues } from "@/lib/list-controls";
import { BulkActionBar, BulkActionButton, useBulkRunner } from "@/components/ui/bulk-action-bar";
import { CheckSquare as CheckSquareIcon } from "lucide-react";
import { ExportCsvButton } from "@/components/ui/export-csv-button";
import { logSafeError } from '@/lib/log-safe-error';
import { getDownloadUrl } from "@/lib/upload-service";
import { previewUrlForDocument } from "@/lib/document-preview-url";

const TYPE_OPTIONS: FilterOption[] = [
  { value: "ALL", label: "All file types" },
  { value: "image", label: "Images", dot: "bg-emerald-500" },
  { value: "pdf", label: "PDFs", dot: "bg-rose-500" },
  { value: "spreadsheet", label: "Spreadsheets", dot: "bg-emerald-500" },
  { value: "other", label: "Other", dot: "bg-zinc-500" },
];

const SORT_OPTIONS = [
  { value: "uploadedAt-desc", label: "Newest first" },
  { value: "uploadedAt-asc", label: "Oldest first" },
  { value: "fileName-asc", label: "Name A–Z" },
  { value: "fileName-desc", label: "Name Z–A" },
  { value: "fileSize-desc", label: "Largest first" },
  { value: "fileSize-asc", label: "Smallest first" },
];

function classifyMime(mimeType: string): string {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.includes("pdf")) return "pdf";
  if (mimeType.includes("spreadsheet") || mimeType.includes("excel")) return "spreadsheet";
  return "other";
}

interface Document {
  id: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  projectId: string;
  uploadedById: string;
  uploadedAt: string;
}

export default function DocumentsPage() {
  const [documents, setDocuments] = useState<Document[]>([]);
  const [totalAvailable, setTotalAvailable] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [filterType, setFilterType] = useState("ALL");
  const [filterProject, setFilterProject] = useState("ALL");
  const [sortBy, setSortBy] = useState("uploadedAt-desc");
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewingDocument, setViewingDocument] = useState<Document | null>(null);
  const [viewingDocumentUrl, setViewingDocumentUrl] = useState<string | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    fetchDocuments();
  }, []);

  const fetchDocuments = async () => {
    try {
      const response = await api.get("/documents?page=1&limit=500");
      setDocuments(response.data.data || []);
      setTotalAvailable(response.data.meta?.total ?? response.data.data?.length ?? 0);
      setLoading(false);
    } catch (error) {
      console.error("Error fetching documents:", logSafeError(error));
      toast({
        title: "Error",
        description: "Failed to load documents",
        variant: "destructive",
      });
      setLoading(false);
    }
  };

  const handleUploadClick = () => {
    setUploadModalOpen(true);
  };

  const handleDownload = async (doc: Document) => {
    try {
      // Use direct download endpoint instead of presigned URL
      const response = await api.get(`/documents/${doc.id}/download`, {
        responseType: 'blob',
      });

      const blob = response.data;
      const url = window.URL.createObjectURL(blob);
      const link = window.document.createElement('a');
      link.href = url;
      link.download = doc.fileName;
      window.document.body.appendChild(link);
      link.click();
      window.document.body.removeChild(link);
      window.URL.revokeObjectURL(url);

      toast({
        title: "Success",
        description: "Download started",
      });
    } catch (error) {
      console.error('Failed to download document:', logSafeError(error));
      toast({
        title: "Error",
        description: "Failed to download document",
        variant: "destructive",
      });
    }
  };

  const handleView = async (doc: Document) => {
    try {
      // PO-OFFICE-PREVIEW-1: Office/Google preview needs the presigned https
      // URL (the external viewer fetches the file itself and cannot reach a
      // blob: URL); every other inline view keeps the authenticated blob path.
      const url = await previewUrlForDocument(doc, {
        presignedUrl: getDownloadUrl,
        blobUrl: async (id) => {
          const response = await api.get(`/documents/${id}/view`, {
            responseType: 'blob',
          });
          return window.URL.createObjectURL(response.data);
        },
      });

      setViewingDocument(doc);
      setViewingDocumentUrl(url);
      setViewerOpen(true);
    } catch (error) {
      console.error('Failed to view document:', logSafeError(error));
      toast({
        title: "Error",
        description: "Failed to view document",
        variant: "destructive",
      });
    }
  };

  const handleCloseViewer = () => {
    setViewerOpen(false);
    // Clean up blob URL after modal closes (a presigned https URL from the
    // Office preview path is not an object URL and must not be revoked).
    if (viewingDocumentUrl && viewingDocumentUrl.startsWith("blob:")) {
      setTimeout(() => {
        window.URL.revokeObjectURL(viewingDocumentUrl);
        setViewingDocumentUrl(null);
        setViewingDocument(null);
      }, 100);
    }
  };

  const handleDelete = async (doc: Document) => {
    if (!confirm(`Are you sure you want to delete "${doc.fileName}"? This action cannot be undone.`)) {
      return;
    }

    try {
      await api.delete(`/documents/${doc.id}`);
      toast({
        title: "Success",
        description: "Document deleted successfully",
      });
      fetchDocuments(); // Refresh the list
    } catch (error) {
      console.error('Failed to delete document:', logSafeError(error));
      toast({
        title: "Error",
        description: "Failed to delete document",
        variant: "destructive",
      });
    }
  };

  const getFileIcon = (mimeType: string) => {
    if (mimeType.startsWith("image/")) {
      return <Image className="h-5 w-5 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />;
    } else if (
      mimeType.includes("spreadsheet") ||
      mimeType.includes("excel")
    ) {
      return <FileSpreadsheet className="h-5 w-5 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />;
    } else if (mimeType.includes("pdf")) {
      return <FileText className="h-5 w-5 text-rose-600 dark:text-rose-400" strokeWidth={1.75} />;
    }
    return <File className="h-5 w-5 text-zinc-600 dark:text-zinc-400" strokeWidth={1.75} />;
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  };

  const projectOptions: FilterOption[] = (() => {
    const seen = new Map<string, string>();
    seen.set("NONE", "No project");
    documents.forEach((d) => {
      if (d.projectId) seen.set(d.projectId, d.projectId.slice(0, 8));
    });
    return [
      { value: "ALL", label: "All projects" },
      ...Array.from(seen.entries()).map(([value, label]) => ({ value, label })),
    ];
  })();

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const bulkDelete = useBulkRunner({
    op: (id: string) => api.delete(`/documents/${id}`),
    label: "Deleted",
    successMessage: (ok, total) => `Deleted ${ok} of ${total} documents`,
    onAfter: async () => {
      setSelectedIds(new Set());
      await fetchDocuments();
    },
  });

  const filteredDocuments = documents
    .filter((doc) => {
      const matchesSearch =
        searchTerm === "" ||
        doc.fileName.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesType = filterType === "ALL" || classifyMime(doc.mimeType) === filterType;
      const matchesProject =
        filterProject === "ALL" ||
        (filterProject === "NONE" ? !doc.projectId : doc.projectId === filterProject);
      return matchesSearch && matchesType && matchesProject;
    })
    .sort((a, b) => {
      const [rawField, dir] = sortBy.split("-") as [string, "asc" | "desc"];
      // Saved views may carry the old "createdAt" sort key — the API field is uploadedAt.
      const field = rawField === "createdAt" ? "uploadedAt" : rawField;
      return compareValues((a as any)[field], (b as any)[field], dir);
    });

  if (loading) {
    // Mirrors the route-level documents/loading.tsx so there's no layout shift
    // between the navigation skeleton and this post-mount fetch skeleton.
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-2">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-4 w-56" />
          </div>
          <Skeleton className="h-9 w-40 rounded-md" />
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <Card key={i} className="p-4">
              <div className="flex items-center gap-3">
                <Skeleton className="h-9 w-9 rounded-md" />
                <div className="space-y-2">
                  <Skeleton className="h-3 w-24" />
                  <Skeleton className="h-6 w-12" />
                </div>
              </div>
            </Card>
          ))}
        </div>
        <Card className="p-4">
          <div className="flex flex-wrap gap-3">
            <Skeleton className="h-10 min-w-[200px] flex-1" />
            <Skeleton className="h-10 w-40" />
            <Skeleton className="h-10 w-40" />
          </div>
        </Card>
        <Card className="space-y-3 p-4">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="h-5 w-5 rounded" />
              <Skeleton className="h-5 w-5 rounded" />
              <Skeleton className="h-4 flex-1" />
              <Skeleton className="hidden h-4 w-16 sm:block" />
              <Skeleton className="hidden h-4 w-20 md:block" />
              <Skeleton className="h-8 w-24 rounded-md" />
            </div>
          ))}
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold text-foreground">Documents</h1>
          <p className="text-muted-foreground mt-1">
            Manage and organize project documents
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ExportCsvButton
            data={filteredDocuments}
            filenameStem="documents"
            dateField={{ label: "Uploaded", get: (d) => d.uploadedAt ?? null }}
            statusField={{
              label: "File type",
              options: TYPE_OPTIONS.filter((t) => t.value !== "ALL").map((t) => ({
                value: t.value,
                label: t.label,
              })),
              get: (d) => classifyMime(d.mimeType ?? ""),
            }}
            buildHeader={() => ["File Name", "Type", "Size (bytes)", "Project ID", "Uploaded"]}
            buildRow={(d) => [
              d.fileName,
              d.mimeType,
              d.fileSize,
              d.projectId ?? "",
              d.uploadedAt ? new Date(d.uploadedAt).toISOString().slice(0, 10) : "",
            ]}
          />
          <Button className="bg-primary hover:bg-primary/90" onClick={handleUploadClick}>
            <Upload className="mr-2 h-4 w-4" />
            Upload Document
          </Button>
        </div>
      </div>

      {/* Stats — match dashboard tinted-icon-well pattern (v1.6.31) */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className={`inline-flex h-9 w-9 items-center justify-center rounded-md ${iconWellClass("blue")}`}>
              <Files className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Total Documents
              </div>
              <div className="text-2xl font-bold leading-tight">{documents.length}</div>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className={`inline-flex h-9 w-9 items-center justify-center rounded-md ${iconWellClass("violet")}`}>
              <HardDrive className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Total Size
              </div>
              <div className="text-2xl font-bold leading-tight">
                {formatFileSize(
                  documents.reduce((acc, doc) => acc + doc.fileSize, 0)
                )}
              </div>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className={`inline-flex h-9 w-9 items-center justify-center rounded-md ${iconWellClass("rose")}`}>
              <FileText className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                PDFs
              </div>
              <div className="text-2xl font-bold leading-tight">
                {documents.filter((d) => d.mimeType.includes("pdf")).length}
              </div>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className={`inline-flex h-9 w-9 items-center justify-center rounded-md ${iconWellClass("emerald")}`}>
              <Image className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Images
              </div>
              <div className="text-2xl font-bold leading-tight">
                {documents.filter((d) => d.mimeType.startsWith("image/")).length}
              </div>
            </div>
          </div>
        </Card>
      </div>

      {/* Toolbar — search + Type + Project filters + sort (v1.6.34). */}
      <ListToolbar
        search={{
          value: searchTerm,
          onChange: setSearchTerm,
          placeholder: "Search documents…",
        }}
        filters={[
          {
            key: "type",
            label: "Type",
            value: filterType,
            onChange: setFilterType,
            options: TYPE_OPTIONS,
          },
          {
            key: "project",
            label: "Project",
            value: filterProject,
            onChange: setFilterProject,
            options: projectOptions,
            hidden: projectOptions.length <= 2,
          },
        ]}
        sort={{
          value: sortBy,
          onChange: setSortBy,
          options: SORT_OPTIONS,
        }}
        views={{
          scope: "documents",
          current: { filterType, filterProject, sortBy },
          onApply: (state) => {
            if (state.filterType !== undefined) setFilterType(state.filterType);
            if (state.filterProject !== undefined) setFilterProject(state.filterProject);
            if (state.sortBy !== undefined) setSortBy(state.sortBy);
          },
        }}
      />

      <p className="text-xs text-muted-foreground">
        {filteredDocuments.length === documents.length
          ? `${documents.length} document${documents.length === 1 ? "" : "s"}`
          : `${filteredDocuments.length} of ${documents.length} documents match`}
        {totalAvailable > documents.length && (
          <span className="ml-2 text-amber-600 dark:text-amber-400">
            · Showing first {documents.length} of {totalAvailable}. Refine filters to narrow further.
          </span>
        )}
      </p>

      {/* Documents List */}
      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-muted/50">
              <tr>
                <th className="pl-4 pr-2 py-3 w-10">
                  <button
                    type="button"
                    onClick={() => {
                      const allSelected =
                        filteredDocuments.length > 0 &&
                        filteredDocuments.every((d) => selectedIds.has(d.id));
                      setSelectedIds((prev) => {
                        if (allSelected) return new Set();
                        const next = new Set(prev);
                        filteredDocuments.forEach((d) => next.add(d.id));
                        return next;
                      });
                    }}
                    className="h-5 w-5 rounded border border-border hover:border-primary inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    aria-label="Select all visible"
                  >
                    {filteredDocuments.length > 0 &&
                      filteredDocuments.every((d) => selectedIds.has(d.id)) && (
                        <CheckSquareIcon className="h-4 w-4 text-primary" strokeWidth={2.5} />
                      )}
                  </button>
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider sm:px-6">
                  File Name
                </th>
                <th className="hidden px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider sm:table-cell">
                  Type
                </th>
                <th className="hidden px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider md:table-cell">
                  Size
                </th>
                <th className="hidden px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider lg:table-cell">
                  Uploaded
                </th>
                <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase tracking-wider sm:px-6">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filteredDocuments.map((doc) => {
                const pc = doc.projectId ? projectColorClasses(doc.projectId) : null;
                const isSelected = selectedIds.has(doc.id);
                return (
                  <tr
                    key={doc.id}
                    className={`group hover:bg-muted/30 transition-colors ${pc ? pc.cardWash : ""} ${isSelected ? "bg-primary/5" : ""}`}
                  >
                    <td className="pl-4 pr-2 py-4 w-10">
                      <button
                        type="button"
                        onClick={() => toggleSelected(doc.id)}
                        className="h-5 w-5 rounded border border-border hover:border-primary inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        aria-label={isSelected ? "Deselect document" : "Select document"}
                      >
                        {isSelected && (
                          <CheckSquareIcon className="h-4 w-4 text-primary" strokeWidth={2.5} />
                        )}
                      </button>
                    </td>
                    <td className={`px-4 py-4 sm:px-6 ${pc ? `border-l-4 ${pc.borderLeft}` : ""}`}>
                      <div className="flex items-center gap-3">
                        {getFileIcon(doc.mimeType)}
                        <span className="min-w-0 truncate text-sm font-medium text-foreground">
                          {doc.fileName}
                        </span>
                      </div>
                    </td>
                    <td className="hidden px-6 py-4 whitespace-nowrap text-sm text-muted-foreground sm:table-cell">
                      {doc.mimeType.includes("/")
                        ? doc.mimeType.split("/")[1].toUpperCase()
                        : doc.mimeType.toUpperCase()}
                    </td>
                    <td className="hidden px-6 py-4 whitespace-nowrap text-sm text-muted-foreground md:table-cell">
                      {formatFileSize(doc.fileSize)}
                    </td>
                    <td className="hidden px-6 py-4 whitespace-nowrap text-sm text-muted-foreground lg:table-cell">
                      {new Date(doc.uploadedAt).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-4 whitespace-nowrap text-right text-sm sm:px-6">
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleView(doc)}
                          title="View document"
                          aria-label={`View ${doc.fileName}`}
                        >
                          <Eye className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleDownload(doc)}
                          title="Download document"
                          aria-label={`Download ${doc.fileName}`}
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleDelete(doc)}
                          title="Delete document"
                          aria-label={`Delete ${doc.fileName}`}
                        >
                          <Trash2 className="h-4 w-4 text-rose-600 dark:text-rose-400" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {filteredDocuments.length === 0 && (
          <div className="p-4">
            <EmptyState
              icon={FolderOpen}
              iconTone="orange"
              title={searchTerm ? "No documents match" : "No documents yet"}
              body={
                searchTerm
                  ? "Try a different search, or clear the filter."
                  : "Upload a file to attach it to a project. Files are shared with your team and clients as needed."
              }
              action={
                !searchTerm && (
                  <Button onClick={() => setUploadModalOpen(true)}>
                    <Plus className="mr-2 h-4 w-4" />
                    Upload document
                  </Button>
                )
              }
              className="border-0"
            />
          </div>
        )}
      </Card>

      {/* Upload Modal - Opens directly without project selection */}
      <UploadDocumentsModal
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        projectId=""
        onUploadComplete={() => {
          setUploadModalOpen(false);
          fetchDocuments();
        }}
      />

      {/* Document Viewer Modal */}
      <DocumentViewerModal
        document={viewingDocument}
        fileUrl={viewingDocumentUrl}
        isOpen={viewerOpen}
        onClose={handleCloseViewer}
      />

      {/* Bulk-action bar (v1.6.41) */}
      <BulkActionBar
        selectedCount={selectedIds.size}
        entityLabel="document"
        onClear={() => setSelectedIds(new Set())}
      >
        <BulkActionButton
          icon={Trash2}
          pending={bulkDelete.pending}
          onClick={() => {
            if (
              window.confirm(
                `Delete ${selectedIds.size} document${selectedIds.size === 1 ? "" : "s"}? This cannot be undone.`,
              )
            ) {
              bulkDelete.run([...selectedIds]);
            }
          }}
          destructive
        >
          Delete
        </BulkActionButton>
      </BulkActionBar>
    </div>
  );
}
