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

/** 扩展 -> 服务 */
export interface HelloMsg {
  kind: 'hello';
  token: string;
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
  event: 'network-request' | 'capture-stopped' | 'ext-ready';
  payload: unknown;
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
  | 'fetch_blob';

export type BridgeMessage =
  | HelloMsg
  | HelloOkMsg
  | CommandMsg
  | ResultMsg
  | EventMsg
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
    | 'fetch_blob';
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