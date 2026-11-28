# 方案 D：零侵入注入式定位（业务代码 0 改动）

> 状态：**已实现**（见 §9 实施记录）。适配器层与服务端单元验证通过；
> Chrome 端到端（用户真实浏览器点选→开编辑器）待用户通知后验收。
> 改动范围：仅插件项目（扩展 + MCP 服务端 + 协议 + 适配器包）；业务代码零改动。
> 与方案 A 关系：共存。已安装适配器的页面优先精确模式，未安装的走注入式兜底。

## 1. 目标与术语

- **业务代码**：被测应用（含 playground / qiankun 示例），不含任何插件项目相关代码。
- **插件项目**：Chrome 扩展 + MCP 服务 + 协议 + 适配器包。
- 目标：业务代码里不存在以下任何一样：
  1. `installPeekReactAdapter` 的 import 与调用；
  2. vite 配置里的 `peekReactLocator()` 与 `__PEEK_APP_ROOT__` 注入；
  3. package.json 里的 `@peek/dev-adapter-react` 依赖；
  4. 任何为插件加的声明、守卫、配置。
- 定位能力全部由插件项目承担。旧安装式适配器保留为可选精确模式，业务代码默认不引用。

## 2. 可行性依据（三个技术事实）

1. **fiber 长在 DOM 节点上**：`__reactFiber$xxx` 键与 `_debugSource` 是 React 开发版自己挂的，
   任何主世界脚本可读，不需要业务项目配合。
2. **`__source` 是主流开发管线默认产物**：Vite plugin-react / CRA / Next 的 dev 构建自带
   jsx-source 转换。现有 vite 插件的作用是「校准行号」，不是「制造源码信息」。
3. **注入无加载时序约束**：适配器读活 DOM，选取/反查时再注入即可，不必抢在 React 加载前。

注入通道：MV3 `chrome.scripting.executeScript({ world: 'MAIN' })`。
扩展已有 scripting 权限与 <all_urls> host 权限；扩展注入不受页面 CSP 限制。

## 3. 架构设计

### 3.1 注入式适配器（扩展侧）

- 适配器核心（fiber 读取、resolveElement / resolveSource）复用现有实现，
  打包为扩展产物 `locator-main.js`。
- background 在选取/反查时按需注入主世界；与内容脚本沿用现有 postMessage 契约。
- 注入式适配器跑在真实 window，qiankun 沙箱 Proxy、安装标志冲突、多适配器注册表问题整体消失。
- 与已安装适配器共存：检测到页面已有安装式适配器应答时，注入式让位（精确模式优先）。

### 3.2 归属与项目根（服务端）

- appId / rootDir 不再由业务声明：`_debugSource.fileName` 是磁盘绝对路径，
  服务端与已注册工作区做**最长前缀匹配**得出归属。
- 自动发现：从 fileName 向上找最近的 package.json（或 .git）推断项目根，
  工作区注册变为一次性确认或全自动（带警告可纠正）。
- 微前端：主/子应用文件路径天然分属不同根，归属纯按路径判定，无需各应用安装。

### 3.3 行号兜底（服务端，关键风险点）

没有前置插件校准，中间转换（如 esbuild 剥多行类型）可能造成行号漂移。分层兜底：

1. **磁盘校验**：打开前读文件，检查目标行内容是否匹配预期标签/组件名。
2. **邻域搜索**：不匹配时在 ±N 行窗口内找匹配 snippet，命中则校正并带警告。
3. **sourcemap 校正**：拉 dev server 的转换产物与 sourcemap，把记录行映射回原始行。
4. **如实降级**：校正不了就带「行号可能漂移」警告返回，不猜测。

> 兜底做多重，取决于漂移实验数据（见 §5）。

## 4. 改动清单（全部在插件项目）

| 位置 | 改动 |
|------|------|
| `packages/extension` | 打包 locator-main.js；background 按需 MAIN 世界注入；共存让位逻辑 |
| `packages/mcp-server` | fileName→工作区最长前缀匹配；项目根自动发现；行号校验/校正 |
| `packages/protocol` | filePath 绝对/相对与归属字段的兼容处理 |
| `packages/dev-adapter-react` | 核心逻辑抽为可复用模块（安装式与注入式共用），安装式保留不删 |
| 业务代码 | **无**。测试工程现有接入代码在 D 验证通过后剥除，作为验收项 |

## 5. 前置关口：行号漂移实验

- 在测试工程（业务代码侧的示例，非真实业务项目）去掉 `peekReactLocator()` 裸跑，
  实测 `_debugSource` 行号相对磁盘文件的漂移量与普遍性。
- 数据决定 §3.3 兜底复杂度；若某管线裸跑精度不可接受，摆数据由用户决策，
  不悄悄往业务代码塞回侵入。

## 6. 验收口径

1. 测试工程剥除全部插件接入代码后，单应用定位仍可用且行号准确（或带如实警告）。
2. qiankun 主/子应用元素分别归属正确项目，编辑器打开正确文件。
3. 业务代码 grep 不到任何 `@peek` / `installPeekReactAdapter` / `peekReactLocator` / `__PEEK_APP_ROOT__`。
4. 已安装适配器的页面仍优先走精确模式，行为不回归。
5. 子应用卸载 / 非 React 节点 / 生产构建 → 如实 UNRESOLVED。

## 7. 约束与风险（如实）

- 仍只支持 React 18 开发构建（React 19 移除 `_debugSource`；生产构建无源码信息），与现状一致。
- 行号精度是最大不确定性，以实验数据为准。
- 工作区映射仍需存在，但从「业务代码写死」变为「服务端注册/自动发现」，不碰业务项目。
- 注入式与安装式共存的优先级与去重需明确，避免双应答。

## 8. 实施顺序建议

1. 跑漂移实验，出数据。
2. 抽共用核心 + 扩展注入 + 服务端归属/行号兜底。
3. 测试工程剥接入，按 §6 验收。
4. 与方案 A 共存联调（精确模式优先）。

## 9. 实施记录（本轮落地）

### 9.1 代码结构

- `@peek/dev-adapter-react` 重构：核心逻辑抽到 `core.ts`（注册表/分发器/fiber 解析），
  `index.ts`（安装式薄壳，API 不变）与新增 `inject.ts`（注入式入口）共用；
  注册表条目带 `injected` 标志，分发器在存在安装式条目时整体过滤注入式（让位）；
  注入式 probe 带 `mode: 'injected'` 与 `absolutePaths: true`，appId 为协议常量 `__injected__`。
  包 exports 增加 `./inject`，ADAPTER_VERSION 升 0.3.0。
- 扩展：新增 `locator-main.ts` 入口（esbuild 打包为 `dist/locator-main.js`，自包含 IIFE）；
  content 首探无应答（ADAPTER_NOT_FOUND）时向 background 发 `ensure-locator`，
  background 用 `chrome.scripting.executeScript({ world: 'MAIN', files: ['dist/locator-main.js'] })`
  注入当前 frame 后重试（首探 800ms → 注入 → 2000ms 重试）。注入幂等。
- 服务端：`resolveWorkspacePath` 增加绝对路径分支——node_modules 拒绝、最长前缀匹配已登记 workspace、
  未命中时沿目录向上找 package.json 自动发现项目根并登记进 config（带可纠正警告）；
  新增 `lineguard.ts` 行号兜底校正，`source_locate` / `source_open_editor` 对注入式结果接入，
  返回 `appId` 归属与 `lineCorrection` 信息。

### 9.2 行号漂移实测（全新零 peek 工程 examples/zero-*，grep 零 @peek）

| 工程 | 管线 | 漂移形态 | 校正结果 |
| --- | --- | --- | --- |
| zero-vite-single (7300) | Vite + plugin-react 裸跑 | 统一 +19（react-refresh 前导码），列号微调 | 4 组基准全对 |
| zero-webpack-single (7310) | ts-loader(transpileOnly) → babel-loader，tsconfig 无 sourceMap | 不均匀 -32~-42（tsc 剥多行类型压行） | 4 组基准全对 |
| zero-qk-main/sub-a/sub-b (7320-7322) | qiankun 基座 + 双 webpack 子应用，纯 babel JSX | 零漂移；单注入适配器覆盖基座+双子应用，三项目绝对路径各自正确 | 4 组基准全对 |

合计 12 组「上报行号→磁盘基准」校正用例全部命中（含多行类型、泛型、压行、多子节点元素等漂移敏感样本）。

### 9.3 校正机制（lineguard）

1. 取页面 bundle（Vite 逐模块 / webpack eval 模块），解出内联 sourcemap；
2. 定位上报行对应的 `__source` 字面量，用括号配平找**包含它的最内层 jsxDEV 调用起点**
   （兼容 `jsxDEV(` 与 webpack `(0, module.jsxDEV)(` 两种形态），映回元素开标签而非最后一个子节点；
3. map 映回位置与磁盘原文做**内容锚定**：逐字相等 / 后缀包含（压行）双向匹配，
   多候选用上下文行打分消歧；列号按「行首即开标签→磁盘缩进+1，否则沿用上报列」换算；
4. 任何一步失败都回退上报值并标注，不阻断定位。

关键坑（已验证的死路）：ts-loader 无 `sourceMap:true` 时 map 不链回磁盘原文，
babel 把剥类型后的代码当「源码」（sources 标 .tsx 但 sourcesContent 是中间产物）——
所以必须内容锚定磁盘，不能只信 map。

### 9.4 共存回归（7220 干净 trio，qc-ours 安装式）

向已安装页面注入 bundle 后 probe 仅返回 qc-ours（mode installed）：
基座/外来子应用仍 OWNERSHIP_UNMATCHED，我方仍 EXACT 相对路径，方案 A 语义零回归。

### 9.5 已知限制与后续

- **反向查询**：`source_find_elements`（源码→页面）在注入式漂移管线下会因行号不一致失配，
  本轮未实现反向校正；注入式页面建议以「页面→源码」方向为主。
- **端到端验收**：自动化浏览器与用户装扩展的 Chrome 是不同实例，本轮只验到适配器层；
  用户 Chrome 的点选→开编辑器全链路等用户通知后实测。
- 生产构建（无 `__source`）注入式天然无效，与方案 A 一致，属预期。
- 旧 webpack trio（7210/7211/7212）去留待用户确认。