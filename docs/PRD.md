<title>PageBridge：AI 网页控制与数据采集 MCP 产品需求文档</title>

**文档版本：**v0.2　日期：2026-11-27　**状态：**方案评审稿　**产品名：**PageBridge（暂定）

**核心结论：**需求可行。建议采用“Chrome MV3 扩展 + 本地 TypeScript/Node.js MCP 服务”：AI 客户端通过 stdio 调用 MCP，服务通过仅监听本机的 WebSocket 与扩展通信；扩展用内容脚本读取和操作 DOM，用可选的 **chrome.debugger** 能力抓取请求与响应。MVP 优先打通页面读取、DOM 操作、XHR/fetch 抓包和图片导出，不做远程控制与请求篡改。

# 产品定位与范围

## 背景与目标

用户希望让任意兼容 MCP 的 AI 客户端直接理解并操作当前 Chrome 页面：既能读取动态 HTML、定位 DOM、获取文本，也能执行点击和输入；在调试与采集场景中，还能查看请求出入参并批量导出页面图片。

产品目标是把浏览器能力封装为一组稳定、可组合、结果可截断的 MCP 工具，让 AI 能用自然语言完成“选择标签页 → 观察页面 → 执行动作 → 检查网络 → 导出资源”的闭环。首版面向本机、单用户、开发与数据采集场景。

## 成功标准

- AI 无需理解扩展内部协议，只通过 MCP 工具即可完成完整网页任务。
- 页面读取、DOM 操作、抓包和图片导出均有明确的成功结果或失败原因，不静默遗漏。
- 默认仅本机访问、按标签页授权、敏感字段脱敏，不将网页数据上传第三方。
- 大 HTML、大响应体与批量图片不直接撑爆模型上下文，可分页读取并落盘。

## 版本边界

<table><colgroup><col/><col/></colgroup><thead><tr><th vertical-align="top"><b>范围</b></th><th vertical-align="top"><b>内容</b></th></tr></thead><tbody><tr><td vertical-align="top"><b>P0 / MVP</b></td><td vertical-align="top"><ul><li>本机直连（免配对）、连接状态、标签页列举与选择。</li><li>当前动态 HTML、页面信息、CSS 选择器查询、DOM 属性读取。</li><li>点击、输入、滚动；抓取 XHR/fetch 等网络请求及响应体。</li><li>DOM 图片与已捕获网络图片的枚举、去重、筛选和批量导出。</li></ul></td></tr><tr><td vertical-align="top"><b>P1</b></td><td vertical-align="top"><ul><li>WebSocket 帧、CSS 背景图、同源 iframe、部分 Shadow DOM 支持。</li><li>元素高亮、元素截图、页面截图、HAR 导出、网络重放。</li><li>受控的主世界 JavaScript 执行，默认关闭并单独授权。</li></ul></td></tr><tr><td vertical-align="top"><b>暂不做</b></td><td vertical-align="top"><ul><li>远程多人服务、云端中继、Firefox/Safari、多浏览器统一控制。</li><li>系统级代理、请求阻断/修改、验证码或反自动化机制绕过。</li><li>保证抓取画布像素、跨域 iframe 内部内容或所有过期响应体。</li></ul></td></tr></tbody></table>

# 用户与核心场景

**目标用户：**前端开发者、测试工程师、数据分析与内容采集人员，以及希望通过 AI 操作网页的高级个人用户。首版不假设用户熟悉 CDP，但要求其能安装扩展并配置 MCP 客户端。

| **场景** | **典型指令** | **预期产物** |
|-|-|-|
| 读取页面 | “获取当前页面 HTML，找出所有商品标题。” | 动态 DOM、匹配元素与文本，超长内容分页或落盘。 |
| 操作 DOM | “在搜索框输入关键词并点击搜索。” | 动作结果、页面状态变化；失败时返回元素不可见等原因。 |
| 调试请求 | “开始抓包，我刷新后找出登录接口的出入参。” | 请求列表、请求体、响应头与响应体，敏感字段默认脱敏。 |
| 导出图片 | “把这个页面的商品图全部下载到指定目录。” | 去重图片清单、本地文件、单项失败原因与汇总报告。 |

# 系统架构与关键决策

## 推荐架构

1. **AI 客户端 / MCP Host：**发起自然语言任务并调用工具，不直接访问浏览器。
2. **本地 MCP 服务：**提供 stdio MCP 接口；负责工具参数校验、会话与标签页路由、任务关联、数据分页、敏感信息处理、图片与大型结果落盘。
3. **本机 WebSocket 桥：**仅绑定 127.0.0.1；扩展主动连接并重连。相比把浏览器能力暴露为局域网服务，该方式部署简单且边界清晰。Native Messaging 可作为后续备选，不与 MVP 同时实现。
4. **Chrome MV3 扩展：**Service Worker 管理连接、授权与调试会话；Content Script 执行 DOM 查询和动作；Popup 展示连接、授权、抓包与错误状态。
5. **Chrome DevTools Protocol：**通过 chrome.debugger 按标签页启用 Network 等域，用于完整网络观测和必要的页面级能力。

## 关键链路

- **直连：**用户安装扩展后自动直连本机服务，免配对、无身份校验（v0.2 决策，仅限本机单用户场景）；断线自动重连，Popup 可手动断开。
- **DOM：**MCP 工具携带 tabId、selector 与操作参数；服务生成 commandId；扩展在指定页面执行并返回结构化结果；页面导航后旧元素引用失效。
- **抓包：**用户对目标标签页开启抓包 → 扩展附加 debugger → AI 触发刷新或用户继续操作 → 服务保存请求摘要 → AI 按需读取单个请求体。
- **图片：**先汇总 DOM 与网络来源，再按 URL/内容哈希去重；可读取的网络正文优先复用，其余通过已授权下载链路获取；导出后返回清单而非图片 Base64。

## 关键技术边界

- **HTML 口径：**page_get_html 返回执行时的动态 DOM 序列化结果，不等于服务器最初返回的源码。
- **textContent 口径：**它是 DOM 属性而非方法；MVP 以受控属性读取支持 textContent、innerText、value、attributes、outerHTML 等，避免为简单读取开放任意脚本。
- **网络口径：**chrome.webRequest 可用于观察生命周期与部分元数据，但完整响应体采用 CDP Network.getResponseBody。抓包必须从请求发生前开启；早期、已失效或被浏览器淘汰的正文可能无法补取。
- **调试冲突：**chrome.debugger 会显示浏览器调试提示，并可能与其他调试扩展或开发者工具产生占用冲突；产品必须展示状态并允许一键断开。
- **图片口径：**“页面所有图片”定义为可枚举的 DOM 图片、可识别的网络图片及后续支持的 CSS 图片；跨域 iframe、Canvas 绘制内容和无权限资源不承诺完整覆盖。

# 功能需求

## 连接、授权与标签页

- 扩展显示未连接、连接中、已连接、抓包中、调试冲突、手动断开六种状态，并提供重连与断开入口。
- 支持列出当前窗口或所有窗口标签页，返回 tabId、windowId、title、url、active、audible、capturing。
- AI 未指定 tabId 时使用用户最近明确授权的活动标签页；存在歧义时返回候选，不擅自切换。
- 按站点申请最小必要权限；调试权限单独说明。标签页关闭、导航到受限页面或权限撤回后，相关工具返回明确错误。

## 页面与 DOM

- 页面信息包含 title、url、readyState、viewport、timestamp；HTML 支持 maxChars、offset 与 saveToFile，响应必须带 truncated 与 totalChars。
- CSS selector 支持首个或全部匹配，并提供 limit、offset；结果包含稳定于当前文档版本的 elementId、tagName、textPreview 与可选位置尺寸。
- DOM 读取支持 textContent、innerText、value、attributes、outerHTML、computedStyle 白名单；不依赖元素是否可见即可读取 textContent，innerText 按浏览器实际渲染结果返回。
- 点击前检查元素存在且未失效；输入支持清空后输入、追加与触发 input/change；滚动支持元素定位或坐标。动作返回 before/after 摘要，不自动提交高风险表单。

## 网络抓包

- network_start 创建 captureId 并可选择立即刷新；支持 URL 关键词、method、resourceType、status 范围等过滤条件。
- 列表项包含 requestId、url、method、resourceType、status、mimeType、startTime、duration、requestSize、responseSize、hasRequestBody、hasResponseBody、fromCache、error。
- 详情按需返回请求头、查询参数、postData、响应头、响应正文与编码；JSON 可解析为结构化数据，二进制正文默认落盘并返回文件信息。
- 采用有上限的滚动缓冲，默认只保留摘要，正文按需获取；停止抓包时分离 debugger 并清理临时事件监听。
- 网络工具只观测，不修改请求。无法获取正文时返回 BODY_UNAVAILABLE、NOT_CAPTURED、REQUEST_EVICTED 等原因，不返回空字符串冒充成功。

## 图片枚举与导出

- DOM 来源覆盖 img.currentSrc/src、srcset 候选及 source 元素；记录 alt、显示尺寸、自然尺寸与所在页面。
- 网络来源按 mimeType=image/\* 或已知图片扩展名识别，与 DOM 结果合并；以 finalUrl 初步去重，下载后可按内容哈希再次去重。
- 支持按最小自然宽高、URL、alt、mimeType 筛选；image_list 默认只返回元数据，不内联二进制。
- image_export 接收目录、文件命名策略、overwrite 与 maxFiles；默认不覆盖已有文件，逐项记录 success/filePath/bytes 或失败原因。
- Blob、data URL、需登录资源与跨域失败分别标记；导出结束生成 JSON 清单，便于 AI 继续筛选或用户复核。

# MCP 工具与数据契约

## P0 工具清单

| **工具名** | **核心输入** | **输出与用途** |
|-|-|-|
| browser_status | 无 | 服务、扩展连接与活动会话状态。 |
| browser_list_tabs | windowId? | TabTarget 数组。 |
| browser_select_tab | tabId | 设置当前授权目标，不等同于切换浏览器焦点。 |
| page_get_info | tabId? | URL、标题、生命周期与视口。 |
| page_get_html | tabId?, offset?, maxChars?, saveToFile? | 动态 HTML 或本地文件，含截断信息。 |
| dom_query | tabId?, selector, all?, limit?, offset? | ElementRef 数组及文档版本。 |
| dom_read | elementId 或 selector, properties[] | 白名单属性、文本、HTML 或样式。 |
| dom_action | elementId, action, value?, options? | click/input/scroll 的动作结果。 |
| page_reload | tabId?, waitUntil? | 刷新结果；使旧 ElementRef 失效。 |
| network_start | tabId?, filters?, reload? | captureId 与调试会话状态。 |
| network_list | captureId, filters?, limit?, cursor? | NetworkRequestSummary 分页列表。 |
| network_get | captureId, requestId, includeBodies? | 单个请求详情或正文文件。 |
| network_stop | captureId | 停止状态、保留摘要数量。 |
| image_list | tabId?, captureId?, sources?, filters? | ImageItem 分页列表与覆盖率说明。 |
| image_export | items[], directory, overwrite?, maxFiles? | 下载结果、本地路径与 JSON 清单。 |

## 核心对象

| **对象** | **必填字段与语义** |
|-|-|
| **TabTarget** | tabId、windowId、title、url、active、authorized、capturing。tabId 仅在当前浏览器会话内有效。 |
| **ElementRef** | elementId、tabId、documentId、selector、tagName、textPreview。documentId 变化后必须重新查询。 |
| **ImageItem** | imageId、source、pageUrl、originalUrl、finalUrl、alt、width、height、naturalWidth、naturalHeight、mimeType、requestId?、availability。缺失值使用 null 并说明原因。 |
| **ToolResult** | ok、data、error?、warnings[]、truncated?、nextCursor?、artifacts[]。大型内容通过 artifacts 提供 path、mimeType、bytes。 |

NetworkRequestSummary 字段以网络抓包章节为准；requestId 只在对应 captureId 内唯一。所有工具接受超时并返回可重试标记，避免 AI 将浏览器暂时断连误判为页面无数据。

# 安全、异常与非功能要求

## 安全与隐私

- WebSocket 只监听回环地址；按 v0.2 决策取消令牌认证，仅保留协议握手。该取舍仅限本机单用户工具，若未来开放远程或多用户必须恢复鉴权。
- 默认脱敏 Cookie、Authorization、Set-Cookie、常见 token/password 字段；原始值仅在用户显式开启后本机可见，日志同样脱敏。
- 读取默认开放，修改 DOM、输入和点击按标签页授权；提交订单、发布内容、删除数据等高风险动作不由通用工具自动推断执行。
- 不上传遥测与网页内容；导出目录由用户指定。抓包停止、标签页关闭或服务退出时按策略清理内存缓冲与临时文件。

## 异常与体验

- 统一错误码：EXTENSION_DISCONNECTED、TAB_NOT_FOUND、PERMISSION_DENIED、DEBUGGER_CONFLICT、ELEMENT_STALE、TIMEOUT、BODY_UNAVAILABLE、DOWNLOAD_FAILED。
- Service Worker 休眠、浏览器重启或 MCP 按需启动后自动重连；正在执行的命令不得因重连重复执行，commandId 用于去重。
- 普通 DOM 工具目标为秒级反馈；网络列表和图片列表必须分页。默认上限均可配置，避免固定阈值成为能力上限。
- 扩展 Popup 提供当前目标、抓包状态、最近错误和清空数据入口，方便用户脱离 AI 排查连接问题。

# 验收标准

| **验收项** | **通过条件** | **重点异常** |
|-|-|-|
| MCP 全链路 | 兼容客户端发现全部 P0 工具，并完成状态查询、选标签页和读取标题。 | 服务重启、扩展断连后可恢复。 |
| HTML 与 DOM | 动态插入节点后获取的 HTML 包含新节点；能查询节点并读取 textContent、属性和 outerHTML；点击与输入产生预期页面变化。 | 无匹配、多个匹配、导航后旧引用均明确报错。 |
| 网络请求 | 开启抓包后触发 XHR/fetch，可按 URL 找到请求并读取请求体、状态、响应头与 JSON 响应体。 | 未提前抓包、正文失效、调试冲突不静默成功。 |
| 图片导出 | 测试页中的 img/srcset 与已捕获网络图片被合并去重；可筛选并导出到指定目录，清单与实际文件一致。 | 跨域、鉴权、Blob/data URL 单项失败不阻塞其他图片。 |
| 安全与大结果 | 非本机地址无法连接；敏感请求头默认脱敏；超长 HTML/响应体可分页或落盘。 | 无远程监听、无默认覆盖文件、无 Base64 图片涌入上下文。 |

# 实施分期与待确认项

## 推荐分期

1. **阶段一：连接与只读闭环。**完成直连、标签页、页面信息、HTML、DOM 查询和读取，先验证 AI 到浏览器的稳定链路。
2. **阶段二：动作与抓包。**加入 DOM 动作、CDP 会话、请求列表与正文读取，补齐调试状态与异常处理。
3. **阶段三：图片与交付体验。**完成图片聚合、筛选、落盘、清单和大结果分页，形成可演示的完整 MVP。
4. **阶段四：增强能力。**按实际使用反馈加入 WebSocket 帧、HAR、元素截图、同源 iframe 与受控脚本执行。

## 默认决策

- 首版技术栈默认 TypeScript/Node.js、Chrome MV3、MCP stdio、本机 WebSocket；优先适配 macOS 与当前稳定版 Chrome。
- 首版只承诺单用户、单浏览器实例、一个活动抓包会话/标签页；多客户端与远程访问后置。
- 任意 JavaScript 执行不进入 P0；若后续证明受控 DOM 工具不足，再作为独立高权限能力评审。
- 产品名、默认导出目录和具体 AI 客户端兼容清单不阻塞架构与原型，可在联调前确定。

# 技术参考资料

- [Chrome Extensions：chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger)
- [Chrome Extensions：Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
- [Chrome Extensions：chrome.webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest)
- [Chrome DevTools Protocol：Network domain](https://chromedevtools.github.io/devtools-protocol/tot/Network/)
- [Model Context Protocol：Transports / stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)

## 变更记录

**v0.2（2026-11-27）：**按用户决策取消令牌配对与身份校验，扩展安装后自动直连 ws://127.0.0.1:9427；服务仍仅监听本机回环地址。此取舍仅限本机单用户场景，开放远程或多用户时必须恢复鉴权。