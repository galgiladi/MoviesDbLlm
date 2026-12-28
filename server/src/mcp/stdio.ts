import './stderrLogging';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './createServer';

/** Local entry point: started by an MCP client on this machine, so there are no keys or limits. */
createMcpServer({ caller: 'local' })
  .connect(new StdioServerTransport())
  .catch((err) => {
    console.error('Failed to start the MCP server:', err);
    process.exit(1);
  });
