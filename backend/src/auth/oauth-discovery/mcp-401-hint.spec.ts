/**
 * MCP-401-TOKEN-HINT-1: every 401 the MCP endpoint returns tells a new
 * customer's AI client where a token comes from — one extra line in the JSON
 * body. Status, headers (the RFC 9728 WWW-Authenticate challenge included)
 * and every pre-existing body field stay exactly as they were; REST 401s and
 * successful MCP responses do not change at all.
 */
import {
  All,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Request, Response } from 'express';
import request from 'supertest';
import { setMcpUnauthorizedHeader } from './mcp-auth-header';
import { createMcpTokenHintMiddleware } from './mcp-401-hint';

const HINT_LINE =
  "Create a token in Project-Ops > Settings > API tokens, or sign in through your AI client's connector.";

// Flipped per test: the guard refuses while true (like a failed JwtAuthGuard).
let denyNext = true;

@Injectable()
class DenyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (!denyNext) return true;
    const http = context.switchToHttp();
    // Same challenge the real JwtAuthGuard attaches on MCP 401s (and skips
    // everywhere else, via isMcpRequest).
    setMcpUnauthorizedHeader(http.getRequest<Request>(), http.getResponse<Response>());
    throw new UnauthorizedException();
  }
}

@Controller('mcp')
class McpProbeController {
  @All()
  @UseGuards(DenyGuard)
  handle() {
    return { ok: true };
  }
}

@Controller('rest-probe')
class RestProbeController {
  @Get()
  @UseGuards(DenyGuard)
  handle() {
    return { ok: true };
  }
}

describe('MCP 401 token hint (MCP-401-TOKEN-HINT-1)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [McpProbeController, RestProbeController],
    }).compile();
    app = module.createNestApplication();
    // Same mount point as main.ts.
    app.use(createMcpTokenHintMiddleware());
    app.setGlobalPrefix('api/v1');
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    denyNext = true;
  });

  it('adds exactly the hint line to an unauthenticated MCP 401 body', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      .expect(401);

    expect(response.body).toEqual({
      statusCode: 401,
      message: 'Unauthorized',
      hint: HINT_LINE,
    });
    expect(JSON.stringify(response.body)).toContain(HINT_LINE);
  });

  it('keeps the status and the WWW-Authenticate challenge exactly as they were', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/mcp')
      .set('Authorization', 'Bearer po_pat_synthetic_invalid')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      .expect(401);

    expect(response.headers['www-authenticate']).toMatch(
      /^Bearer realm="project-ops-mcp", resource_metadata="http:\/\/[^\"]+\/.well-known\/oauth-protected-resource\/api\/v1\/mcp", error="invalid_token"$/,
    );
    expect(response.body.hint).toBe(HINT_LINE);
    // No presented credential is copied into the body.
    expect(JSON.stringify(response.body)).not.toContain('po_pat_synthetic_invalid');
  });

  it('leaves REST 401 bodies untouched', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/rest-probe').expect(401);

    expect(response.body).toEqual({ statusCode: 401, message: 'Unauthorized' });
    expect(response.body.hint).toBeUndefined();
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('leaves a successful MCP response untouched', async () => {
    denyNext = false;
    const response = await request(app.getHttpServer())
      .post('/api/v1/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      .expect(200);

    expect(response.body).toEqual({ ok: true });
  });
});
