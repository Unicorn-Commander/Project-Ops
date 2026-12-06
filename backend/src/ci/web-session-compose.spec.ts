import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('web session key compose mapping', () => {
  it.each([
    ['docker-compose.selfhost.yml', 'backend'],
    ['infrastructure/docker/docker-compose.yml', 'project-ops-backend'],
  ])('passes the optional key to %s backend', (file, service) => {
    const compose = readFileSync(resolve(repoRoot, file), 'utf8');
    const backend = compose
      .split(new RegExp(`^  ${service}:\\s*$`, 'm'))[1]
      ?.split(/^  [\w-]+:\s*$/m)[0];
    expect(backend).toBeDefined();
    expect(backend).toMatch(/^      PO_SESSION_JWT_SECRET: \$\{PO_SESSION_JWT_SECRET:-\}$/m);
  });
});
