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
 * createLogger() therefore probes the log directory BEFORE adding the File
 * transports. The probe mirrors exactly what the transports need: create the
 * directory if it is missing, then require W_OK (open the file) and X_OK
 * (stat inside the directory). When the probe fails the File transports are
 * omitted and EXACTLY ONE warn line is written to stderr; the Console
 * transport is untouched, so stdout keeps every line. Log levels and formats
 * are unchanged.
 *
 * The probe runs once at boot; a directory that passes it cannot make the
 * transports emit 'error' at construction time.
 *
 * The fs surface the probe touches (existsSync/mkdirSync/accessSync) is
 * injectable (LogDirFs) so tests can force an EACCES probe failure
 * deterministically: the CI unit job runs as root inside the
 * node:20-bookworm container, and root ignores directory permission bits,
 * so a chmod-based "unwritable directory" cannot be produced there.
 */
import { accessSync, constants, existsSync, mkdirSync } from 'fs';
import * as winston from 'winston';

const LOG_DIR = 'logs';

export interface LogDirProbe {
  usable: boolean;
  /** errno from the failed access (e.g. 'EACCES') when usable is false. */
  code?: string;
}

/** The fs surface probeLogDir touches; inject a failing one in tests. */
export interface LogDirFs {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  accessSync(path: string, mode?: number): void;
}

const nodeFs: LogDirFs = { existsSync, mkdirSync, accessSync };

/**
 * True when `logDir` exists (created when missing) and the runtime user can
 * stat inside it and create files in it — the exact access the winston File
 * transports need (stat needs X, opening the file needs W+X).
 */
export const probeLogDir = (logDir: string, fs: LogDirFs = nodeFs): LogDirProbe => {
  try {
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    fs.accessSync(logDir, constants.W_OK | constants.X_OK);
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
      `winston file sinks unavailable: cannot write to log directory '${logDir}' ` +
        `(${probe.code ?? 'UNKNOWN'}); all log lines go to stdout/stderr only\n`,
    );
  }

  return { transports };
};
