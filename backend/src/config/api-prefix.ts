import type { ConfigService } from '@nestjs/config';

const DEFAULT_API_PREFIX = 'api/v1';

export function getApiPrefix(config?: ConfigService): string {
  return (config?.get<string>('API_PREFIX', DEFAULT_API_PREFIX) ?? DEFAULT_API_PREFIX).replace(
    /^\/+|\/+$/g,
    '',
  );
}
