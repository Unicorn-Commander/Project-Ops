import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
  BadRequestException,
  InternalServerErrorException,
  HttpException,
  Logger,
  UseInterceptors,
  UploadedFile,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { clampLimit } from '../common/pagination/clamp';
import { Readable } from 'stream';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiConsumes,
  ApiBody,
} from '@nestjs/swagger';
import { DocumentsService } from './documents.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { GenerateUploadUrlDto } from './dto/generate-upload-url.dto';
import { ConfirmUploadDto } from './dto/confirm-upload.dto';
import {
  MAX_FILE_SIZE,
  dispositionFileName,
  inlineContentType,
  magicMatches,
} from './document-keys';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScope } from '../auth/guards/pat-scope.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { GuestAccess, guestTarget } from '../common/workspace/guest-access.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { redactError } from '../common/logging/redact-error';
import { ObjectStorageNotConfiguredException } from './object-storage.exception';
import { UserRole, User, DocumentStatus } from '@prisma/client';

/**
 * Suite tenancy (Phase 2, B4): every route resolves the active workspace via
 * @CurrentWorkspace + WorkspaceMembershipGuard and passes (workspaceId, user)
 * into the service, which runs all Document metadata access inside that
 * workspace's RLS tx. MinIO object I/O stays outside the tx (see the service).
 */
@ApiTags('documents')
@Controller('documents')
@UseGuards(JwtAuthGuard, RolesGuard, WorkspaceMembershipGuard)
@ApiBearerAuth('JWT-auth')
@PatScope('documents')
export class DocumentsController {
  private readonly logger = new Logger(DocumentsController.name);

  constructor(private readonly documentsService: DocumentsService) {}

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Post('generate-upload-url')
  @ApiOperation({ summary: 'Generate presigned URL for document upload' })
  @ApiResponse({ status: 200, description: 'Returns presigned upload URL' })
  @ApiResponse({ status: 400, description: 'File size exceeds limit or invalid parameters' })
  @ApiResponse({ status: 500, description: 'Failed to generate upload URL' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async generateUploadUrl(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() generateUploadUrlDto: GenerateUploadUrlDto,
  ) {
    try {
      return await this.documentsService.generatePresignedUploadUrl(
        workspaceId,
        user,
        generateUploadUrlDto.projectId,
        generateUploadUrlDto.fileName,
        generateUploadUrlDto.fileSize,
        generateUploadUrlDto.mimeType,
      );
    } catch (error) {
      // Re-throw every HTTP exception (e.g. the 403 a guest gets from
      // refuseGuest) so it keeps its own status; only non-HTTP failures are
      // wrapped below.
      if (error instanceof HttpException) {
        throw error;
      }
      // Never echo the raw error to the caller: a MinIO presign failure can carry
      // a presigned URL with a live signature. Fixed message out, redacted detail
      // to the log only.
      this.logger.error(`generateUploadUrl failed: ${redactError(error)}`);
      if (error instanceof ObjectStorageNotConfiguredException) {
        throw error; // 503 + stable code; the UI can recognize "storage off"
      }
      throw new InternalServerErrorException('upload could not be prepared');
    }
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Post('confirm-upload')
  @ApiOperation({ summary: 'Confirm document upload completion' })
  @ApiResponse({ status: 200, description: 'Document upload confirmed' })
  @ApiResponse({ status: 400, description: 'Invalid upload data or file size exceeds limit' })
  @ApiResponse({ status: 403, description: 'Upload key was not issued for this workspace' })
  @ApiResponse({ status: 500, description: 'Failed to confirm upload' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async confirmUpload(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() confirmUploadDto: ConfirmUploadDto,
  ) {
    try {
      return await this.documentsService.confirmUpload(
        workspaceId,
        user,
        confirmUploadDto.projectId,
        confirmUploadDto.fileName,
        confirmUploadDto.fileSize,
        confirmUploadDto.mimeType,
        confirmUploadDto.storagePath,
      );
    } catch (error) {
      // Re-throw if already an HTTP exception (403 for a key not issued here)
      if (error instanceof HttpException) {
        throw error;
      }
      // Fixed message out; the raw error (which can carry a presigned URL with a
      // signature) goes to the log through the redact helper only.
      this.logger.error(`confirmUpload failed: ${redactError(error)}`);
      if (error instanceof ObjectStorageNotConfiguredException) {
        throw error; // 503 + stable code; the UI can recognize "storage off"
      }
      throw new InternalServerErrorException('upload could not be confirmed');
    }
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Post('upload')
  // Multer keeps the file in memory: cap it while streaming (413 above the
  // limit) rather than after the whole body is buffered.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_SIZE } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload document directly through backend proxy' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID',
        },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'Document uploaded successfully' })
  @ApiResponse({ status: 400, description: 'Invalid file or size exceeds limit' })
  @ApiResponse({ status: 413, description: 'File exceeds 100MB' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async uploadFile(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
    @Body('projectId') projectId: string | undefined,
  ) {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    return await this.documentsService.uploadFileProxy(workspaceId, user, file, projectId);
  }

  @GuestAccess('project', { target: guestTarget.documentParam('id') })
  @Get(':id/download-url')
  @ApiOperation({ summary: 'Generate presigned URL for document download' })
  @ApiResponse({ status: 200, description: 'Returns presigned download URL' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async generateDownloadUrl(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    const url = await this.documentsService.generatePresignedDownloadUrl(workspaceId, user, id);
    return { url }; // Return as 'url' not 'downloadUrl' to match frontend expectation
  }

  @GuestAccess('project', { target: guestTarget.documentParam('id') })
  @Get(':id/download')
  @ApiOperation({ summary: 'Download document directly through backend proxy' })
  @ApiResponse({ status: 200, description: 'Returns file stream' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async downloadFile(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { stream, fileName, mimeType, size } = await this.documentsService.downloadFileProxy(
      workspaceId,
      user,
      id,
    );

    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${dispositionFileName(fileName)}"`,
      'Content-Length': size,
      'X-Content-Type-Options': 'nosniff',
    });

    stream.pipe(res);
  }

  @GuestAccess('project', { target: guestTarget.documentParam('id') })
  @Get(':id/view')
  @ApiOperation({ summary: 'View document in browser (inline display)' })
  @ApiResponse({ status: 200, description: 'Returns file stream for inline viewing' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async viewFile(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { stream, fileName, size } = await this.documentsService.downloadFileProxy(
      workspaceId,
      user,
      id,
    );

    // The stored mime type is client-chosen, so it never decides inline
    // rendering on the app origin: only an allowlisted extension, served with
    // the server's own type, is inline; everything else is an attachment.
    const { head, stream: body } = await peekHead(stream);
    const inlineType = magicMatches(fileName, head) ? inlineContentType(fileName) : null;
    const safeName = dispositionFileName(fileName);
    res.set({
      'Content-Type': inlineType ?? 'application/octet-stream',
      'Content-Disposition': `${inlineType ? 'inline' : 'attachment'}; filename="${safeName}"`,
      'Content-Length': size,
      'X-Content-Type-Options': 'nosniff',
    });

    body.pipe(res);
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Post()
  @ApiOperation({ summary: 'Create document record (alternative flow)' })
  @ApiResponse({ status: 201, description: 'Document created successfully' })
  create(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() createDocumentDto: CreateDocumentDto,
  ) {
    return this.documentsService.create(workspaceId, user, createDocumentDto);
  }

  @GuestAccess('project')
  @Get()
  @ApiOperation({ summary: 'Get all documents with pagination' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'projectId', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: DocumentStatus })
  @ApiResponse({ status: 200, description: 'Returns list of documents' })
  async findAll(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('projectId') projectId?: string,
    @Query('status') status?: DocumentStatus,
  ) {
    // F92-16: clamp the user-given page size like the sibling controllers
    // (audit/comments/contacts use clampLimit; hard cap MAX_PAGE_SIZE).
    const safeLimit = clampLimit(limit, 20);
    const skip = (page - 1) * safeLimit;
    const where: any = {};

    if (projectId) where.projectId = projectId;
    if (status) where.status = status;

    const { documents, total } = await this.documentsService.findAll(workspaceId, user, {
      skip,
      take: safeLimit,
      where,
      orderBy: { uploadedAt: 'desc' },
    });

    return {
      data: documents,
      meta: {
        total,
        page,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  @GuestAccess('project', { target: guestTarget.projectParam('projectId') })
  @Get('project/:projectId')
  @ApiOperation({ summary: 'Get all documents for a project' })
  @ApiResponse({ status: 200, description: 'Returns project documents' })
  findByProjectId(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('projectId') projectId: string,
  ) {
    return this.documentsService.findByProjectId(workspaceId, user, projectId);
  }

  @GuestAccess('project', { target: guestTarget.documentParam('id') })
  @Get(':id')
  @ApiOperation({ summary: 'Get document by ID' })
  @ApiResponse({ status: 200, description: 'Returns document details' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  findOne(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    return this.documentsService.findOne(workspaceId, user, id);
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Patch(':id')
  @ApiOperation({ summary: 'Update document' })
  @ApiResponse({ status: 200, description: 'Document updated successfully' })
  update(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() updateDocumentDto: UpdateDocumentDto,
  ) {
    return this.documentsService.update(workspaceId, user, id, updateDocumentDto);
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete document' })
  @ApiResponse({ status: 200, description: 'Document deleted successfully' })
  remove(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    return this.documentsService.remove(workspaceId, user, id);
  }
}

/** Read the first chunk of a stream for a magic-byte check, then replay it. */
async function peekHead(
  source: NodeJS.ReadableStream,
): Promise<{ head: Buffer; stream: Readable }> {
  const it = (source as Readable)[Symbol.asyncIterator]();
  const first = await it.next();
  const head = first.done ? Buffer.alloc(0) : Buffer.from(first.value);
  async function* replay() {
    if (!first.done) yield head;
    for (let r = await it.next(); !r.done; r = await it.next()) yield r.value;
  }
  return { head, stream: Readable.from(replay()) };
}
