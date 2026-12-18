import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Minio from 'minio';
import { redactError } from '../common/logging/redact-error';
import { isInlineType, MAX_FILE_SIZE } from './document-keys';
import { ObjectStorageNotConfiguredException } from './object-storage.exception';

/** A signed browser upload: POST multipart/form-data, `fields` then the file. */
export interface PresignedUploadPost {
  url: string;
  fields: Record<string, string>;
}

/** MinIO's well-known default credential, used by the client when a key is unset. */
export const MINIO_DEFAULT_CREDENTIAL = 'minioadmin';

// This MinioService client is shared by document, invoice, quote and MCP
// callers. Keep its multipart threshold above the 100 MiB document cap so
// accepted documents use a single PUT. minio-js 8.0.7 has an off-by-one part
// numbering bug in its default multipart path (https://github.com/minio/minio-js/issues/1482).
// This workaround does not make uploads stream end to end: FileInterceptor
// holds the request in memory. Follow-up PO-UPLOAD-STREAM-1 should stream the
// request body through to object storage and remove whole-body buffering.

export interface MinioCredentials {
  /** Undefined in production with no key set: no default credential there. */
  accessKey?: string;
  secretKey?: string;
  /** True when this deployment may talk to object storage (see below). */
  configured: boolean;
}

/**
 * ONE rule for both the credentials the MinIO client is built with and whether
 * object storage counts as configured, so a development stack that relies on the
 * client's own minioadmin defaults keeps working. An unset or EMPTY/whitespace
 * key counts as not set. Outside production the client falls back to the public
 * `minioadmin` default and storage counts as configured. In production those
 * defaults are a well-known public credential, so an unset key gets NO default
 * credential (the client is built without one) and storage counts as configured
 * only when BOTH keys are set explicitly. When not configured, every object op
 * refuses with a stable 503 (ObjectStorageNotConfiguredException) instead of a
 * generic 500 (PO-SEAT-3).
 */
export function resolveMinioCredentials(
  accessKeyRaw: string | undefined,
  secretKeyRaw: string | undefined,
  isProduction: boolean,
): MinioCredentials {
  const accessSet = Boolean((accessKeyRaw ?? '').trim());
  const secretSet = Boolean((secretKeyRaw ?? '').trim());
  // Outside production an unset key keeps the client's minioadmin default; in
  // production an unset key gets NO credential (undefined), never minioadmin.
  const fallback: string | undefined = isProduction ? undefined : MINIO_DEFAULT_CREDENTIAL;
  return {
    accessKey: accessSet ? (accessKeyRaw as string) : fallback,
    secretKey: secretSet ? (secretKeyRaw as string) : fallback,
    configured: (accessSet && secretSet) || !isProduction,
  };
}

@Injectable()
export class MinioService implements OnModuleInit {
  private readonly logger = new Logger(MinioService.name);
  private minioClient: Minio.Client;
  private signingClient: Minio.Client;
  private bucketName: string;

  // Object storage is OPTIONAL (self-host runs without it): true only when the
  // operator configured credentials, mirroring the /health storage check. When
  // false, every object op throws ObjectStorageNotConfiguredException (503)
  // instead of a network error that would surface as a generic 500 (PO-SEAT-3).
  private configured = false;

  // Public endpoint configuration for presigned URLs
  private publicEndpoint: string;
  private publicPort: number;
  private publicUseSSL: boolean;

  // Internal endpoint configuration
  private internalEndpoint: string;
  private internalPort: number;

  constructor(private configService: ConfigService) {
    // Internal MinIO client configuration (for Docker network)
    this.internalEndpoint = this.configService.get('MINIO_ENDPOINT', 'localhost');
    this.internalPort = parseInt(this.configService.get('MINIO_PORT', '9000'));
    const internalUseSSL = this.configService.get('MINIO_USE_SSL', 'false') === 'true';

    // ONE rule for the client credentials and the configured flag (see
    // resolveMinioCredentials): dev stacks on the minioadmin defaults work, a
    // production deployment without explicit keys is refused with a stable 503.
    const isProduction = (this.configService.get('NODE_ENV') ?? 'production') === 'production';
    const creds = resolveMinioCredentials(
      this.configService.get('MINIO_ACCESS_KEY'),
      this.configService.get('MINIO_SECRET_KEY'),
      isProduction,
    );
    this.configured = creds.configured;

    this.minioClient = new Minio.Client({
      endPoint: this.internalEndpoint,
      port: this.internalPort,
      useSSL: internalUseSSL,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      partSize: MAX_FILE_SIZE + 1,
    });

    this.bucketName = this.configService.get('MINIO_BUCKET_NAME', 'project-ops-documents');

    // Public endpoint configuration (for presigned URLs accessible from browser)
    this.publicEndpoint = this.configService.get('MINIO_PUBLIC_ENDPOINT', this.internalEndpoint);
    this.publicPort = parseInt(
      this.configService.get('MINIO_PUBLIC_PORT', this.internalPort.toString()),
    );
    this.publicUseSSL = this.configService.get('MINIO_PUBLIC_USE_SSL', 'false') === 'true';

    // SigV4 signs Host. Generate against the public endpoint rather than
    // rewriting an internal signed URL (which invalidates its signature).
    // A configured region avoids a public-network bucket-region probe.
    this.signingClient = new Minio.Client({
      endPoint: this.publicEndpoint,
      port: this.publicPort,
      useSSL: this.publicUseSSL,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      region: this.configService.get('MINIO_REGION', 'us-east-1'),
    });

    if (!this.configured) {
      this.logger.warn(
        'Object storage is not configured (MINIO_ACCESS_KEY/MINIO_SECRET_KEY unset in production); document and invoice-preview features will refuse with 503',
      );
    }

    this.logger.log(
      `MinIO configured - Internal: ${internalUseSSL ? 'https' : 'http'}://${this.internalEndpoint}:${this.internalPort}`,
    );
    this.logger.log(
      `MinIO configured - Public: ${this.publicUseSSL ? 'https' : 'http'}://${this.publicEndpoint}:${this.publicPort}`,
    );
  }

  /**
   * Object ops are refused (503) on a deployment without storage configured.
   * Public so services can refuse BEFORE writing a metadata row (e.g. no
   * orphan PENDING document when storage is off — PO-SEAT-3).
   */
  assertConfiguredOrThrow(): void {
    if (!this.configured) {
      throw new ObjectStorageNotConfiguredException();
    }
  }

  private assertConfigured(): void {
    this.assertConfiguredOrThrow();
  }

  async onModuleInit() {
    if (!this.configured) {
      this.logger.warn('MinIO not configured; skipping bucket initialization');
      return;
    }
    try {
      const exists = await this.minioClient.bucketExists(this.bucketName);
      if (!exists) {
        await this.minioClient.makeBucket(this.bucketName, 'us-east-1');
        this.logger.log(`Bucket ${this.bucketName} created`);
      }
      this.logger.log('MinIO connection established');
    } catch (error) {
      this.logger.error('Failed to initialize MinIO', redactError(error));
    }
  }

  /**
   * Presigned POST policy for ONE object, with the size enforced by storage.
   * A presigned PUT cannot carry a size limit (the signature covers no body
   * length), so uploads go through a signed POST policy instead: the policy
   * pins the bucket, the exact key and `content-length-range [n, n]` where n
   * is the size the caller declared (PO156-R2-P3-3: an exact size, not a
   * 1..n window, so the object that lands is the size that was declared and
   * nothing shorter or longer can take its key), and S3/MinIO rejects a form
   * upload outside that range before the object exists. The client POSTs multipart/form-data to `url`
   * with every entry of `fields` first and the file part (`file`) last.
   */
  async getPresignedUploadPost(
    objectName: string,
    exactBytes: number,
    expirySeconds: number = 3600,
  ): Promise<PresignedUploadPost> {
    this.assertConfigured();
    if (!Number.isSafeInteger(exactBytes) || exactBytes < 1) {
      throw new Error('upload policy size must be a positive whole number of bytes');
    }
    try {
      const policy = this.signingClient.newPostPolicy();
      policy.setBucket(this.bucketName);
      policy.setKey(objectName);
      policy.setExpires(new Date(Date.now() + expirySeconds * 1000));
      policy.setContentLengthRange(exactBytes, exactBytes);
      const { postURL, formData } = await this.signingClient.presignedPostPolicy(policy);
      this.logger.log(`Generated presigned upload policy for: ${objectName}`);
      return { url: postURL, fields: { ...formData } };
    } catch (error) {
      // The MinIO error can quote signed material; log a redacted rendering only.
      this.logger.error(`Failed to generate presigned upload policy: ${redactError(error)}`);
      throw error;
    }
  }

  /**
   * Presigned GET that always comes back as a download, never inline. The
   * response headers are FIXED at signing time (Content-Disposition:
   * attachment + the server-derived safe Content-Type, default
   * application/octet-stream), so a stored object can never render as
   * HTML/SVG from same-site storage: no caller can retrieve the stored,
   * client-chosen Content-Type through this URL.
   */
  async getPresignedDownloadUrl(
    objectName: string,
    expirySeconds: number = 3600,
    fileName?: string,
    contentType?: string,
  ): Promise<string> {
    this.assertConfigured();
    try {
      // PO-147-F2: never let a caller-supplied type become the response Content-Type.
      // Only an allowlisted inline type or the octet-stream fallback is accepted;
      // anything else degrades to octet-stream so the object is a download, not a render.
      const rawType = typeof contentType === 'string' ? contentType.trim() : '';
      if (rawType && !isInlineType(rawType)) {
        this.logger.warn(
          `Rejected non-allowlisted presign GET content type: ${redactError(rawType)}`,
        );
      }
      const safeType = rawType && isInlineType(rawType) ? rawType : 'application/octet-stream';
      // PWR-78: the same [^\x20-\x7e]|["\\] sanitiser as dispositionFileName
      // (document-keys.ts). Kept inline here so the object-name fallback is
      // preserved; reconciling the two copies is a follow-up, not part of this fix.
      const name =
        typeof fileName === 'string' && fileName
          ? fileName.replace(/[^\x20-\x7e]|["\\]/g, '_')
          : objectName.split('/').pop() || 'download';
      const respHeaders: Record<string, string> = {
        'response-content-disposition': `attachment; filename="${name}"`,
        'response-content-type': safeType,
      };
      const url = await this.signingClient.presignedGetObject(
        this.bucketName,
        objectName,
        expirySeconds,
        respHeaders,
      );
      this.logger.log(`Generated presigned download URL for: ${objectName}`);
      return url;
    } catch (error) {
      // The MinIO error can quote the presigned URL (with its signature); log a
      // redacted rendering only.
      this.logger.error(`Failed to generate presigned download URL: ${redactError(error)}`);
      throw error;
    }
  }

  async deleteObject(objectName: string): Promise<void> {
    this.assertConfigured();
    try {
      await this.minioClient.removeObject(this.bucketName, objectName);
      this.logger.log(`Object ${objectName} deleted`);
    } catch (error) {
      this.logger.error('Failed to delete object', redactError(error));
      throw error;
    }
  }

  async uploadObject(
    objectName: string,
    stream: Buffer | ReadableStream,
    size?: number,
    metaData?: Minio.ItemBucketMetadata,
  ): Promise<Awaited<ReturnType<Minio.Client['putObject']>>> {
    this.assertConfigured();
    try {
      // Convert ReadableStream to Buffer if needed
      const buffer = stream instanceof Buffer ? stream : await this.streamToBuffer(stream as any);

      const result = await this.minioClient.putObject(
        this.bucketName,
        objectName,
        buffer,
        size,
        metaData,
      );
      this.logger.log(`Object ${objectName} uploaded`);
      return result;
    } catch (error) {
      this.logger.error('Failed to upload object', redactError(error));
      throw error;
    }
  }

  private async streamToBuffer(stream: any): Promise<Buffer> {
    const chunks: any[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async getObjectStream(objectName: string): Promise<NodeJS.ReadableStream> {
    this.assertConfigured();
    try {
      const stream = await this.minioClient.getObject(this.bucketName, objectName);
      this.logger.log(`Object stream retrieved: ${objectName}`);
      return stream;
    } catch (error) {
      this.logger.error('Failed to get object stream', redactError(error));
      throw error;
    }
  }

  async getObjectStat(objectName: string): Promise<Minio.BucketItemStat> {
    this.assertConfigured();
    try {
      return await this.minioClient.statObject(this.bucketName, objectName);
    } catch (error) {
      this.logger.error('Failed to get object stat', redactError(error));
      throw error;
    }
  }

  /** True when storage credentials are configured (see the /health storage check). */
  isConfigured(): boolean {
    return this.configured;
  }

  getBucketName(): string {
    return this.bucketName;
  }
}
