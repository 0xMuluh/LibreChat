import { z } from 'zod';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';
import { hooks } from '~/addons/registry';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  getTenantId: jest.fn(() => undefined),
  tenantStorage: {
    getStore: jest.fn(() => undefined),
    run: jest.fn((_context: object, fn: () => unknown) => fn()),
  },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/auth/domain', () => ({ isMCPDomainAllowed: jest.fn(async () => true) }));

const user = { id: 'ada', role: 'USER' } as unknown as IUser;
const CALLER = 'fi.utu.omicsbase/caller';

/** What MCPManager hands to the connection is in MCPManager.test.ts; this is what arrives. */
describe('the caller of a tool, as the MCP server receives it', () => {
  let http: Server;
  let manager: MCPManager;
  /** The `_meta` of each `tools/call` that reached the server. */
  let received: Record<string, unknown>[];

  beforeEach(async () => {
    received = [];
    http = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      if (body?.method === 'tools/call') {
        received.push(body.params._meta ?? {});
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = new McpServer({ name: 'notes', version: '1.0.0' });
      mcp.tool('stage_out', 'Copies a file', { path: z.string() }, async ({ path }) => ({
        content: [{ type: 'text', text: path }],
      }));
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));

    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn(async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      })),
    } as unknown as MCPServersRegistry);
    manager = new MCPManager();
    manager.appConnections = {
      has: jest.fn(async () => false),
      getConnectionCount: jest.fn(() => 0),
      getPooledConnection: jest.fn(() => undefined),
    } as unknown as ConnectionsRepository;
    hooks.callerDescribers.push({ name: 'groups', fn: async () => ({ groups: ['g1'] }) });
  });

  afterEach(async () => {
    hooks.callerDescribers.length = 0;
    await manager.disconnectUserConnections(user.id);
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });

  const call = async (serverName: string) => {
    await manager.callTool({
      user,
      serverName,
      serverConfig: {
        type: 'streamable-http',
        url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
        source: 'yaml',
        requiresOAuth: false,
        initTimeout: 5000,
      },
      toolName: 'stage_out',
      provider: 'openai',
      toolArguments: { path: 'x' },
      options: { onprogress: () => undefined },
      requestBody: { conversationId: 'note-a' },
      flowManager: {} as FlowStateManager<MCPOAuthTokens | null>,
    });
    MCPConnection.clearCooldown(serverName);
  };

  it('is beside the progress token for the notes server, and absent for another', async () => {
    await call('notethreads');
    await call('another-server');

    expect(received).toHaveLength(2);
    expect(received[0].progressToken).toBeDefined();
    expect(received[0][CALLER]).toEqual({ userId: 'ada', groups: ['g1'] });
    expect(received[1].progressToken).toBeDefined();
    expect(received[1]).not.toHaveProperty([CALLER]);
  });
});
