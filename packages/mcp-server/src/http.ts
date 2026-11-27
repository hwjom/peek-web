import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Bridge } from './bridge.js';
import type { CaptureStore, UserMessageStore } from './store.js';
import type { PeekConfig } from './config.js';
import { registerTools } from './tools.js';

export const DEFAULT_HTTP_PORT = 9428;

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id, mcp-protocol-version, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
}

/**
 * Streamable HTTP 端点（无状态模式）：每个 POST 独立处理，
 * 抓包缓存/桥接等状态由进程内单例共享，与传输会话无关。
 */
export function startHttpServer(
  bridge: Bridge,
  store: CaptureStore,
  config: PeekConfig,
  port: number,
  messages: UserMessageStore,
): Promise<void> {
  const httpServer = createServer(async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found, use /mcp' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed (stateless server, POST only)' },
        id: null,
      }));
      return;
    }
    try {
      const body = await readBody(req);
      const server = new McpServer({ name: 'peek-web', version: '0.1.0' });
      registerTools(server, bridge, store, config, messages);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: e instanceof Error ? e.message : 'Parse error' },
          id: null,
        }));
      }
    }
  });

  return new Promise((resolve, reject) => {
    httpServer.on('error', reject);
    httpServer.listen(port, '127.0.0.1', () => {
      console.error(`[peek] MCP Streamable HTTP ready: http://127.0.0.1:${port}/mcp`);
      resolve();
    });
  });
}