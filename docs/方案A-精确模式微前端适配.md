# 方案 A：精确模式接入微前端（多适配器注册表 + 归属路由）

> 状态：已实施并验收（测试工程实测，见 §5）。
> 改动范围：仅插件项目 `packages/dev-adapter-react`；业务代码接入契约不变。
> 关联调研：`docs/qiankun-定位方案.md`（含实测复现证据）。

## 1. 背景与问题

qiankun 把主/子应用挂在同一个 document。业务代码在子应用项目，页面跑在主应用窗口。
点击子应用渲染的元素，应打开子应用项目的源码，而不是主应用。

定位原料天然跨应用精确：子应用 React 副本渲染的 DOM 节点带子应用副本的 fiber，
开发态 `_debugSource.fileName` 是子应用项目的磁盘绝对路径。
错的是现有适配器的三个「单应用假设」（均已实测复现）：

| # | 问题 | 机制 | 后果 |
|---|------|------|------|
| 1 | window 级安装标志 | `window.__peekReactAdapterInstalled` 先到先得 | 主应用先装，子应用 install 空操作，全页面只有一个适配器 |
| 2 | 应答不做归属路由 | 主应用适配器 `findRoots` 扫全 document，代答子应用元素 | appId 报成主应用，服务端拿主应用工作区拼子应用文件路径 → 开错项目/文件不存在 |
| 3 | 沙箱消息校验 | qiankun ProxySandbox 下子应用 `window` 是 Proxy，`ev.source !== window` 恒成立 | 子应用适配器丢弃所有请求（webpack 子应用必踩；vite useDevMode 跑真实 window 会掩盖） |

复现证据（子应用订单行，唯一应答）：

```json
{ "appId": "qk-main", "evidence": "EXACT",
  "primary": { "filePath": "src/OrderPage.tsx", "line": 59 } }
```

文件是子应用的，appId 是主应用的。

## 2. 目标

- 主/子应用各自安装适配器（现有契约：入口一行 install + vite 插件），互不冲突。
- 元素定位按源码路径归属路由到正确应用，appId 正确，编辑器打开正确项目。
- 兼容 qiankun ProxySandbox（webpack 子应用）与 vite useDevMode（真实 window）两种形态。
- 服务端、扩展、编辑器链路零改动（appId → 工作区注册机制已支持多应用）。

## 3. 设计

### 3.1 多适配器注册表

- 安装标志改为真实 window 上的注册表：`Map<appId, adapter>`。
  锚点用 `document.defaultView`（沙箱内 document 未被替换 defaultView，内外都指向真实 window），
  避免注册表被写进子应用沙箱的私有状态池。
- 消息监听器全局只装一次（同样锚定真实 window），收到请求分发给所有已注册适配器。
- 同一 appId 重复 install 视为幂等（HMR 场景更新条目而非叠加）。

### 3.2 归属路由（页面 → 源码）

- 归属判定：`_debugSource.fileName` 前缀落在哪个适配器的 rootDir 内，元素就归谁。
- `resolveElement`：各适配器尝试解析，分发器收集结果，取「有归属」的应答返回（带正确 appId）。
  - 多个适配器都有归属（理论上不该发生，rootDir 嵌套时可能）：取最长前缀。
  - 无归属：如实返回 UNRESOLVED + 原因，不猜测。
- 无 rootDir 的适配器（旧接入允许省略）：降级为兜底应答，优先级最低，带警告。

### 3.3 反查路由（源码 → 页面）

- `resolveSource` 按 filePath 与各适配器 rootDir/索引归属匹配，只有归属适配器建索引并应答。
- 各适配器 `findRoots`/`buildIndex` 只收录归属自己应用的 fiber（按 fileName 前缀过滤），
  不再把别家应用的节点算进自己的诊断与命中。

### 3.4 沙箱兼容

- 消息来源校验从 `ev.source !== window` 改为 `ev.source === document.defaultView`。
- 应答 postMessage 同样经 `document.defaultView` 发出，保证回到真实 window 事件循环。

### 3.5 probe 多应用

- probe 应答扩展为应用列表：`{ apps: [{ appId, framework, diagnostics }...] }`。
- 协议加可选字段，旧字段保留兼容；内容脚本/服务端按存在性读取。

## 4. 改动清单（全部在插件项目）

| 位置 | 改动 |
|------|------|
| `packages/dev-adapter-react/src/index.ts` | 注册表、单监听器分发、归属路由、索引过滤、沙箱校验；单应用+rootDir 归属门槛（§8） |
| `packages/dev-adapter-react/src/vite.ts` | Vite pre 插件：原始行列 jsx-source + JSX→jsxDEV 固化 |
| `packages/dev-adapter-react/src/webpack.ts` / `webpack-loader.ts` | Webpack 插件 + pre-loader：同固化机制 + 注入 `__PEEK_APP_ROOT__`（§8） |
| `packages/protocol/src/index.ts` | probe 多应用可选字段（向后兼容） |
| `packages/mcp-server/src/editor.ts` | WebStorm 两步启动：先开项目根再定位文件（§5.2） |
| 扩展 / MCP 服务端 | 定位归属链路无改动；编辑器启动参数随 editor.ts 调整 |
| 业务代码 | 无新增契约；主/子应用各保留现有 install 一行 + vite 插件 |

## 5. 验收口径

1. 点子应用订单行 → appId=qk-sub，打开 qiankun-sub/src/OrderPage.tsx 对应行。
2. 点主应用导航按钮 → appId=qk-main，打开 qiankun-main/src/Shell.tsx。
3. 子应用卸载后原业务区无节点 → 如实 UNRESOLVED，不误报主应用。
4. 源码→页面反查：子应用文件只命中子应用渲染的节点。
5. 单应用 playground 回归：行为与现状一致。
6. webpack 子应用完整 ProxySandbox 环境验证消息校验修复（已通过，见 §5.1）。

实测结果（vite useDevMode 形态）：1–5 全部通过。
probe 返回双应用各自诊断（qk-main 17 条 / qk-sub 45 条）；子应用订单行 → qk-sub EXACT
OrderPage.tsx:59；主应用按钮 → qk-main EXACT Shell.tsx:30；卸载后 OrderPage 反查
NONE/FILE_NOT_IN_MAPPING、占位元素归 qk-main；单应用 playground 行为不变。

### 5.1 Webpack 完整 ProxySandbox 形态（第 6 项，已补测通过）

测试工程：`examples/webpack-single`（7200）、`examples/qiankun-webpack-main`（7210）、
`examples/qiankun-webpack-sub1`（7211，订单）、`examples/qiankun-webpack-sub2`（7212，库存）。
子应用走 qiankun 默认 ProxySandbox（非 useDevMode），umd 输出；源码信息由
`@babel/preset-react` 开发态 jsx-source 原生注入，`__PEEK_APP_ROOT__` 经 DefinePlugin 注入。

实测结果：

| 点击位置 | 归属 appId | 命中源码 | 级别 |
|---|---|---|---|
| 单应用任务行（7200） | wp-single | src/CounterPage.jsx:39:15 | EXACT |
| 基座页头标题（7210） | qkw-main | src/Shell.jsx:37:9 | EXACT |
| 订单表行（7211） | qkw-sub1 | src/OrderPage.jsx:52:15 | EXACT |
| 库存表行（7212） | qkw-sub2 | src/InventoryPage.jsx:42:15 | EXACT |

三应用同时注册：qkw-main 19 条 / qkw-sub1 45 条 / qkw-sub2 43 条；行号逐行与源码核对一致。
完整 ProxySandbox 下注册表锚定真实 window、消息来源校验修复均生效。

### 5.2 WebStorm 项目窗口打开修复

现象：只传文件路径时，文件不属于任何已打开项目会落进 LightEdit；
「项目根 + 文件」一次传入时，WebStorm 会把文件所在 src 目录误建为项目（出现 src/.idea）。

修复（`packages/mcp-server/src/editor.ts`）：WebStorm 改为两步启动——
先单独 `webstorm <项目根>` 打开/聚焦项目，再发 `webstorm --line N --column C <文件>`。
实测点击 sub1 元素，WebStorm 打开的是 qiankun-webpack-sub1 项目窗口（非 src 裸目录）。
冷启动（IDE 完全未运行）项目加载有 8 秒等待，竞态留待真机复验。

## 6. 风险与边界

- rootDir 未配或配错：归属判定失效，降级兜底 + 警告；文档强调微前端下 rootDir 必填。
- React 18 开发构建限定不变（React 19 移除 `_debugSource`）。
- 本方案不解决「业务代码零侵入」诉求；零侵入见方案 D。两者共存：
  已安装适配器的页面优先走精确模式，未安装的走注入式兜底。

## 7. 测试工程

- `examples/qiankun-main`（7100，基座）/ `examples/qiankun-sub`（7101，订单业务）：vite useDevMode 形态。
- `examples/webpack-single`（7200）：Webpack 单应用。
- `examples/qiankun-webpack-main`（7210）/ `qiankun-webpack-sub1`（7211，订单）/ `qiankun-webpack-sub2`（7212，库存）：Webpack 完整 ProxySandbox 形态（对称多应用；旧三方场景用 `?subonly=1` 开关模拟，基座/sub2 源码留有被跳过的接入行）。
- `examples/qiankun-clean-main`（7220，纯净基座）/ `qiankun-clean-sub-ours`（7221，appId `qc-ours`，唯一接入适配器）/ `qiankun-clean-sub-foreign`（7222，外来子应用）：**真实三方零侵入形态**——基座与外来子应用的源码、webpack 配置、依赖清单均无任何 peek 引用；仅我方子应用一行 install + 一行 webpack 插件。

分支 `feature_qiankun_locator`。启动：各目录 `pnpm dev`，基座页点「加载子应用」。
工作区注册：`workspace_register` 分别注册各 appId（或已写入本地 `~/.peek-web/config.json`）；零侵入形态只需注册 `qc-ours`，基座/外来子应用不注册。
三方零侵入复现：访问 `http://localhost:7220`（基座 7220 / 我方子应用 7221 / 外来子应用 7222）。旧 `7210/?subonly=1` 为开关模拟版，仅作对照。

## 8. 子应用-only 模式与 Webpack/Vite 双构建支持

诉求：基座由别的团队维护、不可改动；业务改动收敛到子应用一行 install + 子应用构建配置；
只定位子应用元素，且行号不被其它构建插件改坏；微前端与单应用都不能被破坏。

### 8.1 归属门槛（适配器，插件代码）

- 单适配器且声明 rootDir（子应用-only）：归属门槛开启。元素 `_debugSource.fileName`
  不在子应用 rootDir 内 → 如实 `UNRESOLVED / OWNERSHIP_UNMATCHED`，不代答基座元素。
- 单适配器省略 rootDir（旧接入）：无门槛兜底，保持旧行为。
- 多适配器：最长前缀归属路由（§3.2）。
- 子应用元素行号来自子应用自身 babel jsx-source，与基座完全解耦，EXACT 级。
- 基座将来若自行安装适配器，注册表自动升级多应用路由，子应用侧零改动。

### 8.2 行号固化（不被其它插件改坏）

不读 sourcemap；行号来自 JSX 转换写入的 `__source` 原始坐标。威胁只有「谁在何时写 __source」。

- Vite：`peekReactLocator()`（enforce:'pre'）同一趟完成 jsx-source + JSX→jsxDEV，
  下游 plugin-react 再处理时已无 JSX，无法覆写。
- Webpack：`peekReactLocatorWebpack()` 注入 enforce:'pre' loader，同机制抢在
  ts-loader / babel-loader 之前固化；并自动 DefinePlugin 注入 `__PEEK_APP_ROOT__=compiler.context`。
  业务 webpack 配置只需 `plugins:[peekReactLocatorWebpack()]`，无需手写宏或 loader。
- 防御分层：坐标前置固化；`__source` 缺失即诚实 UNRESOLVED（不猜行号）；
  可选服务端行内容校验（标签比对）探测漂移（待实施）。

### 8.3 回归矩阵（实测）

| 场景 | 入口 | 结果 |
|---|---|---|
| Webpack 单应用 | 7200 | wp-single EXACT CounterPage.jsx:39（门槛不破坏单应用） |
| 子应用-only（单挂本方子应用，开关模拟） | 7210?subonly=1 | 仅 qkw-sub1 注册；基座元素 OWNERSHIP_UNMATCHED；sub1 EXACT OrderPage.jsx:52 |
| 三方零侵入（干净三工程，权威复现） | 7220 | 仅 qc-ours 注册；基座页头、外来子应用标题与表行均 OWNERSHIP_UNMATCHED；我方标题 EXACT OursPage.jsx:23、表行 :42 |
| 三方（基座 + 外来子应用 + 本子应用，开关模拟） | 7210?subonly=1 | 基座不装、sub2 模拟外来未接入；仅 qkw-sub1 注册；基座与 sub2 元素均 OWNERSHIP_UNMATCHED；sub1 EXACT OrderPage.jsx |
| Webpack 多应用 | 7210 | qkw-main / qkw-sub1 / qkw-sub2 各自路由 |
| Vite 多应用 | 7100 | qk-main / qk-sub（OrderPage.tsx）各自路由 |
| Vite 单应用独立 | 7101 | qk-sub EXACT OrderPage.tsx:59 |
### 8.4 与方案 D（注入式）共存结论（实测）

方案 D 落地后，安装式精确模式语义零回归：

- 适配器注册表条目带 `injected` 标志，分发器在存在安装式条目时整体过滤注入式（安装式优先、注入让位）。
- 7220 干净 trio 回归：向已安装页面注入方案 D bundle 后，probe 仅返回 qc-ours（mode installed）；
  基座/外来子应用仍 OWNERSHIP_UNMATCHED，我方仍 EXACT 相对路径。
- 注入式 probe 带 `mode: 'injected'` / `absolutePaths: true`，服务端据此走绝对路径归属 + 行号校正分支，
  不触碰安装式的相对路径 EXACT 链路。详见 `方案D-零侵入注入式定位.md` §9。
