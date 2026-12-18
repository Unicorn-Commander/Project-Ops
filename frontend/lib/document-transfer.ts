import { api } from './api';

export async function documentViewUrl(documentId: string): Promise<string> {
  const response = await api.get<Blob>(`/documents/${encodeURIComponent(documentId)}/view`, {
    responseType: 'blob',
  });
  return URL.createObjectURL(response.data);
}

export async function downloadDocument(documentId: string, fileName: string): Promise<void> {
  const response = await api.get<Blob>(`/documents/${encodeURIComponent(documentId)}/download`, {
    responseType: 'blob',
  });
  const url = URL.createObjectURL(response.data);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
