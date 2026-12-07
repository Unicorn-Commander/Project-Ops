// CI hang-naming wrapper (PO-CI-HANG-1).
//
// Runs the jest suite under a hard wall-clock budget:
//  - if jest exits on its own within the budget (pass or fail), its exit code
//    is propagated unchanged and nothing extra is printed;
//  - if jest is still alive after the budget (a hung suite), it is SIGKILLed
//    and the culprit suite is named. The order of the suites jest would run
//    is listed first with `jest --listTests`; every `PASS <path>` /
//    `FAIL <path>` line in the log marks a finished suite, so the suite in
//    flight at kill time is the first listed suite that never finished (or
//    the last one that did not print a final line). The full jest log is
//    kept for inspection.
//
// Jest's stdout and stderr are streamed LIVE to this process's stdout and
// stderr (so the CI log shows every line, including a red test's FAIL name,
// assertion and summary) and teed to the per-run log file the hang report
// reads. The wrapper finishes on the child's 'close' event — which fires only
// AFTER both pipes have ended, i.e. after the last data chunks are delivered —
// and then sets process.exitCode instead of calling process.exit(), so the
// event loop drains the async process.stdout/process.stderr writes and no
// line (the FAIL summary, "Tests: N failed") is ever dropped.
//
// The budget is `--budget-ms <milliseconds>`, a flag pair that can sit
// anywhere in the jest arg list, and must stay comfortably below the CI job
// timeout that wraps this script.
//
// Usage: node scripts/run-jest-with-hang-report.js [jest args...] --budget-ms <ms> [more jest args]
'use strict';

const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
// The budget is passed as `--budget-ms <milliseconds>` (a pair), so it can
// sit anywhere in the jest arg list; it must stay comfortably below the CI
// job timeout that wraps this script.
let budgetMs = null;
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '--budget-ms') {
    const v = args[i + 1];
    if (/^\d+$/.test(v)) {
      budgetMs = Number.parseInt(v, 10);
    }
    args.splice(i, 2);
    break;
  }
}
if (budgetMs === null || budgetMs <= 0) {
  console.error('run-jest-with-hang-report: missing --budget-ms <ms> argument');
  process.exit(2);
}

const backendDir = path.join(__dirname, '..');
const jestBin = path.join(backendDir, 'node_modules', 'jest', 'bin', 'jest.js');
// One log file per wrapper invocation: several wrapped steps (Unit tests,
// PO-RLSONLY, document proof) run one after another in the same CI job, and a
// shared path would let a later step's hang report read an earlier step's
// lines. The wrapper's pid (a child of the step shell) is unique per step.
const logFile = path.join(process.env.TMPDIR || '/tmp', `jest-hang-report.${process.pid}.log`);

// The suites jest would run, in order. Used only if the budget expires.
const list = spawnSync(
  process.execPath,
  ['--experimental-vm-modules', jestBin, ...args, '--listTests'],
  { cwd: backendDir, encoding: 'utf8' },
);
const suiteOrder = (list.stdout || '')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l.length > 0);

const child = spawn(process.execPath, ['--experimental-vm-modules', jestBin, ...args], {
  cwd: backendDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// One log copy per run, written synchronously so the child's pipes are never
// paused (pausing them is what lets the pipes' ECONNRESET surface unhandled).
// Both streams share one fd, so the interleaving of stdout and stderr in the
// log matches the order jest emitted them.
let logFd = null;
try {
  logFd = fs.openSync(logFile, 'w');
} catch {
  console.error(`run-jest-with-hang-report: cannot write log ${logFile}`);
  process.exit(2);
}
const closeLog = () => {
  if (logFd === null) return;
  const fd = logFd;
  logFd = null;
  try {
    fs.closeSync(fd);
  } catch {
    // best effort; the fd closes with the process anyway
  }
};
const writeLog = (chunk) => {
  if (logFd === null) return;
  try {
    fs.writeSync(logFd, chunk);
  } catch {
    // a broken log must never crash a run: the live stream already carries it
  }
};

// Live stream: each chunk goes straight to the CI log (process stdout/stderr)
// and is teed to the per-run log file the hang report reads. The log copy is
// written first (synchronously), so a live-emit failure can never lose the
// copy the hang report needs.
child.stdout.on('data', (chunk) => {
  writeLog(chunk);
  process.stdout.write(chunk);
});
child.stderr.on('data', (chunk) => {
  writeLog(chunk);
  process.stderr.write(chunk);
});
child.stdout.on('error', () => {
  // A dead CI pipe (e.g. the runner gave up) must not crash the wrapper; the
  // budget still fires, names the suite and exits 1.
});
child.stderr.on('error', () => {
  // Same as above.
});

let done = false;
let timer = null;

// 'close' (not 'exit') is the safe moment: it fires after BOTH pipes have
// ended, so every data chunk has already been delivered (and teeed to the
// log file synchronously as it arrived). There is nothing left to flush from
// the child's side.
const finish = (code) => {
  if (done) return;
  done = true;
  if (timer) clearTimeout(timer);
  closeLog();
  // Do NOT process.exit(code): that would drop whatever stdout/stderr writes
  // are still queued for delivery (process.stdout is a pipe in CI, and writes
  // to it are asynchronous). Setting process.exitCode lets the event loop
  // drain both pipes to completion and the process exits with `code` on its
  // own, so the LAST lines of the jest run — the FAIL summary,
  // "Tests: N failed" — always reach the CI log.
  process.exitCode = code;
};

child.on('close', (code) => {
  // code is null when jest was killed by a signal; treat that as a failure.
  finish(code === null ? 1 : code);
});
child.on('error', (err) => {
  console.error('run-jest-with-hang-report: failed to start jest:', err.message);
  finish(1);
});

const killAndName = () => {
  if (done) return;
  done = true;
  child.kill('SIGKILL');

  let content = '';
  try {
    content = fs.readFileSync(logFile, 'utf8');
  } catch {
    content = '';
  }
  const finished = new Set();
  for (const m of content.matchAll(/^(PASS|FAIL)\s+(\S+)/gm)) {
    finished.add(m[2]);
  }
  let inFlight = null;
  for (const spec of suiteOrder) {
    if (!finished.has(spec)) {
      inFlight = spec;
      break;
    }
  }
  if (inFlight === null) {
    inFlight =
      '(all listed suites had a final line - hang is in teardown/open handles after the last suite)';
  }

  process.stderr.write('\n=== jest still running after budget; killed it (SIGKILL) ===\n');
  process.stderr.write(`budget: ${budgetMs} ms\n`);
  process.stderr.write(`spec in flight at kill time: ${inFlight}\n`);
  process.stderr.write(`suites listed: ${suiteOrder.length}, finished: ${finished.size}\n`);
  process.stderr.write(`full jest log: ${logFile}\n`);
  process.stderr.write('--- last 40 lines of jest log ---\n');
  const lines = content.split('\n');
  process.stderr.write(lines.slice(-40).join('\n') + '\n');
  process.exit(1);
};

timer = setTimeout(killAndName, budgetMs + 1);
