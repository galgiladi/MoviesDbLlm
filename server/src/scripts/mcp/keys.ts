import { createKey, isActive, readKeys, revokeKey } from '../../mcp/auth';

/**
 * Manages API keys for the remote MCP server (one per site).
 *
 *   npm run mcp:keys -- create <name> [days]    prints the key once; default 90 days
 *   npm run mcp:keys -- list
 *   npm run mcp:keys -- revoke <name>           takes effect immediately
 */
const USAGE = 'Usage: npm run mcp:keys -- create <name> [days] | list | revoke <name>';

function main() {
  const [command, name, daysArg] = process.argv.slice(2);

  if (command === 'list') {
    const keys = readKeys();
    if (keys.length === 0) console.log('No keys yet.');
    for (const k of keys) {
      const state = k.revokedAt ? 'revoked' : isActive(k) ? 'active' : 'expired';
      console.log(`${k.name}  ${state}  created ${k.createdAt.slice(0, 10)}  expires ${k.expiresAt.slice(0, 10)}`);
    }
    return;
  }

  // Names end up in log lines, so keep them to one simple word.
  if (!name || !/^[A-Za-z0-9._-]{1,60}$/.test(name)) throw new Error(USAGE);

  if (command === 'create') {
    const days = daysArg === undefined ? 90 : Number(daysArg);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('days must be between 1 and 365');
    const key = createKey(name, days);
    console.log(`Key for "${name}", valid for ${days} days. It is shown only once, so store it now:\n\n${key}\n`);
  } else if (command === 'revoke') {
    if (!revokeKey(name)) throw new Error(`No active key named "${name}".`);
    console.log(`Revoked "${name}".`);
  } else {
    throw new Error(USAGE);
  }
}

try {
  main();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
