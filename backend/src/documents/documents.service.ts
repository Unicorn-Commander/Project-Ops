import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { MinioService } from './minio.service';
import { redactError } from '../common/logging/redact-error';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { Document, Prisma, User, UserRole } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { CONTACT_READ_SCALAR_SELECT } from '../common/contacts/contact-read-select';
import { GuestScope, resolveGuestScope } from '../common/workspace/project-visibility';
import {
  MAX_FILE_SIZE,
  UPLOAD_URL_TTL_SECONDS,
  dispositionFileName,
  isDangerousExtension,
  isDangerousMime,
  isIssuedKeyFor,
  newDocumentKey,
  safeDownloadType,
  safeExtension,
  storageKeyOwned,
} from './document-keys';

const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
} as const;

/**
 * SUITE TENANCY (Phase 2, B4): every Document metadata read/write runs inside
 * `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)` so the DB
 * RLS GUC scopes it to the active workspace. All document-row DB access goes
 * through the passed `tx`, never `this.prisma`.
 *
 * MinIO is an external object store with no row-level tenancy, so all MinIO I/O
 * (presign, upload, download stream, delete) is deliberately performed OUTSIDE
 * the workspace transaction — only the Prisma metadata reads/writes (and the
 * audit log) sit inside the runForUser callback. Where a MinIO op needs row
 * metadata first (download/view/delete), the row is fetched inside a tx, the
 * MinIO call runs outside it, and any follow-up write/audit runs inside a
 * second tx. Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off
 * (membership resolution is a no-op and withWorkspace runs under the BYPASSRLS
 * owner connection).
 */
@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private prisma: PrismaService,
    private minioService: MinioService,
    private auditService: AuditService,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  async generatePresignedUploadUrl(
    workspaceId: string,
    user: User,
    projectId: string | undefined,
    fileName: string,
    fileSize: number,
    mimeType?: string,
  ): Promise<{
    uploadUrl: string;
    uploadMethod: 'POST';
    uploadFields: Record<string, string>;
    documentId: string;
    s3Key: string;
  }> {
    await this.refuseGuest(user, workspaceId);
    // No object storage configured: refuse before anything is written, so no
    // orphan PENDING row is left behind (PO-SEAT-3).
    this.minioService.assertConfiguredOrThrow();
    // Runtime validation: File size limit (100MB)

    if (!fileSize || fileSize <= 0) {
      this.logger.warn(`Invalid file size: ${fileSize} bytes for file ${fileName}`);
      throw new BadRequestException('File size must be greater than 0');
    }

    if (fileSize > MAX_FILE_SIZE) {
      this.logger.warn(
        `File size exceeds limit: ${fileSize} bytes (max: ${MAX_FILE_SIZE}) for file ${fileName}`,
      );
      throw new BadRequestException(
        `File size exceeds maximum allowed size of 100MB (${MAX_FILE_SIZE} bytes)`,
      );
    }

    // A same-site storage origin can render an uploaded HTML/SVG with the
    // site's cookies: refuse the dangerous types before a presigned URL
    // exists, so they can never enter the shared bucket. The extension
    // denylist is checked against the file name (the claim is optional and is
    // never stored, so the name is the only stable signal here).
    const fileExtension = safeExtension(fileName);
    if (isDangerousMime(mimeType) || isDangerousExtension(fileExtension)) {
      this.logger.warn(
        `Presigned upload refused: dangerous type (claimed ${mimeType ?? 'none'}, extension ${fileExtension}) for ${fileName} (user ${user.id})`,
      );
      throw new BadRequestException(
        'File type is not allowed (browser-rendered content such as HTML or SVG is refused)',
      );
    }

    // Server-chosen key under this workspace's prefix (request context, never the body).
    const s3Key = newDocumentKey(workspaceId, fileName);

    // MinIO presign runs OUTSIDE the workspace tx (no row-level tenancy). The
    // upload is a signed POST policy whose content-length-range is EXACTLY
    // the size the caller claimed (already capped at MAX_FILE_SIZE above), so
    // storage itself refuses a larger or a shorter body. The confirm-time HEAD check stays as the
    // second line.
    const upload = await this.minioService.getPresignedUploadPost(
      s3Key,
      Math.min(Math.ceil(fileSize), MAX_FILE_SIZE),
      UPLOAD_URL_TTL_SECONDS,
    );

    // Create document record with PENDING status (metadata write + audit inside the tx).
    const document = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // F2: a body projectId must name a project of THIS workspace before the
        // write (PO-IDOR-A pattern). Missing and foreign both 404; nothing is
        // written.
        if (projectId) {
          const targetProject = await tx.project.findFirst({
            where: { id: projectId, workspaceId },
            select: { id: true },
          });
          if (!targetProject) {
            throw new NotFoundException(`Project with ID ${projectId} not found`);
          }
        }
        const doc = await tx.document.create({
          data: {
            workspaceId,
            projectId: projectId || null,
            uploadedById: user.id,
            fileName,
            fileSize: 0, // Will be updated after upload
            mimeType: this.getMimeType(fileExtension),
            s3Key,
            s3Bucket: this.minioService.getBucketName(),
            status: 'PENDING',
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: projectId || undefined,
            action: 'CREATE',
            resource: 'Document',
            resourceId: doc.id,
            details: { fileName, s3Key },
          },
          tx,
        );

        return doc;
      },
      workspaceId,
    );

    this.logger.log(`Presigned upload URL generated for ${fileName}`);
    return {
      uploadUrl: upload.url,
      uploadMethod: 'POST',
      uploadFields: upload.fields,
      documentId: document.id,
      s3Key,
    };
  }

  async confirmUpload(
    workspaceId: string,
    user: User,
    projectId: string | undefined,
    fileName: string,
    fileSize: number,
    mimeType: string,
    storagePath: string,
  ): Promise<Document> {
    await this.refuseGuest(user, workspaceId);
    this.minioService.assertConfiguredOrThrow();
    // Runtime validation: File size limit (100MB)

    if (!fileSize || fileSize <= 0) {
      this.logger.warn(`Invalid file size: ${fileSize} bytes for file ${fileName}`);
      throw new BadRequestException('File size must be greater than 0');
    }

    if (fileSize > MAX_FILE_SIZE) {
      this.logger.warn(
        `File size exceeds limit: ${fileSize} bytes (max: ${MAX_FILE_SIZE}) for file ${fileName}`,
      );
      throw new BadRequestException(
        `File size exceeds maximum allowed size of 100MB (${MAX_FILE_SIZE} bytes)`,
      );
    }

    // Re-check at confirm too, by extension (the claim is optional and never
    // stored): a file named .html/.svg etc. is refused even when the
    // caller claims a harmless mime type, because the presigned PUT lets the
    // client store the object with whatever Content-Type it sends.
    if (isDangerousMime(mimeType) || isDangerousExtension(safeExtension(fileName))) {
      this.logger.warn(
        `confirmUpload refused: dangerous type (claimed ${mimeType}, extension ${safeExtension(fileName)}) for ${fileName} (user ${user.id})`,
      );
      throw new BadRequestException(
        'File type is not allowed (browser-rendered content such as HTML or SVG is refused)',
      );
    }

    // The server owns the key: accept only a key this server issued for THIS
    // workspace (shape check, then the PENDING row generatePresignedUploadUrl
    // wrote for it), and only once the object exists.
    if (!isIssuedKeyFor(storagePath, workspaceId)) {
      this.logger.warn(
        `confirmUpload refused: key outside workspace ${workspaceId} prefix (user ${user.id})`,
      );
      throw new ForbiddenException('Upload key was not issued for this workspace');
    }

    const pending = await this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.document.findFirst({
          where: { s3Key: storagePath, workspaceId, status: 'PENDING' },
          select: { id: true },
        }),
      workspaceId,
    );
    if (!pending) {
      this.logger.warn(`confirmUpload refused: no pending upload for key (user ${user.id})`);
      throw new ForbiddenException('Upload key was not issued for this workspace');
    }

    let storedSize: number;
    try {
      storedSize = (await this.minioService.getObjectStat(storagePath)).size;
    } catch {
      throw new BadRequestException('Uploaded file not found in storage');
    }
    // Cap at confirm: an object that is empty, larger than the cap, or larger
    // than the size the caller claims is never promoted to a Document row, and
    // it is deleted from the shared bucket so it can never be fetched through
    // a presigned URL or the proxy.
    if (!storedSize || storedSize > MAX_FILE_SIZE || storedSize > fileSize) {
      this.logger.warn(
        `confirmUpload refused: object ${storagePath} is ${storedSize} bytes (claimed ${fileSize}, max ${MAX_FILE_SIZE}); deleting`,
      );
      try {
        await this.minioService.deleteObject(storagePath);
      } catch (error) {
        this.logger.warn(
          `confirmUpload: failed to delete oversized object ${storagePath}: ${redactError(error)}`,
        );
      }
      throw new BadRequestException(
        'Uploaded file is empty, larger than its declared size, or exceeds 100MB',
      );
    }

    // Promote the issued PENDING row (metadata write + audit inside the tx).
    // The mime type is SERVER-derived from the extension — the client's claim
    // is never stored, so it cannot decide how the object is served later.
    const document = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const doc = await tx.document.update({
          where: { id: pending.id, workspaceId },
          data: {
            projectId: projectId || null,
            fileName,
            fileSize: storedSize,
            mimeType: this.getMimeType(safeExtension(fileName)),
            status: 'UPLOADED',
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: projectId || undefined,
            action: 'UPDATE',
            resource: 'Document',
            resourceId: doc.id,
            details: { fileName, fileSize: storedSize },
          },
          tx,
        );

        return doc;
      },
      workspaceId,
    );

    this.logger.log(`Document upload confirmed: ${document.fileName}`);
    return document;
  }

  async generatePresignedDownloadUrl(
    workspaceId: string,
    user: User,
    documentId: string,
  ): Promise<string> {
    // Fetch metadata inside the workspace tx (RLS-scoped); a doc in another
    // workspace resolves to NotFound under RLS.
    const document = await this.readOne(workspaceId, user, documentId);
    await this.assertStorageKeyOwned(user, document, workspaceId, 'presign');

    // MinIO presign runs OUTSIDE the tx. Every presigned GET is forced to an
    // attachment with the server-derived safe type: storage is a different
    // origin but the SAME SITE as the app, so the stored (client-chosen)
    // Content-Type must never decide how a browser renders the object.
    const safeName = dispositionFileName(document.fileName);
    const downloadUrl = await this.minioService.getPresignedDownloadUrl(
      document.s3Key,
      3600,
      safeName,
      safeDownloadType(document.fileName),
    );

    // Audit the read inside a (second) workspace tx.
    await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: document.projectId || undefined,
            action: 'READ',
            resource: 'Document',
            resourceId: document.id,
            details: { fileName: document.fileName },
          },
          tx,
        );
      },
      workspaceId,
    );

    return downloadUrl;
  }

  async downloadFileProxy(
    workspaceId: string,
    user: User,
    documentId: string,
  ): Promise<{ stream: NodeJS.ReadableStream; fileName: string; mimeType: string; size: number }> {
    // Fetch metadata inside the workspace tx (RLS-scoped).
    const document = await this.readOne(workspaceId, user, documentId);
    await this.assertStorageKeyOwned(user, document, workspaceId, 'download');

    // Get file stream from MinIO — OUTSIDE the tx.
    const stream = await this.minioService.getObjectStream(document.s3Key);

    // Audit the read inside a (second) workspace tx.
    await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: document.projectId || undefined,
            action: 'READ',
            resource: 'Document',
            resourceId: document.id,
            details: { fileName: document.fileName },
          },
          tx,
        );
      },
      workspaceId,
    );

    this.logger.log(`Document downloaded via proxy: ${document.fileName}`);

    return {
      stream,
      fileName: document.fileName,
      // PO-UP-3: serve the server-derived safe type (same rule as the presign
      // path), never the client-chosen stored mime type, so a stored object can
      // never render inline from the app origin. The controller adds nosniff.
      mimeType: safeDownloadType(document.fileName),
      size: document.fileSize,
    };
  }

  async uploadFileProxy(
    workspaceId: string,
    user: User,
    file: Express.Multer.File,
    projectId: string | undefined,
  ): Promise<Document> {
    await this.refuseGuest(user, workspaceId);
    this.minioService.assertConfiguredOrThrow();
    // Runtime validation: File size limit (100MB)

    if (!file.size || file.size <= 0) {
      this.logger.warn(`Invalid file size: ${file.size} bytes for file ${file.originalname}`);
      throw new BadRequestException('File size must be greater than 0');
    }

    if (file.size > MAX_FILE_SIZE) {
      this.logger.warn(
        `File size exceeds limit: ${file.size} bytes (max: ${MAX_FILE_SIZE}) for file ${file.originalname}`,
      );
      throw new BadRequestException(
        `File size exceeds maximum allowed size of 100MB (${MAX_FILE_SIZE} bytes)`,
      );
    }

    // Same-site storage renders uploaded HTML/SVG with the site's cookies:
    // refuse the dangerous types (claimed mime OR file name extension) before
    // any bytes reach the bucket.
    if (isDangerousMime(file.mimetype) || isDangerousExtension(safeExtension(file.originalname))) {
      this.logger.warn(
        `Proxy upload refused: dangerous type (mime ${file.mimetype}, extension ${safeExtension(file.originalname)}) for ${file.originalname} (user ${user.id})`,
      );
      throw new BadRequestException(
        'File type is not allowed (browser-rendered content such as HTML or SVG is refused)',
      );
    }

    // Server-chosen key under this workspace's prefix (request context, never the body).
    const s3Key = newDocumentKey(workspaceId, file.originalname);

    // PO-DOC-3: a body projectId must name a project of THIS workspace BEFORE
    // any bytes reach the bucket (PO-IDOR-A pattern, F2). Missing and foreign
    // both 404; nothing is uploaded or written.
    if (projectId) {
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          const targetProject = await tx.project.findFirst({
            where: { id: projectId, workspaceId },
            select: { id: true },
          });
          if (!targetProject) {
            throw new NotFoundException(`Project with ID ${projectId} not found`);
          }
        },
        workspaceId,
      );
    }

    // Upload file to MinIO — OUTSIDE the tx.
    await this.minioService.uploadObject(s3Key, file.buffer, file.size, {
      'Content-Type': file.mimetype,
    });

    // Create document record (metadata write + audit inside the tx).
    const document = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const doc = await tx.document.create({
          data: {
            workspaceId,
            projectId: projectId || null,
            uploadedById: user.id,
            fileName: file.originalname,
            fileSize: file.size,
            mimeType: file.mimetype,
            s3Key,
            s3Bucket: this.minioService.getBucketName(),
            status: 'UPLOADED',
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: projectId || undefined,
            action: 'CREATE',
            resource: 'Document',
            resourceId: doc.id,
            details: { fileName: file.originalname, fileSize: file.size },
          },
          tx,
        );

        return doc;
      },
      workspaceId,
    );

    this.logger.log(`Document uploaded via proxy: ${document.fileName}`);
    return document;
  }

  async create(
    workspaceId: string,
    user: User,
    createDocumentDto: CreateDocumentDto,
  ): Promise<Document> {
    await this.refuseGuest(user, workspaceId);
    const document = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // F2: a body projectId must name a project of THIS workspace before the
        // write (PO-IDOR-A pattern). Missing and foreign both 404; nothing is
        // written.
        const targetProject = await tx.project.findFirst({
          where: { id: createDocumentDto.projectId, workspaceId },
          select: { id: true },
        });
        if (!targetProject) {
          throw new NotFoundException(`Project with ID ${createDocumentDto.projectId} not found`);
        }
        return tx.document.create({
          data: {
            ...DocumentsService.metadataOnly(createDocumentDto),
            fileName: createDocumentDto.fileName,
            // F87-145-DTO: server-set, never client-set. This metadata-only
            // record has no object behind it yet, so the size is 0 and the
            // type is derived from the name — exactly the presigned-flow
            // PENDING row. The real values land at upload/confirm time, and
            // the flow (not the client) owns the status.
            fileSize: 0,
            mimeType: this.getMimeType(safeExtension(createDocumentDto.fileName)),
            status: 'PENDING',
            // The server owns the key; a metadata-only record points at a fresh
            // key under this workspace's prefix with no object behind it.
            s3Key: newDocumentKey(workspaceId, createDocumentDto.fileName),
            workspaceId,
            uploadedById: user.id,
            s3Bucket: this.minioService.getBucketName(),
          },
          include: {
            project: true,
            uploadedBy: { select: PUBLIC_USER_SELECT },
          },
        });
      },
      workspaceId,
    );

    this.logger.log(`Document created: ${document.fileName}`);
    return document;
  }

  async findAll(
    workspaceId: string,
    user: User,
    params?: {
      skip?: number;
      take?: number;
      where?: Prisma.DocumentWhereInput;
      orderBy?: Prisma.DocumentOrderByWithRelationInput;
    },
  ): Promise<{ documents: Document[]; total: number }> {
    const { skip, take, where: requestedWhere, orderBy } = params || {};
    const guest = await this.guestScope(user, workspaceId);
    const where: Prisma.DocumentWhereInput = {
      AND: [
        requestedWhere || {},
        this.clientWhere(workspaceId, user),
        { workspaceId },
        // Keep project-less documents valid while excluding malformed foreign
        // project FKs before the relation can be hydrated.
        { OR: [{ projectId: null }, { project: { workspaceId } }] },
        // A guest sees only documents attached to one of their projects; a
        // document with no project is never theirs.
        ...(guest
          ? [
              {
                projectId: { not: null },
                project: { is: { AND: [guest.fence, { workspaceId }] } },
              },
            ]
          : []),
      ],
    };

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const [documents, total] = await Promise.all([
          tx.document.findMany({
            skip,
            take,
            where,
            orderBy,
            include: {
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                },
              },
              uploadedBy: {
                select: PUBLIC_USER_SELECT,
              },
            },
          }),
          tx.document.count({ where }),
        ]);

        return {
          documents:
            user.role === UserRole.CLIENT
              ? (documents.map((d) => this.clientDocument(d)) as Document[])
              : documents,
          total,
        };
      },
      workspaceId,
    );
  }

  async findOne(workspaceId: string, user: User, id: string): Promise<Document> {
    const doc = await this.readOne(workspaceId, user, id);
    return user.role === UserRole.CLIENT ? (this.clientDocument(doc) as Document) : doc;
  }

  /**
   * Fetch a single document inside an existing workspace tx so the read is
   * RLS-scoped to the active workspace. Shared by `findOne` and the MinIO flows
   * (download/view/delete) that need the row metadata before doing OUTSIDE-tx
   * object I/O. A document belonging to another workspace is invisible under
   * RLS and therefore surfaces as NotFound.
   */
  private async findOneInTx(
    tx: WorkspaceTxClient,
    id: string,
    user: User,
    workspaceId: string,
    guest: GuestScope | null = null,
  ): Promise<Document> {
    const document = await tx.document.findFirst({
      where: {
        AND: [{ id, workspaceId }, { OR: [{ projectId: null }, { project: { workspaceId } }] }],
      },
      include: {
        project: true,
        uploadedBy: { select: PUBLIC_USER_SELECT },
      },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

    if (guest) {
      const readable = await tx.document.findFirst({
        where: {
          id,
          projectId: { not: null },
          project: { is: { AND: [guest.fence, { workspaceId }] } },
        },
        select: { id: true },
      });
      if (!readable) {
        throw new NotFoundException(`Document with ID ${id} not found`);
      }
    }

    if (user.role === UserRole.CLIENT) {
      const contact = await tx.contact.findUnique({
        where: {
          userId: user.id,
          workspaceId,
          isActive: true,
          portalAccessEnabled: true,
        },
        // PO-INVTOK-2: whitelist scalar select keeps the live invitationToken
        // column out of the in-memory row (only contact.id is read below).
        select: { ...CONTACT_READ_SCALAR_SELECT },
      });
      if (
        !contact ||
        !document.isClientVisible ||
        document.status !== 'UPLOADED' ||
        document.project?.workspaceId !== workspaceId ||
        document.project?.contactId !== contact.id
      ) {
        throw new NotFoundException(`Document with ID ${id} not found`);
      }
    }
    return document;
  }

  async findByProjectId(workspaceId: string, user: User, projectId: string): Promise<Document[]> {
    return (
      await this.findAll(workspaceId, user, {
        where: { projectId },
        orderBy: { uploadedAt: 'desc' },
      })
    ).documents;
  }

  async update(
    workspaceId: string,
    user: User,
    id: string,
    updateDocumentDto: UpdateDocumentDto,
  ): Promise<Document> {
    await this.refuseGuest(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // F5: the edited row must exist IN THIS workspace before it is updated.
        // A missing id and one owned by another workspace both 404; nothing is
        // written.
        const existing = await tx.document.findFirst({
          where: {
            AND: [{ id, workspaceId }, { OR: [{ projectId: null }, { project: { workspaceId } }] }],
          },
          select: { id: true },
        });
        if (!existing) {
          throw new NotFoundException(`Document with ID ${id} not found`);
        }
        // PO-IDOR-A: a body projectId must name a project of THIS workspace
        // (tasks.service.ts pattern). The explicit workspaceId keeps the check
        // whole with tenancy off; a missing project and a foreign one both 404,
        // and nothing is written.
        if (updateDocumentDto.projectId !== undefined) {
          const target = await tx.project.findFirst({
            where: { id: updateDocumentDto.projectId, workspaceId },
            select: { id: true },
          });
          if (!target) {
            throw new NotFoundException(`Project with ID ${updateDocumentDto.projectId} not found`);
          }
        }

        const document = await tx.document.update({
          where: { id, workspaceId },
          data: DocumentsService.metadataOnly(updateDocumentDto),
          include: {
            project: true,
            uploadedBy: { select: PUBLIC_USER_SELECT },
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: document.projectId || undefined,
            action: 'UPDATE',
            resource: 'Document',
            resourceId: id,
            details: updateDocumentDto,
          },
          tx,
        );

        this.logger.log(`Document updated: ${document.fileName}`);
        return document;
      },
      workspaceId,
    );
  }

  async remove(workspaceId: string, user: User, id: string): Promise<Document> {
    await this.refuseGuest(user, workspaceId);
    // Fetch metadata inside the workspace tx (RLS-scoped).
    const document = await this.readOne(workspaceId, user, id);

    // Delete from MinIO only if file was actually uploaded — OUTSIDE the tx.
    // For PENDING uploads with fileSize 0, the file doesn't exist in MinIO.
    const keyOwned = await this.storageKeyOwned(user, document, workspaceId);
    if (!keyOwned) {
      this.logger.warn(
        `Refusing MinIO delete: document ${document.id} key is outside workspace ${workspaceId}`,
      );
    } else if (document.status === 'UPLOADED' && document.fileSize > 0) {
      try {
        await this.minioService.deleteObject(document.s3Key);
        this.logger.log(`Deleted file from MinIO: ${document.s3Key}`);
      } catch (error) {
        this.logger.warn(
          `Failed to delete file from MinIO (may not exist): ${document.s3Key}`,
          redactError(error),
        );
        // Continue with database deletion even if MinIO delete fails
      }
    } else {
      this.logger.log(
        `Skipping MinIO deletion for document with status: ${document.status}, size: ${document.fileSize}`,
      );
    }

    // Delete the row + audit inside a (second) workspace tx.
    const deletedDocument = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const deleted = await tx.document.delete({
          where: { id },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: document.projectId || undefined,
            action: 'DELETE',
            resource: 'Document',
            resourceId: id,
            details: { fileName: document.fileName, status: document.status },
          },
          tx,
        );

        return deleted;
      },
      workspaceId,
    );

    this.logger.log(`Document deleted from database: ${document.fileName}`);
    return deletedDocument;
  }

  /**
   * Strip storage fields from a client DTO. The ValidationPipe already rejects
   * them (whitelist + forbidNonWhitelisted, and the DTOs no longer declare
   * them); this keeps the service safe for any other caller too.
   * F87-145-DTO: status/fileSize/mimeType are server-owned here as well (the
   * create flow sets them itself; a PATCH DTO must never move a document
   * through the approval states or fake its size/type).
   */
  private static metadataOnly<T extends object>(dto: T): Partial<T> {
    const out: Record<string, unknown> = { ...(dto as Record<string, unknown>) };
    for (const field of [
      's3Key',
      's3Bucket',
      'storagePath',
      'workspaceId',
      'uploadedById',
      'status',
      'fileSize',
      'mimeType',
    ]) {
      delete out[field];
    }
    return out as Partial<T>;
  }

  /**
   * Refuse (and log) storage I/O on a row whose key is outside the request's
   * workspace. All tenants share one bucket, so this is the last line before
   * a cross-workspace object read.
   */
  private async assertStorageKeyOwned(
    user: User,
    document: Document,
    workspaceId: string,
    op: string,
  ): Promise<void> {
    if (!(await this.storageKeyOwned(user, document, workspaceId))) {
      this.logger.warn(
        `Refusing MinIO ${op}: document ${document.id} key is outside workspace ${workspaceId}`,
      );
      throw new ForbiddenException('Document storage key is not in this workspace');
    }
  }

  /** storageKeyOwned (document-keys.ts) inside the request's workspace tx. */
  private storageKeyOwned(user: User, document: Document, workspaceId: string): Promise<boolean> {
    return this.workspaceContext.runForUser(
      user,
      (tx) => storageKeyOwned(tx, document, workspaceId),
      workspaceId,
    );
  }

  /**
   * Non-null only for a workspace GUEST. Document reads show every other
   * caller the whole workspace, so the full project rule would narrow a plain
   * member; a guest alone is fenced to their projects' documents.
   */
  private guestScope(user: User, workspaceId: string): Promise<GuestScope | null> {
    return resolveGuestScope([this.workspaceContext], user, workspaceId);
  }

  /** Document writes are not part of a project guest's role in this step. */
  private async refuseGuest(user: User, workspaceId: string): Promise<void> {
    if (await this.guestScope(user, workspaceId)) {
      throw new ForbiddenException('A project guest cannot add, change or delete documents.');
    }
  }

  /** One document, read inside the workspace tx, fenced for a guest. */
  private async readOne(workspaceId: string, user: User, id: string): Promise<Document> {
    const guest = await this.guestScope(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      (tx) => this.findOneInTx(tx, id, user, workspaceId, guest),
      workspaceId,
    );
  }

  private clientDocument(doc: Document) {
    const { id, projectId, fileName, fileSize, mimeType, status, description, uploadedAt } = doc;
    return { id, projectId, fileName, fileSize, mimeType, status, description, uploadedAt };
  }

  private clientWhere(workspaceId: string, user: User): Prisma.DocumentWhereInput {
    return user.role === UserRole.CLIENT
      ? {
          workspaceId,
          isClientVisible: true,
          status: 'UPLOADED',
          project: {
            workspaceId,
            contact: { userId: user.id, workspaceId, isActive: true, portalAccessEnabled: true },
          },
        }
      : {};
  }

  private getMimeType(extension: string): string {
    const mimeTypes: Record<string, string> = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      txt: 'text/plain',
      csv: 'text/csv',
    };

    return mimeTypes[extension?.toLowerCase()] || 'application/octet-stream';
  }
}
