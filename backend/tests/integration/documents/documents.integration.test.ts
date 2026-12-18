import { randomUUID } from 'crypto';
import { text } from 'node:stream/consumers';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, User, UserRole } from '@prisma/client';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { ProjectOpsTools, buildVisibilityFilter } from '../../../src/mcp/mcp.tools';
import { MinioService } from '../../../src/documents/minio.service';
import { DocumentsService } from '../../../src/documents/documents.service';
import { AuditService } from '../../../src/audit/audit.service';
const suite =
  process.env.DOCUMENT_PROOF_ADMIN_URL && process.env.DOCUMENT_PROOF_APP_URL
    ? describe
    : describe.skip;
suite('Document UUID CRUD, workspace RLS and signed object bytes', () => {
  let admin: PrismaClient, db: PrismaService, ws: WorkspaceContextService, minio: MinioService;
  let owner: User, staff: User, outsider: User, client: User;
  let documents: DocumentsService;
  const a = randomUUID(),
    b = randomUUID(),
    project = randomUUID();
  const toolsFor = (user: User) =>
    new ProjectOpsTools(
      db,
      minio,
      console as any,
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      ws,
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      // PO-MCP-1: delete_document runs the REST service method.
      documents,
    );
  beforeAll(async () => {
    admin = new PrismaClient({
      datasources: { db: { url: process.env.DOCUMENT_PROOF_ADMIN_URL! } },
    });
    process.env.DATABASE_URL = process.env.DOCUMENT_PROOF_APP_URL;
    db = new PrismaService();
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      MINIO_ENDPOINT: '127.0.0.1',
      MINIO_PORT: '55520',
      MINIO_PUBLIC_ENDPOINT: 'localhost',
      MINIO_PUBLIC_PORT: '55520',
      MINIO_ACCESS_KEY: 'proofuser',
      MINIO_SECRET_KEY: 'proofpassword',
      MINIO_BUCKET_NAME: 'document-proof',
    });
    ws = new WorkspaceContextService(config, db, new MembershipService(db, config));
    minio = new MinioService(config);
    documents = new DocumentsService(db, minio, new AuditService(db, ws), ws);
    await minio.onModuleInit();
    await admin.workspace.createMany({
      data: [
        { id: a, slug: a, displayName: 'A' },
        { id: b, slug: b, displayName: 'B' },
      ],
    });
    const makeUser = async (role: UserRole, workspaceId: string) => {
      const id = randomUUID();
      const user = await admin.user.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          username: id,
          firstName: 'Proof',
          lastName: role,
          role,
          keycloakId: id,
        },
      });
      await admin.membership.create({
        data: { userKey: id, workspaceId, role: 'OWNER', isDefault: true },
      });
      return user;
    };
    owner = await makeUser('ADMIN', a);
    staff = await makeUser('STAFF', a);
    outsider = await makeUser('ADMIN', b);
    client = await makeUser('CLIENT', a);
    await admin.project.create({
      data: {
        id: project,
        workspaceId: a,
        projectNumber: 'PROOF-1',
        title: 'Proof',
        clientName: 'Proof',
        createdById: owner.id,
      },
    });
    const roles = await db.$queryRaw<
      any[]
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname=current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });
  afterAll(async () => {
    await admin.project.deleteMany({ where: { id: project } });
    await admin.user.deleteMany({
      where: { id: { in: [owner, staff, outsider, client].filter(Boolean).map((u) => u.id) } },
    });
    await admin.workspace.deleteMany({ where: { id: { in: [a, b] } } });
    await db.$disconnect();
    await admin.$disconnect();
  });
  it('reproduces pruned empty ADMIN OR and fixes full UUID read/update/delete without bypassing tenants', async () => {
    const tools = toolsFor(owner);
    const uploaded: any = await tools.uploadDocument(owner, {
      projectId: project,
      fileName: 'proof.txt',
      mimeType: 'text/plain',
      content: 'document proof bytes',
    });
    const id = uploaded.document.id;
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    const old = await ws.runForUser(owner, (tx) =>
      tx.document.findFirst({
        where: { id, OR: [{ project: buildVisibilityFilter(owner) }, { projectId: null }] },
      }),
    );
    expect(old).toBeNull();
    const apiBaseUrl = 'https://api.example.com/api/v1';
    const content = await tools.getDocumentContent(owner, { documentId: id }, apiBaseUrl);
    expect(content).toMatchObject({
      content: 'document proof bytes',
      downloadUrl: `${apiBaseUrl}/documents/${id}/download`,
      note: expect.stringContaining('your own Authorization header'),
    });
    const download = await documents.downloadFileProxy(a, owner, id);
    expect(await text(download.stream)).toBe('document proof bytes');
    for (const user of [staff, outsider, client]) {
      await expect(toolsFor(user).getDocumentContent(user, { documentId: id })).rejects.toThrow();
      await expect(
        toolsFor(user).updateDocument(user, { documentId: id, fileName: 'forbidden' }),
      ).rejects.toThrow();
      await expect(toolsFor(user).deleteDocument(user, { documentId: id })).rejects.toThrow();
    }
    await expect(
      toolsFor(client).listProjectDocuments(client, { projectId: project }),
    ).rejects.toThrow();
    // Assigned staff retain their established project access.
    await admin.project.update({ where: { id: project }, data: { assignedToId: staff.id } });
    expect(
      ((await toolsFor(staff).getDocumentContent(staff, { documentId: id })) as any).content,
    ).toBe('document proof bytes');
    await toolsFor(staff).updateDocument(staff, { documentId: id, description: 'staff edit' });
    const updated = await tools.updateDocument(owner, { documentId: id, fileName: 'renamed.txt' });
    expect(updated.document.fileName).toBe('renamed.txt');
    await tools.deleteDocument(owner, { documentId: id });
    await expect(tools.getDocumentContent(owner, { documentId: id })).rejects.toThrow();
    await expect(documents.downloadFileProxy(a, owner, id)).rejects.toMatchObject({ status: 404 });
  });
  it('signs a public POST policy and GET without URL host rewriting', async () => {
    const key = `proof-${randomUUID()}`;
    const body = 'signed byte roundtrip';
    const post = await minio.getPresignedUploadPost(key, body.length);
    expect(new URL(post.url).hostname).toBe('localhost');
    const form = (bytes: string) => {
      const data = new FormData();
      for (const [name, value] of Object.entries(post.fields)) data.append(name, value);
      data.append('file', new Blob([bytes]));
      return data;
    };
    // PO-UP-1: storage itself refuses a body over the signed content-length-range.
    const tooBig = await fetch(post.url, { method: 'POST', body: form(body + 'x') });
    expect(tooBig.status).toBe(400);
    // PO156-R2-P3-3: the range is exact, so a shorter body is refused too.
    const tooSmall = await fetch(post.url, { method: 'POST', body: form(body.slice(1)) });
    expect(tooSmall.status).toBe(400);
    expect((await fetch(await minio.getPresignedDownloadUrl(key))).status).toBe(404);
    expect((await fetch(post.url, { method: 'POST', body: form(body) })).status).toBe(204);
    const get = await minio.getPresignedDownloadUrl(key);
    const res = await fetch(get);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('signed byte roundtrip');
    // Regression witness: a post-signing host substitution is rejected.
    expect((await fetch(get.replace('localhost', '127.0.0.1'))).status).toBe(403);
    await minio.deleteObject(key);
  });
});
