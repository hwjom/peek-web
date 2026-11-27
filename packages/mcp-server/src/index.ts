#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { NetworkRequestSummary, UserMessagePayload } from '@peek/protocol';
import { loadOrCreateConfig, CONFIG_FILE_PATH } from './config.js';
import { Bridge } from './bridge.js';
import { CaptureStore, UserMessageStore } from './store.js';
import type { PickResult } from './store.js';
import { registerTools } from './tools.js';
import { startHttpServer, DEFAULT_HTTP_PORT } from './http.js';

async function main(): Promise<void> {
  const config = loadOrCreateConfig();
  const store = new CaptureStore();
  const messages = new UserMessageStore();
  const bridge = new Bridge(config);

  bridge.onEvent((event, payload) => {
    if (event === 'network-request') {
      store.upsertRequest(payload as NetworkRequestSummary);
      return;
    }
    if (event === 'capture-stopped') {
      const p = payload as { captureId?: string; tabId?: number; reason?: string };
      if (p.captureId) store.markStopped(p.captureId, p.reason ?? 'extension');
      else if (p.tabId !== undefined) store.markStoppedByTab(p.tabId, p.reason ?? 'extension');
      return;
    }
    if (event === 'locator-pick') {
      const p = payload as PickResult;
      if (p.tabId !== undefined) store.lastPicks.set(p.tabId, p);
      return;
    }
    if (event === 'user-message') {
      const p = payload as UserMessagePayload;
      if (p.tabId !== undefined && typeof p.text === 'string') messages.push(p);
    }
  });

  await bridge.start();

  // presence 心跳：周期向扩展推送在线状态快照；扩展 WS 断开时释放在途 waiter 并标记结束
  const HEARTBEAT_MS = 5_000;
  let wasConnected = bridge.connected;
  setInterval(() => {
    const connected = bridge.connected;
    if (!connected && wasConnected) messages.markDisconnected();
    wasConnected = connected;
    bridge.pushEvent('presence', messages.presence());
  }, HEARTBEAT_MS);

  if (process.argv.includes('--http')) {
    // HTTP 模式：供只支持 URL 的 MCP 客户端（如豆包）连接；需常驻运行
    const httpPort = Number(process.env.PEEK_HTTP_PORT) || DEFAULT_HTTP_PORT;
    await startHttpServer(bridge, store, config, httpPort, messages);
    console.error(`[peek] MCP server ready (HTTP). 配置见 ${CONFIG_FILE_PATH}`);
    return;
  }

  const server = new McpServer({ name: 'peek-web', version: '0.1.0' });
  registerTools(server, bridge, store, config, messages);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout 是 MCP 协议通道，日志一律走 stderr
  console.error(`[peek] MCP server ready (stdio). 配置见 ${CONFIG_FILE_PATH}`);
}

main().catch((e) => {
  console.error('[peek] fatal:', e);
  process.exit(1);
});