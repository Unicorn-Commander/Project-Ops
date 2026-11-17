/**
 * ONE-TIME release step: bump the session generation (`tokenVersion`) of
 * every row that was ALREADY SSO-linked before this release.
 *
 * Why: until this release the SSO link retired nothing, so a locally signed
 * JWT minted for a row before its link (no `ver` claim reads as generation 0)
 * kept opening the account after it. The new link path bumps the generation
 * at link time; rows linked before the deploy never pass through it. This
 * step bumps them once: one forced re-login of pre-release local sessions.
 * SSO users sign in again through SSO.
 *
 * It changes NOTHING else: no password, no personal access token. There is
 * nothing to undo. After it runs, the operator reviews by hand which
 * SSO-linked users hold PATs (read-only query in
 * docs/ops/retire-pre-link-credentials.md) and revokes any that is not a
 * known agent or operator token.
 *
 * NOT a migration. Never runs on its own. Kit runs it per ring at release,
 * right after the migration that adds tokenVersion:
 *
 *   # dry run (default): prints the count of rows it would bump
 *   npx ts-node scripts/retire-pre-link-credentials.ts
 *
 *   # write: one UPDATE over every row with a keycloakId
 *   npx ts-node scripts/retire-pre-link-credentials.ts --apply
 *
 * Reads DATABASE_URL (the BYPASSRLS admin URL; `users` has no RLS policy
 * anyway). stdout carries COUNTS ONLY: no id, email, name or path is ever
 * printed.
 */
import { PrismaClient } from '@prisma/client';
import { runRetirement } from '../src/users/retire-pre-link-credentials';

const USAGE = `usage: retire-pre-link-credentials.ts [--apply]
  (no flags)      dry run: prints how many SSO-linked rows would be bumped
  --apply         bump tokenVersion on every SSO-linked row (one UPDATE)`;

function parseArgs(argv: string[]) {
  let apply = false;
  for (const a of argv) {
    if (a === '--apply') apply = true;
    else if (a === '--help' || a === '-h') return { help: true as const };
    else throw new Error(`unknown argument: ${a}\n${USAGE}`);
  }
  return { help: false as const, apply };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const prisma = new PrismaClient();
  try {
    await runRetirement(prisma, { apply: args.apply, log: (line) => console.log(line) });
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`retire-pre-link-credentials failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
