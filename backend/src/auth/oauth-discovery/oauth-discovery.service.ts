import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';

export const MCP_PATH = '/api/v1/mcp';
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const RESOURCE_DOCUMENTATION_URL = 'https://unicorncommander.ai/platform/bring-your-own-ai';

export interface ConfigReader {
  get<T = any>(propertyPath: string, defaultValue?: T): T;
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  scopes_supported: string[];
  resource_name: string;
  resource_documentation: string;
}

/**
 * The public API origin is explicit in deployments and request-derived for
 * local/self-hosted instances. A configured value is an origin, not a path;
 * the MCP path is appended here so the metadata cannot drift from the route.
 */
@Injectable()
export class OAuthDiscoveryService implements OnModuleInit {
  private readonly logger = new Logger(OAuthDiscoveryService.name);

  constructor(private readonly config: ConfigService) {}

  /**
   * PO-SSRF-2: in production without PUBLIC_API_BASE_URL the metadata is
   * derived from the Host header only (X-Forwarded-Host ignored). Say so
   * ONCE at boot; booting must never fail over this.
   */
  onModuleInit(): void {
    if (isProductionEnv() && !this.config.get<string>('PUBLIC_API_BASE_URL')?.trim()) {
      this.logger.warn(
        'PUBLIC_API_BASE_URL is unset while NODE_ENV is production: MCP discovery ' +
          'metadata is derived from the Host header only (X-Forwarded-Host is ' +
          'ignored). Set PUBLIC_API_BASE_URL to the public API origin.',
      );
    }
  }

  getMetadata(request: Request): ProtectedResourceMetadata {
    const publicOrigin = resolvePublicOrigin(request, this.config);
    return {
      resource: `${publicOrigin}${MCP_PATH}`,
      authorization_servers: [this.getAuthorizationServer()],
      bearer_methods_supported: ['header'],
      // Exactly what Keycloak's anonymous-DCR policy allows; the realm scope `mcp` carries this app's audience + uc_uid.
      scopes_supported: ['openid', 'profile', 'email', 'offline_access', 'mcp'],
      resource_name: 'Project Ops MCP',
      resource_documentation: RESOURCE_DOCUMENTATION_URL,
    };
  }

  getAuthorizationServer(): string {
    const base = (this.config.get<string>('KEYCLOAK_URL', 'http://uchub-keycloak:8080') || '')
      .trim()
      .replace(/\/+$/, '');
    const realm = this.config.get<string>('KEYCLOAK_REALM', 'uchub') || 'uchub';
    return `${base}/realms/${encodeURIComponent(realm)}`;
  }
}

/**
 * Resolve only an origin. Rejecting userinfo, query strings, and fragments
 * keeps Host-derived metadata from becoming a credential-bearing URL.
 */
export function resolvePublicOrigin(request: Request, config?: ConfigReader): string {
  const configured = config?.get<string>('PUBLIC_API_BASE_URL');
  if (configured?.trim()) {
    const origin = parseOrigin(configured.trim());
    if (origin) return origin;
  }

  const forwardedProto = firstHeader(request.headers['x-forwarded-proto']);
  const protocol = normalizeProtocol(forwardedProto || request.protocol || 'http');
  // PO-SSRF-2: a client-sent X-Forwarded-Host must not be reflected into the
  // resource/authorization_servers metadata in production when no public
  // origin is configured. There, trust only the Host header.
  const forwardedHost = isProductionEnv()
    ? undefined
    : firstHeader(request.headers['x-forwarded-host']);
  const requestHost = typeof request.get === 'function' ? request.get('host') : undefined;
  const host = forwardedHost || firstHeader(request.headers.host) || requestHost;
  const origin = parseOrigin(`${protocol}://${host || 'localhost'}`);
  return origin || `${protocol}://localhost`;
}

/** Production rule shared with env.validation and boot-controls: unset means production. */
function isProductionEnv(): boolean {
  return (process.env.NODE_ENV ?? 'production') === 'production';
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]?.split(',')[0]?.trim() || undefined;
  if (typeof value === 'string') return value.split(',')[0]?.trim() || undefined;
  return undefined;
}

function normalizeProtocol(value: string): 'http' | 'https' {
  return value.trim().toLowerCase() === 'https' ? 'https' : 'http';
}

function parseOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}
