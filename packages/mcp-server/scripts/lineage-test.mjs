/**
 * lineage.ts 匹配逻辑单元验证（node scripts/lineage-test.mjs，先 pnpm build）。
 * 覆盖：候选提取 / 货币·千分位·百分数还原 / 字符串叶子 / JSONPath / 打分排序 / 去重 / 请求过滤。
 */
import assert from 'node:assert/strict';
import {
  extractCandidates, matchBody, walkLeaves, parseBodyJson,
  isMatchableRequest, dedupeMatches,
} from '../dist/lineage.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`  ok ${name}`);
}

const req = (over = {}) => ({
  requestId: 'r1', captureId: 'cap1', url: 'https://x.dev/api/report', method: 'POST',
  resourceType: 'XHR', status: 200, mimeType: 'application/json',
  startTime: 1, duration: 10, requestSize: null, responseSize: null,
  hasRequestBody: true, hasResponseBody: true, fromCache: false, error: null,
  ...over,
});

console.log('候选提取');
check('货币+千分位: "¥ 8,240" -> 8240(currency)', () => {
  const cs = extractCandidates('¥ 8,240');
  const num = cs.find((c) => c.numeric !== null);
  assert.equal(num.numeric, 8240);
  assert.equal(num.kind, 'currency');
});
check('百分数: "12.5%" -> 12.5(percent)', () => {
  const cs = extractCandidates('转化率 12.5%');
  const num = cs.find((c) => c.numeric !== null);
  assert.equal(num.numeric, 12.5);
  assert.equal(num.kind, 'percent');
});
check('小数与负数: "-3.75" -> -3.75', () => {
  const cs = extractCandidates('环比 -3.75');
  assert.equal(cs.find((c) => c.numeric !== null).numeric, -3.75);
});
check('纯文本: "已完成" 只有 text 候选', () => {
  const cs = extractCandidates('已完成');
  assert.equal(cs.length, 1);
  assert.equal(cs[0].kind, 'text');
});
check('空文本 -> 无候选', () => {
  assert.equal(extractCandidates('   ').length, 0);
});
check('多数字文本: "共 3 条 / 总额 ¥1,200.50"', () => {
  const cs = extractCandidates('共 3 条 / 总额 ¥1,200.50');
  const nums = cs.filter((c) => c.numeric !== null).map((c) => c.numeric);
  assert.ok(nums.includes(3));
  assert.ok(nums.includes(1200.5));
});

console.log('叶子遍历与路径');
check('嵌套对象/数组/特殊键的 JSONPath', () => {
  const paths = [];
  walkLeaves({ data: { list: [{ amount: 1 }], 'odd-key': true } }, (p) => paths.push(p));
  assert.ok(paths.includes('$.data.list[0].amount'));
  assert.ok(paths.includes('$.data["odd-key"]'));
});

console.log('响应匹配');
check('数字叶子 8240 命中货币候选 -> FORMATTED_NUMBER', () => {
  const ms = matchBody({ data: { total: 8240 } }, extractCandidates('¥ 8,240'), req());
  const m = ms.find((x) => x.jsonPath === '$.data.total');
  assert.equal(m.matchType, 'FORMATTED_NUMBER');
  assert.equal(m.leafValue, 8240);
});
check('字符串叶子 "8,240" 命中 -> FORMATTED_NUMBER', () => {
  const ms = matchBody({ data: { totalText: '8,240' } }, extractCandidates('¥ 8,240'), req());
  assert.equal(ms[0].matchType, 'FORMATTED_NUMBER');
});
check('字符串精确命中优先于数字命中（分数更高）', () => {
  const cs = extractCandidates('已完成');
  const ms = matchBody({ status: '已完成' }, cs, req());
  assert.equal(ms[0].matchType, 'EXACT_STRING');
  assert.ok(ms[0].score >= 100);
});
check('裸数字叶子 + 裸数字候选 -> PLAIN_NUMBER；小整数降权', () => {
  const ms3 = matchBody({ count: 3 }, extractCandidates('3'), req());
  assert.equal(ms3[0].matchType, 'PLAIN_NUMBER');
  assert.ok(ms3[0].score <= 15);
  const msBig = matchBody({ count: 8240 }, extractCandidates('8240'), req());
  assert.ok(msBig[0].score > ms3[0].score);
});
check('浮点容差: 0.1+0.2 与 0.3 视为相等', () => {
  const ms = matchBody({ ratio: 0.1 + 0.2 }, extractCandidates('0.3'), req());
  assert.equal(ms.length, 1);
});
check('不匹配时返回空，不猜测', () => {
  const ms = matchBody({ data: { total: 9999 } }, extractCandidates('¥ 8,240'), req());
  assert.equal(ms.length, 0);
});

console.log('请求过滤与正文解析');
check('XHR 无 mime 可匹配；Image/出错请求不可', () => {
  assert.equal(isMatchableRequest(req({ mimeType: null })), true);
  assert.equal(isMatchableRequest(req({ resourceType: 'Image', mimeType: 'image/png' })), false);
  assert.equal(isMatchableRequest(req({ error: 'net::ERR_FAILED' })), false);
});
check('parseBodyJson: JSON 通过，HTML/空/超限拒绝', () => {
  assert.deepEqual(parseBodyJson('{"a":1}'), { a: 1 });
  assert.equal(parseBodyJson('<html></html>'), null);
  assert.equal(parseBodyJson(null), null);
  assert.equal(parseBodyJson('x'.repeat(2_000_001)), null);
});

console.log('去重');
check('同接口同路径同值保留最新（首个传入）', () => {
  const a = { requestId: 'new', url: 'u', method: 'GET', status: 200, jsonPath: '$.a', leafValue: 1, matchType: 'PLAIN_NUMBER', candidate: '1', score: 10 };
  const b = { ...a, requestId: 'old' };
  const out = dedupeMatches([a, b]);
  assert.equal(out.length, 1);
  assert.equal(out[0].requestId, 'new');
});

console.log(`\n全部 ${passed} 组用例通过`);