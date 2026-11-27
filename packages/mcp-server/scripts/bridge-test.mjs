// 桥接测试：模拟扩展走 WS 握手 + 命令往返（免配对，不依赖 Chrome）
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT = process.env.PEEK_PORT || 9427;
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

// 1) 非 hello 首包应被拒绝
const bad = new WebSocket(`ws://127.0.0.1:${PORT}`);
const badClose = await new Promise((r) => {
  bad.on('open', () => bad.send(JSON.stringify({ kind: 'ping' })));
  bad.on('close', (code) => r(code));
});
console.log('non-hello close code (expect 4003):', badClose);

// 2) 直接握手 + 命令往返
const ext = new WebSocket(`ws://127.0.0.1:${PORT}`);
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
  // 定位命令 mock：正向 EXACT / 反向 NONE
  if (m.kind === 'command' && m.command === 'locator_from_element') {
    ext.send(JSON.stringify({
      kind: 'result', id: m.id, ok: true,
      data: {
        info: {
          appId: 'mock-app', framework: 'react', evidence: 'EXACT',
          primary: { filePath: 'src/Amount.tsx', line: 3, column: 10, componentName: 'Amount', evidence: 'EXACT' },
          componentChain: [{ filePath: 'src/OrderPage.tsx', line: 40, column: 13, componentName: 'OrderPage', evidence: 'COMPONENT' }],
          reason: null,
        },
        documentToken: 'mock',
      },
    }));
  }
  if (m.kind === 'command' && m.command === 'locator_from_source') {
    ext.send(JSON.stringify({
      kind: 'result', id: m.id, ok: true,
      data: { appId: 'mock-app', matchLevel: 'NONE', scope: null, matchCount: 0, total: 0, reason: 'FILE_NOT_IN_MAPPING', matches: [], documentToken: 'mock' },
    }));
  }
  if (m.kind === 'command' && m.command === 'locator_highlight_selector') {
    ext.send(JSON.stringify({
      kind: 'result', id: m.id, ok: true,
      data: { matchCount: 1, total: 1, matches: [{ elementId: 'el_9', tabId: 1, documentToken: 'mock', selector: m.params.selector, tagName: 'li', textPreview: '订单 A', rect: { x: 0, y: 0, width: 100, height: 40 }, index: 0 }], documentToken: 'mock' },
    }));
  }
});
await new Promise((r) => ext.on('open', r));
ext.send(JSON.stringify({ kind: 'hello', protocolVersion: 1, extVersion: 'test' }));
await wait(300);
console.log('hello-ok:', helloOk);

send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } });
await wait(500);
const listRes = responses.find((r) => r.id === 2);
const payload = JSON.parse(listRes?.result?.content?.[0]?.text ?? '{}');
console.log('list_tabs via bridge:', JSON.stringify(payload));

// 3) 双向定位：选中 tab -> source_locate(EXACT) / source_find_elements(NONE) / pick 事件缓存
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_select_tab', arguments: { tabId: 1 } } });
await wait(400);
send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'source_locate', arguments: { selector: '.amount' } } });
send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'source_find_elements', arguments: { filePath: 'src/utils/format.ts' } } });
await wait(600);
const locate = JSON.parse(responses.find((r) => r.id === 4)?.result?.content?.[0]?.text ?? '{}');
const findNone = JSON.parse(responses.find((r) => r.id === 5)?.result?.content?.[0]?.text ?? '{}');
console.log('source_locate:', JSON.stringify(locate));
console.log('source_find_elements NONE:', JSON.stringify(findNone));

ext.send(JSON.stringify({
  kind: 'event', event: 'locator-pick',
  payload: {
    tabId: 1, pickedAt: Date.now(), url: 'https://example.com',
    element: { elementId: 'el_1', tabId: 1, documentToken: 'mock', selector: '', tagName: 'strong', textPreview: '¥ 8,240.00' },
    info: { appId: 'mock-app', framework: 'react', evidence: 'EXACT', primary: { filePath: 'src/Amount.tsx', line: 3, column: 10, componentName: 'Amount', evidence: 'EXACT' }, componentChain: [], reason: null },
    error: null,
  },
}));
await wait(300);
send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'source_get_pick', arguments: {} } });
await wait(400);
const pick = JSON.parse(responses.find((r) => r.id === 6)?.result?.content?.[0]?.text ?? '{}');
console.log('source_get_pick:', JSON.stringify(pick));

send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'highlight_by_selector', arguments: { selector: '.order-row:first-child' } } });
await wait(400);
const hl = JSON.parse(responses.find((r) => r.id === 7)?.result?.content?.[0]?.text ?? '{}');
console.log('highlight_by_selector:', JSON.stringify(hl));

const pass = badClose === 4003 && helloOk && payload.ok && payload.data?.[0]?.title === 'Mock'
  && locate.ok && locate.data?.resolved === true && locate.data?.evidence === 'EXACT'
  && locate.data?.source?.filePath === 'src/Amount.tsx'
  && findNone.ok && findNone.data?.resolved === false && findNone.data?.reason === 'FILE_NOT_IN_MAPPING'
  && pick.ok && pick.data?.pick?.info?.primary?.line === 3
  && hl.ok && hl.data?.matchCount === 1 && hl.data?.matches?.[0]?.textPreview === '订单 A';
console.log(pass ? 'BRIDGE TEST PASS' : 'BRIDGE TEST FAIL');
ext.close();
child.kill();
process.exit(pass ? 0 : 1);