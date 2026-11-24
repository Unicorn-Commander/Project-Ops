import { Injectable, NestInterceptor, ExecutionContext, CallHandler, Logger } from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { redactRequestUrl } from '../logging/redact-error';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger(LoggingInterceptor.name);

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const { method, originalUrl, url } = request;
    const now = Date.now();

    return next.handle().pipe(
      tap(() => {
        const response = context.switchToHttp().getResponse();
        const delay = Date.now() - now;
        // PO152-R2-3: same redaction as the Sentry filter, so the client-signup
        // invite token never reaches the log even if this interceptor is wired up.
        this.logger.log(
          `${method} ${redactRequestUrl(originalUrl ?? url)} ${response.statusCode} - ${delay}ms`,
        );
      }),
    );
  }
}
