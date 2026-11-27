// 冒烟测试：拉起 MCP 服务，走 stdio JSON-RPC 验证 initialize / tools/list / browser_status
import { spawn } from 'node:child_process';

const child = spawn('node', ['packages/mcp-server/dist/index.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const responses = [];
child.stdout.on('data', (d) => {
  buf += String(d);
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) responses.push(JSON.parse(line));
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.1' } } });
await wait(800);
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
await wait(500);
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_status', arguments: {} } });
await wait(500);

const init = responses.find((r) => r.id === 1);
const tools = responses.find((r) => r.id === 2);
const status = responses.find((r) => r.id === 3);
console.log('initialize ok:', Boolean(init?.result?.serverInfo));
console.log('tools count:', tools?.result?.tools?.length);
console.log('tool names:', tools?.result?.tools?.map((t) => t.name).join(', '));
console.log('browser_status:', status?.result?.content?.[0]?.text);
child.kill();
process.exit(init && tools?.result?.tools?.length === 22 && status ? 0 : 1);