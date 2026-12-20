// Sentry / Glitchtip MUST be the first import — the SDK has to hook the
// Node runtime before any user code runs. No-op when SENTRY_DSN is unset.
import './instrument';

import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { globalValidationPipeOptions } from './common/http/validation-pipe-options';
import compression from 'compression';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { initializeOpenTelemetry } from './telemetry/opentelemetry';
import { WinstonModule } from 'nest-winston';
import { createLogger } from './common/logger/winston.config';
import { SentryFilter } from './common/filters/sentry.filter';
import { PublicUserInterceptor } from './common/serialization/public-user.interceptor';
import { createBodyParserMiddleware } from './common/http/body-limits';
import { createMcpCorsMiddleware } from './auth/oauth-discovery/mcp-cors';
import { createMcpTokenHintMiddleware } from './auth/oauth-discovery/mcp-401-hint';
import { logProjectOpsControls } from './config/boot-controls';
import { getApiPrefix } from './config/api-prefix';

async function bootstrap() {
  // Initialize OpenTelemetry
  initializeOpenTelemetry();

  const app = await NestFactory.create(AppModule, {
    logger: WinstonModule.createLogger(createLogger()),
    bodyParser: true,
  });

  const configService = app.get(ConfigService);

  // Boot controls summary: ONE info line with booleans/counts/enum words only
  // (no secret, no URL, no actor name), plus a WARN per boolean-style setting
  // whose value is set but unrecognized (PO-CONFIG-A2).
  logProjectOpsControls((key) => configService.get(key));

  // Security
  app.use(helmet());
  app.use(compression());
  app.useGlobalInterceptors(new PublicUserInterceptor());

  // Body size limits (PO-UP-2): default 1mb for every route; only the routes
  // that genuinely carry a large body (MCP upload_document, federation
  // quote-accepted PDF) keep a larger limit. See common/http/body-limits.ts.
  const apiPrefix = getApiPrefix(configService);
  app.use(createBodyParserMiddleware(apiPrefix));

  // MCP is a bearer-only browser surface. This middleware runs before Nest's
  // guards so preflight can answer without authentication and disallowed
  // browser origins are rejected without revealing auth state.
  app.use(createMcpCorsMiddleware(configService));

  // MCP-401-TOKEN-HINT-1: every 401 body on the MCP path gains one line saying
  // where a token comes from. Status and headers (incl. WWW-Authenticate) are
  // untouched; the hint rides along with the JSON body however that 401 was
  // produced (guard, filter or the controller's own refusal).
  app.use(createMcpTokenHintMiddleware());

  // CORS
  app.enableCors({
    origin: configService.get('CORS_ORIGIN', 'http://localhost:3001'),
    credentials: true,
  });

  // Global prefix
  app.setGlobalPrefix(apiPrefix, {
    // RFC 9728 metadata is served at the origin root, not under /api/v1.
    exclude: [
      '.well-known/oauth-protected-resource',
      '.well-known/oauth-protected-resource/api/v1/mcp',
    ],
  });

  // Global validation pipe. The options live in one place
  // (common/http/validation-pipe-options.ts) so test apps and unit tests can
  // build a byte-for-byte identical pipe (PO-VALPIPE-1).
  app.useGlobalPipes(new ValidationPipe(globalValidationPipeOptions));

  // Sentry filter — captures uncaught exceptions surfacing through Nest.
  // Process-level uncaught/unhandled handlers are already attached by the
  // SDK init in instrument.ts. Pass the adapter host explicitly so
  // BaseExceptionFilter has the HttpServer reference it needs to write
  // the response (without it, every 5xx path crashes with
  // `TypeError: Cannot read properties of undefined (reading 'isHeadersSent')`).
  const httpAdapterHost = app.get(HttpAdapterHost);
  app.useGlobalFilters(
    new SentryFilter(
      httpAdapterHost,
      configService.get<string>('FRONTEND_URL', 'https://projectops.unicorncommander.ai'),
    ),
  );

  // Swagger documentation
  const config = new DocumentBuilder()
    .setTitle('Project Ops API')
    .setDescription('Backend API for Project Ops project management system')
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'JWT',
        description: 'Enter JWT token',
        in: 'header',
      },
      'JWT-auth',
    )
    .addTag('auth', 'Authentication endpoints')
    .addTag('users', 'User management')
    .addTag('projects', 'Project management')
    .addTag('documents', 'Document operations')
    .addTag('comments', 'Comment operations')
    .addTag('audit', 'Audit log queries')
    .addTag('dashboard', 'Dashboard statistics')
    .addTag('health', 'Health check endpoints')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup(`${apiPrefix}/docs`, app, document, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  });

  const port = configService.get('PORT', 3000);
  await app.listen(port, '0.0.0.0');

  console.log(`🚀 Application is running on: http://0.0.0.0:${port}/${apiPrefix}`);
  console.log(`📚 Swagger documentation: http://0.0.0.0:${port}/${apiPrefix}/docs`);
}

bootstrap();
