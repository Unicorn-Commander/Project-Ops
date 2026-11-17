/**
 * ONE-TIME, REVERSIBLE data step: demote to STAFF every GLOBAL `UserRole.ADMIN`
 * who is not a member of the instance-operator workspace (DEFAULT_WORKSPACE_ID).
 *
 * Why: every Ops-Center org OWNER used to be minted a global ADMIN at JIT
 * sign-in, so every paying customer is a global ADMIN today. Owner authority
 * now comes from the OWNER membership of their own workspace (see
 * src/common/workspace/effective-role.ts); this removes the stale global role.
 * Operators (any non-REVOKED membership in the operator workspace) are kept.
 *
 * NOT a migration. Never runs on its own. Kit runs it per ring at release:
 *
 *   # dry run (default): prints counts, writes the planned ids to a file
 *   npx ts-node scripts/demote-global-admins.ts
 *
 *   # write: demote, and write the record file used to undo
 *   npx ts-node scripts/demote-global-admins.ts --apply [--out <file>]
 *
 *   # undo: restore ADMIN for the ids in an applied record (dry run unless --apply)
 *   npx ts-node scripts/demote-global-admins.ts --undo <file> --apply
 *
 * Reads DATABASE_URL (the BYPASSRLS admin URL; `users` has no RLS policy
 * anyway) and DEFAULT_WORKSPACE_ID from the environment. stdout carries
 * COUNTS ONLY: no id, email or name is ever printed. The record file holds
 * user ids only and is never an existing file: an --out path that already
 * exists is refused before the database is read, and the file is then
 * created exclusively (mode 0600, fsynced) with the planned ids BEFORE the
 * demotion transaction, so a path that appears in between fails the run
 * with nothing changed. The ids actually changed are written into that file
 * inside the transaction, before commit: a record that cannot be written
 * rolls the demotions back.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
} from 'fs';
import { resolve } from 'path';
import { PrismaClient } from '@prisma/client';
import { DemotionPrisma, runDemotion } from '../src/users/demote-global-admins';
import { defaultWorkspaceId } from '../src/common/workspace/workspace.util';

const USAGE = `usage: demote-global-admins.ts [--apply] [--out <file>] [--undo <file>]
  (no flags)      dry run: counts on stdout, planned ids written to --out
  --apply         write to the database (demote, or restore with --undo)
  --out <file>    record file path (default ./demote-global-admins-<timestamp>.json)
  --undo <file>   restore ADMIN for the ids in an applied record file`;

function parseArgs(argv: string[]) {
  let apply = false;
  let out: string | undefined;
  let undo: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--out') out = argv[++i];
    else if (a === '--undo') undo = argv[++i];
    else if (a === '--help' || a === '-h') return { help: true as const };
    else throw new Error(`unknown argument: ${a}\n${USAGE}`);
  }
  if (undo !== undefined && !undo) throw new Error(`--undo needs a file\n${USAGE}`);
  if (out !== undefined && !out) throw new Error(`--out needs a file\n${USAGE}`);
  return { help: false as const, apply, out, undo };
}

/** Replace the open file's content with `content` and flush it to disk. */
function writeRecordFile(fd: number, content: string): void {
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, content, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const operatorWorkspaceId = defaultWorkspaceId();
  if (!process.env.DEFAULT_WORKSPACE_ID) {
    console.warn('DEFAULT_WORKSPACE_ID is not set; using the all-zero fallback operator workspace');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = resolve(args.out ?? `demote-global-admins-${stamp}.json`);
  const prisma = new PrismaClient();
  // The step's narrow Prisma surface; the interactive-transaction overload is
  // spelled out because PrismaClient.$transaction is overloaded.
  const db: DemotionPrisma = {
    user: prisma.user,
    membership: prisma.membership,
    $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
  };
  try {
    await runDemotion(db, {
      operatorWorkspaceId,
      apply: args.apply,
      undoFile: args.undo ? resolve(args.undo) : undefined,
      outFile,
      readFile: (p) => readFileSync(p, 'utf8'),
      fileExists: (p) => existsSync(p),
      createRecord: (p, c) => writeRecordFile(openSync(p, 'wx', 0o600), c),
      // 'r+': never creates; only the file createRecord made is rewritten.
      finalizeRecord: (p, c) => writeRecordFile(openSync(p, 'r+'), c),
      log: (line) => console.log(line),
    });
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`demote-global-admins failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
