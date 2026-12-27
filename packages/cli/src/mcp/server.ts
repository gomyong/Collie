import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod';
import {
  mcpCheck,
  mcpReadRecentFailures,
  mcpRecordIntent,
  mcpRewind,
  mcpStatus,
} from './tools.js';

function jsonToolResponse(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorToolResponse(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

export function createCollieMcpServer(defaultCwd: string): McpServer {
  const server = new McpServer({
    name: 'collie',
    version: '0.1.3',
  });

  server.registerTool(
    'collie_status',
    {
      description:
        'Inspect Collie snapshots, verification statuses, hook health, and recent rewind failure notes.',
      inputSchema: {
        cwd: z.string().optional().describe('Repository path (defaults to server working directory)'),
        limit: z.number().int().min(1).max(50).optional().describe('Max snapshots to return'),
      },
    },
    async ({ cwd, limit }) => {
      try {
        return jsonToolResponse(await mcpStatus({ cwd: cwd ?? defaultCwd, limit }));
      } catch (err) {
        return errorToolResponse(err);
      }
    },
  );

  server.registerTool(
    'collie_record_intent',
    {
      description:
        'Record a pre-change intent checkpoint snapshot before making edits. Returns recent failure notes inline so past mistakes are not repeated.',
      inputSchema: {
        intent: z.string().min(1).max(200).describe('Short 1-line summary of the upcoming change'),
        cwd: z.string().optional().describe('Repository path (defaults to server working directory)'),
        runCheck: z
          .boolean()
          .optional()
          .describe('Run the configured check command immediately after capturing'),
      },
    },
    async ({ intent, cwd, runCheck }) => {
      try {
        return jsonToolResponse(
          await mcpRecordIntent({ intent, cwd: cwd ?? defaultCwd, runCheck }),
        );
      } catch (err) {
        return errorToolResponse(err);
      }
    },
  );

  server.registerTool(
    'collie_check',
    {
      description:
        'Capture a snapshot and run the repository check command with before/after tree-hash mutation protection.',
      inputSchema: {
        cwd: z.string().optional().describe('Repository path (defaults to server working directory)'),
        intent: z.string().optional().describe('Optional label for this verification snapshot'),
      },
    },
    async ({ cwd, intent }) => {
      try {
        return jsonToolResponse(await mcpCheck({ cwd: cwd ?? defaultCwd, intent }));
      } catch (err) {
        return errorToolResponse(err);
      }
    },
  );

  server.registerTool(
    'collie_rewind',
    {
      description:
        'Preview (or, only when allowMcpRewind is explicitly enabled and confirm=true, execute) a commit-free working-tree rewind to a prior snapshot.',
      inputSchema: {
        cwd: z.string().optional().describe('Repository path (defaults to server working directory)'),
        targetId: z.number().int().min(1).optional().describe('Target snapshot ID'),
        note: z.string().optional().describe('1-line failure note describing why rewinding'),
        confirm: z
          .boolean()
          .optional()
          .describe('Must be true (and allowMcpRewind=true in config) to mutate files'),
      },
    },
    async ({ cwd, targetId, note, confirm }) => {
      try {
        return jsonToolResponse(
          await mcpRewind({ cwd: cwd ?? defaultCwd, targetId, note, confirm }),
        );
      } catch (err) {
        return errorToolResponse(err);
      }
    },
  );

  server.registerResource(
    'recent-failures',
    'collie://recent-failures',
    {
      description: 'Recent failure notes recorded during Collie rewinds',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await mcpReadRecentFailures(defaultCwd);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'status',
    'collie://status',
    {
      description: 'Current Collie repository status, snapshots, and recent failure notes',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await mcpStatus({ cwd: defaultCwd });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

export async function startMcpServer(defaultCwd: string): Promise<void> {
  const server = createCollieMcpServer(defaultCwd);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
