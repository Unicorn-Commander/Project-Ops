/**
 * Winston logger setup (PO-LOG-DIR-1).
 *
 * Health checks read `docker logs`, so the logger must NEVER go silent when
 * the file sinks fail. In production the compose stack bind-mounts a
 * root-owned `backend/logs` over /app/logs (infrastructure/docker/
 * docker-compose.yml), the runtime user (uid 1001) cannot write there, and
 * winston's File transports then fail BADLY:
 *
 * - directory it cannot open: winston swallows the stream error internally
 *   (`File._createStream` -> `.on('error', debug(err))`) — the sinks are
 *   dead with NO warning anywhere;
 * - directory it cannot stat: the transport emits 'error', the Logger
 *   re-emits it on itself, and with no 'error' listener that becomes an
 *   uncaught exception that kills the process — and with it stdout.
 *
 * createLogger() therefore probes the log sinks BEFORE adding the File
 * transports. The probe mirrors exactly what the transports need:
 *
 * 1. create the log directory if it is missing;
 * 2. require the path to be a DIRECTORY (PO-LOG-DIR-1 P2): a writable,
 *    executable REGULAR FILE named `logs` passes every W_OK/X_OK check,
 *    so the directory-only probe called it usable — and winston then died
 *    with an uncaught ENOTDIR statting `logs/error.log`, exit 1 before the
 *    next log line;
 * 3. require W_OK (create files) and X_OK (stat inside the directory);
 * 4. for EACH log file that already exists (combined.log, error.log), require
 *    it to be a REGULAR file — a FIFO/socket/device named combined.log must
 *    be rejected before any open: a write-open of a FIFO with no reader
 *    blocks forever, so the probe (and with it Nest boot) would hang
 *    indefinitely (PO-LOG-DIR-1 LD3-1);
 * 5. open it O_WRONLY|O_APPEND|O_NONBLOCK and close it again. A WRITABLE
 *    directory can still contain a root-owned 0644 file the runtime user
 *    cannot append to (PO-LOG-DIR-1 P1); a File transport on such a file
 *    buffers every message while its open never succeeds, then pauses the
 *    SHARED logger once the buffer fills — stdout goes silent with no error
 *    anywhere (reproduced: 71 of 1,025 lines reached stdout, the file stayed
 *    empty, the final error missing). O_NONBLOCK guards the race where the
 *    entry turns into a FIFO between the check and the open: even then the
 *    write-open returns instead of blocking boot.
 *
 * When ANY part of the probe fails the File transports are omitted and
 * EXACTLY ONE warn line is written to stderr; the Console transport is
 * untouched, so stdout keeps every line. Log levels and formats are
 * unchanged.
 *
 * The probe runs once at boot; a sink set that passes it cannot make the
 * transports emit 'error' at construction or first-write time. The probe
 * only opens and closes the pre-existing files — it never writes, truncates
 * or creates a log file.
 *
 * The fs surface the probe touches (existsSync/mkdirSync/statSync/
 * accessSync/openSync/closeSync) is injectable (LogDirFs) so tests can
 * force an EACCES/ENOTDIR probe failure deterministically: the CI unit job
 * runs as root inside the node:20-bookworm container, and root ignores file
 * permission bits, so a chmod-based "unwritable" case cannot be produced
 * there.
 */
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, statSync } from 'fs';
import { join } from 'path';
import * as winston from 'winston';

const LOG_DIR = 'logs';
/** The two File transport destinations the probe must verify for append. */
const LOG_FILES = ['combined.log', 'error.log'];

export interface LogDirProbe {
  usable: boolean;
  /** errno from the failed access (e.g. 'EACCES') when usable is false. */
  code?: string;
}

/** The fs surface probeLogDir touches; inject a failing one in tests. */
export interface LogDirFs {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean };
  accessSync(path: string, mode?: number): void;
  openSync(path: string, flags: number): number;
  closeSync(fd: number): void;
}

const nodeFs: LogDirFs = { existsSync, mkdirSync, statSync, accessSync, openSync, closeSync };

/**
 * True when `logDir` is a directory (created when missing), the runtime
 * user can create files in it (W_OK + X_OK — the exact access the winston
 * File transports need), and every log file that ALREADY exists inside it
 * can be opened for append. A path that is not a directory, or a
 * pre-existing file that cannot be appended to, makes the whole sink set
 * unusable: the transports would crash with ENOTDIR or buffer and then
 * stall the shared logger, silencing stdout.
 */
export const probeLogDir = (logDir: string, fs: LogDirFs = nodeFs): LogDirProbe => {
  try {
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    if (!fs.statSync(logDir).isDirectory()) {
      return { usable: false, code: 'ENOTDIR' };
    }
    fs.accessSync(logDir, constants.W_OK | constants.X_OK);
    for (const name of LOG_FILES) {
      const file = join(logDir, name);
      if (!fs.existsSync(file)) {
        continue;
      }
      // Reject non-regular destinations BEFORE opening them (LD3-1): a write-
      // open of a FIFO with no reader blocks forever and would hang boot.
      if (!fs.statSync(file).isFile()) {
        return { usable: false, code: 'ENOTREG' };
      }
      // O_NONBLOCK: if the entry races to a FIFO between the check and the
      // open, the write-open still returns (on Linux a nonblocking write-open
      // of a FIFO never waits for a reader) instead of blocking boot.
      const fd = fs.openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK);
      fs.closeSync(fd);
    }
    return { usable: true };
  } catch (err) {
    return { usable: false, code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' };
  }
};

export interface LoggerOptions {
  /** Log directory to probe; defaults to 'logs'. */
  logDir?: string;
  /** fs surface for the probe; defaults to node:fs. */
  fs?: LogDirFs;
}

export const createLogger = (options: LoggerOptions = {}) => {
  const logDir = options.logDir ?? LOG_DIR;
  const { combine, timestamp, printf, colorize, errors } = winston.format;

  const logFormat = printf(({ level, message, timestamp, stack, context }) => {
    return `${timestamp} [${context || 'Application'}] ${level}: ${stack || message}`;
  });

  const consoleTransport = new winston.transports.Console({
    // Pin the stdout level so per-request info/warn (e.g. auth-gate
    // decisions) always surface in `docker logs`, independent of any
    // env-driven default.
    level: 'info',
    format: combine(
      colorize(),
      timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
      errors({ stack: true }),
      logFormat,
    ),
  });

  const transports: winston.transport[] = [consoleTransport];

  const probe = probeLogDir(logDir, options.fs ?? nodeFs);
  if (probe.usable) {
    transports.push(
      new winston.transports.File({
        filename: `${logDir}/error.log`,
        level: 'error',
        format: combine(timestamp(), errors({ stack: true }), winston.format.json()),
      }),
      new winston.transports.File({
        filename: `${logDir}/combined.log`,
        format: combine(timestamp(), winston.format.json()),
      }),
    );
  } else {
    // PO-LOG-DIR-1: exactly ONE warning line, on stderr (docker logs captures
    // both streams), never through the sinks that just proved unavailable.
    // Written directly to process.stderr: one deterministic line, no TTY
    // colour, and observable in tests via the shared `process` handle.
    process.stderr.write(
      `winston file sinks unavailable: log sinks under '${logDir}' are not writable ` +
        `(${probe.code ?? 'UNKNOWN'}); all log lines go to stdout/stderr only\n`,
    );
  }

  return { transports };
};
