import express from 'express';
import request from 'supertest';
import {
  DEFAULT_BODY_LIMIT,
  LARGE_BODY_LIMIT,
  createBodyParserMiddleware,
  largeBodyPaths,
} from './body-limits';

// PO-UP-2: default body limit is 1mb; only the MCP and federation quote-accepted
// routes keep the larger limit. A bare express app exercises the exact
// middleware main.ts installs.
function buildApp() {
  const app = express();
  app.use(createBodyParserMiddleware('api/v1'));
  const ok = (req: any, res: any) =>
    res.status(200).json({ bytes: JSON.stringify(req.body ?? {}).length });
  app.post('/api/v1/mcp', ok);
  app.post('/api/v1/federation/quotes/accepted', ok);
  app.post('/api/v1/projects', ok);
  return app;
}

// A JSON body whose serialized size is just over `targetBytes`.
function bodyOver(targetBytes: number): string {
  const prefix = '{"pad":"';
  const suffix = '"}';
  const pad = 'x'.repeat(Math.max(0, targetBytes - prefix.length - suffix.length));
  return `${prefix}${pad}${suffix}`;
}

describe('PO-UP-2 body size limits', () => {
  const app = buildApp();

  it('defaults to 1mb and keeps a larger limit only on the two large-body routes', () => {
    expect(DEFAULT_BODY_LIMIT).toBe('1mb');
    expect(largeBodyPaths('api/v1')).toEqual(
      new Set([
        '/api/v1/mcp',
        '/api/v1/federation/quotes/accepted',
        '/mcp',
        '/federation/quotes/accepted',
      ]),
    );
    expect(LARGE_BODY_LIMIT).toBe('40mb');
  });

  it('rejects a 2mb body on a normal route with 413', async () => {
    await request(app)
      .post('/api/v1/projects')
      .set('Content-Type', 'application/json')
      .send(bodyOver(2 * 1000 * 1000))
      .expect(413);
  });

  it('accepts a body over 1mb on the MCP route', async () => {
    await request(app)
      .post('/api/v1/mcp')
      .set('Content-Type', 'application/json')
      .send(bodyOver(2 * 1000 * 1000))
      .expect(200);
  });

  it('accepts a body over 1mb on the federation quote-accepted route', async () => {
    await request(app)
      .post('/api/v1/federation/quotes/accepted')
      .set('Content-Type', 'application/json')
      .send(bodyOver(2 * 1000 * 1000))
      .expect(200);
  });

  // F6: a trailing slash must get the SAME large limit (normalised match).
  it('accepts a body over 1mb on the MCP route with a trailing slash', async () => {
    await request(app)
      .post('/api/v1/mcp/')
      .set('Content-Type', 'application/json')
      .send(bodyOver(2 * 1000 * 1000))
      .expect(200);
  });
});
