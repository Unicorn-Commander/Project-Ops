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
const logFile = path.join(process.env.TMPDIR || '/tmp', 'jest-hang-report.log');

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

let logStream;
try {
  // Keep this fd open for the lifetime of the wrapper: the child inherits it
  // as its stdout/stderr, and closing it here would truncate the log.
  logStream = fs.openSync(logFile, 'w');
} catch {
  console.error(`run-jest-with-hang-report: cannot write log ${logFile}`);
  process.exit(2);
}

const child = spawn(
  process.execPath,
  ['--experimental-vm-modules', jestBin, ...args],
  { cwd: backendDir, stdio: ['ignore', logStream, logStream] },
);

let done = false;
let timer = null;

const finish = (code) => {
  if (done) return;
  done = true;
  if (timer) clearTimeout(timer);
  process.exit(code);
};

child.on('exit', (code, signal) => {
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
    inFlight = '(all listed suites had a final line - hang is in teardown/open handles after the last suite)';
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
