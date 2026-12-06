import { ArgumentsHost } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { ProblemDocumentException } from '../http/problem-document';
import { SentryFilter, sentryUserScope } from './sentry.filter';

describe('SentryFilter', () => {
  it('logs an unhandled 500 with method, path, message, and request id', () => {
    const adapter = { isHeadersSent: () => false, reply: jest.fn() };
    const filter = new SentryFilter({ httpAdapter: adapter } as any);
    const error = new Error('boom');
    const logger = jest.spyOn((filter as any).logger, 'error').mockImplementation();
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = {
      method: 'POST',
      originalUrl: '/api/v1/triage/ingest',
      headers: { 'x-request-id': 'req-1' },
    };
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getArgByIndex: (index: number) => (index === 1 ? response : request),
    } as unknown as ArgumentsHost;

    filter.catch(error, host);

    expect(logger).toHaveBeenCalledWith(
      expect.stringContaining('POST /api/v1/triage/ingest 500 - boom requestId=req-1'),
      expect.any(String),
    );
  });

  it('logs a 5xx message redacted, never the raw DSN/secret (PO146-R2-3)', () => {
    const adapter = { isHeadersSent: () => false, reply: jest.fn() };
    const filter = new SentryFilter({ httpAdapter: adapter } as any);
    const error = new Error('db down postgresql://app:REMOVED@db:5432/x password=s3cret');
    const logger = jest.spyOn((filter as any).logger, 'error').mockImplementation();
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = { method: 'GET', originalUrl: '/api/v1/health', headers: {} };
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getArgByIndex: (index: number) => (index === 1 ? response : request),
    } as unknown as ArgumentsHost;

    filter.catch(error, host);

    const logged = logger.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('db down');
    expect(logged).not.toContain('s3cret');
  });

  it('redacts the client-signup invite token from the logged URL (PO-SSO-2)', () => {
    const adapter = { isHeadersSent: () => false, reply: jest.fn() };
    const filter = new SentryFilter({ httpAdapter: adapter } as any);
    const error = new Error('join failed');
    const logger = jest.spyOn((filter as any).logger, 'error').mockImplementation();
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const inviteToken = 'inv_9f8e7d6c5b4a3210fedcba9876543210';
    const request = {
      method: 'POST',
      originalUrl: `/auth/client-signup/${inviteToken}`,
      headers: {},
    };
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getArgByIndex: (index: number) => (index === 1 ? response : request),
    } as unknown as ArgumentsHost;

    filter.catch(error, host);

    const logged = logger.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('/auth/client-signup/[REDACTED]');
    expect(logged).not.toContain(inviteToken);
  });

  it.each([
    'token',
    '%74%6F%6B%65%6E',
    '%54o%4BeN',
    '%ZZ',
    'X-%41mz-Date',
    'accesstoken',
    'clientsecret',
    'token+suffix',
    'token suffix',
    'X-Amz+Date',
    'X-Amz Date',
    '%61ccess%74oken',
    '%2561ccess%2574oken',
    '%63lient%73ecret',
    '%2563lient%2573ecret',
    ...[2, 3, 6].map((depth) =>
      Array.from({ length: depth - 1 }).reduce<string>(
        (encoded) => encodeURIComponent(encoded),
        '%74%6F%6B%65%6E',
      ),
    ),
  ])('redacts query name %s from the log and Sentry http.url', (name) => {
    const adapter = { isHeadersSent: () => false, reply: jest.fn() };
    const filter = new SentryFilter({ httpAdapter: adapter } as any);
    const logger = jest.spyOn((filter as any).logger, 'error').mockImplementation();
    const tags: Record<string, unknown> = {};
    const setTag = jest.spyOn(Sentry.Scope.prototype, 'setTag').mockImplementation(function (
      this: Sentry.Scope,
      key: string,
      value: unknown,
    ) {
      tags[key] = value;
      return this;
    });
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = {
      method: 'GET',
      originalUrl: `/api/v1/things?${name}=abc&a=1`,
      headers: {},
    };
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getArgByIndex: (index: number) => (index === 1 ? response : request),
    } as unknown as ArgumentsHost;

    filter.catch(new Error('failed'), host);

    const logged = logger.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).not.toContain('abc');
    expect(logged).toContain('a=1');
    expect(tags['http.url']).toEqual('/api/v1/things?a=1');
    expect(JSON.stringify(tags)).not.toContain('abc');
    setTag.mockRestore();
    logger.mockRestore();
  });

  // SN-1: @sentry/node's ESM namespace is sealed under jest (read-only,
  // non-extensible, and `jest.mock` does not reach the filter's import), so
  // the user-scope building is extracted to `sentryUserScope` and tested
  // directly. It must carry the id only: the email/username are personal data
  // that do not belong in a third-party error sink.
  it('SN-1: the Sentry user scope carries the id only, no email or username', () => {
    const user = sentryUserScope({
      user: {
        id: 'user-123',
        email: 'someone@example.com',
        username: 'somebody',
        role: 'STAFF',
      },
    });
    expect(user).toEqual({ id: 'user-123' });
    expect(JSON.stringify(user)).not.toContain('someone@example.com');
    expect(JSON.stringify(user)).not.toContain('somebody');
    expect(JSON.stringify(user)).not.toContain('STAFF');
  });

  it('SN-1: the Sentry user scope is omitted when the request has no user id', () => {
    expect(
      sentryUserScope({ user: { email: 'someone@example.com', username: 'somebody' } }),
    ).toBeUndefined();
    expect(sentryUserScope({})).toBeUndefined();
    expect(sentryUserScope(undefined)).toBeUndefined();
    expect(sentryUserScope(null)).toBeUndefined();
  });

  // PO-TESTGAP-1c (F196, PR #218): catch() must call sentryUserScope with the
  // request user and set the result on the Sentry scope for 5xx errors.
  // @sentry/node's ESM namespace is sealed under jest, so we spy on
  // Scope.prototype.setUser (the method withScope hands to the filter) to
  // observe what the filter passes to the scope.
  it('PO-TESTGAP-1c: catch() sets the Sentry scope user from the request user on a 5xx', () => {
    const adapter = { isHeadersSent: () => false, reply: jest.fn() };
    const filter = new SentryFilter({ httpAdapter: adapter } as any);
    const logger = jest.spyOn((filter as any).logger, 'error').mockImplementation();
    const scopeUsers: unknown[] = [];
    const setUserSpy = jest.spyOn(Sentry.Scope.prototype, 'setUser').mockImplementation(function (
      this: Sentry.Scope,
      user,
    ) {
      scopeUsers.push(user);
      return this;
    });
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = {
      method: 'GET',
      originalUrl: '/api/v1/tasks',
      headers: {},
      user: { id: 'user-7', email: 'someone@example.com', role: 'STAFF' },
    };
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getArgByIndex: (index: number) => (index === 1 ? response : request),
    } as unknown as ArgumentsHost;

    filter.catch(new Error('boom'), host);

    expect(setUserSpy).toHaveBeenCalledTimes(1);
    expect(setUserSpy.mock.calls[0][0]).toEqual({ id: 'user-7' });

    setUserSpy.mockRestore();
    logger.mockRestore();
  });

  it('writes a suspended-workspace refusal as a problem document', () => {
    const filter = new SentryFilter();
    const exception = new ProblemDocumentException({
      type: 'https://example.com/problems/workspace-not-writable',
      title: 'Workspace is not writable',
      status: 403,
      detail: 'Workspace ws-1 is suspended. Reads are allowed; writes are refused.',
      workspace_id: 'ws-1',
      workspace_status: 'suspended',
    });
    const response = {
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
      send: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', originalUrl: '/api/v1/projects' }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;

    filter.catch(exception, host);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'application/problem+json; charset=utf-8',
    );
    const body = JSON.parse(response.send.mock.calls[0][0]);
    expect(body.status).toBe(403);
    expect(body.workspace_status).toBe('suspended');
    expect(body.title).toBe('Workspace is not writable');
  });
});
