import type { AxiosError } from 'axios';
import { api } from './api';
import { logSafeError } from './log-safe-error';

/**
 * PO-SEAT-3: the backend refuses document work with 503 + a stable code when
 * this instance has no object storage. The UI must show that plain sentence,
 * not a generic "try again".
 */
export const STORAGE_OFF_CODE = 'OBJECT_STORAGE_NOT_CONFIGURED';
export const STORAGE_OFF_MESSAGE =
  'Document storage is not configured on this instance, so files cannot be uploaded or downloaded here.';

// Matches MAX_FILE_SIZE in backend/src/documents/document-keys.ts.
const MEBIBYTE = 1024 * 1024;
const DOCUMENT_UPLOAD_LIMIT_MB = 100;
export const DOCUMENT_UPLOAD_LIMIT_LABEL = `${DOCUMENT_UPLOAD_LIMIT_MB} MB`;

function storageOffError(error: unknown): Error | null {
  const status = (error as AxiosError)?.response?.status;
  const code = (error as AxiosError<{ code?: string }>)?.response?.data?.code;
  if (status === 503 && code === STORAGE_OFF_CODE) {
    return new Error(STORAGE_OFF_MESSAGE);
  }
  return null;
}

export interface DocumentResponse {
  id: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  storagePath: string;
  projectId?: string;
  uploadedById: string;
  createdAt: string;
}

/**
 * Upload a file through the authenticated backend proxy.
 */
export async function uploadFile(
  file: File,
  projectId: string | undefined,
  onProgress?: (percent: number) => void
): Promise<DocumentResponse> {
  try {
    const formData = new FormData();
    formData.append('file', file);
    if (projectId) {
      formData.append('projectId', projectId);
    }

    const response = await api.post<DocumentResponse>('/documents/upload', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      onUploadProgress: (progressEvent) => {
        if (onProgress && progressEvent.total) {
          const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onProgress(percent);
        }
      },
    });

    return response.data;
  } catch (error) {
    console.error('Error in upload workflow:', logSafeError(error));
    const storageOff = storageOffError(error);
    if (storageOff) throw storageOff;
    throw new Error('Failed to upload file. Please try again.');
  }
}

/**
 * Validate file before upload
 */
export function validateFile(file: File): { valid: boolean; error?: string } {
  const ALLOWED_TYPES = [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'image/jpeg',
    'image/png',
    'text/plain',
    'text/csv',
  ];

  if (file.size > DOCUMENT_UPLOAD_LIMIT_MB * MEBIBYTE) {
    return {
      valid: false,
      error: `File size exceeds the ${DOCUMENT_UPLOAD_LIMIT_LABEL} limit. Your file is ${(file.size / MEBIBYTE).toFixed(2)} MB.`,
    };
  }

  if (!ALLOWED_TYPES.includes(file.type)) {
    return {
      valid: false,
      error: `File type not allowed. Please upload PDF, DOC, DOCX, XLS, XLSX, JPG, PNG, TXT, or CSV files.`,
    };
  }

  return { valid: true };
}

/**
 * Format file size for display
 */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 Bytes';

  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}
