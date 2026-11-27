# qiankun 微前端下的源码定位：调研与方案

## 问题

页面跑在主应用（基座）窗口里，业务代码在子应用项目。点击子应用渲染的元素，
期望打开子应用项目的源码文件，而不是主应用。

## 核心结论

定位依据是 DOM 节点上的 React fiber + `_debugSource.fileName`，这两样**天然跨应用精确**：

- qiankun 把所有应用挂在同一个 document 里，子应用 React 副本渲染的节点带的是子应用副本的 fiber；
- 开发态 `_debugSource.fileName` 是构建时的磁盘绝对路径，子应用元素指向子应用项目目录。

错的不是定位，而是适配器的三个「单应用假设」（均已在测试工程实测复现）：

1. **window 级安装标志**：`window.__peekReactAdapterInstalled` 先到先得。主应用先装，
   子应用 install 直接 no-op，全页面只有主应用一个适配器应答。
2. **应答不做归属路由**：主应用适配器 `findRoots` 扫全 document，把子应用 fiber 也索引了；
   子应用元素由它代答，`appId` 报成 `qk-main`。`fileName` 前缀不匹配主应用 rootDir，
   走 `/src/` 兜底截断成 `src/OrderPage.tsx`，服务端拿主应用工作区拼路径 → 文件不存在/开错项目。
3. **沙箱消息校验**（webpack 子应用/完整沙箱场景）：qiankun ProxySandbox 把 `addEventListener`
   补丁到真实 window（消息能收到），但子应用代码里的 `window` 是 Proxy，
   `ev.source !== window` 恒成立 → 子应用适配器永远丢弃请求。
   vite-plugin-qiankun useDevMode 下子应用跑在真实 window，此问题被掩盖，webpack 子应用会踩中。

### 复现证据（测试工程实测）

对子应用订单行发 `resolveElement`，唯一应答：

```json
{ "appId": "qk-main", "evidence": "EXACT",
  "primary": { "filePath": "src/OrderPage.tsx", "line": 59 } }
```

文件是子应用的，appId 是主应用的 —— 归属错配。

## 方案（按收益排序）

### 方案 A：多适配器注册表 + 源码路径归属路由（推荐）

- 安装标志改为真实 window 上的注册表 `Map<appId, adapter>`；消息监听器只装一次，
  收到请求分发给所有已注册适配器。
- **归属判定**：`_debugSource.fileName` 前缀落在哪个适配器的 rootDir 内，元素就归谁。
  resolveElement 由各适配器尝试解析，分发器取「有归属」的结果（带正确 appId）返回；
  无归属时如实返回 UNRESOLVED。
- probe 返回应用列表；resolveSource 按 filePath 归属路由，各适配器只索引自己应用的 fiber。
- 沙箱校验改为 `ev.source === document.defaultView`（document 未被 Proxy 替换 defaultView，
  沙箱内外都等于真实 window）。
- 服务端/扩展/编辑器链路零改动：appId -> rootDir 的工作区注册机制已支持多应用。
- 成本：只改 dev-adapter-react 一个包；协议加可选的多应用 probe 字段。

### 方案 B：React DevTools 全局 hook 判定 renderer 归属

每个 React 副本向 `__REACT_DEVTOOLS_GLOBAL_HOOK__` 注册 rendererID，按 renderer 根集合
判定 fiber 归属，不依赖 rootDir。更精确（rootDir 配错也能路由），但需要在 React 加载前
注入 hook stub，对应用加载时序有侵入。作为 A 的增强备选。

### 方案 C：只在子应用装适配器（零改动过渡）

主应用不 install。能定位业务代码，但主应用自身 UI 无法定位，多子应用之间标志冲突依旧。
只适合单子应用的临时过渡，不是终态。

## 测试工程

- `examples/qiankun-main`（7100）：基座，React18 + Vite + qiankun loadMicroApp，
  导航/页头是主应用元素，appId `qk-main`。
- `examples/qiankun-sub`（7101）：订单业务，React18 + Vite + vite-plugin-qiankun(useDevMode)，
  appId `qk-sub`。useDevMode 与 react-refresh 冲突，子应用不启用 @vitejs/plugin-react，
  JSX 由 peekReactLocator（开发）/ esbuild automatic（构建）处理。
- 启动：两个目录各 `pnpm dev`；访问 http://localhost:7100/ 点「加载订单子应用」。
- 工作区注册：`workspace_register` 分别注册 qk-main / qk-sub 指向各自项目根目录。

## 验收口径（方案 A 实施后）

1. 点子应用订单行 → appId=qk-sub，打开 qiankun-sub/src/OrderPage.tsx 对应行。
2. 点主应用导航按钮 → appId=qk-main，打开 qiankun-main/src/Shell.tsx。
3. 子应用卸载后点原业务区（已无节点）→ 如实 UNRESOLVED，不误报主应用。
4. 源码→页面反查：子应用文件只命中子应用渲染的节点。