# PO-CI-HANG-1 — round 4 (PR #243, branch agent/corporal-qwen/3c01e124)

## What changed (one commit)
- `1524d96` "PO-CI-HANG-1 r4: finish on close and drain the output"
  - `finish()` now runs on `child.on('close')` (fires after BOTH stdout and
    stderr pipes have ended), not on `'exit'` (which can fire before the last
    `data` chunks are delivered).
  - Normal path: `process.exitCode = code` instead of `process.exit(code)`, so
    the event loop drains the async `process.stdout`/`process.stderr` pipe
    writes and no line is dropped.
  - `process.exit(1)` is kept ONLY in the budget-kill path, after its report.
  - The `'error'` handlers and the synchronous per-chunk log writes are unchanged.
  - Why: a red test exited 1 with its FAIL summary / `Tests: N failed` line
    still queued, and `process.exit()` dropped it — the last lines of exactly
    the run that failed were the ones lost from the CI log (and the log file).

## Verification (uc-1, `--runInBand`, real wrapper + real jest from `npm ci`)
Temp specs in `$TMPDIR/proof/jest` (passing / failing / hanging) with a minimal
`jest.config.json` — **never committed**, removed after the proofs.
- (a) failing spec piped through `| cat` (a real pipe, like CI): exit code 1;
  the LAST lines contain the `FAIL` block, the assertion
  (`two plus two is four, not ten`), and `Tests: 1 failed, 1 total`.
- (b) passing spec piped through `| cat`: exit code 0; last lines include
  `Tests: 2 passed, 2 total` and `Ran all test suites ...`.
- (c) hang proof, scaled-down budget (`--budget-ms 4000`, below the 30s
  testTimeout so the wrapper kills first): exit code 1; the report names
  `spec in flight at kill time: .../hanging.spec.js`
  (`suites listed: 1, finished: 0`), per-pid log `jest-hang-report.<pid>.log`.
- The log-file copy of the failing run also ends with `Tests: 1 failed, 1 total`.
- `node --check` on the wrapper: OK. `.github/workflows/ci.yml`: valid YAML.
- `--runTestsByPath` entries: unchanged by this commit. Counted in the merged
  ci.yml: 38 in the PO-RLSONLY step + 1 in the document-proof step = 39.

## Left / for Aaron
- Nothing left to implement. The wrapper now drains its output on every normal
  exit, so a red step shows its full FAIL output and a green step its summary.
- Note: Kit's round-3 note said "42 of main's --runTestsByPath entries"; the
  merged ci.yml I read has 39 (38 + 1). I did not touch the list this round.
  If 42 is authoritative, the gap is in the list itself (other PRs own it),
  not in this commit.
