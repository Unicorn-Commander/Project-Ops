/**
 * PO-LOG-DIR-1: the logger must never go silent when a file sink fails.
 *
 * The probe (and the logger) are exercised against five broken sink
 * shapes, all seen by the runtime user (uid 1001) in production:
 *
 *  - an UNWRITABLE `logs/` directory (a root-owned 755 bind mount over the
 *    image's directory);
 *  - a WRITABLE `logs/` holding a pre-existing log file the user cannot
 *    append to (a root-owned 0644 file — the P1 shape);
 *  - a regular FILE named `logs` (the P2 shape; it passes any permission
 *    check, so only a directory check can catch it);
 *  - a FIFO (named pipe) where a log file should be (the LD3-1 shape; a
 *    write-open of it with no reader blocks boot forever, so the probe must
 *    reject it BEFORE opening anything);
 *  - a SYMLINK to a log file whose target is broken, inaccessible or
 *    non-regular (the LD3-2 shape; existsSync() follows the link and
 *    reports a missing/inaccessible target as "absent", so the probe must
 *    lstat and verify the resolved target).
 *
 * For each, the logger must (1) keep writing every line to stdout and
 * (2) emit EXACTLY ONE warning line saying the file sinks are unavailable.
 * On main the sink failure is invisible: winston swallows the stream error
 * (or turns it into an uncaught exception that kills the process — and with
 * it stdout), and no warning is ever emitted — so this suite fails on main.
 *
 * UID-INDEPENDENCE: the CI unit job runs as root inside the node:20-bookworm
 * container, and root ignores directory permission bits — chmod 0555/0200
 * denies NOTHING there, so a chmod-based "unwritable directory" test passes
 * on a normal user's machine but fails in CI. Every failure-path test is
 * therefore written TWICE:
 *  - the primary version injects a failing LogDirFs (probeLogDir / createLogger
 *    accept it) whose accessSync throws an EACCES errno — deterministic under
 *    any uid, including root;
 *  - the real-fs chmod version, kept as proof against the actual kernel
 *    behaviour, guarded so it only runs as a non-root user:
 *      const itNonRoot = process.getuid && process.getuid() === 0 ? it.skip : it;
 *    IN ADDITION to the injected version, never instead of it.
 * The happy path stays a single REAL-filesystem test (a writable tmp dir
 * works under any uid).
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
import { spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Writable } from 'stream';
import * as winston from 'winston';
import type { LogDirFs } from './winston.config';
import { createLogger, probeLogDir } from './winston.config';

const PROBE_LINE = 'PO-LOG-DIR-1 after-boot probe line';
const ERROR_LINE = 'PO-LOG-DIR-1 after-boot error line';
const WARNING_MARKER = 'file sinks unavailable';
// The reviewer's P1 repro: 1,025 lines through a logger with a failed File
// transport still attached delivered only ~71 to stdout (buffer full -> the
// shared logger pauses). 1,024 flood lines + a late marker crosses that
// threshold, so the marker on stdout proves nothing stalled.
const FLOOD_SIZE = 1024;
const LATE_MARKER = 'PO-LOG-DIR-1 late marker after the flood';

// Captured at module load, before any test chdirs away.
const originalCwd = process.cwd();

// The CI unit job runs as root (node:20-bookworm container), where chmod
// cannot deny access to a directory. Real-fs chmod tests run as non-root
// users only, always in addition to the injected-fs version of the same test.
const itNonRoot = process.getuid && process.getuid() === 0 ? it.skip : it;

/**
 * Poll `condition` until it holds and THROW when the deadline passes
 * (LD3-3). A silent resolve-on-timeout is exactly what let a stalled
 * logger pass the flood test: the reviewer suppressed only the late
 * marker and the old suite still passed after 4.07s, because the polling
 * helper swallowed the timeout and the final assertions checked only the
 * two early messages.
 */
const waitFor = async (
  condition: () => boolean,
  timeoutMs = 4000,
  label = 'condition',
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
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

/**
 * An accessSync that denies the probe exactly when the requested mode
 * includes `mode` — e.g. W_OK alone fails a directory without write
 * permission, X_OK alone fails a write-without-execute directory. Throws the
 * same EACCES errno node:fs throws, so probeLogDir's code extraction is
 * exercised identically to the real-filesystem path.
 */
const accessDenied =
  (mode: number): LogDirFs['accessSync'] =>
  (path, requested) => {
    if (((requested ?? 0) & mode) !== 0) {
      const err = new Error(`EACCES: permission denied, access '${path}'`) as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
  };

/** An errno-throwing function, for fake fs surfaces. */
const errno = (code: string, path: string): NodeJS.ErrnoException => {
  const err = new Error(`${code}: ${path}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
};

/** A LogDirFs standing in for an existing directory whose probe must fail. */
const failingFs = (mode: number): LogDirFs => ({
  existsSync: () => true,
  mkdirSync: () => {
    /* unreachable: existsSync is true, the probe never mkdirs */
  },
  statSync: () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }),
  lstatSync: () => {
    throw new Error('unreachable: the directory access already denied');
  },
  accessSync: accessDenied(mode),
  openSync: () => {
    throw new Error('unreachable: the directory access already denied');
  },
  closeSync: () => {
    /* unreachable: no fd was opened */
  },
});

/**
 * A LogDirFs for a USABLE directory whose pre-existing log files refuse an
 * append open — the P1 shape: a writable bind mount that contains root-owned
 * 0644 files the runtime user cannot append to.
 */
const filesUnappendable = (logDir = 'logs'): LogDirFs => ({
  existsSync: () => true,
  mkdirSync: () => {
    /* unreachable: the directory exists */
  },
  // The probe stats the directory AND lstats each pre-existing entry; the
  // entries are regular files (not links) that refuse the append open below.
  statSync: (path) =>
    path === logDir
      ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
      : { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
  lstatSync: (path) =>
    path === logDir
      ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
      : { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
  accessSync: () => {
    /* allowed: the directory itself is writable */
  },
  openSync: () => {
    const err = new Error('EACCES: permission denied, open (append)') as NodeJS.ErrnoException;
    err.code = 'EACCES';
    throw err;
  },
  closeSync: () => {
    /* unreachable: openSync throws */
  },
});

/**
 * The fallback configuration must carry ONLY the Console transport. The
 * first lines get through even with a failed File transport still attached
 * (the old test's blind spot), so the two immediate messages cannot prove
 * the fallback — the transport list can.
 */
const assertConsoleOnlyConfig = (config: { transports: winston.transport[] }): void => {
  expect(config.transports).toHaveLength(1);
  expect(config.transports[0]).toBeInstanceOf(winston.transports.Console);
};

/**
 * Flood the logger with FLOOD_SIZE info lines, then a late marker, and wait
 * for the marker on stdout — FAILING THE TEST if it never arrives (LD3-3).
 * A stalled shared logger (failed File transport attached, buffer full)
 * delivers the early lines but never the marker.
 */
const floodWithLateMarker = async (logger: winston.Logger, out: StdioCapture): Promise<void> => {
  for (let i = 1; i <= FLOOD_SIZE; i += 1) {
    logger.info(`PO-LOG-DIR-1 flood line ${i}`);
  }
  logger.info(LATE_MARKER);
  await waitFor(
    () => out.text().includes(LATE_MARKER),
    8000,
    'the late marker to reach stdout (a failed File transport is still attached ' +
      'and stalled the shared logger)',
  );
};

/**
 * End the logger and await 'finish'. Winston's Logger `_final` ends every
 * transport and the File transport's `_final` ends its underlying fs
 * stream, so this releases the sinks' file descriptors.
 *
 * LD3-4: on timeout the guard REJECTS with a diagnostic and detaches both
 * listeners. The pre-fix guard RESOLVED the same promise, so a stuck
 * transport left cleanup running while the test proceeded to sandbox
 * deletion. An 'error' emitted during end is a rejection too, never an
 * uncaught exception.
 */
const endLogger = async (logger: winston.Logger): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      clearTimeout(timer);
      logger.removeListener('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      logger.removeListener('finish', onFinish);
      reject(new Error(`logger ended with an error: ${err.message}`));
    };
    const timer = setTimeout(() => {
      logger.removeListener('finish', onFinish);
      logger.removeListener('error', onError);
      reject(
        new Error(
          'logger did not finish within 5000 ms of end(): a transport is still ' +
            'holding its stream open — refusing to proceed to sandbox deletion',
        ),
      );
    }, 5000);
    logger.once('finish', onFinish);
    logger.once('error', onError);
    logger.end();
  });
};

const assertStdoutAliveWithExactlyOneWarning = (outText: string, errText: string): void => {
  // stdout stayed alive: both lines went through the Console transport, and
  // the LATE MARKER crossed the flood — the captured text must contain it
  // (LD3-3): with a failed File transport still attached the buffer fills
  // and the shared logger pauses, so the early lines arrive but the marker
  // never does, and the pre-fix assertions could not tell the difference.
  expect(outText).toContain(PROBE_LINE);
  expect(outText).toContain(ERROR_LINE);
  expect(outText).toContain(LATE_MARKER);
  // EXACTLY ONE warning line, on stderr, never from the dead sinks.
  expect(errText.split(WARNING_MARKER).length - 1).toBe(1);
  expect(errText).toContain(`log sinks under 'logs'`);
  expect(errText).toContain('stdout');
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

  it('keeps writing to stdout and emits exactly ONE warning (injected fs, any uid)', async () => {
    let outText = '';
    let errText = '';
    await withCapturedStdio(async (out, err) => {
      const config = createLogger({ fs: failingFs(constants.W_OK) });
      assertConsoleOnlyConfig(config);
      const logger = winston.createLogger(config);
      logger.info(PROBE_LINE);
      logger.error(ERROR_LINE);
      // Wait past the point where a failed File transport would have filled
      // its buffer and paused the shared logger (see floodWithLateMarker).
      await floodWithLateMarker(logger, out);
      outText = out.text();
      errText = err.text();
    });

    assertStdoutAliveWithExactlyOneWarning(outText, errText);
  });

  itNonRoot(
    'keeps writing to stdout and emits exactly ONE warning (real fs, chmod 0555)',
    async () => {
      process.chdir(sandbox);
      let outText = '';
      let errText = '';
      try {
        await withCapturedStdio(async (out, err) => {
          const config = createLogger();
          assertConsoleOnlyConfig(config);
          const logger = winston.createLogger(config);
          logger.info(PROBE_LINE);
          logger.error(ERROR_LINE);
          await floodWithLateMarker(logger, out);
          outText = out.text();
          errText = err.text();
        });
      } finally {
        process.chdir(originalCwd);
      }

      assertStdoutAliveWithExactlyOneWarning(outText, errText);
    },
  );
});

describe('createLogger with a writable log dir but an unappendable pre-existing file (PO-LOG-DIR-1 P1)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-file-'));
    mkdirSync(join(sandbox, 'logs'));
    // The P1 shape: the directory itself is writable, but a pre-existing log
    // file is not appendable by the runtime user (root-owned 0644 as uid
    // 1001 sees it). On the directory-only probe this looked usable, so the
    // File transports were attached and winston stalled the whole logger.
    writeFileSync(join(sandbox, 'logs', 'combined.log'), 'pre-existing line\n');
    chmodSync(join(sandbox, 'logs', 'combined.log'), 0o444);
  });

  afterAll(() => {
    process.chdir(originalCwd);
    chmodSync(join(sandbox, 'logs', 'combined.log'), 0o644);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps writing to stdout and emits exactly ONE warning (injected fs, any uid)', async () => {
    let outText = '';
    let errText = '';
    await withCapturedStdio(async (out, err) => {
      const config = createLogger({ fs: filesUnappendable() });
      assertConsoleOnlyConfig(config);
      const logger = winston.createLogger(config);
      logger.info(PROBE_LINE);
      logger.error(ERROR_LINE);
      // On eade289 this exact scenario attached both File transports (the
      // probe never checked the files); the marker past the flood proves the
      // shared logger did not stall.
      await floodWithLateMarker(logger, out);
      outText = out.text();
      errText = err.text();
    });

    assertStdoutAliveWithExactlyOneWarning(outText, errText);
  });

  itNonRoot(
    'keeps writing to stdout and emits exactly ONE warning (real fs, 0444 combined.log)',
    async () => {
      process.chdir(sandbox);
      let outText = '';
      let errText = '';
      try {
        await withCapturedStdio(async (out, err) => {
          const config = createLogger();
          assertConsoleOnlyConfig(config);
          const logger = winston.createLogger(config);
          logger.info(PROBE_LINE);
          logger.error(ERROR_LINE);
          await floodWithLateMarker(logger, out);
          outText = out.text();
          errText = err.text();
        });
      } finally {
        process.chdir(originalCwd);
      }

      assertStdoutAliveWithExactlyOneWarning(outText, errText);
    },
  );
});

describe('createLogger with a FIFO named combined.log (PO-LOG-DIR-1 LD3-1)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-fifo-'));
    mkdirSync(join(sandbox, 'logs'));
    // A FIFO where combined.log should be, with NO reader. A write-open of
    // this entry blocks forever (reproduced on the pre-fix probe: the open
    // never returned), so an unguarded probe hangs Nest boot instead of
    // falling back to stdout. Rejecting non-regular entries before any open
    // (plus the O_NONBLOCK open) keeps boot moving under any uid.
    const fifo = join(sandbox, 'logs', 'combined.log');
    const made = spawnSync('mkfifo', [fifo]);
    if (made.status !== 0) {
      throw new Error(`mkfifo failed: ${made.stderr?.toString()}`);
    }
  });

  afterAll(() => {
    process.chdir(originalCwd);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('falls back to stdout with exactly ONE warning and never blocks (real fs, any uid)', async () => {
    process.chdir(sandbox);
    let outText = '';
    let errText = '';
    try {
      await withCapturedStdio(async (out, err) => {
        const config = createLogger();
        assertConsoleOnlyConfig(config);
        const logger = winston.createLogger(config);
        logger.info(PROBE_LINE);
        logger.error(ERROR_LINE);
        await floodWithLateMarker(logger, out);
        outText = out.text();
        errText = err.text();
      });
    } finally {
      process.chdir(originalCwd);
    }

    assertStdoutAliveWithExactlyOneWarning(outText, errText);
  });
});

describe('createLogger with a dangling error.log symlink (PO-LOG-DIR-1 LD3-2)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-symlink-'));
    mkdirSync(join(sandbox, 'logs'));
    // A broken link where error.log should be: existsSync() follows it and
    // returns false, so the pre-fix probe SKIPPED the entry and attached
    // both File transports — winston then failed the stream with no
    // fallback warning (reproduced: unhandled ENOENT/EACCES, or a failed
    // transport left attached to stall stdout). Broken links are structural,
    // so this runs under ANY uid, root included.
    writeFileSync(join(sandbox, 'logs', 'combined.log'), 'pre-existing line\n');
    symlinkSync(join(sandbox, 'missing-error'), join(sandbox, 'logs', 'error.log'));
  });

  afterAll(() => {
    process.chdir(originalCwd);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('falls back to stdout with exactly ONE warning (real fs, any uid)', async () => {
    process.chdir(sandbox);
    let outText = '';
    let errText = '';
    try {
      await withCapturedStdio(async (out, err) => {
        const config = createLogger();
        assertConsoleOnlyConfig(config);
        const logger = winston.createLogger(config);
        logger.info(PROBE_LINE);
        logger.error(ERROR_LINE);
        await floodWithLateMarker(logger, out);
        outText = out.text();
        errText = err.text();
      });
    } finally {
      process.chdir(originalCwd);
    }

    assertStdoutAliveWithExactlyOneWarning(outText, errText);
  });
});

describe('createLogger with a regular file named logs (PO-LOG-DIR-1 P2)', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-notadir-'));
    // The P2 shape: a writable, executable REGULAR FILE where the log
    // directory should be. It passes any permission check, so only the
    // directory check can catch it — and it does so under any uid, root
    // included (unlike the chmod cases).
    writeFileSync(join(sandbox, 'logs'), 'a regular file, not a directory');
    chmodSync(join(sandbox, 'logs'), 0o700);
  });

  afterAll(() => {
    process.chdir(originalCwd);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('falls back to stdout with exactly ONE warning, no ENOTDIR crash (real fs, any uid)', async () => {
    process.chdir(sandbox);
    let outText = '';
    let errText = '';
    try {
      await withCapturedStdio(async (out, err) => {
        const config = createLogger();
        assertConsoleOnlyConfig(config);
        const logger = winston.createLogger(config);
        logger.info(PROBE_LINE);
        logger.error(ERROR_LINE);
        await floodWithLateMarker(logger, out);
        outText = out.text();
        errText = err.text();
      });
    } finally {
      process.chdir(originalCwd);
    }

    assertStdoutAliveWithExactlyOneWarning(outText, errText);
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
    let logger: winston.Logger | undefined;
    try {
      await withCapturedStdio(async (out, err) => {
        logger = winston.createLogger(createLogger());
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
      // P3: release the sinks' file descriptors even when an assertion below
      // fails, so the in-band Jest worker does not carry open fds into the
      // sandbox deletion in afterAll.
      if (logger) {
        await endLogger(logger);
      }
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

describe('endLogger (PO-LOG-DIR-1 LD3-4)', () => {
  it('rejects with a diagnostic and detaches its listeners when the logger never finishes', async () => {
    // A logger whose transport _final never completes. The pre-fix guard
    // RESOLVED after 5s with no diagnostic and left the 'finish' listener
    // attached, so the test proceeded to sandbox deletion while cleanup
    // was still pending (reproduced on the pre-fix helper: silent resolve
    // at 5001 ms, listenerCount('finish') === 1).
    const stuck = new EventEmitter() as unknown as winston.Logger;
    (stuck as unknown as { end: () => void }).end = () => undefined;
    await expect(endLogger(stuck)).rejects.toThrow('did not finish within 5000 ms');
    expect(stuck.listenerCount('finish')).toBe(0);
    expect(stuck.listenerCount('error')).toBe(0);
  }, 15000);

  it('resolves when a real logger finishes, releasing the sinks', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'po-log-dir-end-'));
    const original = process.cwd();
    process.chdir(sandbox);
    try {
      const logger = winston.createLogger(createLogger());
      logger.info('PO-LOG-DIR-1 end probe info');
      logger.error('PO-LOG-DIR-1 end probe error');
      await waitFor(
        () =>
          existsSync(join(sandbox, 'logs', 'combined.log')) &&
          existsSync(join(sandbox, 'logs', 'error.log')) &&
          readFileSync(join(sandbox, 'logs', 'combined.log'), 'utf8').includes(
            'PO-LOG-DIR-1 end probe error',
          ) &&
          readFileSync(join(sandbox, 'logs', 'error.log'), 'utf8').includes(
            'PO-LOG-DIR-1 end probe error',
          ),
      );
      await endLogger(logger);
      // The sinks were flushed before the fds were released.
      expect(readFileSync(join(sandbox, 'logs', 'combined.log'), 'utf8')).toContain(
        'PO-LOG-DIR-1 end probe info',
      );
      expect(readFileSync(join(sandbox, 'logs', 'error.log'), 'utf8')).toContain(
        'PO-LOG-DIR-1 end probe error',
      );
    } finally {
      process.chdir(original);
      rmSync(sandbox, { recursive: true, force: true });
    }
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

  it('creates a missing directory and reports it usable (real fs)', () => {
    const target = join(sandbox, 'fresh', 'nested', 'logs');
    const probe = probeLogDir(target);
    expect(probe).toEqual({ usable: true });
    expect(existsSync(target)).toBe(true);
  });

  it('creates a missing directory before probing (injected fs)', () => {
    const mkdirCalls: Array<{ path: string; options?: { recursive?: boolean } }> = [];
    const fs: LogDirFs = {
      existsSync: () => false,
      mkdirSync: (path, options) => {
        mkdirCalls.push({ path, options });
      },
      statSync: () => ({
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
      }),
      // No log entry exists: lstat throws the ENOENT the probe must skip.
      lstatSync: (path) => {
        throw errno('ENOENT', path);
      },
      accessSync: () => {
        /* allowed */
      },
      openSync: () => {
        throw new Error('unreachable: no log file exists, the probe never opens one');
      },
      closeSync: () => {
        /* unreachable */
      },
    };
    expect(probeLogDir('logs', fs)).toEqual({ usable: true });
    expect(mkdirCalls).toEqual([{ path: 'logs', options: { recursive: true } }]);
  });

  it('reports a usable directory with a pre-existing unappendable log file unusable (injected fs)', () => {
    // P1: the directory itself passes W_OK|X_OK, but a root-owned 0644
    // combined.log inside it cannot be appended to by the runtime user. The
    // directory-only probe enabled both File transports here and let winston
    // stall the shared logger; the probe must catch the file open.
    expect(probeLogDir('logs', filesUnappendable())).toEqual({
      usable: false,
      code: 'EACCES',
    });
  });

  it('reports a regular file named logs unusable with ENOTDIR (real fs, any uid)', () => {
    // P2: a 0700 regular file passes every W_OK/X_OK check, so the
    // directory-only probe called it usable; winston then died with an
    // uncaught ENOTDIR statting logs/error.log. ENOTDIR is structural, not
    // a permissions issue, so this runs under ANY uid, including CI's root.
    const target = join(sandbox, 'notadir');
    writeFileSync(target, 'a regular file, not a directory');
    chmodSync(target, 0o700);
    expect(probeLogDir(target)).toEqual({ usable: false, code: 'ENOTDIR' });
  });

  it('reports a FIFO log file unusable with ENOTREG, without opening it (real fs, any uid)', () => {
    // LD3-1: a FIFO with no reader blocks a write-open forever (reproduced:
    // the pre-fix probe never returned). The probe must reject the entry
    // from its type alone, under ANY uid (structure, not permissions), and
    // never open it.
    const logs = join(sandbox, 'fifo');
    mkdirSync(logs);
    const made = spawnSync('mkfifo', [join(logs, 'combined.log')]);
    if (made.status !== 0) {
      throw new Error(`mkfifo failed: ${made.stderr?.toString()}`);
    }
    expect(probeLogDir(logs)).toEqual({ usable: false, code: 'ENOTREG' });
  });

  it('reports a non-regular log file unusable with ENOTREG (injected fs)', () => {
    // Same shape, injected: the fake never touches disk and never reaches
    // openSync, which proves the rejection happens BEFORE any open.
    const fs: LogDirFs = {
      existsSync: () => true,
      mkdirSync: () => {
        throw new Error('unreachable: the directory exists');
      },
      // The entries are non-regular (e.g. FIFOs) but NOT links: lstat
      // itself must reject them, before the probe even tries to follow
      // anything.
      lstatSync: (path) =>
        path === 'logs'
          ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
          : { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false },
      statSync: (path) =>
        path === 'logs'
          ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
          : { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false },
      accessSync: () => {
        /* allowed: the directory itself is writable */
      },
      openSync: () => {
        throw new Error('unreachable: non-regular entries are rejected before any open');
      },
      closeSync: () => {
        /* unreachable: no fd was opened */
      },
    };
    expect(probeLogDir('logs', fs)).toEqual({ usable: false, code: 'ENOTREG' });
  });

  it('reports a dangling combined.log symlink unusable with ENOENT, not usable (real fs, any uid)', () => {
    // LD3-2: existsSync() follows the link and returns false for the
    // missing target — the pre-fix probe SKIPPED the entry and reported the
    // sink set usable, then winston attached both File transports and died
    // with an unhandled lookup error. lstat distinguishes "absent" from
    // "broken link". Structural, so ANY uid, root included.
    const logs = join(sandbox, 'dangling-combined');
    mkdirSync(logs);
    writeFileSync(join(logs, 'error.log'), 'pre-existing line\n');
    symlinkSync(join(sandbox, 'missing-combined'), join(logs, 'combined.log'));
    // The trap the pre-fix probe fell into:
    expect(existsSync(join(logs, 'combined.log'))).toBe(false);
    expect(lstatSync(join(logs, 'combined.log')).isSymbolicLink()).toBe(true);
    expect(probeLogDir(logs)).toEqual({ usable: false, code: 'ENOENT' });
  });

  it('reports a dangling error.log symlink unusable when combined.log is fine (real fs, any uid)', () => {
    // "Only error.log fails": the FIRST entry (combined.log) passes the
    // whole check — the second entry must still fail the probe.
    const logs = join(sandbox, 'dangling-error');
    mkdirSync(logs);
    writeFileSync(join(logs, 'combined.log'), 'pre-existing line\n');
    symlinkSync(join(sandbox, 'missing-error'), join(logs, 'error.log'));
    expect(probeLogDir(logs)).toEqual({ usable: false, code: 'ENOENT' });
  });

  it('reports a symlink to a FIFO unusable with ENOTREG, target verified (real fs, any uid)', () => {
    // The resolved target is non-regular: reject it from the stat, never
    // open it (a write-open of that FIFO would block boot).
    const logs = join(sandbox, 'link-to-fifo');
    mkdirSync(logs);
    const fifo = join(sandbox, 'fifo-target');
    const made = spawnSync('mkfifo', [fifo]);
    if (made.status !== 0) {
      throw new Error(`mkfifo failed: ${made.stderr?.toString()}`);
    }
    symlinkSync(fifo, join(logs, 'combined.log'));
    expect(probeLogDir(logs)).toEqual({ usable: false, code: 'ENOTREG' });
  });

  it('reports a symlink through an unsearchable directory unusable with EACCES (injected fs, any uid)', () => {
    // LD3-2: lstat succeeds (the link itself is visible) but FOLLOWING it
    // throws EACCES (target directory without search permission). Root
    // ignores the permission bit, so the shape is injected for CI; the
    // real-fs version below runs as non-root users in addition.
    const fs: LogDirFs = {
      existsSync: () => true,
      mkdirSync: () => {
        throw new Error('unreachable: the directory exists');
      },
      statSync: (path) => {
        if (path === 'logs') {
          return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
        }
        throw errno('EACCES', path);
      },
      lstatSync: (path) =>
        path === 'logs'
          ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
          : { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true },
      accessSync: () => {
        /* allowed: the directory itself is writable */
      },
      openSync: () => {
        throw new Error('unreachable: the link target already failed lookup');
      },
      closeSync: () => {
        /* unreachable: no fd was opened */
      },
    };
    expect(probeLogDir('logs', fs)).toEqual({ usable: false, code: 'EACCES' });
  });

  itNonRoot(
    'reports a symlink through an unsearchable directory unusable (real fs, chmod 000)',
    () => {
      // Real-fs proof of the injected shape above: root would ignore the 000
      // directory and reach the (writable) target file, so this one runs only
      // as a non-root user — in addition to the injected version, never
      // instead of it.
      const target = join(sandbox, 'sealed');
      mkdirSync(join(target, 'inner'), { recursive: true });
      writeFileSync(join(target, 'inner', 'combined.log'), 'hidden line\n');
      const logs = join(sandbox, 'sealed-logs');
      mkdirSync(logs);
      symlinkSync(join(target, 'inner', 'combined.log'), join(logs, 'combined.log'));
      chmodSync(target, 0o000);
      try {
        expect(probeLogDir(logs)).toEqual({ usable: false, code: 'EACCES' });
      } finally {
        chmodSync(target, 0o755);
      }
    },
  );

  it('reports a non-directory logs path unusable with ENOTDIR (injected fs)', () => {
    const fs: LogDirFs = {
      existsSync: () => true,
      mkdirSync: () => {
        throw new Error('unreachable: the path exists, the probe never mkdirs');
      },
      statSync: () => ({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
      }),
      lstatSync: () => {
        throw new Error('unreachable: the path is not a directory');
      },
      accessSync: () => {
        throw new Error('unreachable: the path is not a directory');
      },
      openSync: () => {
        throw new Error('unreachable: the path is not a directory');
      },
      closeSync: () => {
        /* unreachable */
      },
    };
    expect(probeLogDir('logs', fs)).toEqual({ usable: false, code: 'ENOTDIR' });
  });

  it('reports an unwritable directory unusable with its errno (injected fs)', () => {
    // Pure injected-fs path: the fake fs never touches disk, so the target
    // need not exist.
    const target = join(sandbox, 'injected-unwritable');
    // Denies W_OK: exactly the failure a non-root uid sees on a 0555 dir.
    expect(probeLogDir(target, failingFs(constants.W_OK))).toEqual({
      usable: false,
      code: 'EACCES',
    });
  });

  itNonRoot('reports an unwritable directory unusable with its errno (real fs, chmod 0555)', () => {
    const target = join(sandbox, 'unwritable');
    mkdirSync(target);
    chmodSync(target, 0o555);
    expect(probeLogDir(target)).toEqual({ usable: false, code: 'EACCES' });
    chmodSync(target, 0o755);
  });

  it('reports a write-without-execute directory unusable (injected fs)', () => {
    // Pure injected-fs path: the fake fs never touches disk, so the target
    // need not exist.
    const target = join(sandbox, 'injected-w-only');
    // Denies X_OK: the File transport could stat neither the directory's
    // contents nor open a file there, and winston would crash on the error.
    expect(probeLogDir(target, failingFs(constants.X_OK)).usable).toBe(false);
  });

  itNonRoot('reports a write-without-execute directory unusable (real fs, chmod 0200)', () => {
    const target = join(sandbox, 'w-only');
    mkdirSync(target);
    chmodSync(target, 0o200);
    expect(probeLogDir(target).usable).toBe(false);
    chmodSync(target, 0o755);
  });
});
