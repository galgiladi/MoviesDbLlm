import path from 'path';
import dotenv from 'dotenv';

// Resolved from this file, not the working directory: MCP clients start the server from anywhere.
dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return n;
}

export const env = {
  port: Number(process.env.PORT ?? 4000),
  // OPENSEARCH_NODE is preferred; ES_NODE kept as a fallback for existing .env files.
  osNode: process.env.OPENSEARCH_NODE ?? process.env.ES_NODE ?? 'http://localhost:9200',
  // Set on AWS OpenSearch Service to SigV4-sign requests (e.g. "eu-west-1"). Leave empty locally.
  osAwsRegion: process.env.OPENSEARCH_AWS_REGION ?? '',
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  groqApiKey: process.env.GROQ_API_KEY ?? '',
  groqModel: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  tmdbApiKey: process.env.TMDB_API_KEY ?? '',
  mcp: {
    host: process.env.MCP_HOST || '127.0.0.1',
    port: positiveInt('MCP_PORT', 4100),
    keysFile: process.env.MCP_KEYS_FILE || path.join(__dirname, '..', '..', 'data', 'mcp-keys.json'),
    /** Browser origins allowed to call the endpoint. Empty = server-to-server callers only. */
    allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    /** Number of reverse proxies in front of the server, so rate limits see the real client IP. */
    trustProxyHops: positiveInt('MCP_TRUST_PROXY_HOPS', 0),
    requestsPerMinute: positiveInt('MCP_REQUESTS_PER_MINUTE', 60),
    requestsPerDay: positiveInt('MCP_REQUESTS_PER_DAY', 1000),
    asksPerDay: positiveInt('MCP_ASKS_PER_DAY', 10),
    asksPerDayTotal: positiveInt('MCP_ASKS_PER_DAY_TOTAL', 30),
  },
};
