/**
 * NestJS exception filter that forwards 5xx errors to Sentry / Glitchtip.
 *
 * 4xx is intentionally not reported — those are the user's fault and would
 * just be noise. Anything that comes through as a non-HttpException is
 * always reported (uncaught code paths).
 *
 * Wraps Nest's BaseExceptionFilter so the default error response shape is
 * preserved AFTER we capture. BaseExceptionFilter needs the HttpAdapter
 * passed in via the constructor — without it the filter throws
 * `TypeError: Cannot read properties of undefined (reading 'isHeadersSent')`
 * on every error path (which we hit on every dashboard load post-v1.6.5
 * until this was fixed in v1.6.12).
 */

import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
  Optional,
} from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import { Request, Response } from 'express';
import { ProblemDocumentException } from '../http/problem-document';
import { redactRequestUrl, redactText } from '../logging/redact-error';
import { isBrowserNavigation, redirectNavigationToSignIn } from './navigation-auth-redirect';

/**
 * Build the Sentry user scope for a 5xx event.
 *
 * SN-1: the user id only. The email and username are personal data that do
 * not belong in a third-party error sink, and the role is not needed to
 * triage a 5xx. Returns `undefined` when the request carries no user id (the
 * caller then leaves the scope user unset).
 */
export function sentryUserScope(
  req: Record<string, unknown> | null | undefined,
): { id: string } | undefined {
  const user = (req as { user?: { id?: unknown } } | null | undefined)?.user;
  if (user && typeof user.id === 'string' && user.id.length > 0) {
    return { id: user.id };
  }
  return undefined;
}

@Catch()
export class SentryFilter extends BaseExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(SentryFilter.name);

  constructor(
    // Optional + Inject so this filter still works when instantiated
    // directly via `new SentryFilter()` (which is what useGlobalFilters
    // does today). The recommended pattern would be to bind it via the
    // APP_FILTER provider so DI hands us the adapter — but the manual
    // path is simpler for one filter.
    @Optional() @Inject(HttpAdapterHost) httpAdapterHost?: HttpAdapterHost,
    // PO-AUTH-RAW401-1: where a refused browser navigation is sent to sign in.
    private readonly frontendUrl?: string,
  ) {
    super(httpAdapterHost?.httpAdapter);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();

    if (exception instanceof ProblemDocumentException) {
      const response = ctx.getResponse<Response>();
      response.status(exception.getStatus());
      response.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
      response.send(JSON.stringify(exception.getResponse()));
      return;
    }

    // PO-AUTH-RAW401-1: a top-level browser navigation that is refused (no,
    // stale, wrong-key or expired session; failed SSO callback) ends on the
    // sign-in page, never on the API's raw JSON body. fetch/XHR and any
    // Authorization-header client keep the JSON 401.
    if (
      this.frontendUrl &&
      exception instanceof HttpException &&
      exception.getStatus() === HttpStatus.UNAUTHORIZED &&
      isBrowserNavigation(req)
    ) {
      redirectNavigationToSignIn(req, ctx.getResponse<Response>(), this.frontendUrl);
      return;
    }

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    if (status >= 500) {
      const requestId =
        (req as any)?.id ?? (req as any)?.requestId ?? (req as any)?.headers?.['x-request-id'];
      // A 5xx message can embed a DSN / presigned URL; log it redacted.
      const message =
        exception instanceof Error ? redactText(exception.message) : 'Unknown exception';
      // PO-SSO-2: the URL can carry the single-use client-signup invite token
      // in its path; redact it before it reaches the log or the Sentry tag.
      const redactedUrl = redactRequestUrl(req?.originalUrl ?? req?.url ?? '');
      this.logger.error(
        `${req?.method ?? 'UNKNOWN'} ${redactedUrl || 'UNKNOWN'} ${status} - ${message}${requestId ? ` requestId=${requestId}` : ''}`,
        // The stack's first line repeats the message, so it needs the same
        // redaction before it reaches the log.
        exception instanceof Error ? redactText(exception.stack ?? '') || undefined : undefined,
      );
      Sentry.withScope((scope) => {
        scope.setTag('http.method', req?.method);
        scope.setTag('http.url', redactedUrl);
        // The user is set by Passport — exists on most authenticated routes.
        // SN-1: id only (see sentryUserScope); email/username stay out of the
        // third-party error sink.
        const sentryUser = sentryUserScope(req as { user?: unknown });
        if (sentryUser) {
          scope.setUser(sentryUser);
        }
        Sentry.captureException(exception);
      });
    }

    // Hand off to BaseExceptionFilter to produce the actual HTTP response.
    super.catch(exception, host);
  }
}
