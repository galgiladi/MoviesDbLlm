import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { ApiKeyRecord, authenticate } from './auth';
import { createMcpServer } from './createServer';
import { DAY_MS, MINUTE_MS, WindowLimiter } from './limits';

/**
 * Remote entry point: MCP over stateless Streamable HTTP, for callers holding an API key.
 *
 * Runs as its own process on its own port. The main API (index.ts) can add and edit movies without a login,
 * so it must stay private; this is the only port meant to be reachable from outside, behind an HTTPS proxy.
 */

const FAILED_LOGINS_PER_MINUTE = 20;

const perMinute = new WindowLimiter(env.mcp.requestsPerMinute, MINUTE_MS);
const perDay = new WindowLimiter(env.mcp.requestsPerDay, DAY_MS);
const asksPerKey = new WindowLimiter(env.mcp.asksPerDay, DAY_MS);
const asksTotal = new WindowLimiter(env.mcp.asksPerDayTotal, DAY_MS);
const failedLogins = new WindowLimiter(FAILED_LOGINS_PER_MINUTE, MINUTE_MS);

function reject(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

function tooMany(res: Response, retryAfter: number, message: string): void {
  res.setHeader('Retry-After', String(retryAfter));
  reject(res, 429, message);
}

/** Browsers always send Origin on a POST, so this keeps out web pages that aren't explicitly allowed. */
function checkOrigin(req: Request, res: Response, next: NextFunction): void {
  const { origin } = req.headers;
  if (origin && !env.mcp.allowedOrigins.includes(origin)) {
    reject(res, 403, 'Origin not allowed.');
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, mcp-protocol-version');
    res.setHeader('Access-Control-Allow-Methods', 'POST');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

/** Checks the key before the body is read, so unauthenticated callers cost next to nothing. */
function requireKey(req: Request, res: Response, next: NextFunction): void {
  const key = authenticate(req.headers.authorization);
  if (!key) {
    const ip = req.ip ?? 'unknown';
    const wait = failedLogins.retryAfter(ip);
    if (wait) {
      tooMany(res, wait, 'Too many failed attempts.');
      return;
    }
    failedLogins.count(ip);
    res.setHeader('WWW-Authenticate', 'Bearer');
    reject(res, 401, 'A valid API key is required.');
    return;
  }

  const wait = Math.max(perMinute.retryAfter(key.sha256), perDay.retryAfter(key.sha256));
  if (wait) {
    console.error(`[mcp] caller=${key.name} status=rate-limited`);
    tooMany(res, wait, 'Request limit reached for this key.');
    return;
  }
  perMinute.count(key.sha256);
  perDay.count(key.sha256);
  res.locals.key = key;
  next();
}

function reserveAsk(key: ApiKeyRecord): string | null {
  if (asksPerKey.retryAfter(key.sha256)) return 'Daily ask_movies limit reached for this key. The other tools still work.';
  if (asksTotal.retryAfter('all')) return 'The ask_movies limit for today has been reached. The other tools still work.';
  asksPerKey.count(key.sha256);
  asksTotal.count('all');
  return null;
}

async function handleMcp(req: Request, res: Response): Promise<void> {
  // A batch would run many tool calls while counting as one request; current MCP versions don't use them.
  if (Array.isArray(req.body)) {
    reject(res, 400, 'Batch requests are not supported.');
    return;
  }

  const key = res.locals.key as ApiKeyRecord;
  const server = createMcpServer({ caller: key.name, reserveAsk: () => reserveAsk(key) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', env.mcp.trustProxyHops);

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/mcp', checkOrigin, requireKey);
app.post('/mcp', express.json({ limit: '32kb' }), (req, res, next) => {
  handleMcp(req, res).catch(next);
});
app.all('/mcp', (_req, res) => {
  res.setHeader('Allow', 'POST');
  reject(res, 405, 'Only POST is supported.');
});
app.use((_req, res) => reject(res, 404, 'Not found.'));

app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err?.type === 'entity.too.large') reject(res, 413, 'Request body is too large.');
  else if (err?.status >= 400 && err?.status < 500) reject(res, 400, 'The request body could not be read.');
  else {
    console.error('[mcp] request failed:', err);
    reject(res, 500, 'Internal server error.');
  }
});

app.listen(env.mcp.port, env.mcp.host, () => {
  console.error(`MCP server listening on http://${env.mcp.host}:${env.mcp.port}/mcp`);
});
