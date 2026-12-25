import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerConfig, ServerMode } from './types.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PACKAGE_ROOT = path.resolve(MODULE_DIR, '..');
export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 3845;
export const DEFAULT_REFRESH_TTL_MS = 15_000;

export interface Logger {
  readonly isVerbose: boolean;
  setVerbose(verbose: boolean): void;
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

function formatLogLine(level: string, message: string, meta?: unknown): string {
  const ts = new Date().toISOString();
  if (meta === undefined) {
    return `[${ts}] [${level}] ${message}\n`;
  }
  let suffix: string;
  if (meta instanceof Error) {
    suffix = meta.stack ?? meta.message;
  } else {
    try {
      suffix = JSON.stringify(meta);
    } catch {
      suffix = String(meta);
    }
  }
  return `[${ts}] [${level}] ${message} ${suffix}\n`;
}

/**
 * Creates a stderr-only logger.
 *
 * MCP stdio transport owns `process.stdout` exclusively for JSON-RPC frames,
 * so diagnostic logging MUST never write to stdout.
 */
export function createLogger(initialVerbose = false): Logger {
  let verbose = initialVerbose;
  const write = (level: string, message: string, meta?: unknown): void => {
    process.stderr.write(formatLogLine(level, message, meta));
  };

  return {
    get isVerbose(): boolean {
      return verbose;
    },
    setVerbose(next: boolean): void {
      verbose = next;
    },
    debug(message: string, meta?: unknown): void {
      if (verbose) write('DEBUG', message, meta);
    },
    info(message: string, meta?: unknown): void {
      if (verbose) write('INFO', message, meta);
    },
    warn(message: string, meta?: unknown): void {
      write('WARN', message, meta);
    },
    error(message: string, meta?: unknown): void {
      write('ERROR', message, meta);
    },
  };
}

/** Shared process-wide stderr-only logger instance. */
export const logger: Logger = createLogger(false);

function parseIntegerFlag(raw: string, flagName: string, min: number, max: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== raw.trim() || parsed < min || parsed > max) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected integer between ${min} and ${max})`);
  }
  return parsed;
}

function takeFlagValue(argv: readonly string[], index: number, flagName: string, inlineValue?: string): {
  value: string;
  nextIndex: number;
} {
  if (inlineValue !== undefined) {
    if (inlineValue.length === 0) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Resolves `ServerConfig` from environment variables and CLI arguments.
 *
 * Precedence: CLI flags > environment variables > package-relative defaults.
 */
export function loadConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  packageRoot: string = DEFAULT_PACKAGE_ROOT,
): ServerConfig {
  const resolvedPackageRoot = path.resolve(packageRoot);

  let referenceRoot = env.REFERENCE_ROOT
    ? path.resolve(env.REFERENCE_ROOT)
    : path.resolve(resolvedPackageRoot, '../reference');

  let cacheDir = env.REFERENCE_CACHE_DIR
    ? path.resolve(env.REFERENCE_CACHE_DIR)
    : path.resolve(resolvedPackageRoot, '.cache');

  let refreshTtlMs = env.REFERENCE_REFRESH_TTL_MS
    ? parseIntegerFlag(env.REFERENCE_REFRESH_TTL_MS, 'REFERENCE_REFRESH_TTL_MS', 0, 86_400_000)
    : DEFAULT_REFRESH_TTL_MS;

  let httpHost = env.REFERENCE_HTTP_HOST?.trim() || DEFAULT_HTTP_HOST;
  let httpPort = env.REFERENCE_HTTP_PORT
    ? parseIntegerFlag(env.REFERENCE_HTTP_PORT, 'REFERENCE_HTTP_PORT', 1, 65_535)
    : DEFAULT_HTTP_PORT;

  let mode: ServerMode = 'stdio';
  let verbose = env.REFERENCE_VERBOSE === '1' || env.REFERENCE_VERBOSE === 'true';
  let json = false;
  let reindex = false;
  let syncUpstream = false;
  let doctor = false;

  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = argv[i];
    if (rawArg === '--') break;

    const eqIdx = rawArg.indexOf('=');
    const flag = eqIdx === -1 ? rawArg : rawArg.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : rawArg.slice(eqIdx + 1);

    switch (flag) {
      case '--http':
        mode = 'http';
        break;
      case '--stdio':
        mode = 'stdio';
        break;
      case '--port': {
        const { value, nextIndex } = takeFlagValue(argv, i, '--port', inlineValue);
        httpPort = parseIntegerFlag(value, '--port', 1, 65_535);
        i = nextIndex;
        break;
      }
      case '--host': {
        const { value, nextIndex } = takeFlagValue(argv, i, '--host', inlineValue);
        httpHost = value.trim();
        i = nextIndex;
        break;
      }
      case '--reference-root': {
        const { value, nextIndex } = takeFlagValue(argv, i, '--reference-root', inlineValue);
        referenceRoot = path.resolve(value);
        i = nextIndex;
        break;
      }
      case '--cache-dir': {
        const { value, nextIndex } = takeFlagValue(argv, i, '--cache-dir', inlineValue);
        cacheDir = path.resolve(value);
        i = nextIndex;
        break;
      }
      case '--refresh-ttl-ms': {
        const { value, nextIndex } = takeFlagValue(argv, i, '--refresh-ttl-ms', inlineValue);
        refreshTtlMs = parseIntegerFlag(value, '--refresh-ttl-ms', 0, 86_400_000);
        i = nextIndex;
        break;
      }
      case '--reindex':
        reindex = true;
        break;
      case '--sync-upstream':
        syncUpstream = true;
        break;
      case '--doctor':
        doctor = true;
        break;
      case '--verbose':
      case '-v':
        verbose = true;
        break;
      case '--json':
        json = true;
        break;
      default:
        if (flag.startsWith('-')) {
          throw new Error(`Unknown CLI option: ${flag}`);
        }
        break;
    }
  }

  const dataDir = path.resolve(resolvedPackageRoot, 'data');
  const dbPath = path.join(cacheDir, 'index.sqlite');

  return {
    packageRoot: resolvedPackageRoot,
    referenceRoot,
    cacheDir,
    dbPath,
    dataDir,
    mode,
    httpHost,
    httpPort,
    refreshTtlMs,
    verbose,
    json,
    reindex,
    syncUpstream,
    doctor,
  };
}
