import { readFileSync, readdirSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * PO-IDOR-1 (guard test): inside a `runForUser(...)` / `runInWorkspace(...)`
 * callback the ONLY database handle that is tenant-scoped is the callback's
 * `tx` parameter (the workspace GUC is pinned on that transaction). A
 * `this.prisma.` call inside such a callback body runs on the SHARED client
 * with no GUC: under RLS it reads/writes as the no-workspace role (fail-closed
 * at best), and against the owner connection it silently crosses tenants (IDOR
 * at worst). This spec reads the source files and fails on any such call.
 *
 * Today's matches are allow-listed by file:line ONLY (format
 * 'src/<dir>/<file>.service.ts:<line>'). Empty means the fence is clean; any
 * entry added later must carry a reason in its review.
 */
const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const ALLOW_LIST: string[] = [];

/** Replace // and block comment bodies with spaces (positions preserved). */
function stripComments(src: string): string {
  const out = src.split('');
  let i = 0;
  const n = src.length;
  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < n; j++) if (out[j] !== '\n') out[j] = ' ';
  };
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      i++;
      while (i < n) {
        if (src[i] === '\\') i += 2;
        else if (src[i] === q) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i) === -1 ? n : src.indexOf('\n', i);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2) === -1 ? n : src.indexOf('*/', i + 2) + 2;
      blank(i, end);
      i = end;
      continue;
    }
    i++;
  }
  return out.join('');
}

/** Index just after the '(' at `open`, found by bracket depth (strings skipped). */
function matchParen(src: string, open: number): number {
  let depth = 0;
  let i = open;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    } else if (c === '"' || c === "'" || c === '`') {
      const q = c;
      i++;
      while (i < n) {
        if (src[i] === '\\') i += 2;
        else if (src[i] === q) break;
        else i++;
      }
    }
    i++;
  }
  return n;
}

function serviceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...serviceFiles(full));
    else if (entry.endsWith('.service.ts')) found.push(full);
  }
  return found.sort();
}

interface Finding {
  at: string;
  line: number;
}

function scan(): { callSites: number; violations: Finding[] } {
  const files = serviceFiles(srcRoot);
  let callSites = 0;
  const violations: Finding[] = [];
  for (const file of files) {
    const src = stripComments(readFileSync(file, 'utf8'));
    const rel = relative(srcRoot, file).split('\\').join('/');
    const calls = src.matchAll(/\.(?:runForUser|runInWorkspace)\s*\(/g);
    for (const call of calls) {
      callSites++;
      const open = call.index! + call[0].length - 1;
      const close = matchParen(src, open);
      const body = src.slice(open + 1, close);
      const hits = body.matchAll(/this\.prisma\./g);
      for (const hit of hits) {
        const abs = open + 1 + hit.index!;
        const line = src.slice(0, abs).split('\n').length;
        violations.push({ at: `${rel}:${line}`, line });
      }
    }
  }
  return { callSites, violations };
}

describe('no this.prisma. inside runForUser/runInWorkspace callbacks (PO-IDOR-1)', () => {
  const result = scan();

  it('actually scans the fence (service files and scoped-call sites exist)', () => {
    expect(result.callSites).toBeGreaterThanOrEqual(100);
  });

  it('finds no this.prisma. call inside a scoped-callback body beyond the allow-list', () => {
    const offenders = result.violations.map((v) => v.at).filter((at) => !ALLOW_LIST.includes(at));
    expect(offenders).toEqual([]);
  });

  it('allow-list entries all still match a real violation (no stale entries)', () => {
    const found = new Set(result.violations.map((v) => v.at));
    const stale = ALLOW_LIST.filter((at) => !found.has(at));
    expect(stale).toEqual([]);
  });
});
