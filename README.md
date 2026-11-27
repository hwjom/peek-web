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

### 1. 启动 MCP 服务并获取配对令牌

服务通常由 AI 客户端按下方配置自动拉起；首次可手动跑一次生成令牌：

```bash
node packages/mcp-server/dist/index.js
# 首次运行会生成 ~/.peek-web/config.json（含 token、port、artifactsDir）
cat ~/.peek-web/config.json
```

### 2. 加载扩展（需要你手动操作）

1. Chrome 打开 `chrome://extensions`，开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选择 `packages/extension/dist` 目录
3. 点击工具栏 Peek Web 图标，粘贴 token → 「保存并连接」，状态变绿即接通

### 3. 配置 AI 客户端（MCP）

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

注意：一个服务实例只对应一个端口。若客户端拉起了服务，就不要再手动跑第二个实例（端口冲突）。

### 4. 授权与使用

- 读取类（HTML、DOM 查询/读取、图片枚举）无需授权
- 修改类（`dom_action`、`page_reload`、`network_start`）需先在扩展弹窗中打开目标标签页并点「授权当前标签页」
- 抓包会显示 Chrome 调试提示条，属预期行为；`network_stop` 或点提示条「取消」即断开

## 1 对 1 测试清单（建议顺序）

1. `browser_status` → 扩展已连接
2. `browser_list_tabs` → `browser_select_tab` 选一个普通网页
3. `page_get_info` / `page_get_html`（试 offset 续读与 saveToFile）
4. `dom_query`（如 `h1`、`a`，all=true）→ `dom_read`（textContent / attributes / outerHTML）
5. 弹窗授权该标签页 → `dom_action` 在搜索框 input + click
6. `network_start`（reload=true）→ 页面操作 → `network_list`（urlContains 过滤）→ `network_get` 看出入参（敏感头应为 `***`）→ `network_stop`
7. `image_list` → `image_export` 到指定目录，核对 manifest.json
8. 异常路径：未授权操作、未连接调用、导航后旧 elementId、抓包前已发生的请求

## 已知边界（与 PRD 一致）

- `page_get_html` 是动态 DOM 序列化，非服务器原始源码
- 抓包必须提前开启；已失效/被淘汰的正文返回明确错误码，不假装成功
- 图片覆盖 DOM img/srcset/source + 抓包网络图片；跨域 iframe、Canvas 绘制内容、CSS 背景图暂不覆盖（P1）
- 服务端直连下载图片不带浏览器登录态，需要鉴权的图片会失败并逐项标注；blob:/data: 走浏览器内读取（≤15MB）
- `host_permissions` 当前为 `<all_urls>`（MVP 便于测试），后续按站点收敛
- 任意 JS 执行未开放（P1 再评审）

## 开发

```bash
pnpm dev:ext      # 扩展 watch 构建（改完需在 chrome://extensions 点刷新）
pnpm dev:server   # 服务 tsc watch（重启 MCP 客户端生效）
pnpm typecheck
```