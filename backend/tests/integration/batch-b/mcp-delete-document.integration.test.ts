import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, UserRole, WorkspaceRole } from '@prisma/client';
import { AuditService } from '../../../src/audit/audit.service';
import { stampEffectiveRole } from '../../../src/common/workspace/effective-role';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { newDocumentKey } from '../../../src/documents/document-keys';
import { DocumentsService } from '../../../src/documents/documents.service';
import { ProjectOpsTools } from '../../../src/mcp/mcp.tools';
import { PrismaService } from '../../../src/prisma/prisma.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;
const DOMAIN = '@mcp-delete-document.example.com';

/**
 * PO-MCP-1: MCP delete_document is REST DELETE /documents/:id: ADMIN/MANAGER
 * only (effective role in the workspace), one AuditService DELETE row. Real
 * services on PostgreSQL as the non-bypass application role; storage is a
 * double (no network).
 */
suite('PO-MCP-1 MCP delete_document, real PostgreSQL', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let tools: (workspaceId: string) => ProjectOpsTools;
  const minio = { deleteObject: jest.fn(async () => undefined) };
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const workspace = new WorkspaceContextService(config, prisma, membership);
    const audit = new AuditService(prisma, workspace);
    const documents = new DocumentsService(prisma, minio as any, audit, workspace);
    const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined } as any;
    tools = (workspaceId) =>
      new ProjectOpsTools(
        prisma,
        minio as any,
        quiet,
        { nextProjectNumber: async () => 'P-00001' } as any,
        undefined,
        undefined,
        null,
        workspace,
        undefined,
        undefined,
        undefined,
        workspaceId,
        audit,
        undefined,
        documents,
      );
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      const where = { workspaceId: { in: createdWorkspaceIds } };
      await admin.auditLog.deleteMany({ where });
      await admin.document.deleteMany({ where });
      await admin.project.deleteMany({ where });
      await admin.membership.deleteMany({ where });
      await admin.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    await admin?.user.deleteMany({ where: { email: { endsWith: DOMAIN, mode: 'insensitive' } } });
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function makeUser(ws: string, name: string, role: UserRole, wsRole: WorkspaceRole) {
    const address = `${name}-${randomUUID()}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role,
      },
    });
    await admin.membership.create({
      data: { userKey: user.keycloakId!, workspaceId: ws, role: wsRole, status: 'ACTIVE' },
    });
    // What WorkspaceMembershipGuard does to the request user before McpController.
    stampEffectiveRole(user, wsRole);
    return user;
  }

  async function fixture() {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Delete document fixture' },
    });
    const ws = workspace.id;
    createdWorkspaceIds.push(ws);
    const owner = await makeUser(ws, 'owner', UserRole.ADMIN, WorkspaceRole.OWNER);
    // Global STAFF both; only the workspace role differs.
    const manager = await makeUser(ws, 'manager', UserRole.STAFF, WorkspaceRole.MANAGER);
    const staff = await makeUser(ws, 'staff', UserRole.STAFF, WorkspaceRole.MEMBER);
    const project = await admin.project.create({
      data: {
        workspaceId: ws,
        projectNumber: randomUUID(),
        title: 'Delete document project',
        clientName: 'Synthetic client',
        createdById: owner.id,
        // The staff member SEES the document (assigned project): the refusal
        // below is the role gate, not visibility.
        assignedToId: staff.id,
      },
    });
    const document = await admin.document.create({
      data: {
        workspaceId: ws,
        projectId: project.id,
        uploadedById: owner.id,
        fileName: 'brief.txt',
        fileSize: 10,
        mimeType: 'text/plain',
        s3Key: newDocumentKey(ws, 'brief.txt'),
        s3Bucket: 'fixture',
        status: 'UPLOADED',
      },
    });
    return { ws, owner, manager, staff, project, document };
  }

  const deleteRows = (ws: string, id: string) =>
    admin.auditLog.findMany({
      where: { workspaceId: ws, action: 'DELETE', resource: 'Document', resourceId: id },
    });

  it('STAFF (workspace MEMBER) is refused: row, object and audit log untouched', async () => {
    const f = await fixture();
    minio.deleteObject.mockClear();
    await expect(
      tools(f.ws).deleteDocument(f.staff, { documentId: f.document.id }),
    ).rejects.toThrow('Only ADMIN or MANAGER roles can delete documents.');
    expect(await admin.document.findUnique({ where: { id: f.document.id } })).not.toBeNull();
    expect(minio.deleteObject).not.toHaveBeenCalled();
    expect(await deleteRows(f.ws, f.document.id)).toHaveLength(0);
  });

  it('MANAGER deletes: row and object gone, exactly one audit DELETE row', async () => {
    const f = await fixture();
    minio.deleteObject.mockClear();
    const out = await tools(f.ws).deleteDocument(f.manager, { documentId: f.document.id });
    expect(out).toEqual({
      deleted: true,
      documentId: f.document.id,
      fileName: 'brief.txt',
      projectId: f.project.id,
    });
    expect(await admin.document.findUnique({ where: { id: f.document.id } })).toBeNull();
    expect(minio.deleteObject).toHaveBeenCalledTimes(1);
    expect(minio.deleteObject).toHaveBeenCalledWith(f.document.s3Key);
    const rows = await deleteRows(f.ws, f.document.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: f.manager.id, projectId: f.project.id });
  });
});
