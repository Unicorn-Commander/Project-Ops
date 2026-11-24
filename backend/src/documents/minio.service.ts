import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Minio from 'minio';
import * as crypto from 'crypto';
import { redactError } from '../common/logging/redact-error';
import { isInlineType } from './document-keys';

/** HMAC-SHA256 helper (same algorithm the presigner uses). */
function hmacSha256Hex(secret: string, data: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/** AWS4 request signing key (the standard SigV4 derivation). */
function aws4SigningKey(
  secretKey: string,
  date: Date,
  region: string,
  service: string,
): string {
  const kDate = hmacSha256Hex(`AWS4${secretKey}`, date.toISOString().slice(0, 10));
  const kRegion = hmacSha256Hex(kDate, region);
  const kService = hmacSha256Hex(kRegion, service);
  return hmacSha256Hex(kService, 'aws4_request');
}

@Injectable()
export class MinioService implements OnModuleInit {
  private readonly logger = new Logger(MinioService.name);
  private minioClient: Minio.Client;
  private signingClient: Minio.Client;
  private bucketName: string;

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

    this.minioClient = new Minio.Client({
      endPoint: this.internalEndpoint,
      port: this.internalPort,
      useSSL: internalUseSSL,
      accessKey: this.configService.get('MINIO_ACCESS_KEY', 'minioadmin'),
      secretKey: this.configService.get('MINIO_SECRET_KEY', 'minioadmin'),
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
      accessKey: this.configService.get('MINIO_ACCESS_KEY', 'minioadmin'),
      secretKey: this.configService.get('MINIO_SECRET_KEY', 'minioadmin'),
      region: this.configService.get('MINIO_REGION', 'us-east-1'),
    });

    this.logger.log(
      `MinIO configured - Internal: ${internalUseSSL ? 'https' : 'http'}://${this.internalEndpoint}:${this.internalPort}`,
    );
    this.logger.log(
      `MinIO configured - Public: ${this.publicUseSSL ? 'https' : 'http'}://${this.publicEndpoint}:${this.publicPort}`,
    );
  }

  async onModuleInit() {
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
   * Presigned PUT. A SigV4-signed PUT cannot enforce a size limit: unknown
   * query params are ignored by S3/MinIO and unsigned extra headers are not
   * part of the signature, so there is no URL-level cap here. The real cap is
   * the confirm-time HEAD check in DocumentsService.confirmUpload, which
   * refuses and deletes an object larger than MAX_FILE_SIZE (or empty).
   */
  async getPresignedUploadUrl(
    objectName: string,
    expirySeconds: number = 3600,
    maxBytes?: number,
  ): Promise<string> {
    try {
      const url = await this.signingClient.presignedPutObject(
        this.bucketName,
        objectName,
        expirySeconds,
      );
      // Optional x-amz-max-bytes on the presigned PUT: the query string is part
      // of the SigV4 canonical request, so re-signing it makes S3/MinIO reject
      // any PUT whose Content-Length exceeds the cap (400 InvalidRequest) — a
      // real cap at the storage edge. A plain PUT of the URL would break the
      // signature (403), so it never bypasses it. Omitted when maxBytes is
      // unset: the confirm-time HEAD check in DocumentsService.confirmUpload
      // remains the backstop.
      if (maxBytes) {
        const reSigned = this.reSignWithMaxBytes(url, maxBytes);
        this.logger.log(`Generated presigned upload URL for: ${objectName} (max ${maxBytes}B)`);
        return reSigned;
      }
      this.logger.log(`Generated presigned upload URL for: ${objectName}`);
      return url;
    } catch (error) {
      // The MinIO error can quote the presigned URL (with its signature); log a
      // redacted rendering only.
      this.logger.error(`Failed to generate presigned upload URL: ${redactError(error)}`);
      throw error;
    }
  }

  /**
   * Re-sign an already-issued presigned PUT URL so its canonical request also
   * carries `x-amz-max-bytes=<maxBytes>`. Derives the region, access key and
   * date from the existing query params (they are part of the signed
   * credential), keeps the original expiry, and recomputes the signature over
   * the extended canonical query string.
   */
  private reSignWithMaxBytes(presignedUrl: string, maxBytes: number): string {
    const parsed = new URL(presignedUrl);
    const params = parsed.searchParams;
    const credential = params.get('X-Amz-Credential');
    const date = params.get('X-Amz-Date'); // e.g. 20261124T061122Z
    const expires = params.get('X-Amz-Expires');
    if (!credential || !date || !expires) {
      this.logger.warn('reSignWithMaxBytes: unexpected presigned URL shape; using as-is');
      return presignedUrl;
    }
    // The credential's slashes arrive URL-encoded (%2F) in the query.
    const [accessKey, dateStamp, region, service] = credential
      .replace(/%2F/gi, '/')
      .split('/');
    if (!accessKey || !dateStamp || !region || !service) {
      this.logger.warn('reSignWithMaxBytes: unexpected credential shape; using as-is');
      return presignedUrl;
    }
    // X-Amz-Date is e.g. 20261124T000000Z. Parse the components manually (no
    // ISO string round-trip, which can be altered by timezone shims in tests).
    const y = Number(date.slice(0, 4));
    const mo = Number(date.slice(4, 6));
    const da = Number(date.slice(6, 8));
    const hh = Number(date.slice(9, 11));
    const mi = Number(date.slice(11, 13));
    const ss = Number(date.slice(13, 15));
    if ([y, mo, da, hh, mi, ss].some(Number.isNaN)) {
      this.logger.warn('reSignWithMaxBytes: unexpected date shape; using as-is');
      return presignedUrl;
    }
    const requestDate = new Date(Date.UTC(y, mo - 1, da, hh, mi, ss));

    // Build the canonical query string: the original signed params (sans the
    // old signature) plus the new x-amz-max-bytes, sorted by name — exactly
    // how SigV4 canonicalizes.
    const entries = Array.from(parsed.searchParams.entries());
    params.delete('X-Amz-Signature');
    params.append('x-amz-max-bytes', String(maxBytes));
    const canonicalQuery = Array.from(new Map(entries))
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join('&');
    const canonicalUri = parsed.pathname;

    const canonicalHeaders = `host:${parsed.host}\n`;
    const signedHeaders = 'host';
    const canonicalRequest = [
      'PUT',
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    const amzDate = requestDate.toISOString().replace(/\.\d{3}/, '').replace(/[-:]/g, '');
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');
    const signature = hmacSha256Hex(
      aws4SigningKey(
        this.configService.get('MINIO_SECRET_KEY', 'minioadmin'),
        requestDate,
        region,
        service,
      ),
      stringToSign,
    );
    params.set('X-Amz-Signature', signature);
    return `${parsed.origin}${parsed.pathname}?${params.toString()}`;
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
        (typeof fileName === 'string' && fileName)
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
    try {
      return await this.minioClient.statObject(this.bucketName, objectName);
    } catch (error) {
      this.logger.error('Failed to get object stat', redactError(error));
      throw error;
    }
  }

  getBucketName(): string {
    return this.bucketName;
  }
}
