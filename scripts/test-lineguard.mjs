/**
 * lineguard 行号校正回归脚本。
 * 前置：pnpm --filter @peek/mcp-server build；zero-* 示例 dev server 在跑
 * （7300/7310/7320/7321/7322）。
 * 运行：node scripts/test-lineguard.mjs
 *
 * 两部分：
 *  A. 12 组「上报行号→磁盘基准」成功路径（Vite 前导码漂移 / ts-loader 压行漂移 / 纯 babel 零漂移）
 *  B. 4 组兜底路径（dev server 不可达 / 无 pageUrl / 文件不存在 / 上报行不存在），
 *     验证「校正不了就如实返回原值 + 警告，不猜」。
 */
import { correctInjectedLocation } from '../packages/mcp-server/dist/lineguard.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ex = (p) => join(root, 'examples', p);

let pass = 0;
let total = 0;
const check = (name, ok, detail) => {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
};

// ---- A. 成功路径：[名称, pageUrl, 项目根, 文件, 上报行, 上报列, 期望行, 期望列] ----
const successCases = [
  ['Vite h2', 'http://localhost:7300', ex('zero-vite-single'), ex('zero-vite-single/src/TaskPage.tsx'), 74, 9, 55, 9],
  ['Vite row', 'http://localhost:7300', ex('zero-vite-single'), ex('zero-vite-single/src/TaskPage.tsx'), 90, 11, 71, 13],
  ['Vite pri', 'http://localhost:7300', ex('zero-vite-single'), ex('zero-vite-single/src/TaskPage.tsx'), 63, 10, 44, 10],
  ['Vite section', 'http://localhost:7300', ex('zero-vite-single'), ex('zero-vite-single/src/TaskPage.tsx'), 72, 5, 53, 5],
  ['WP-TS h2', 'http://localhost:7310', ex('zero-webpack-single'), ex('zero-webpack-single/src/ReportPage.tsx'), 22, 9, 57, 9],
  ['WP-TS row', 'http://localhost:7310', ex('zero-webpack-single'), ex('zero-webpack-single/src/ReportPage.tsx'), 34, 29, 76, 13],
  ['WP-TS trend', 'http://localhost:7310', ex('zero-webpack-single'), ex('zero-webpack-single/src/ReportPage.tsx'), 14, 12, 46, 12],
  ['WP-TS section', 'http://localhost:7310', ex('zero-webpack-single'), ex('zero-webpack-single/src/ReportPage.tsx'), 20, 13, 55, 5],
  ['WP-JS h2', 'http://localhost:7321', ex('zero-qk-sub-a'), ex('zero-qk-sub-a/src/CampaignPage.jsx'), 23, 9, 23, 9],
  ['WP-JS row', 'http://localhost:7321', ex('zero-qk-sub-a'), ex('zero-qk-sub-a/src/CampaignPage.jsx'), 42, 13, 42, 13],
  ['WP-JS base', 'http://localhost:7320', ex('zero-qk-main'), ex('zero-qk-main/src/Shell.jsx'), 34, 9, 34, 9],
  ['WP-JS b-row', 'http://localhost:7322', ex('zero-qk-sub-b'), ex('zero-qk-sub-b/src/CouponPage.jsx'), 30, 13, 30, 13],
];

console.log('== A. 校正成功路径（需 dev server 在跑）==');
for (const [name, pageUrl, wsRoot, abs, line, col, eLine, eCol] of successCases) {
  const r = await correctInjectedLocation({ pageUrl, absolutePath: abs, workspaceRoot: wsRoot, line, column: col });
  check(name, r.line === eLine && r.column === eCol, `${r.line}:${r.column}（期望 ${eLine}:${eCol}，method=${r.method}）`);
}

// ---- B. 兜底路径：校正失败必须原值返回 + 如实警告 ----
console.log('== B. 兜底路径（不依赖 dev server）==');
const taskPage = ex('zero-vite-single/src/TaskPage.tsx');

// B1. dev server 不可达，且上报行不是 JSX 行 → 原值 + 「不像 JSX」警告
{
  const r = await correctInjectedLocation({
    pageUrl: 'http://localhost:7999', absolutePath: taskPage,
    workspaceRoot: ex('zero-vite-single'), line: 1, column: 1,
  });
  check('B1 服务不可达+非JSX行', r.line === 1 && r.corrected === false && !!r.warning, `warning=${r.warning}`);
}
// B2. 无 pageUrl（拿不到产物）→ 走磁盘校验兜底，不猜行号
{
  const r = await correctInjectedLocation({
    pageUrl: null, absolutePath: taskPage, workspaceRoot: null, line: 74, column: 9,
  });
  check('B2 无pageUrl', r.line === 74 && r.corrected === false, `method=${r.method}, warning=${r.warning}`);
}
// B3. 磁盘文件不存在 → 原值 + 「无法读取」警告
{
  const r = await correctInjectedLocation({
    pageUrl: 'http://localhost:7999', absolutePath: ex('zero-vite-single/src/NoSuchFile.tsx'),
    workspaceRoot: ex('zero-vite-single'), line: 10, column: 3,
  });
  check('B3 文件不存在', r.line === 10 && r.warning === '无法读取磁盘文件校验行号', `warning=${r.warning}`);
}
// B4. 服务在跑但上报行不存在（找不到 __source 字面量）→ 不猜，原值 + 警告
{
  const r = await correctInjectedLocation({
    pageUrl: 'http://localhost:7300', absolutePath: taskPage,
    workspaceRoot: ex('zero-vite-single'), line: 9999, column: 1,
  });
  check('B4 上报行不存在', r.line === 9999 && r.corrected === false && !!r.warning, `warning=${r.warning}`);
}

console.log(`\n${pass}/${total} PASS`);
process.exit(pass === total ? 0 : 1);