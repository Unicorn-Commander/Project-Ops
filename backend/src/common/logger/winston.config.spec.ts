/**
 * PO-LOG-DIR-1: the logger must never go silent when the file sink fails.
 *
 * The file sinks are pointed at an UNWRITABLE `logs/` directory (the exact
 * production shape: a root-owned 755 directory over the image's, seen by the
 * runtime user uid 1001). The logger must then (1) keep writing every line
 * to stdout, and (2) emit EXACTLY ONE warning line saying the file sinks are
 * unavailable. On main the sink failure is invisible: winston swallows the
 * stream error (or, for a directory it cannot stat, turns it into an
 * uncaught exception) and no warning is ever emitted — so this suite fails
 * on main.
 *
 * Capturing output in this repo's jest-ESM setup is treacherous, so each
 * channel is observed at the stream level, where it is robust:
 *  - log lines: winston's Console transport writes to `console._stdout`, so
 *    `globalThis.console._stdout` is redirected to a capture stream. A
 *    `process.stdout.write` spy is flaky because other suites swap it.
 *  - warning: `createLogger` writes it straight to `process.stderr`, and
 *    `process` is shared, so the `process.stderr` object is swapped for a
 *    capture stream. This avoids jest's `console.warn` code-frame, which would
 *    echo the source line and break an "exactly one" count.
 * Both originals are always restored.
 */
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Writable } from 'stream';
import * as winston from 'winston';
import { createLogger, probeLogDir } from './winston.config';

const PROBE_LINE = 'PO-LOG-DIR-1 after-boot probe line';
const ERROR_LINE = 'PO-LOG-DIR-1 after-boot error line';
const WARNING_MARKER = 'file sinks unavailable';

// Captured at module load, before any test chdirs away.
const originalCwd = process.cwd();

const waitFor = async (condition: () => boolean, timeoutMs = 4000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

interface StdioCapture {
  stream: Writable;
  text: () => string;
}

const captureStream = (): StdioCapture => {
  const chunks: string[] = [];
  return {
    stream: new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    }),
    text: () => chunks.join(''),
  };
};

/**
 * Run `fn` with winston's stdout target (`globalThis.console._stdout`) and the
 * shared `process.stderr` object both redirected to fresh capture streams,
 * restoring the originals afterwards.
 */
const withCapturedStdio = async (
  fn: (out: StdioCapture, err: StdioCapture) => Promise<void>,
): Promise<void> => {
  const g = globalThis as unknown as { console: { _stdout?: unknown } };
  const out = captureStream();
  const err = captureStream();
  const realConsoleStdout = g.console._stdout;
  const realProcessStderr = process.stderr;
  g.console._stdout = out.stream;
  Object.defineProperty(process, 'stderr', { value: err.stream, configurable: true });
  try {
    await fn(out, err);
  } finally {
    g.console._stdout = realConsoleStdout;
    Object.defineProperty(process, 'stderr', { value: realProcessStderr, configurable: true });
  }
};

describe('createLogger with an unwritable log directory (PO-LOG-DIR-1)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-1-'));
    // The production shape: the directory exists but the runtime user cannot
    // create files in it (root-owned 755 as uid 1001 sees it).
    mkdirSync(join(sandbox, 'logs'));
    chmodSync(join(sandbox, 'logs'), 0o555);
  });

  afterAll(() => {
    process.chdir(originalCwd);
    chmodSync(join(sandbox, 'logs'), 0o755);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps writing to stdout and emits exactly ONE warning', async () => {
    process.chdir(sandbox);
    let outText = '';
    let errText = '';
    try {
      await withCapturedStdio(async (out, err) => {
        const logger = winston.createLogger(createLogger());
        logger.info(PROBE_LINE);
        logger.error(ERROR_LINE);
        // The Console transport dispatches through the Logger transform stream;
        // wait until both lines are on stdout.
        await waitFor(() => out.text().includes(PROBE_LINE) && out.text().includes(ERROR_LINE));
        outText = out.text();
        errText = err.text();
      });
    } finally {
      process.chdir(originalCwd);
    }

    // stdout stayed alive: both lines went through the Console transport.
    expect(outText).toContain(PROBE_LINE);
    expect(outText).toContain(ERROR_LINE);

    // EXACTLY ONE warning line, on stderr, never from the dead sinks.
    expect(errText.split(WARNING_MARKER).length - 1).toBe(1);
    expect(errText).toContain(`log directory 'logs'`);
    expect(errText).toContain('stdout');
  });
});

describe('createLogger with a writable log directory (regression)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-ok-'));
  });

  afterAll(() => {
    process.chdir(originalCwd);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('emits no warning and both file sinks receive their lines', async () => {
    process.chdir(sandbox);
    let outText = '';
    let errText = '';
    try {
      await withCapturedStdio(async (out, err) => {
        const logger = winston.createLogger(createLogger());
        logger.info('PO-LOG-DIR-1 combined probe');
        logger.error('PO-LOG-DIR-1 error probe');
        // File transports write through streams; wait until both sinks hold
        // their lines.
        await waitFor(
          () =>
            existsSync(join(sandbox, 'logs', 'combined.log')) &&
            existsSync(join(sandbox, 'logs', 'error.log')) &&
            readFileSync(join(sandbox, 'logs', 'combined.log'), 'utf8').includes(
              'PO-LOG-DIR-1 combined probe',
            ) &&
            readFileSync(join(sandbox, 'logs', 'error.log'), 'utf8').includes(
              'PO-LOG-DIR-1 error probe',
            ),
        );
        outText = out.text();
        errText = err.text();
      });
    } finally {
      process.chdir(originalCwd);
    }

    // No warning: the sinks were usable.
    expect(errText).not.toContain(WARNING_MARKER);

    // stdout stayed alive too.
    expect(outText).toContain('PO-LOG-DIR-1 combined probe');
    expect(readFileSync(join(sandbox, 'logs', 'combined.log'), 'utf8')).toContain(
      'PO-LOG-DIR-1 combined probe',
    );
    expect(readFileSync(join(sandbox, 'logs', 'error.log'), 'utf8')).toContain(
      'PO-LOG-DIR-1 error probe',
    );
  });
});

describe('probeLogDir', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-probe-'));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('creates a missing directory and reports it usable', () => {
    const target = join(sandbox, 'fresh', 'nested', 'logs');
    const probe = probeLogDir(target);
    expect(probe).toEqual({ usable: true });
    expect(existsSync(target)).toBe(true);
  });

  it('reports an unwritable directory unusable with its errno', () => {
    const target = join(sandbox, 'unwritable');
    mkdirSync(target);
    chmodSync(target, 0o555);
    expect(probeLogDir(target)).toEqual({ usable: false, code: 'EACCES' });
    chmodSync(target, 0o755);
  });

  it('reports a write-without-execute directory unusable (winston would crash stat)', () => {
    const target = join(sandbox, 'w-only');
    mkdirSync(target);
    chmodSync(target, 0o200);
    // X_OK fails: the File transport could stat neither the directory's
    // contents nor open a file there.
    expect(probeLogDir(target).usable).toBe(false);
    chmodSync(target, 0o755);
  });
});
