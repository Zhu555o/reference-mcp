import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, logger as defaultLogger, type Logger } from '../config.js';
import type { ReferenceEngine } from '../search/index.js';
import { buildServerInstructions } from './instructions.js';
import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools.js';

const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface CreateServerOptions {
  name?: string;
  version?: string;
}

export interface StartStdioOptions extends CreateServerOptions {
  logger?: Logger;
}

export interface StartHttpOptions extends CreateServerOptions {
  host?: string;
  port?: number;
  logger?: Logger;
}

export interface RunningStdioServer {
  server: McpServer;
  transport: StdioServerTransport;
  close: () => Promise<void>;
}

export interface RunningHttpServer {
  httpServer: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

/**
 * Validates that an HTTP `Origin` header (when present) belongs strictly to localhost.
 * Requests without an `Origin` header (standard non-browser MCP clients) are allowed.
 */
export function isAllowedLocalhostOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Validates that the HTTP `Host` header targets localhost (DNS rebinding protection). */
export function isAllowedLocalhostHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined || hostHeader.trim() === '') return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return false;
    const hostPart = trimmed.slice(0, closeIdx + 1);
    return LOOPBACK_HOSTS.has(hostPart);
  }
  const colonIdx = trimmed.indexOf(':');
  const hostPart = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  return LOOPBACK_HOSTS.has(hostPart);
}

/** Ensures the HTTP server binds exclusively to a loopback interface (defaults to 127.0.0.1). */
export function resolveLoopbackHost(host?: string): string {
  const candidate = (host ?? DEFAULT_HTTP_HOST).trim();
  if (!LOOPBACK_HOSTS.has(candidate.toLowerCase())) {
    throw new Error(
      `Refusing to bind HTTP server to non-loopback host '${candidate}'. Only localhost / 127.0.0.1 / ::1 are permitted.`,
    );
  }
  return candidate === 'localhost' ? '127.0.0.1' : candidate;
}

/**
 * Creates and wires a configured `McpServer` with all 5 tools, 7 `ref://`
 * resources/templates, 3 prompts, and dynamic instructions.
 *
 * Exported directly so integration tests can bind `InMemoryTransport` without stdio/HTTP.
 */
export function createReferenceMcpServer(
  engine: ReferenceEngine,
  opts: CreateServerOptions = {},
): McpServer {
  let docCount: number | undefined;
  let categoryCount: number | undefined;
  try {
    const status = engine.getStatus();
    docCount = status.docCount;
    categoryCount = status.categoryCount;
  } catch {
    // Fall back to evergreen instructions if status is unavailable during bootstrap.
  }

  const instructions = buildServerInstructions({ docCount, categoryCount });
  const server = new McpServer(
    {
      name: opts.name ?? 'reference-mcp',
      version: opts.version ?? '1.0.0',
    },
    {
      instructions,
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );

  registerTools(server, engine);
  registerResources(server, engine);
  registerPrompts(server);

  return server;
}

/** Connects a `ReferenceEngine`-backed `McpServer` to stdio transport. */
export async function startStdioServer(
  engine: ReferenceEngine,
  opts: StartStdioOptions = {},
): Promise<RunningStdioServer> {
  const log = opts.logger ?? defaultLogger;
  const server = createReferenceMcpServer(engine, opts);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  log.info('reference-mcp stdio server ready');

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await server.close();
  };

  return { server, transport, close };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_HTTP_BODY_BYTES) {
      throw new BodyTooLargeError(`Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    return undefined;
  }
  return JSON.parse(raw) as unknown;
}

class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function containsInitializeRequest(parsedBody: unknown): boolean {
  if (Array.isArray(parsedBody)) {
    return parsedBody.some((item) => isInitializeRequest(item));
  }
  return isInitializeRequest(parsedBody);
}

interface ActiveHttpSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

/**
 * Starts a local-only Streamable HTTP MCP server bound strictly to loopback (`127.0.0.1`)
 * with `Origin` and `Host` validation to prevent DNS rebinding / cross-origin abuse.
 */
export async function startHttpServer(
  engine: ReferenceEngine,
  opts: StartHttpOptions = {},
): Promise<RunningHttpServer> {
  const log = opts.logger ?? defaultLogger;
  const host = resolveLoopbackHost(opts.host);
  const requestedPort = opts.port ?? DEFAULT_HTTP_PORT;
  const sessions = new Map<string, ActiveHttpSession>();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isAllowedLocalhostOrigin(originHeader)) {
      log.warn('Rejected HTTP request with non-localhost Origin', { origin: originHeader });
      sendJson(res, 403, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Forbidden: non-localhost Origin header rejected' },
        id: null,
      });
      return;
    }

    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedLocalhostHost(hostHeader)) {
      log.warn('Rejected HTTP request with non-localhost Host', { host: hostHeader });
      sendJson(res, 403, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Forbidden: non-localhost Host header rejected' },
        id: null,
      });
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${host}:${requestedPort}`);

    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      engine.ensureFresh();
      sendJson(res, 200, { ok: true, ...engine.getStatus() });
      return;
    }

    if (reqUrl.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not Found. Use /mcp for MCP Streamable HTTP or /health for status.' });
      return;
    }

    const sessionIdHeader = req.headers['mcp-session-id'];
    const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader.trim() : undefined;

    if (req.method === 'POST') {
      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, {
            jsonrpc: '2.0',
            error: { code: -32000, message: err.message },
            id: null,
          });
          return;
        }
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error: invalid JSON body' },
          id: null,
        });
        return;
      }

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: `Unknown MCP session: ${sessionId}` },
            id: null,
          });
          return;
        }
        await existing.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (!containsInitializeRequest(parsedBody)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: missing mcp-session-id for non-initialize request' },
          id: null,
        });
        return;
      }

      const sessionServer = createReferenceMcpServer(engine, opts);
      let transportRef: StreamableHTTPServerTransport;
      transportRef = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.set(sid, { server: sessionServer, transport: transportRef });
          log.debug('MCP HTTP session initialized', { sessionId: sid });
        },
        onsessionclosed: (sid) => {
          sessions.delete(sid);
          log.debug('MCP HTTP session closed', { sessionId: sid });
        },
      });

      transportRef.onclose = () => {
        const sid = transportRef.sessionId;
        if (sid) {
          sessions.delete(sid);
        }
      };

      await sessionServer.connect(transportRef);
      await transportRef.handleRequest(req, res, parsedBody);
      return;
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!sessionId) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: missing mcp-session-id header' },
          id: null,
        });
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: `Unknown MCP session: ${sessionId}` },
          id: null,
        });
        return;
      }
      await existing.transport.handleRequest(req, res);
      if (req.method === 'DELETE') {
        sessions.delete(sessionId);
        await existing.server.close().catch(() => undefined);
      }
      return;
    }

    res.setHeader('allow', 'GET, POST, DELETE');
    sendJson(res, 405, {
      jsonrpc: '2.0',
      error: { code: -32000, message: `Method ${req.method ?? 'UNKNOWN'} not allowed on /mcp` },
      id: null,
    });
  };

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      log.error('Unhandled HTTP error in reference-mcp', err);
      sendJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}/mcp`;
  log.info(`reference-mcp Streamable HTTP server listening on ${url}`);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    const active = Array.from(sessions.values());
    sessions.clear();
    await Promise.allSettled(
      active.map(async ({ transport, server }) => {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }),
    );

    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };

  return { httpServer, host, port: actualPort, url, close };
}
