# Peek Web（PageBridge）

Chrome MV3 扩展 + 本地 MCP 服务：让任意兼容 MCP 的 AI 客户端读取网页、操作 DOM、抓取网络请求、导出图片。产品需求见 [docs/PRD.md](docs/PRD.md)。

## 架构

```
AI 客户端 ──stdio(MCP)──> peek-mcp 服务 ──ws://127.0.0.1:9427──> Chrome 扩展
                              │                                    ├─ Content Script：DOM 读取/操作、图片枚举
                              │                                    └─ chrome.debugger(CDP)：网络抓包
                              └─ 抓包摘要缓存 / 大结果落盘 / 图片导出 / 敏感头脱敏
```

- `packages/protocol`：桥接协议与共享类型
- `packages/mcp-server`：MCP stdio 服务 + 本机 WebSocket 桥（15 个 P0 工具）
- `packages/extension`：MV3 扩展（background / content / popup）

## 快速开始

```bash
pnpm install
pnpm build
```

### 1. 加载扩展（需要你手动操作）

1. Chrome 打开 `chrome://extensions`，开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选择 `packages/extension/dist` 目录
3. 扩展会自动直连 `ws://127.0.0.1:9427`，**免配对、无身份校验**（服务仅监听本机回环地址）。点工具栏 Peek Web 图标可看连接状态、改端口或手动断开。

### 2. 配置 AI 客户端（MCP）

**方式 A：HTTP（豆包等只支持填 URL 的客户端）**

先常驻启动 HTTP 模式服务（同一进程内同时承载扩展 WS 桥）：

```bash
pnpm --filter @peek/mcp-server start:http
# 端点：http://127.0.0.1:9428/mcp（Streamable HTTP）
```

客户端里填：

```json
{
  "mcpServers": {
    "peek-web": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:9428/mcp"
    }
  }
}
```

**方式 B：stdio（Claude Desktop / Cursor 等支持命令的客户端）**

```json
{
  "mcpServers": {
    "peek-web": {
      "command": "node",
      "args": ["/Volumes/990EVO/WebstormProjects/peek-web/packages/mcp-server/dist/index.js"]
    }
  }
}
```

注意：一个服务实例只对应一组端口（WS 9427 + HTTP 9428）。HTTP 模式下服务需常驻，客户端不会替你拉起；stdio 模式由客户端自动拉起，两种方式不要同时跑。`~/.peek-web/config.json` 只存端口与产物目录。

### 3. 授权与使用

- 读取类（HTML、DOM 查询/读取、图片枚举）无需授权
- 修改类（`dom_action`、`page_reload`、`network_start`）需先在扩展弹窗中打开目标标签页并点「授权当前标签页」
- 抓包会显示 Chrome 调试提示条，属预期行为；`network_stop` 或点提示条「取消」即断开

## 用户 → AI 反向对话（元素对话）

MCP 工具调用是 AI → 应用单向的；本能力补上人 → AI 的反向通道，链路：

```
用户点选页面元素 + 输入问题 ──扩展面板──ws event──> 服务端消息队列 ──wait_for_user_message（长轮询）──> AI
AI ──reply_to_user──> 页面对话面板展示回复（面板关闭则回落到 AI 客户端会话）
```

使用方式：

1. AI 侧：调用 `wait_for_user_message`（默认等 60s，超时返回 `timedOut=true`，继续调用即可持续等待）
2. 用户侧：扩展弹窗点「元素对话」→ 在页面上点击目标元素 → 右下角浮动面板输入问题并发送（Enter 发送，可「重选元素」换目标，无需标签页授权）
3. AI 收到消息（含页面 URL/标题、元素 selector / outerHTML 截断 / 位置），可用现有工具进一步读取或操作页面，并用 `reply_to_user` 把回复推回面板

说明：消息队列上限 200 条（超限淘汰最旧）；有 AI 正在等待时消息即刻交付，无人等待时缓冲至下次 wait 一次取走。

### 在线状态心跳

服务端每 5s 向扩展推送 `presence` 快照，面板标题栏徽章三态：绿「AI 等待中」（有在途 wait 请求）、灰「AI 空闲」（无在途请求）、红「AI 已结束」（请求被中止或桥接断开）。请求被中止/断开时面板追加系统气泡；12s 心跳未更新自动降级离线。

边界：HTTP 无状态模式下，「空闲」只表示当前没有在途等待请求，不等同于已确认 AI 会话在线。`wait_for_user_message` 返回附带 `reason`（`delivered` / `timeout` / `aborted` / `disconnected`）。

## 1 对 1 测试清单（建议顺序）

1. `browser_status` → 扩展已连接
2. `browser_list_tabs` → `browser_select_tab` 选一个普通网页
3. `page_get_info` / `page_get_html`（试 offset 续读与 saveToFile）
4. `dom_query`（如 `h1`、`a`，all=true）→ `dom_read`（textContent / attributes / outerHTML）
5. 弹窗授权该标签页 → `dom_action` 在搜索框 input + click
6. `network_start`（reload=true）→ 页面操作 → `network_list`（urlContains 过滤）→ `network_get` 看出入参（敏感头应为 `***`）→ `network_stop`
7. `image_list` → `image_export` 到指定目录，核对 manifest.json
8. 异常路径：未授权操作、未连接调用、导航后旧 elementId、抓包前已发生的请求

### 新增命令（截图 / 快照 / 导航 / 等待 / 控制台）

9. `page_screenshot`（视口）→ 内联图片；`fullPage=true` 整页（DPR1）；`elementId`/`selector` 元素截图；超 1MB 应报错指引 export
10. `page_screenshot_export` → 产物目录落盘，核对 artifacts 路径与尺寸；`directory` 自定义目录
11. `page_snapshot` → a11y 树 + ref；节点 elementId 可直接 `dom_read`/`dom_action`；确认页面残留 `data-peek-snap` 已清理
12. 授权后 `page_navigate`（http(s)）→ 等待加载完成；`page_wait_for`（selector/text）→ 命中与超时两条路径
13. `console_start` → 页面制造 console/异常 → `console_read`（level 过滤、cursor 续读）→ `console_stop`
14. 共存与回收：抓包中截图/快照不中断抓包；console 与 network 同开同关，调试提示条随最后一个会话释放消失；DevTools 占用 → DEBUGGER_CONFLICT

### 新增命令（交互：悬停 / 选择 / 勾选 / 按键 / 拖拽 / 鼠标 / 标签 / 对话框 / 上传）

> 测试台：`examples/interaction-lab`（端口 5180，纯业务页面，无 peek 适配器，验证业务零侵入）。

15. `dom_action` 扩展动作：`hover` 派发 pointer/mouse 悬停事件；`select` 按 option value/text/label 或 index 命中并派发 input/change；`focus`；`check` 修正 checkbox/radio 状态
16. `page_press_key`：先聚焦元素再走 CDP `Input.dispatchKeyEvent`（trusted）；单键 `key` 或序列 `keys`（Enter/Tab/方向键/单字符）；回显 keydown 的 key/code
17. `dom_drag`：构造 `DataTransfer`，源 dragstart → 目标 dragenter/dragover/drop → 源 dragend；核对待办/完成两列与文本回传
18. `page_mouse`：元素中心或纯视口坐标（CSS 像素）；`click/dblclick/move/hover/down/up`，button left/right/middle；离屏元素先滚动到视口中央再取坐标
19. `browser_open_tab`（url/active/timeoutMs）→ `browser_list_tabs` → `browser_activate_tab` → 读取新页 → `browser_close_tab`（单 tabId 或 tabIds[]），确认无残留标签
20. `page_handle_dialog`：alert/confirm/prompt 三类；`accept` 与 `promptText` 透传；等待 `Page.javascriptDialogOpening`，超时返回 timeout；触发与处理需在调试会话挂上后进行
21. `page_upload_file`：selector/elementId 定位 `<input type=file>`，CDP `DOM.setFileInputFiles`；核对文件名与大小回显，标记位用完即清
22. 隔阂核对：既有 `react-playground/src` 与适配器源码未改；interaction-lab 为纯新增，不导入任何 `@peek` 包；交互命令不读取业务侧定位钩子

### 新增命令（元素数据血缘）

23. `element_lineage`（读取类免授权）：测试台 `examples/lineage-lab`（端口 5190，纯业务零 peek，页面从 `/api/report` 取数渲染）。先 `network_start`（reload=true），再对成交金额节点（`.amount`）调用 → 核对三段证据链：candidates 含货币/千分位还原数值 8240；network.matches 给出 url + JSONPath（`$.data.totalAmount`）+ matchType（EXACT_STRING / FORMATTED_NUMBER / PLAIN_NUMBER）按 score 降序；source 段与 `source_locate` 一致（含 lineCorrection）。转化率 `.rate`（12.5%）、状态 `.status`（已完成→字符串叶子）、订单数 `.count`（3→小整数降权）各验一遍
24. 异常路径：未开抓包 → network 段为空并警告指引 network_start；显式传不存在的 captureId → CAPTURE_NOT_FOUND；正文不可得请求逐项进 network.skipped；非 React/生产页 → source 段 UNRESOLVED 但接口段照常；小整数（如 "3"）命中带低区分度警告；`value` 参数可手动指定匹配文本；`openEditor=true` 打开源码行
25. 单元验证：`node packages/mcp-server/scripts/lineage-test.mjs`（16 组：候选提取/格式化数字/JSONPath/打分/去重/请求过滤）

## 双向源码定位（开发态）

页面 ⇄ 源码的双向定位，依赖页面接入开发态适配器（当前支持 **React 18 + 开发构建**；React 19 移除了 `fiber._debugSource`，暂不支持）。

### 1. 被测项目接入适配器

**Vite 项目**需同时挂前置插件 `peekReactLocator()`（修正 react-refresh 前导码导致的 `__source` 行号偏移）：

```ts
// vite.config.ts
import react from '@vitejs/plugin-react';
import { peekReactLocator } from '@peek/dev-adapter-react/vite';
export default defineConfig({
  plugins: [peekReactLocator(), react()],   // 顺序：locator 在 react 之前（enforce:'pre'）
  define: { __PEEK_APP_ROOT__: JSON.stringify(__dirname) },
});
```

```ts
// 入口文件，仅开发态（生产构建 tree-shaken）
import { installPeekReactAdapter } from '@peek/dev-adapter-react';
if (import.meta.env.DEV) {
  installPeekReactAdapter({ appId: 'my-app', rootDir: __PEEK_APP_ROOT__ });
}
```

`rootDir` 为项目根目录绝对路径，建议构建时注入（Vite `define`），用于把源码位置归一为项目相对路径。CRA / Next 等纯 babel 流水线无需前置插件（其 jsx-source 行号本就正确）。参考 `examples/react-playground`。

### 2. 注册工作区与使用

```
workspace_register { appId: "my-app", rootDir: "/path/to/project" }   # 持久化到 ~/.peek-web/config.json
source_locate { selector: ".amount", openEditor: true }               # 页面 -> 源码（EXACT/COMPONENT/UNRESOLVED + 父组件链）
source_find_elements { filePath: "src/components/StatusTag.tsx", line: 5 }  # 源码 -> 页面，命中节点全部高亮
source_pick_start / source_get_pick                                   # 用户页面点选 -> 读取定位结果（也可在扩展弹窗点「选取元素」）
```

- 编辑器打开命令模板存于 config `editorCommand`，默认 `code -g "{file}:{line}:{column}"`；WebStorm 可改为 `webstorm --line {line} --column {column} "{file}"`
- 定位读操作无需标签页授权；证据不足时如实返回 UNRESOLVED / POSITION_NOT_RENDERED / FILE_NOT_IN_MAPPING，不高亮无关元素、不猜测文件
- 定位适配器只读 fiber 调试信息，不开放任意 JS 执行

### 3. 测试项目

```bash
pnpm --filter playground dev   # http://localhost:5173
```

覆盖场景：循环多实例（StatusTag×3）、通用组件父链（Amount ← OrderPage）、条件渲染（汇总默认隐藏）、纯逻辑模块（utils/format.ts 无映射）。

## 已知边界（与 PRD 一致）

- `page_get_html` 是动态 DOM 序列化，非服务器原始源码
- 抓包必须提前开启；已失效/被淘汰的正文返回明确错误码，不假装成功
- 图片覆盖 DOM img/srcset/source + 抓包网络图片；跨域 iframe、Canvas 绘制内容、CSS 背景图暂不覆盖（P1）
- 服务端直连下载图片不带浏览器登录态，需要鉴权的图片会失败并逐项标注；blob:/data: 走浏览器内读取（≤15MB）
- `host_permissions` 当前为 `<all_urls>`（MVP 便于测试），后续按站点收敛
- 任意 JS 执行未开放（P1 再评审）
- 源码定位仅覆盖接入适配器的开发态页面；qiankun 多工作区与 IDE 光标联动为后续阶段（见 docs/peek-web-双向源码定位.html）

## 开发

```bash
pnpm dev:ext      # 扩展 watch 构建（改完需在 chrome://extensions 点刷新）
pnpm dev:server   # 服务 tsc watch（重启 MCP 客户端生效）
pnpm typecheck
```