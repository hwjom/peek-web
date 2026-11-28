import { PROTOCOL_VERSION, DEFAULT_PORT } from '@peek/protocol';
import type {
  BridgeMessage,
  CommandMsg,
  ContentResponse,
  ExtensionCommand,
  ExtensionRequest,
  ConsoleEntry,
  NetworkRequestSummary,
  ScreenshotResult,
  SnapshotNode,
  SnapshotResult,
  TabTarget,
  ToolError,
} from '@peek/protocol';

const EXT_VERSION = '0.1.0';
const PING_INTERVAL_MS = 20_000;

type ConnState = 'disconnected' | 'connecting' | 'connected';

let ws: WebSocket | null = null;
let connState: ConnState = 'disconnected';
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;

/** tabId -> captureId（活动调试会话） */
const captures = new Map<number, string>();
/** captureId -> requestId -> 本地摘要（用于计算 duration 等） */
const localSummaries = new Map<string, Map<string, NetworkRequestSummary>>();

/** tabId -> 调试会话持有者集合（network / console / 临时命令共存，引用计数归零才 detach） */
const debugHolders = new Map<number, Set<string>>();
/** tabId -> 控制台缓冲（console_start 开启） */
const consoleBuffers = new Map<number, ConsoleEntry[]>();
const consoleSeq = new Map<number, number>();
const MAX_CONSOLE_ENTRIES = 1000;
let transientSeq = 0;

async function acquireDebugger(tabId: number, holder: string): Promise<ToolError | null> {
  let set = debugHolders.get(tabId);
  const first = !set || set.size === 0;
  if (!set) { set = new Set(); debugHolders.set(tabId, set); }
  set.add(holder);
  if (first) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      set.delete(holder);
      if (set.size === 0) debugHolders.delete(tabId);
      return {
        code: 'DEBUGGER_CONFLICT',
        message: `无法附加调试器（可能已被 DevTools 或其他扩展占用）：${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  return null;
}

async function releaseDebugger(tabId: number, holder: string): Promise<void> {
  const set = debugHolders.get(tabId);
  if (!set) return;
  set.delete(holder);
  if (set.size === 0) {
    debugHolders.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
  }
}

type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<any>;

/** 临时调试会话：复用已有会话（如抓包中），否则 attach，结束按引用计数 release */
async function withDebugger<T>(
  tabId: number,
  fn: (send: CdpSend) => Promise<T>,
): Promise<{ ok: true; data: T } | { ok: false; error: ToolError }> {
  const holder = `tmp_${++transientSeq}`;
  const denied = await acquireDebugger(tabId, holder);
  if (denied) return { ok: false, error: denied };
  const send: CdpSend = (method, params = {}) =>
    chrome.debugger.sendCommand({ tabId }, method, params) as Promise<any>;
  try {
    return { ok: true, data: await fn(send) };
  } catch (e) {
    return { ok: false, error: { code: 'INTERNAL_ERROR', message: e instanceof Error ? e.message : String(e) } };
  } finally {
    await releaseDebugger(tabId, holder);
  }
}

/** 扩展 -> 服务 RPC 的等待队列 */
interface PendingRequest {
  resolve: (r: ContentResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}
const pendingRequests = new Map<string, PendingRequest>();
let requestSeq = 0;
const REQUEST_TIMEOUT_MS = 15_000;

function err(code: ToolError['code'], message: string, retryable = false): ContentResponse {
  return { ok: false, error: { code, message, retryable } };
}

// ---------------- WebSocket 连接 ----------------

async function getSettings(): Promise<{ port: number; enabled: boolean }> {
  const s = await chrome.storage.local.get(['port', 'enabled']);
  return {
    port: (s.port as number) || DEFAULT_PORT,
    enabled: s.enabled !== false, // 默认开启，免配对直连
  };
}

async function connect(): Promise<void> {
  const { port, enabled } = await getSettings();
  if (!enabled) {
    connState = 'disconnected';
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connState = 'connecting';
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    ws?.send(JSON.stringify({
      kind: 'hello', protocolVersion: PROTOCOL_VERSION, extVersion: EXT_VERSION,
    }));
  };
  ws.onmessage = (e) => {
    let msg: BridgeMessage;
    try { msg = JSON.parse(String(e.data)) as BridgeMessage; } catch { return; }
    if (msg.kind === 'hello-ok') {
      connState = 'connected';
      reconnectDelay = 1000;
      startPing();
      return;
    }
    if (msg.kind === 'command') {
      void handleCommand(msg);
      return;
    }
    if (msg.kind === 'request-result') {
      const p = pendingRequests.get(msg.id);
      if (!p) return;
      pendingRequests.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve({ ok: msg.ok, data: msg.data, error: msg.error });
      return;
    }
    if (msg.kind === 'event') {
      if (msg.event === 'presence') broadcastPresence(msg.payload);
      if (msg.event === 'message-status') {
        const p = msg.payload as { tabId?: number };
        if (p.tabId !== undefined) {
          chrome.tabs.sendMessage(p.tabId, { type: 'chat_message_status', payload: p }).catch(() => {});
        }
      }
      return;
    }
    // pong / 其他忽略
  };
  ws.onclose = () => {
    connState = 'disconnected';
    stopPing();
    ws = null;
    failPendingRequests();
    broadcastPresence({
      state: 'gone', reason: 'disconnected', waitingCount: 0,
      activeWaitId: null, updatedAt: Date.now(),
    });
    scheduleReconnect();
  };
  ws.onerror = () => ws?.close();
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
}

function startPing(): void {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ kind: 'ping' }));
  }, PING_INTERVAL_MS);
}
function stopPing(): void {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
}

function sendEvent(event: string, payload: unknown): boolean {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ kind: 'event', event, payload }));
    return true;
  }
  return false;
}

function failPendingRequests(): void {
  for (const [, p] of pendingRequests) {
    clearTimeout(p.timer);
    p.resolve(err('EXTENSION_DISCONNECTED', '与本地服务的连接已断开，请重连后重试', true));
  }
  pendingRequests.clear();
}

/** 扩展 -> 服务 RPC（打开编辑器等），带超时与断连兜底 */
function sendRequest(
  request: ExtensionRequest,
  params: Record<string, unknown> = {},
): Promise<ContentResponse> {
  if (ws?.readyState !== WebSocket.OPEN || connState !== 'connected') {
    return Promise.resolve(err('EXTENSION_DISCONNECTED', '未连接本地 MCP 服务（见扩展弹窗）', true));
  }
  const id = `req_${++requestSeq}_${Date.now()}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve(err('TIMEOUT', `请求 ${request} 超时`, true));
    }, REQUEST_TIMEOUT_MS);
    pendingRequests.set(id, { resolve, timer });
    ws!.send(JSON.stringify({ kind: 'request', id, request, params }));
  });
}

/** 把 presence 快照广播到所有已注入内容脚本的标签页 */
function broadcastPresence(payload: unknown): void {
  chrome.tabs.query({}, (tabs) => {
    for (const t of tabs) {
      if (t.id === undefined) continue;
      chrome.tabs.sendMessage(t.id, { type: 'presence', payload }).catch(() => {});
    }
  });
}

// MV3 Service Worker 可能被回收；alarm 兜底保证重连
chrome.alarms.create('peek-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'peek-keepalive' && connState !== 'connected') void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => {
  void chrome.storage.local.remove('token'); // 清理旧版配对令牌
  void connect();
});
void connect();

// ---------------- 授权 ----------------

async function getAuthorizedTabs(): Promise<number[]> {
  const s = await chrome.storage.session.get('authorizedTabs');
  return (s.authorizedTabs as number[]) ?? [];
}
async function authorizeTab(tabId: number): Promise<void> {
  const tabs = await getAuthorizedTabs();
  if (!tabs.includes(tabId)) tabs.push(tabId);
  await chrome.storage.session.set({ authorizedTabs: tabs });
}
async function requireAuthorized(tabId: number): Promise<ToolError | null> {
  const tabs = await getAuthorizedTabs();
  if (tabs.includes(tabId)) return null;
  return {
    code: 'PERMISSION_DENIED',
    message: `标签页 ${tabId} 未授权。请在扩展弹窗中打开该标签页并点击“授权当前标签页”。`,
  };
}

// 授权态变化 → 通知对应标签页的内容脚本显隐 Dock（覆盖 popup 开关 / ⌥A / 清除重置等所有入口）
async function notifyAuthState(tabId: number, authorized: boolean): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'auth_state', payload: { authorized } });
  } catch {
    // 内容脚本未注入或页面受限：忽略
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.authorizedTabs) return;
  const old = (changes.authorizedTabs.oldValue as number[] | undefined) ?? [];
  const next = (changes.authorizedTabs.newValue as number[] | undefined) ?? [];
  for (const id of next) if (!old.includes(id)) void notifyAuthState(id, true);
  for (const id of old) if (!next.includes(id)) void notifyAuthState(id, false);
});

// ---------------- 内容脚本 ----------------

async function sendToContent(tabId: number, req: Record<string, unknown>): Promise<ContentResponse> {
  try {
    return (await chrome.tabs.sendMessage(tabId, req)) as ContentResponse;
  } catch {
    return err('INTERNAL_ERROR', '内容脚本无响应', true);
  }
}

async function ensureContent(tabId: number): Promise<ToolError | null> {
  const ping = await sendToContent(tabId, { type: 'ping' });
  if (ping.ok) return null;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (e) {
    return {
      code: 'RESTRICTED_PAGE',
      message: `无法在该页面注入脚本（chrome:// 等受限页面或无权限）：${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const again = await sendToContent(tabId, { type: 'ping' });
  return again.ok ? null : { code: 'INTERNAL_ERROR', message: '内容脚本注入后仍无响应', retryable: true };
}

async function contentCommand(tabId: number, req: Record<string, unknown>): Promise<ContentResponse> {
  const injected = await ensureContent(tabId);
  if (injected) return { ok: false, error: injected };
  return sendToContent(tabId, req);
}

// ---------------- 主动注入：Dock / 快捷键常驻 ----------------
// 内容脚本不再只等 AI 命令按需注入：页面加载完成 / 切换标签 / SW 启动时
// 主动注入 http(s) 页面，保证 Dock 与 ⌥G / ⌥A 在任何普通页面可用。
// 受限页面（chrome:// 等）静默跳过；__peekInjected 守卫防重复初始化。

async function injectIfEligible(tabId: number, url?: string): Promise<void> {
  if (url && !/^https?:/i.test(url)) return;
  const ping = await sendToContent(tabId, { type: 'ping' });
  if (ping.ok) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch {
    // 受限页面 / 无权限：静默跳过
  }
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete') void injectIfEligible(tabId, tab.url);
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId)
    .then((t) => injectIfEligible(tabId, t.url))
    .catch(() => {});
});
void chrome.tabs.query({}).then((tabs) => {
  for (const t of tabs) {
    if (t.id !== undefined) void injectIfEligible(t.id, t.url);
  }
}).catch(() => {});

// ---------------- 命令分发 ----------------

async function handleCommand(msg: CommandMsg): Promise<void> {
  let result: ContentResponse;
  try {
    result = await dispatch(msg.command, msg.params);
  } catch (e) {
    result = err('INTERNAL_ERROR', e instanceof Error ? e.message : String(e));
  }
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ kind: 'result', id: msg.id, ...result }));
  }
}

async function dispatch(command: ExtensionCommand, p: Record<string, unknown>): Promise<ContentResponse> {
  const tabId = p.tabId as number | undefined;
  switch (command) {
    case 'list_tabs': {
      const query = p.windowId !== undefined ? { windowId: p.windowId as number } : {};
      const tabs = await chrome.tabs.query(query);
      const authorized = await getAuthorizedTabs();
      const data: TabTarget[] = tabs
        .filter((t) => t.id !== undefined)
        .map((t) => ({
          tabId: t.id!,
          windowId: t.windowId,
          title: t.title ?? '',
          url: t.url ?? '',
          active: t.active,
          authorized: authorized.includes(t.id!),
          capturing: captures.has(t.id!),
        }));
      return { ok: true, data };
    }
    case 'authorize_tab': {
      await authorizeTab(tabId!);
      return { ok: true, data: { tabId, authorized: true } };
    }
    case 'page_info':
      return contentCommand(tabId!, { type: 'page_info' });
    case 'page_html':
      return contentCommand(tabId!, { type: 'page_html' });
    case 'dom_query':
      return contentCommand(tabId!, { type: 'dom_query', ...p });
    case 'dom_read':
      return contentCommand(tabId!, { type: 'dom_read', ...p });
    case 'dom_action': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return contentCommand(tabId!, { type: 'dom_action', ...p });
    }
    case 'drag_prepare': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return contentCommand(tabId!, { type: 'drag_prepare', ...p });
    }
    case 'page_reload': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return reloadTab(tabId!, (p.timeoutMs as number) ?? 20_000);
    }
    case 'network_start': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return startCapture(tabId!, p.captureId as string, Boolean(p.reload));
    }
    case 'network_get':
      return getNetworkBodies(
        tabId!, p.requestId as string,
        p.includeRequestBody !== false, p.includeResponseBody !== false,
      );
    case 'network_stop':
      return stopCapture(tabId!, 'user-stop');
    case 'image_dom_list':
      return contentCommand(tabId!, { type: 'image_dom_list' });
    case 'fetch_blob':
      return contentCommand(tabId!, { type: 'fetch_blob', url: p.url });
    case 'locator_probe':
      return contentCommand(tabId!, { type: 'locator_probe' });
    case 'locator_from_element':
      return contentCommand(tabId!, { type: 'locator_from_element', ...p });
    case 'locator_from_source':
      return contentCommand(tabId!, { type: 'locator_from_source', ...p });
    case 'locator_pick':
      return contentCommand(tabId!, { type: 'locator_pick', action: p.action ?? 'start' });
    case 'locator_highlight_clear':
      return contentCommand(tabId!, { type: 'locator_highlight_clear' });
    case 'locator_highlight_selector':
      return contentCommand(tabId!, { type: 'locator_highlight_selector', ...p });
    case 'chat_pick':
      return contentCommand(tabId!, { type: 'chat_pick', action: p.action ?? 'start' });
    case 'chat_reply':
      return contentCommand(tabId!, { type: 'chat_reply', text: p.text });
    case 'page_screenshot':
      return takeScreenshot(tabId!, p);
    case 'page_snapshot':
      return takeSnapshot(tabId!, p);
    case 'page_navigate': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      const url = p.url as string;
      if (!/^https?:\/\//i.test(url ?? '')) return err('INVALID_ARGUMENT', 'url 必须为 http(s) 地址');
      return navigateTab(tabId!, url, (p.timeoutMs as number) ?? 20_000);
    }
    case 'page_wait_for':
      return contentCommand(tabId!, { type: 'page_wait_for', ...p });
    case 'page_rect':
      return contentCommand(tabId!, { type: 'page_rect', ...p });
    case 'page_key': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return pressKeys(tabId!, p);
    }
    case 'page_mouse': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return mouseAction(tabId!, p);
    }
    case 'tab_open': {
      const url = p.url as string | undefined;
      const active = p.active !== false;
      const tab = await chrome.tabs.create({ url: url && url.length ? url : undefined, active });
      if (tab.id === undefined) return err('INTERNAL_ERROR', '创建标签页失败');
      if (url && /^https?:\/\//i.test(url)) {
        await waitTabComplete(tab.id, (p.timeoutMs as number) ?? 20_000);
      }
      return { ok: true, data: { tabId: tab.id, windowId: tab.windowId, url: tab.url ?? url ?? '', active } };
    }
    case 'tab_close': {
      const ids = Array.isArray(p.tabIds) ? (p.tabIds as number[]) : p.tabId !== undefined ? [p.tabId as number] : [];
      if (ids.length === 0) return err('INVALID_ARGUMENT', '需要 tabId 或 tabIds');
      const closed: number[] = [];
      for (const id of ids) {
        await chrome.tabs.remove(id).then(() => closed.push(id)).catch(() => undefined);
      }
      return { ok: true, data: { closed, failed: ids.filter((i) => !closed.includes(i)) } };
    }
    case 'tab_activate': {
      const id = p.tabId as number;
      const tab = await chrome.tabs.update(id, { active: true }).catch(() => null);
      if (!tab) return err('TAB_NOT_FOUND', `标签页 ${id} 不存在`);
      if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
      return { ok: true, data: { tabId: id, active: true } };
    }
    case 'page_handle_dialog':
      return handleDialog(tabId!, p);
    case 'page_upload_file': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return uploadFile(tabId!, p);
    }
    case 'console_start': {
      const denied = await requireAuthorized(tabId!);
      if (denied) return { ok: false, error: denied };
      return startConsole(tabId!);
    }
    case 'console_read':
      return readConsole(
        tabId!, p.level as string | undefined,
        (p.limit as number) ?? 100, p.cursor ? Number(p.cursor) : 0,
      );
    case 'console_stop':
      return stopConsole(tabId!);
    default:
      return err('INVALID_ARGUMENT', `未知命令: ${command}`);
  }
}

// ---------------- 页面刷新 ----------------

function reloadTab(tabId: number, timeoutMs: number): Promise<ContentResponse> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: ContentResponse) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(r);
    };
    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish({ ok: true, data: { tabId, reloaded: true } });
      }
    };
    const timer = setTimeout(
      () => finish(err('TIMEOUT', `页面在 ${timeoutMs}ms 内未完成加载`, true)),
      timeoutMs,
    );
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.reload(tabId).catch((e) => finish(err('TAB_NOT_FOUND', String(e))));
  });
}

// ---------------- CDP 抓包 ----------------

async function startCapture(tabId: number, captureId: string, reload: boolean): Promise<ContentResponse> {
  if (captures.has(tabId)) {
    return { ok: true, data: { captureId: captures.get(tabId), alreadyActive: true } };
  }
  const denied = await acquireDebugger(tabId, 'network');
  if (denied) return { ok: false, error: denied };
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
  } catch (e) {
    await releaseDebugger(tabId, 'network');
    return err('INTERNAL_ERROR', `Network.enable 失败：${e instanceof Error ? e.message : String(e)}`);
  }
  captures.set(tabId, captureId);
  localSummaries.set(captureId, new Map());
  if (reload) chrome.tabs.reload(tabId).catch(() => undefined);
  return { ok: true, data: { captureId, tabId } };
}

async function stopCapture(tabId: number, reason: string): Promise<ContentResponse> {
  const captureId = captures.get(tabId);
  captures.delete(tabId);
  if (captureId) localSummaries.delete(captureId);
  await releaseDebugger(tabId, 'network');
  if (captureId) sendEvent('capture-stopped', { captureId, tabId, reason });
  return { ok: true, data: { captureId: captureId ?? null, stopped: true } };
}

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  debugHolders.delete(tabId);
  consoleBuffers.delete(tabId);
  consoleSeq.delete(tabId);
  if (!captures.has(tabId)) return;
  const captureId = captures.get(tabId)!;
  captures.delete(tabId);
  localSummaries.delete(captureId);
  sendEvent('capture-stopped', { captureId, tabId, reason: `detached:${reason}` });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  debugHolders.delete(tabId);
  consoleBuffers.delete(tabId);
  consoleSeq.delete(tabId);
  if (captures.has(tabId)) {
    const captureId = captures.get(tabId)!;
    captures.delete(tabId);
    localSummaries.delete(captureId);
    sendEvent('capture-stopped', { captureId, tabId, reason: 'tab-closed' });
  }
  void getAuthorizedTabs().then(async (tabs) => {
    if (tabs.includes(tabId)) {
      await chrome.storage.session.set({ authorizedTabs: tabs.filter((t) => t !== tabId) });
    }
  });
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (method === 'Page.javascriptDialogOpening') {
    const pp = (params ?? {}) as Record<string, any>;
    pendingDialogs.set(tabId, { type: pp.type ?? 'alert', message: pp.message ?? '', defaultPrompt: pp.defaultPrompt });
  }
  if (method === 'Page.javascriptDialogClosed') {
    pendingDialogs.delete(tabId);
  }
  if (consoleBuffers.has(tabId)) handleConsoleEvent(tabId, method, (params ?? {}) as Record<string, any>);
  const captureId = captures.get(tabId);
  if (!captureId) return;
  const summaries = localSummaries.get(captureId)!;
  const p = (params ?? {}) as Record<string, any>;
  const requestId = p.requestId as string | undefined;
  if (!requestId) return;

  let s = summaries.get(requestId);
  if (method === 'Network.requestWillBeSent') {
    s = {
      requestId,
      captureId,
      url: p.request?.url ?? '',
      method: p.request?.method ?? 'GET',
      resourceType: p.type ?? 'Other',
      status: null,
      mimeType: null,
      startTime: (p.wallTime ?? p.timestamp ?? 0) * 1000,
      duration: null,
      requestSize: null,
      responseSize: null,
      hasRequestBody: Boolean(p.request?.postData) || Boolean(p.request?.hasPostData),
      hasResponseBody: false,
      fromCache: false,
      error: null,
      requestHeaders: p.request?.headers ?? {},
    };
    (s as any)._ts = p.timestamp;
    summaries.set(requestId, s);
    sendEvent('network-request', stripInternal(s));
    return;
  }
  if (!s) return;
  if (method === 'Network.responseReceived') {
    s.status = p.response?.status ?? null;
    s.mimeType = p.response?.mimeType ?? null;
    s.resourceType = p.type ?? s.resourceType;
    s.responseHeaders = p.response?.headers ?? {};
    s.fromCache = Boolean(p.response?.fromDiskCache || p.response?.fromPrefetchCache || p.response?.fromServiceWorker);
    s.url = p.response?.url ?? s.url;
    sendEvent('network-request', stripInternal(s));
    return;
  }
  if (method === 'Network.loadingFinished') {
    s.duration = p.timestamp != null ? Math.round((p.timestamp - (s as any)._ts) * 1000) : null;
    s.responseSize = p.encodedDataLength ?? null;
    s.hasResponseBody = (p.encodedDataLength ?? 0) > 0;
    sendEvent('network-request', stripInternal(s));
    return;
  }
  if (method === 'Network.loadingFailed') {
    s.error = p.errorText ?? 'failed';
    s.duration = p.timestamp != null ? Math.round((p.timestamp - (s as any)._ts) * 1000) : null;
    sendEvent('network-request', stripInternal(s));
  }
});

function stripInternal(s: NetworkRequestSummary): NetworkRequestSummary {
  const { ...rest } = s as any;
  delete rest._ts;
  return rest;
}

async function getNetworkBodies(
  tabId: number, requestId: string, includeRequestBody: boolean, includeResponseBody: boolean,
): Promise<ContentResponse> {
  if (!captures.has(tabId)) {
    return err('NOT_CAPTURED', '该标签页没有活动调试会话，正文可能已不可获取');
  }
  const out: Record<string, unknown> = {};
  if (includeRequestBody) {
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId }) as { postData: string };
      out.postData = r.postData;
    } catch (e) {
      out.postData = null;
      out.postDataError = e instanceof Error ? e.message : String(e);
    }
  }
  if (includeResponseBody) {
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId }) as { body: string; base64Encoded: boolean };
      out.body = r.body;
      out.base64Encoded = r.base64Encoded;
    } catch (e) {
      out.body = null;
      out.bodyError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: true, data: out };
}

// ---------------- 截图 ----------------

/** 从图片二进制头解析真实宽高（PNG IHDR / JPEG SOF），解析不出返回 null */
function imageSizeFromBase64(base64: string, format: 'png' | 'jpeg'): { width: number; height: number } | null {
  try {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (format === 'png') {
      if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) };
      const segLen = dv.getUint16(i + 2);
      i += 2 + segLen;
    }
    return null;
  } catch {
    return null;
  }
}

async function takeScreenshot(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const format: 'png' | 'jpeg' = p.format === 'jpeg' ? 'jpeg' : 'png';
  const fullPage = Boolean(p.fullPage);
  /** 内联整页强制按 CSS 像素（DPR1）出图控体积；其余场景保留原生 DPR */
  const cssPixel = Boolean(p.cssPixel);
  const clipIn = p.clip as { x: number; y: number; width: number; height: number; scale?: number } | undefined;
  const r = await withDebugger(tabId, async (send) => {
    const metrics = await send('Page.getLayoutMetrics');
    const vp = (await send('Runtime.evaluate', {
      expression: '({ dpr: window.devicePixelRatio || 1, iw: window.innerWidth, ih: window.innerHeight })',
      returnByValue: true,
    }))?.result?.value ?? { dpr: 1, iw: 0, ih: 0 };
    const dpr = vp.dpr ?? 1;
    let clip = clipIn;
    let computedW: number;
    let computedH: number;
    if (fullPage) {
      const cs = metrics.cssContentSize ?? metrics.contentSize;
      const scale = cssPixel ? 1 / dpr : 1;
      clip = { x: 0, y: 0, width: cs.width, height: cs.height, scale };
      computedW = cs.width * scale * dpr;
      computedH = cs.height * scale * dpr;
    } else if (clip) {
      computedW = clip.width * dpr;
      computedH = clip.height * dpr;
    } else {
      computedW = vp.iw * dpr;
      computedH = vp.ih * dpr;
    }
    const params: Record<string, unknown> = { format, captureBeyondViewport: fullPage || Boolean(clip) };
    if (format === 'jpeg' && p.quality !== undefined) params.quality = p.quality;
    if (clip) params.clip = clip;
    const res = await send('Page.captureScreenshot', params);
    const actual = imageSizeFromBase64(res.data as string, format);
    return {
      base64: res.data as string,
      width: actual?.width ?? Math.round(computedW),
      height: actual?.height ?? Math.round(computedH),
    };
  });
  if (!r.ok) return { ok: false, error: { code: 'SCREENSHOT_FAILED', message: r.error.message } };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const data: ScreenshotResult = {
    base64: r.data.base64, format, fullPage, tabId,
    url: tab?.url ?? '', title: tab?.title ?? '',
    width: r.data.width, height: r.data.height,
  };
  return { ok: true, data };
}

// ---------------- 键盘 / 鼠标（CDP Input，trusted 事件） ----------------

/** 常见键名 -> windowsVirtualKeyCode（CDP 需要；字母数字取大写码） */
function keyCodeFor(key: string): number {
  const named: Record<string, number> = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32, ' ': 32,
    Shift: 16, Control: 17, Alt: 18, Meta: 91,
  };
  if (named[key] !== undefined) return named[key];
  if (key.length === 1) return key.toUpperCase().charCodeAt(0);
  if (/^F\d{1,2}$/.test(key)) return 111 + Number(key.slice(1));
  return 0;
}

async function pressKeys(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const keys = Array.isArray(p.keys) ? (p.keys as string[]) : p.key ? [String(p.key)] : [];
  if (keys.length === 0) return err('INVALID_ARGUMENT', '需要 key 或 keys');
  // 可选先聚焦目标元素
  if (p.elementId || p.selector) {
    const focus = await contentCommand(tabId, { type: 'dom_action', elementId: p.elementId, selector: p.selector, action: 'focus' });
    if (!focus.ok) return focus;
  }
  const r = await withDebugger(tabId, async (send) => {
    for (const key of keys) {
      const code = keyCodeFor(key);
      const text = key.length === 1 ? key : key === 'Enter' ? '\r' : undefined;
      await send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown', key, code: key, windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code, text, unmodifiedText: text,
      });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    }
    return { pressed: keys };
  });
  if (!r.ok) return { ok: false, error: { code: 'INTERNAL_ERROR', message: r.error.message } };
  return { ok: true, data: { action: 'press_key', keys, documentToken: null } };
}

async function mouseAction(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const action = (p.action as string) ?? 'click';
  const button = (p.button as string) ?? 'left';
  const clickCount = (p.clickCount as number) ?? 1;
  let x = p.x as number | undefined;
  let y = p.y as number | undefined;
  // 元素定位：取视口中心坐标（CDP Input 用视口 CSS 坐标）
  if ((p.elementId || p.selector) && (x === undefined || y === undefined)) {
    const vr = await contentCommand(tabId, { type: 'element_viewport_rect', elementId: p.elementId, selector: p.selector });
    if (!vr.ok) return vr;
    const v = vr.data as { x: number; y: number; width: number; height: number };
    x = v.x + v.width / 2;
    y = v.y + v.height / 2;
  }
  if (x === undefined || y === undefined) return err('INVALID_ARGUMENT', '需要 x/y 或 elementId/selector');
  const r = await withDebugger(tabId, async (send) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (action === 'move' || action === 'hover') return { x, y, action };
    if (action === 'down') {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
      return { x, y, action };
    }
    if (action === 'up') {
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
      return { x, y, action };
    }
    // click / dblclick
    const count = action === 'dblclick' ? 2 : clickCount;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: count });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count });
    return { x, y, action };
  });
  if (!r.ok) return { ok: false, error: { code: 'INTERNAL_ERROR', message: r.error.message } };
  return { ok: true, data: { ...r.data, button } };
}

// ---------------- a11y 快照 ----------------

async function takeSnapshot(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const maxNodes = (p.maxNodes as number) ?? 300;
  const r = await withDebugger(tabId, async (send) => {
    const res = await send('Accessibility.getFullAXTree');
    return (res.nodes ?? []) as any[];
  });
  if (!r.ok) return { ok: false, error: { code: 'SNAPSHOT_FAILED', message: r.error.message } };
  const axNodes = r.data;
  const byId = new Map<string, any>();
  for (const n of axNodes) byId.set(n.nodeId, n);
  const depthOf = (n: any): number => {
    let d = 0; let cur = n; const seen = new Set<string>();
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      seen.add(cur.parentId); cur = byId.get(cur.parentId); d++;
    }
    return d;
  };
  const meaningful = axNodes.filter((n) => !n.ignored && n.role?.value && n.role.value !== 'none');
  const selected = meaningful.slice(0, maxNodes);
  const truncated = meaningful.length > maxNodes;

  const nodes: SnapshotNode[] = [];
  const marks: { ref: string; backendDOMNodeId: number }[] = [];
  let i = 0;
  for (const n of selected) {
    const ref = `s${++i}`;
    const properties: Record<string, unknown> = {};
    for (const pr of (n.properties ?? [])) properties[pr.name] = pr.value?.value;
    nodes.push({
      ref,
      role: n.role?.value ?? 'generic',
      name: n.name?.value ?? '',
      value: n.value?.value ?? null,
      description: n.description?.value ?? null,
      elementId: null,
      depth: depthOf(n),
      ignored: false,
      properties,
    });
    if (n.backendDOMNodeId) marks.push({ ref, backendDOMNodeId: n.backendDOMNodeId });
  }

  // 桥接：给 DOM 节点打临时标记 -> 内容脚本注册成 elementId 并清理标记
  if (marks.length) {
    await withDebugger(tabId, async (send) => {
      for (const m of marks) {
        try {
          const { object } = await send('DOM.resolveNode', { backendNodeId: m.backendDOMNodeId });
          if (!object?.objectId) continue;
          await send('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: 'function(ref){ this.setAttribute("data-peek-snap", ref); }',
            arguments: [{ value: m.ref }],
          });
        } catch { /* 节点已失效：跳过桥接 */ }
      }
    });
    const collected = await contentCommand(tabId, { type: 'snapshot_collect' });
    if (collected.ok) {
      const map = (collected.data as { map: Record<string, string> }).map ?? {};
      for (const node of nodes) if (map[node.ref]) node.elementId = map[node.ref];
    }
  }

  const tree = nodes
    .map((n) => `${'  '.repeat(n.depth)}- ${n.role}${n.name ? ` "${n.name}"` : ''} [ref=${n.ref}]${n.elementId ? ` [elementId=${n.elementId}]` : ''}`)
    .join('\n');
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const ping = await sendToContent(tabId, { type: 'ping' });
  const documentToken = ping.ok ? ((ping.data as { documentToken?: string }).documentToken ?? '') : '';
  const data: SnapshotResult = {
    tabId, documentToken, url: tab?.url ?? '', title: tab?.title ?? '',
    nodes, tree, total: nodes.length, truncated,
  };
  return { ok: true, data };
}

// ---------------- 页面导航 ----------------

function navigateTab(tabId: number, url: string, timeoutMs: number): Promise<ContentResponse> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: ContentResponse) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(r);
    };
    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish({ ok: true, data: { tabId, url: tab?.url ?? url, navigated: true } });
      }
    };
    const timer = setTimeout(
      () => finish(err('TIMEOUT', `页面在 ${timeoutMs}ms 内未完成加载`, true)),
      timeoutMs,
    );
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch((e) => finish(err('NAVIGATION_FAILED', String(e))));
  });
}

// ---------------- 标签页管理 / 对话框 / 文件上传 ----------------

function waitTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') finish(); }).catch(finish);
  });
}

/** tabId -> 最近一个待处理 JS 对话框 */
const pendingDialogs = new Map<number, { type: string; message: string; defaultPrompt?: string }>();

async function handleDialog(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const accept = p.accept !== false;
  const promptText = p.promptText as string | undefined;
  const timeoutMs = (p.timeoutMs as number) ?? 5000;
  const r = await withDebugger(tabId, async (send) => {
    await send('Page.enable');
    // 已有待处理对话框（此前开启过调试会话时捕获）
    const existing = pendingDialogs.get(tabId);
    if (existing) {
      await send('Page.handleJavaScriptDialog', { accept, promptText });
      pendingDialogs.delete(tabId);
      return { handled: true, dialog: existing, accept };
    }
    // 等待新对话框出现
    const dialog = await new Promise<{ type: string; message: string; defaultPrompt?: string } | null>((resolve) => {
      let settled = false;
      const finish = (v: typeof dialog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(onEv);
        resolve(v);
      };
      const onEv = (source: chrome.debugger.Debuggee, method: string, params: any) => {
        if (source.tabId !== tabId || method !== 'Page.javascriptDialogOpening') return;
        const d = { type: params?.type ?? 'alert', message: params?.message ?? '', defaultPrompt: params?.defaultPrompt };
        pendingDialogs.set(tabId, d);
        finish(d);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      chrome.debugger.onEvent.addListener(onEv);
    });
    if (!dialog) return { handled: false, reason: 'timeout' };
    await send('Page.handleJavaScriptDialog', { accept, promptText });
    pendingDialogs.delete(tabId);
    return { handled: true, dialog, accept };
  });
  if (!r.ok) return { ok: false, error: { code: 'INTERNAL_ERROR', message: r.error.message } };
  return { ok: true, data: r.data };
}

async function uploadFile(tabId: number, p: Record<string, unknown>): Promise<ContentResponse> {
  const files = Array.isArray(p.files) ? (p.files as string[]) : p.file ? [String(p.file)] : [];
  if (files.length === 0) return err('INVALID_ARGUMENT', '需要 file 或 files（本机绝对路径）');
  if (!p.elementId && !p.selector) return err('INVALID_ARGUMENT', '需要 elementId 或 selector 定位 <input type=file>');
  const r = await withDebugger(tabId, async (send) => {
    await send('DOM.enable');
    const doc = await send('DOM.getDocument', { depth: -1, pierce: true });
    const root = doc.root.nodeId as number;
    let nodeId: number | undefined;
    let markedSelector: string | undefined;
    if (p.selector) {
      const q = await send('DOM.querySelector', { nodeId: root, selector: p.selector });
      nodeId = q.nodeId as number;
    } else {
      // elementId -> 内容脚本临时标记 -> 选择器查询
      const mark = await contentCommand(tabId, { type: 'mark_element', elementId: p.elementId });
      if (!mark.ok) throw new Error(mark.error?.message ?? '元素定位失败');
      markedSelector = (mark.data as { selector: string }).selector;
      const q = await send('DOM.querySelector', { nodeId: root, selector: markedSelector });
      nodeId = q.nodeId as number;
    }
    try {
      if (!nodeId) throw new Error('未找到文件输入元素');
      await send('DOM.setFileInputFiles', { files, nodeId });
      return { uploaded: files, count: files.length };
    } finally {
      if (markedSelector) await contentCommand(tabId, { type: 'unmark_element', selector: markedSelector }).catch(() => undefined);
    }
  });
  if (!r.ok) return { ok: false, error: { code: 'INTERNAL_ERROR', message: r.error.message } };
  return { ok: true, data: r.data };
}

// ---------------- 控制台采集 ----------------

async function startConsole(tabId: number): Promise<ContentResponse> {
  if (consoleBuffers.has(tabId)) return { ok: true, data: { tabId, alreadyActive: true } };
  const denied = await acquireDebugger(tabId, 'console');
  if (denied) return { ok: false, error: denied };
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
    await chrome.debugger.sendCommand({ tabId }, 'Log.enable');
  } catch (e) {
    await releaseDebugger(tabId, 'console');
    return err('INTERNAL_ERROR', `控制台启用失败：${e instanceof Error ? e.message : String(e)}`);
  }
  consoleBuffers.set(tabId, []);
  consoleSeq.set(tabId, 0);
  return { ok: true, data: { tabId, started: true } };
}

function readConsole(tabId: number, level: string | undefined, limit: number, sinceSeq: number): ContentResponse {
  const buf = consoleBuffers.get(tabId);
  if (!buf) return err('CONSOLE_NOT_STARTED', '该标签页未开启控制台采集，请先 console_start');
  const items = buf.filter((e) => (level ? e.level === level : true) && e.seq > sinceSeq);
  const page = items.slice(0, limit);
  const nextCursor = page.length ? String(page[page.length - 1].seq) : null;
  return { ok: true, data: { tabId, active: true, total: items.length, entries: page, nextCursor } };
}

async function stopConsole(tabId: number): Promise<ContentResponse> {
  const had = consoleBuffers.has(tabId);
  consoleBuffers.delete(tabId);
  consoleSeq.delete(tabId);
  await releaseDebugger(tabId, 'console');
  return { ok: true, data: { tabId, stopped: had } };
}

function normalizeLevel(l: string): ConsoleEntry['level'] {
  const map: Record<string, ConsoleEntry['level']> = {
    warning: 'warn', verbose: 'verbose', debug: 'debug', info: 'info', error: 'error', log: 'log',
  };
  return map[l] ?? 'log';
}

function pushConsole(tabId: number, entry: Omit<ConsoleEntry, 'seq'>): void {
  const buf = consoleBuffers.get(tabId);
  if (!buf) return;
  const seq = (consoleSeq.get(tabId) ?? 0) + 1;
  consoleSeq.set(tabId, seq);
  buf.push({ seq, ...entry });
  if (buf.length > MAX_CONSOLE_ENTRIES) buf.splice(0, buf.length - MAX_CONSOLE_ENTRIES);
}

function handleConsoleEvent(tabId: number, method: string, p: Record<string, any>): void {
  if (method === 'Runtime.consoleAPICalled') {
    const args = (p.args ?? []) as any[];
    const text = args
      .map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.unserializableValue ?? `[${a.type}]`)))
      .join(' ');
    const frame = p.stackTrace?.callFrames?.[0];
    pushConsole(tabId, {
      source: 'console', level: normalizeLevel(p.type ?? 'log'), text,
      url: frame?.url ?? null, lineNumber: frame?.lineNumber ?? null, timestamp: p.timestamp ?? Date.now(),
    });
  } else if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails ?? {};
    pushConsole(tabId, {
      source: 'exception', level: 'error',
      text: d.exception?.description ?? d.text ?? 'Uncaught exception',
      url: d.url ?? null, lineNumber: d.lineNumber ?? null, timestamp: p.timestamp ?? Date.now(),
    });
  } else if (method === 'Log.entryAdded') {
    const e = p.entry ?? {};
    pushConsole(tabId, {
      source: 'log', level: normalizeLevel(e.level ?? 'log'), text: e.text ?? '',
      url: e.url ?? null, lineNumber: e.lineNumber ?? null, timestamp: e.timestamp ?? Date.now(),
    });
  }
}

// ---------------- Popup 消息 ----------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const m = msg as { type: string; port?: number; payload?: unknown };
  // 内容脚本：页面无安装式适配器 -> 按需向主世界注入注入式定位适配器（方案 D 零侵入）
  if (m.type === 'ensure-locator') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) {
      sendResponse({ ok: false, message: '无法识别来源标签页' });
      return false;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      files: ['locator-main.js'],
      world: 'MAIN',
    })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) }));
    return true;
  }
  // 内容脚本：用户在页面上完成了一次选取 -> 转发给服务端缓存
  if (m.type === 'locator-pick') {
    const tabId = sender.tab?.id;
    if (tabId !== undefined) {
      sendEvent('locator-pick', { tabId, ...(m.payload as Record<string, unknown>) });
    }
    sendResponse({ ok: true });
    return false;
  }
  // 内容脚本：用户在对话面板发送了一条消息 -> 推入服务端用户消息队列
  if (m.type === 'chat-user-message') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) {
      sendResponse({ ok: false, message: '无法识别来源标签页' });
      return false;
    }
    const sent = sendEvent('user-message', { tabId, ...(m.payload as Record<string, unknown>) });
    sendResponse(sent ? { ok: true } : { ok: false, message: '本地 MCP 服务未连接（见扩展弹窗）' });
    return false;
  }
  // 内容脚本：查询本标签页授权态（决定 Dock 是否显示）
  if (m.type === 'content-auth-state') {
    const tabId = sender.tab?.id;
    void getAuthorizedTabs().then((tabs) => {
      sendResponse({ ok: true, authorized: tabId !== undefined && tabs.includes(tabId) });
    });
    return true;
  }
  // 内容脚本：⌥A 切换当前标签页授权
  if (m.type === 'content-auth-toggle') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) { sendResponse({ ok: false }); return false; }
    void (async () => {
      const tabs = await getAuthorizedTabs();
      const authorized = !tabs.includes(tabId);
      await chrome.storage.session.set({
        authorizedTabs: authorized ? [...tabs, tabId] : tabs.filter((t) => t !== tabId),
      });
      sendResponse({ ok: true, authorized });
    })();
    return true;
  }
  if (m.type === 'popup-chat-pick') {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) { sendResponse({ ok: false, message: '无活动标签页' }); return; }
      const r = await contentCommand(tab.id, { type: 'chat_pick', action: 'start' });
      sendResponse({ ok: r.ok, tabId: tab.id, error: r.error ?? null });
    })();
    return true;
  }
  // 内容脚本：选取面板点了「在编辑器中打开」-> 请求本地服务拉起编辑器
  if (m.type === 'open-editor') {
    void sendRequest('open_editor', (m.payload as Record<string, unknown>) ?? {})
      .then(sendResponse);
    return true;
  }
  if (m.type === 'popup-editor-info') {
    void sendRequest('editor_info').then(sendResponse);
    return true;
  }
  if (m.type === 'popup-editor-select') {
    void sendRequest('editor_select', { editor: (m as { editor?: string }).editor }).then(sendResponse);
    return true;
  }
  if (m.type === 'popup-pick') {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) { sendResponse({ ok: false, message: '无活动标签页' }); return; }
      const r = await contentCommand(tab.id, { type: 'locator_pick', action: 'start' });
      sendResponse({ ok: r.ok, tabId: tab.id, error: r.error ?? null });
    })();
    return true;
  }
  if (m.type === 'popup-status') {
    void (async () => {
      const { port, enabled } = await getSettings();
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      const authorizedTabs = await getAuthorizedTabs();
      sendResponse({
        state: connState,
        port,
        enabled,
        authorizedTabs,
        capturingTabs: [...captures.keys()],
        activeTabId: active?.id ?? null,
        activeTabAuthorized: active?.id !== undefined && authorizedTabs.includes(active.id),
      });
    })();
    return true;
  }
  // Popup：授权开关（对当前活动标签页取反）
  if (m.type === 'popup-auth-toggle') {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) { sendResponse({ ok: false }); return; }
      const tabs = await getAuthorizedTabs();
      const authorized = !tabs.includes(tab.id);
      await chrome.storage.session.set({
        authorizedTabs: authorized ? [...tabs, tab.id] : tabs.filter((t) => t !== tab.id),
      });
      sendResponse({ ok: true, tabId: tab.id, authorized });
    })();
    return true;
  }
  // Popup：清除痕迹并重置（本地存储 + 服务端缓存）
  if (m.type === 'popup-wipe') {
    void (async () => {
      const server = await sendRequest('wipe_data');
      await chrome.storage.session.remove('authorizedTabs');
      await chrome.storage.local.remove(['dockState', 'hotkeysEnabled']);
      await chrome.storage.local.set({ port: DEFAULT_PORT, enabled: true });
      ws?.close();
      ws = null;
      reconnectDelay = 1000;
      await connect();
      sendResponse({ ok: true, serverCleared: server.ok, serverError: server.error ?? null });
    })();
    return true;
  }
  if (m.type === 'popup-config') {
    void (async () => {
      await chrome.storage.local.set({ port: m.port || DEFAULT_PORT, enabled: true });
      ws?.close();
      ws = null;
      reconnectDelay = 1000;
      await connect();
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (m.type === 'popup-authorize') {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) { sendResponse({ ok: false }); return; }
      await authorizeTab(tab.id);
      sendResponse({ ok: true, tabId: tab.id });
    })();
    return true;
  }
  if (m.type === 'popup-disconnect') {
    void (async () => {
      await chrome.storage.local.set({ enabled: false });
      ws?.close();
      ws = null;
      sendResponse({ ok: true });
    })();
    return true;
  }
  return false;
});