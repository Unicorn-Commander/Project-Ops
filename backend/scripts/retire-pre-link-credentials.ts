/**
 * ONE-TIME release step: retire every credential that predates the SSO link
 * on rows that were ALREADY linked before this release.
 *
 * Why: until this release the SSO link kept a row's local password and
 * retired nothing. A row pre-squatted by a workspace admin (created for a
 * not-yet-used email, given a password) and then claimed by the real person
 * through SSO still opened for the admin: by password, by any JWT they held
 * (no `ver` claim reads as generation 0) and by any personal access token
 * they minted (which may never expire). The new link path cleans all of
 * that at link time; rows linked before the deploy never pass through it.
 *
 *  (a) keycloakId set AND password set AND NOT localLoginAllowed: clear the
 *      password and forcePasswordChange, bump tokenVersion, revoke every
 *      active PAT of the row.
 *  (b) every other row with keycloakId set: bump tokenVersion only (one
 *      forced re-login of local JWT sessions; SSO users sign in again
 *      through SSO; PATs untouched so agent and integration PATs keep working).
 *
 * NOT a migration. Never runs on its own. Kit runs it per ring at release,
 * right after the migration that adds tokenVersion and localLoginAllowed:
 *
 *   # dry run (default): prints counts, writes the planned ids to a file
 *   npx ts-node scripts/retire-pre-link-credentials.ts
 *
 *   # write: retire, and write the record file used to undo the PAT part
 *   npx ts-node scripts/retire-pre-link-credentials.ts --apply [--out <file>]
 *
 *   # undo: restore the PATs an applied record revoked (dry run unless --apply)
 *   npx ts-node scripts/retire-pre-link-credentials.ts --undo <file> --apply
 *
 * Reads DATABASE_URL (the BYPASSRLS admin URL; `users` has no RLS policy
 * anyway). stdout carries COUNTS ONLY: no id, email or name is ever printed.
 * The record file holds user and PAT ids only and is never an existing
 * file: an --out path that already exists is refused before the database is
 * read, and the file is then created exclusively (mode 0600, fsynced) with
 * the planned ids BEFORE the transaction, so a path that appears in between
 * fails the run with nothing changed. The ids actually changed are written
 * into that file inside the transaction, before commit: a record that cannot
 * be written rolls everything back.
 *
 * --undo restores ONLY the PATs this run revoked (matched by id and the
 * run's revocation stamp). A cleared password is gone and a generation bump
 * stays: reverting it would re-admit the sessions this step exists to retire.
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
import { RetirePrisma, runRetirement } from '../src/users/retire-pre-link-credentials';

const USAGE = `usage: retire-pre-link-credentials.ts [--apply] [--out <file>] [--undo <file>]
  (no flags)      dry run: counts on stdout, planned ids written to --out
  --apply         write to the database (retire, or restore PATs with --undo)
  --out <file>    record file path (default ./retire-pre-link-credentials-<timestamp>.json)
  --undo <file>   restore the PATs an applied record file revoked`;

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
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = resolve(args.out ?? `retire-pre-link-credentials-${stamp}.json`);
  const prisma = new PrismaClient();
  // The step's narrow Prisma surface; the interactive-transaction overload is
  // spelled out because PrismaClient.$transaction is overloaded.
  const db: RetirePrisma = {
    user: prisma.user,
    personalAccessToken: prisma.personalAccessToken,
    $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
  };
  try {
    await runRetirement(db, {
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
  console.error(`retire-pre-link-credentials failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
