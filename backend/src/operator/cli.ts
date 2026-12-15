import { PrismaClient } from '@prisma/client';
import { erasePerson, EraseOptions, EraseRefusal, formatErasure } from './erase-person';

export const USAGE =
  'node dist/operator/cli.js erase-person --user <id> [--workspace <id>] [--all-workspaces] [--apply --hold-check <reference|none-found>]';
export function parseEraseArgs(
  argv: string[],
  workspaceId = process.env.DEFAULT_WORKSPACE_ID,
): EraseOptions {
  if (argv[0] !== 'erase-person') throw new EraseRefusal(USAGE);
  const opts: EraseOptions = { userId: '', workspaceId: workspaceId ?? '' };
  const seen = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) throw new EraseRefusal(USAGE);
    seen.add(arg);
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--all-workspaces') opts.allWorkspaces = true;
    else if (arg === '--user' || arg === '--workspace' || arg === '--hold-check') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new EraseRefusal(USAGE);
      if (arg === '--user') opts.userId = value;
      else if (arg === '--workspace') opts.workspaceId = value;
      else opts.holdCheck = value;
    } else throw new EraseRefusal(USAGE);
  }
  if (!opts.userId || !opts.workspaceId) throw new EraseRefusal(USAGE);
  return opts;
}

async function main() {
  const opts = parseEraseArgs(process.argv.slice(2));
  // Never enable Prisma query/error logging: parameters can contain personal data.
  const db = new PrismaClient({ log: [] });
  try {
    console.log(formatErasure(opts.userId, await erasePerson(db, opts)));
  } finally {
    await db.$disconnect();
  }
}
if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof EraseRefusal ? error.message : 'Erasure failed; transaction rolled back.',
    );
    process.exitCode = 1;
  });
}
