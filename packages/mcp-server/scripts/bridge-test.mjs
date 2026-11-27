// 桥接测试：模拟扩展走 WS 鉴权 + 命令往返（不依赖 Chrome）
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const config = JSON.parse(readFileSync(join(homedir(), '.peek-web', 'config.json'), 'utf8'));
const child = spawn('node', ['packages/mcp-server/dist/index.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const responses = [];
child.stdout.on('data', (d) => {
  buf += String(d);
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) responses.push(JSON.parse(line));
  }
});
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
await wait(700);
send({ jsonrpc: '2.0', method: 'notifications/initialized' });

// 1) 错误令牌应被拒绝
const bad = new WebSocket(`ws://127.0.0.1:${config.port}`);
const badClose = await new Promise((r) => {
  bad.on('open', () => bad.send(JSON.stringify({ kind: 'hello', token: 'wrong', protocolVersion: 1, extVersion: 'test' })));
  bad.on('close', (code) => r(code));
});
console.log('bad token close code (expect 4003):', badClose);

// 2) 正确令牌 + 命令往返
const ext = new WebSocket(`ws://127.0.0.1:${config.port}`);
let helloOk = false;
ext.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  if (m.kind === 'hello-ok') helloOk = true;
  if (m.kind === 'command' && m.command === 'list_tabs') {
    ext.send(JSON.stringify({
      kind: 'result', id: m.id, ok: true,
      data: [{ tabId: 1, windowId: 1, title: 'Mock', url: 'https://example.com', active: true, authorized: false, capturing: false }],
    }));
  }
});
await new Promise((r) => ext.on('open', r));
ext.send(JSON.stringify({ kind: 'hello', token: config.token, protocolVersion: 1, extVersion: 'test' }));
await wait(300);
console.log('hello-ok:', helloOk);

send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } });
await wait(500);
const listRes = responses.find((r) => r.id === 2);
const payload = JSON.parse(listRes?.result?.content?.[0]?.text ?? '{}');
console.log('list_tabs via bridge:', JSON.stringify(payload));

const pass = badClose === 4003 && helloOk && payload.ok && payload.data?.[0]?.title === 'Mock';
console.log(pass ? 'BRIDGE TEST PASS' : 'BRIDGE TEST FAIL');
ext.close();
child.kill();
process.exit(pass ? 0 : 1);