/** Peek Web 桥接协议：MCP 服务 <-> Chrome 扩展（WebSocket, 仅 127.0.0.1） */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 9427;

export type ErrorCode =
  | 'EXTENSION_DISCONNECTED'
  | 'TAB_NOT_FOUND'
  | 'TAB_NOT_SELECTED'
  | 'PERMISSION_DENIED'
  | 'DEBUGGER_CONFLICT'
  | 'ELEMENT_STALE'
  | 'ELEMENT_NOT_FOUND'
  | 'SELECTOR_INVALID'
  | 'TIMEOUT'
  | 'BODY_UNAVAILABLE'
  | 'NOT_CAPTURED'
  | 'REQUEST_EVICTED'
  | 'CAPTURE_NOT_FOUND'
  | 'DOWNLOAD_FAILED'
  | 'RESTRICTED_PAGE'
  | 'INVALID_ARGUMENT'
  | 'ADAPTER_NOT_FOUND'
  | 'WORKSPACE_NOT_FOUND'
  | 'EDITOR_LAUNCH_FAILED'
  | 'SCREENSHOT_FAILED'
  | 'SNAPSHOT_FAILED'
  | 'NAVIGATION_FAILED'
  | 'HOST_NOT_ALLOWED'
  | 'CONSOLE_NOT_STARTED'
  | 'INTERNAL_ERROR';

export interface ToolError {
  code: ErrorCode;
  message: string;
  retryable?: boolean;
}

/** 统一工具返回 */
export interface ToolResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: ToolError;
  warnings?: string[];
  truncated?: boolean;
  nextCursor?: string | null;
  artifacts?: ArtifactRef[];
}

export interface ArtifactRef {
  path: string;
  mimeType: string;
  bytes: number;
}

export interface TabTarget {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  authorized: boolean;
  capturing: boolean;
}

export interface ElementRef {
  elementId: string;
  tabId: number;
  documentToken: string;
  selector: string;
  tagName: string;
  textPreview: string;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface NetworkRequestSummary {
  requestId: string;
  captureId: string;
  url: string;
  method: string;
  resourceType: string;
  status: number | null;
  mimeType: string | null;
  startTime: number;
  duration: number | null;
  requestSize: number | null;
  responseSize: number | null;
  hasRequestBody: boolean;
  hasResponseBody: boolean;
  fromCache: boolean;
  error: string | null;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

// ---------------- 双向源码定位 ----------------

/** 证据等级：EXACT=节点自身 JSX 源码位置；COMPONENT=最近组件级位置；UNRESOLVED=无映射 */
export type SourceEvidence = 'EXACT' | 'COMPONENT' | 'UNRESOLVED';

export interface SourceLocation {
  /** 项目相对路径（如 src/components/Amount.tsx），绝对路径只存在于本机服务 */
  filePath: string;
  line: number;
  column: number | null;
  componentName: string | null;
  evidence: Exclude<SourceEvidence, 'UNRESOLVED'>;
}

/** 页面 -> 源码：单个元素的定位结果 */
export interface ElementSourceInfo {
  appId: string | null;
  framework: string;
  evidence: SourceEvidence;
  primary: SourceLocation | null;
  /** 父组件链（由近到远），用于通用组件上钻到业务传参处 */
  componentChain: SourceLocation[];
  /** UNRESOLVED 时的原因，如 NO_SOURCE_MAPPING */
  reason: string | null;
}

/** 源码 -> 页面：反查匹配范围 */
export type SourceMatchScope = 'POSITION' | 'LINE' | 'FILE';

export interface SourceElementMatch {
  element: ElementRef;
  source: SourceLocation;
}

/** 源码 -> 页面：反查结果 */
export interface SourceElementsResult {
  appId: string | null;
  /** EXACT=按节点自身源码命中；COMPONENT=按组件级源码命中；NONE=无匹配 */
  matchLevel: 'EXACT' | 'COMPONENT' | 'NONE';
  scope: SourceMatchScope | null;
  matches: SourceElementMatch[];
  total: number;
  /** NONE 时的原因：FILE_NOT_IN_MAPPING / POSITION_NOT_RENDERED */
  reason: string | null;
}

/** 页面内定位适配器 <-> 内容脚本的 window.postMessage 契约 */
export const LOCATOR_MSG_REQ = '__peekLocatorReq';
export const LOCATOR_MSG_RES = '__peekLocatorRes';
/** 适配器给目标/命中元素打的临时标记属性，内容脚本读取后立即移除 */
export const LOCATOR_TARGET_ATTR = 'data-peek-loc-target';
export const LOCATOR_MARK_ATTR = 'data-peek-loc-mark';
/** 注入式适配器的固定 appId：业务零声明，filePath 为磁盘绝对路径，归属由服务端按路径判定 */
export const LOCATOR_INJECTED_APP_ID = '__injected__';

// ---------------- 用户元素对话（人 -> AI 反向通道） ----------------

/** 用户在页面上选中的对话目标元素上下文 */
export interface UserElementContext {
  selector: string;
  tagName: string;
  textPreview: string;
  outerHTML: string;
  outerHTMLTruncated: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

/** 用户从页面发给 AI 的一条消息（服务端入队时补 messageId/seq） */
export interface UserMessage {
  messageId: string;
  seq: number;
  tabId: number;
  url: string;
  title: string;
  text: string;
  element: UserElementContext | null;
  createdAt: number;
  /** 内容脚本生成的客户端 ID，用于投递回执对账（服务端原样透传） */
  clientMsgId?: string;
}

/** 扩展 -> 服务的 user-message 事件载荷（不含服务端字段） */
export type UserMessagePayload = Omit<UserMessage, 'messageId' | 'seq'>;

// ---------------- 编辑器打开 ----------------

/** 内置编辑器预设；custom 走 config.editorCommand 命令模板 */
export type EditorId = 'vscode' | 'cursor' | 'qoder' | 'trae' | 'webstorm' | 'custom';

export const EDITOR_IDS: EditorId[] = ['vscode', 'cursor', 'qoder', 'trae', 'webstorm', 'custom'];

export interface EditorPresetInfo {
  id: EditorId;
  label: string;
  /** 本机是否探测到可执行入口（custom 恒为 true，命令由用户自负） */
  available: boolean;
  resolvedPath: string | null;
}

export interface OpenEditorResult {
  launched: boolean;
  editor: EditorId;
  /** 实际执行的命令（展示/排查用） */
  command: string;
  absolutePath: string | null;
  error: string | null;
}

/** 扩展 -> 服务的 RPC 请求（打开编辑器、编辑器配置、清除痕迹） */
export type ExtensionRequest = 'open_editor' | 'editor_info' | 'editor_select' | 'wipe_data';

export interface RequestMsg {
  kind: 'request';
  id: string;
  request: ExtensionRequest;
  params: Record<string, unknown>;
}

/** 服务 -> 扩展：RPC 应答 */
export interface RequestResultMsg {
  kind: 'request-result';
  id: string;
  ok: boolean;
  data?: unknown;
  error?: ToolError;
}

/** AI 会话在线状态：waiting=有在途等待请求；idle=无在途请求；gone=显式中止/连接断开；unknown=心跳超时（仅扩展侧降级，不代表会话结束） */
export type PresenceState = 'waiting' | 'idle' | 'gone' | 'unknown';

/** waiter 释放原因：delivered=消息送达；timeout=长轮询超时；aborted=客户端中止；disconnected=桥接断开 */
export type PresenceReleaseReason = 'delivered' | 'timeout' | 'aborted' | 'disconnected' | null;

/** 服务端 -> 扩展的 presence 心跳/状态快照 */
export interface PresenceInfo {
  state: PresenceState;
  waitingCount: number;
  activeWaitId: string | null;
  reason: PresenceReleaseReason;
  updatedAt: number;
}

export type ImageSource = 'dom' | 'network';

export interface ImageItem {
  imageId: string;
  source: ImageSource[];
  pageUrl: string;
  originalUrl: string;
  finalUrl: string;
  alt: string | null;
  width: number | null;
  height: number | null;
  naturalWidth: number | null;
  naturalHeight: number | null;
  mimeType: string | null;
  requestId: string | null;
  availability: 'fetchable' | 'needs-browser' | 'unavailable';
}

// ---------------- 截图 / 快照 / 控制台 ----------------

/** 截图命令返回（base64 像素，服务端按工具决定内联或落盘） */
export interface ScreenshotResult {
  base64: string;
  format: 'png' | 'jpeg';
  fullPage: boolean;
  tabId: number;
  url: string;
  title: string;
  width: number | null;
  height: number | null;
}

/** a11y 快照节点（精简后的无障碍树） */
export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  value: string | null;
  description: string | null;
  /** 桥接回内容脚本 elementId 体系；无法桥接时为 null */
  elementId: string | null;
  depth: number;
  ignored: boolean;
  properties: Record<string, unknown>;
}

export interface SnapshotResult {
  tabId: number;
  documentToken: string;
  url: string;
  title: string;
  nodes: SnapshotNode[];
  /** 缩进文本树，便于 AI 直接阅读 */
  tree: string;
  total: number;
  truncated: boolean;
}

/** 控制台条目（Runtime.consoleAPICalled / exceptionThrown / Log.entryAdded 归一） */
export interface ConsoleEntry {
  seq: number;
  source: 'console' | 'exception' | 'log';
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'verbose';
  text: string;
  url: string | null;
  lineNumber: number | null;
  timestamp: number;
}

/** 页面坐标 rect（视口 rect + 滚动偏移），供截图 clip 使用 */
export interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 扩展 -> 服务 */
export interface HelloMsg {
  kind: 'hello';
  protocolVersion: number;
  extVersion: string;
}
export interface ResultMsg {
  kind: 'result';
  id: string;
  ok: boolean;
  data?: unknown;
  error?: ToolError;
}
export interface EventMsg {
  kind: 'event';
  event: 'network-request' | 'capture-stopped' | 'ext-ready' | 'locator-pick' | 'user-message' | 'presence' | 'message-status';
  payload: unknown;
}

/** 服务端 -> 扩展：用户消息投递回执（事件驱动，非心跳采样） */
export interface MessageStatusPayload {
  tabId: number;
  clientMsgIds: string[];
  status: 'delivered';
  at: number;
}
export interface PongMsg {
  kind: 'pong';
}

/** 服务 -> 扩展 */
export interface HelloOkMsg {
  kind: 'hello-ok';
  protocolVersion: number;
  serverVersion: string;
}
export interface CommandMsg {
  kind: 'command';
  id: string;
  command: ExtensionCommand;
  params: Record<string, unknown>;
}
export interface PingMsg {
  kind: 'ping';
}

export type ExtensionCommand =
  | 'list_tabs'
  | 'authorize_tab'
  | 'page_info'
  | 'page_html'
  | 'dom_query'
  | 'dom_read'
  | 'dom_action'
  | 'page_reload'
  | 'network_start'
  | 'network_get'
  | 'network_stop'
  | 'image_dom_list'
  | 'fetch_blob'
  | 'locator_probe'
  | 'locator_from_element'
  | 'locator_from_source'
  | 'locator_pick'
  | 'locator_highlight_clear'
  | 'locator_highlight_selector'
  | 'chat_pick'
  | 'chat_reply'
  | 'page_screenshot'
  | 'page_snapshot'
  | 'page_navigate'
  | 'page_wait_for'
  | 'page_rect'
  | 'element_viewport_rect'
  | 'drag_prepare'
  | 'page_key'
  | 'page_mouse'
  | 'tab_open'
  | 'tab_close'
  | 'tab_activate'
  | 'page_handle_dialog'
  | 'page_upload_file'
  | 'console_start'
  | 'console_read'
  | 'console_stop';

export type BridgeMessage =
  | HelloMsg
  | HelloOkMsg
  | CommandMsg
  | ResultMsg
  | EventMsg
  | RequestMsg
  | RequestResultMsg
  | PingMsg
  | PongMsg;

/** 内容脚本消息（background <-> content script, chrome.tabs.sendMessage） */
export interface ContentRequest {
  type:
    | 'ping'
    | 'page_info'
    | 'page_html'
    | 'dom_query'
    | 'dom_read'
    | 'dom_action'
    | 'image_dom_list'
    | 'fetch_blob'
    | 'locator_probe'
    | 'locator_from_element'
    | 'locator_from_source'
    | 'locator_pick'
    | 'locator_highlight_clear'
    | 'locator_highlight_selector'
    | 'chat_pick'
    | 'chat_reply'
    | 'chat_message_status'
    | 'page_wait_for'
    | 'page_rect'
    | 'element_viewport_rect'
    | 'drag_prepare'
    | 'mark_element'
    | 'unmark_element'
    | 'snapshot_collect';
  [key: string]: unknown;
}

export interface ContentResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: ToolError;
}

export const SENSITIVE_HEADER_KEYS = [
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
];

export function maskHeaders(
  headers: Record<string, string> | undefined,
  includeSensitive: boolean,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (includeSensitive) return headers;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    const sensitive =
      SENSITIVE_HEADER_KEYS.includes(lower) ||
      lower.includes('token') ||
      lower.includes('secret');
    out[k] = sensitive ? '***' : v;
  }
  return out;
}