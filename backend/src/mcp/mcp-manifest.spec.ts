/**
 * PO-MCP-MANIFEST-1: the published manifest (frontend/public/.well-known/
 * mcps.json) must list exactly the tools registered in mcp.service.ts.
 *
 * The MCP SDK stub (test-compat/mcp.ts) records every registerTool call, so
 * we build a real server for a user with time tracking enabled (the full
 * 69-tool surface) and compare the NAME set against the manifest. Names only:
 * the manifest is a hand-maintained public document, the registry is the code;
 * any drift (a tool added in code but never published, or a published tool
 * removed from code) would leave PAT callers guessing, so it fails here.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { UserRole } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';

const registered = new Map<string, unknown>();
setMcpToolRegistration((name, _schema, _handler) => {
  registered.set(name, true);
});

// rootDir is src/, so the manifest lives at <rootDir>/../../frontend/public/...
const manifestPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../frontend/public/.well-known/mcps.json',
);

const adminUser = () =>
  ({ id: 'u-admin', email: 'admin@example.com', role: UserRole.ADMIN, keycloakId: null }) as any;

function makeService(): McpService {
  const noop = {} as any;
  const workspace = {
    resolve: () => 'ws-1',
    resolveAuthorized: async () => 'ws-1',
    assertCanWrite: async () => undefined,
  } as any;
  return new McpService(
    noop,
    noop,
    noop,
    workspace,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    { nextProjectNumber: async () => 'P-00001' } as any,
    noop,
    noop,
    noop,
  );
}

describe('MCP manifest (frontend/public/.well-known/mcps.json) vs registry', () => {
  it('documents that the caller authorizes its own download in the same workspace', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const contentTool = manifest.tools.find(
      (tool: { name: string }) => tool.name === 'get_document_content',
    );
    expect(contentTool.description).toContain(
      "The backend download URL requires the caller's own authorization in the same workspace.",
    );
    expect(contentTool.description).not.toMatch(/hand the user a link|presigned/i);
  });

  it('lists exactly the tools registered in mcp.service.ts (names only)', async () => {
    const previous = process.env.TIME_TRACKING_ENABLED;
    process.env.TIME_TRACKING_ENABLED = 'true';
    try {
      registered.clear();
      await makeService().createServerForUser(adminUser(), null, null, null);

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const manifestNames: string[] = manifest.tools.map((tool: { name: string }) => tool.name);
      expect(new Set(manifestNames).size).toBe(manifestNames.length);

      const registeredNames = [...registered.keys()].sort();
      const manifestSorted = [...manifestNames].sort();
      expect(manifestSorted).toEqual(registeredNames);
    } finally {
      if (previous === undefined) delete process.env.TIME_TRACKING_ENABLED;
      else process.env.TIME_TRACKING_ENABLED = previous;
    }
  });
});
