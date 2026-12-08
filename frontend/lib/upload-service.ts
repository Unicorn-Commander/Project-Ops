import axios, { AxiosProgressEvent, AxiosError } from 'axios';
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

function storageOffError(error: unknown): Error | null {
  const status = (error as AxiosError)?.response?.status;
  const code = (error as AxiosError<{ code?: string }>)?.response?.data?.code;
  if (status === 503 && code === STORAGE_OFF_CODE) {
    return new Error(STORAGE_OFF_MESSAGE);
  }
  return null;
}

export interface UploadUrlResponse {
  uploadUrl: string;  // Backend returns 'uploadUrl'
  // The upload is a signed POST policy (storage enforces the declared size):
  // send these fields first, then the file, as multipart/form-data.
  uploadMethod: 'POST';
  uploadFields: Record<string, string>;
  s3Key: string;      // Backend returns 's3Key'
  documentId: string; // Backend also returns documentId
}

export interface ConfirmUploadData {
  projectId?: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  storagePath: string;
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
 * Request a presigned URL for uploading a file to MinIO
 */
export async function getUploadUrl(
  fileName: string,
  projectId: string | undefined,
  mimeType: string,
  fileSize: number
): Promise<UploadUrlResponse> {
  try {
    const payload: any = {
      fileName,
      mimeType,
      fileSize,
    };
    if (projectId) {
      payload.projectId = projectId;
    }
    const response = await api.post<UploadUrlResponse>('/documents/generate-upload-url', payload);
    return response.data;
  } catch (error) {
    console.error('Error getting upload URL:', logSafeError(error));
    const storageOff = storageOffError(error);
    if (storageOff) throw storageOff;
    throw new Error('Failed to get upload URL. Please try again.');
  }
}

/**
 * Upload file to MinIO with the signed POST policy from getUploadUrl. The
 * policy fields go first and the file part last; storage rejects a file
 * larger than the size declared when the policy was requested.
 */
export async function uploadToMinIO(
  file: File,
  upload: Pick<UploadUrlResponse, 'uploadUrl' | 'uploadFields'>,
  onProgress?: (percent: number) => void
): Promise<void> {
  try {
    const formData = new FormData();
    for (const [name, value] of Object.entries(upload.uploadFields)) {
      formData.append(name, value);
    }
    formData.append('file', file);
    await axios.post(upload.uploadUrl, formData, {
      onUploadProgress: (progressEvent: AxiosProgressEvent) => {
        if (onProgress && progressEvent.total) {
          const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onProgress(percent);
        }
      },
    });
  } catch (error) {
    console.error('Error uploading to MinIO:', logSafeError(error));
    const storageOff = storageOffError(error);
    if (storageOff) throw storageOff;
    throw new Error('Failed to upload file. Please try again.');
  }
}

/**
 * Confirm upload to backend after successful MinIO upload
 */
export async function confirmUpload(data: ConfirmUploadData): Promise<DocumentResponse> {
  try {
    const response = await api.post<DocumentResponse>('/documents/confirm-upload', data);
    return response.data;
  } catch (error) {
    console.error('Error confirming upload:', logSafeError(error));
    const storageOff = storageOffError(error);
    if (storageOff) throw storageOff;
    throw new Error('Failed to confirm upload. Please try again.');
  }
}

/**
 * Get the presigned download URL for a document. The route returns { url }
 * (backend documents.controller.ts), same shape document-list.tsx consumes.
 */
export async function getDownloadUrl(documentId: string): Promise<string> {
  try {
    const response = await api.get<{ url: string }>(`/documents/${documentId}/download-url`);
    return response.data.url;
  } catch (error) {
    console.error('Error getting download URL:', logSafeError(error));
    const storageOff = storageOffError(error);
    if (storageOff) throw storageOff;
    throw new Error('Failed to get download URL. Please try again.');
  }
}

/**
 * Upload file directly through backend proxy (bypasses CORS issues with presigned URLs)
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
  const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB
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

  if (file.size > MAX_FILE_SIZE) {
    return {
      valid: false,
      error: `File size exceeds 100MB limit. Your file is ${(file.size / 1024 / 1024).toFixed(2)}MB.`,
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
