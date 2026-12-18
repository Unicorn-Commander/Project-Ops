import 'reflect-metadata';
import { Readable, Writable } from 'stream';
import { finished } from 'node:stream/promises';
import { User } from '@prisma/client';
import type { Response } from 'express';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { inlineContentType, magicMatches } from './document-keys';

/**
 * Task 4619fbbd D2: GET /documents/:id/view used to serve the client-chosen
 * mime type inline from the app origin (stored XSS). Now only allowlisted
 * extensions whose bytes match are inline, always with nosniff.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const HTML = Buffer.from('<html><script>alert(document.cookie)</script></html>');

describe('GET /documents/:id/view and /download headers (D2)', () => {
  let app: INestApplication;
  let current: { fileName: string; mimeType: string; bytes: Buffer };
  const service = {
    downloadFileProxy: jest.fn(async () => ({
      stream: Readable.from([current.bytes]),
      fileName: current.fileName,
      mimeType: current.mimeType,
      size: current.bytes.length,
    })),
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [DocumentsController],
      providers: [
        { provide: DocumentsService, useValue: service },
        {
          provide: WorkspaceContextService,
          useValue: { resolveFederationDelegation: async () => ({ kind: 'none' }) },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u-staff', role: 'STAFF' };
      req.workspaceId = 'ws-a';
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());

  const view = () =>
    request(app.getHttpServer())
      .get('/documents/d1/view')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

  it('an .html upload (client said text/html) is served as attachment with nosniff', async () => {
    current = { fileName: 'invoice.html', mimeType: 'text/html', bytes: HTML };
    const res = await view().expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(res.body, HTML)).toBe(0);
  });

  it('an SVG claimed as image/svg+xml is an attachment', async () => {
    current = { fileName: 'logo.svg', mimeType: 'image/svg+xml', bytes: Buffer.from('<svg/>') };
    const res = await view().expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-type']).toBe('application/octet-stream');
  });

  it('HTML bytes named .png (client said image/png) are an attachment', async () => {
    current = { fileName: 'cat.png', mimeType: 'image/png', bytes: HTML };
    const res = await view().expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('a real PNG is inline with the server type (not the client one) and nosniff', async () => {
    current = { fileName: 'cat.png', mimeType: 'text/html', bytes: PNG };
    const res = await view().expect(200);
    expect(res.headers['content-disposition']).toBe('inline; filename="cat.png"');
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(res.body, PNG)).toBe(0);
  });

  it('serves CSV bytes as an octet-stream attachment with nosniff', async () => {
    current = {
      fileName: 'data.CSV',
      mimeType: 'text/csv',
      bytes: Buffer.from('name,count\nExample,1\n'),
    };
    const chunks: Buffer[] = [];
    const response = Object.assign(
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          chunks.push(chunk);
          done();
        },
      }),
      { set: jest.fn() },
    );
    const controller = app.get(DocumentsController);
    await controller.viewFile(
      'ws-a',
      { id: 'u-staff' } as User,
      'd1',
      response as unknown as Response,
    );
    await finished(response);
    expect(response.set).toHaveBeenCalledWith({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="data.CSV"',
      'Content-Length': current.bytes.length,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
    });
    expect(Buffer.concat(chunks)).toEqual(current.bytes);
  });

  it('a .txt is inline as text/plain whatever the client claimed', async () => {
    current = { fileName: 'notes.txt', mimeType: 'text/html', bytes: HTML };
    const res = await view().expect(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^inline;/);
  });

  it('a quote in the file name cannot break out of the header parameter', async () => {
    current = { fileName: 'a".pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7') };
    const res = await view().expect(200);
    expect(res.headers['content-disposition']).toBe('inline; filename="a_.pdf"');
  });

  it('the view response carries the F87-145-CSP sandbox policy and nosniff', async () => {
    current = { fileName: 'cat.png', mimeType: 'image/png', bytes: PNG };
    const res = await view().expect(200);
    expect(res.headers['content-security-policy']).toBe(
      "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('/download is always attachment with nosniff', async () => {
    current = { fileName: 'invoice.html', mimeType: 'text/html', bytes: HTML };
    const res = await request(app.getHttpServer()).get('/documents/d1/download').expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('inline allowlist helpers', () => {
  it.each(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt'])('%s is inline-eligible', (ext) => {
    expect(inlineContentType(`f.${ext}`)).not.toBeNull();
  });
  it.each(['html', 'htm', 'svg', 'xml', 'xhtml', 'js', 'bin'])('%s is never inline', (ext) => {
    expect(inlineContentType(`f.${ext}`)).toBeNull();
  });
  it('magic bytes', () => {
    expect(magicMatches('a.pdf', Buffer.from('%PDF-1.4'))).toBe(true);
    expect(magicMatches('a.pdf', HTML)).toBe(false);
    expect(magicMatches('a.gif', Buffer.from('GIF89a'))).toBe(true);
    expect(magicMatches('a.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(magicMatches('a.webp', Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe(true);
    expect(magicMatches('a.html', HTML)).toBe(false);
  });
});
