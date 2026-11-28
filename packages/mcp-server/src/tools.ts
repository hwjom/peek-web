import { z } from 'zod';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  ElementSourceInfo,
  ErrorCode,
  ImageItem,
  PageRect,
  ScreenshotResult,
  SourceLocation,
  ToolResult,
} from '@peek/protocol';
import { EDITOR_IDS, maskHeaders } from '@peek/protocol';
import type { Bridge } from './bridge.js';
import type { CaptureStore, NetworkFilters, UserMessageStore } from './store.js';
import { exportImages, saveArtifact } from './files.js';
import type { PeekConfig } from './config.js';
import { saveConfig } from './config.js';
import { detectEditors, launchEditor, resolveWorkspacePath } from './editor.js';
import { correctInjectedLocation } from './lineguard.js';
import type { LineCorrection } from './lineguard.js';
import {
  extractCandidates, matchBody, isMatchableRequest, parseBodyJson, dedupeMatches,
} from './lineage.js';
import type { LineageMatch, LineageSkipped } from './lineage.js';

const DEFAULT_HTML_CHARS = 50_000;
const DEFAULT_BODY_CHARS = 30_000;
/** 内联截图体积上限（解码后字节）；超限改用 page_screenshot_export */
const INLINE_MAX_BYTES = 1_000_000;

function ok<T>(data: T, extra: Omit<Partial<ToolResult>, 'ok' | 'data'> = {}): ToolResult<T> {
  return { ok: true, data, ...extra };
}
function fail(code: ErrorCode, message: string): ToolResult {
  return { ok: false, error: { code, message } };
}
function toMcp(result: ToolResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    isError: !result.ok,
  };
}

export function registerTools(
  server: McpServer,
  bridge: Bridge,
  store: CaptureStore,
  config: PeekConfig,
  messages: UserMessageStore,
): void {
  const imageCache = store.imageCache;

  function resolveTab(tabId?: number): number | null {
    return tabId ?? store.selectedTabId;
  }
  function requireTab(tabId?: number): { tabId: number } | { err: ToolResult } {
    const t = resolveTab(tabId);
    if (t === null) {
      return {
        err: fail(
          'TAB_NOT_SELECTED',
          '未指定 tabId 且没有已选择标签页。先调用 browser_list_tabs，再 browser_select_tab。',
        ),
      };
    }
    return { tabId: t };
  }

  // ---------- 连接与标签页 ----------
  server.registerTool(
    'browser_status',
    {
      description: '查询 MCP 服务、WebSocket 桥与 Chrome 扩展的连接状态',
      inputSchema: {},
    },
    async () => toMcp(ok({ ...bridge.status(), selectedTabId: store.selectedTabId })),
  );

  server.registerTool(
    'browser_list_tabs',
    {
      description: '列出浏览器标签页（tabId、标题、URL、是否已授权/抓包中）',
      inputSchema: { windowId: z.number().optional().describe('只列指定窗口') },
    },
    async ({ windowId }) => {
      const r = await bridge.sendCommand('list_tabs', { windowId });
      return toMcp(r);
    },
  );

  server.registerTool(
    'browser_select_tab',
    {
      description:
        '设置后续工具的默认目标标签页（不切换浏览器焦点）。修改类操作仍需用户在扩展弹窗中授权该标签页。',
      inputSchema: { tabId: z.number().describe('目标标签页 ID') },
    },
    async ({ tabId }) => {
      const r = await bridge.sendCommand('list_tabs', {});
      if (!r.ok) return toMcp(r);
      const tabs = r.data as Array<{ tabId: number }>;
      if (!tabs.some((t) => t.tabId === tabId)) {
        return toMcp(fail('TAB_NOT_FOUND', `标签页 ${tabId} 不存在`));
      }
      store.selectedTabId = tabId;
      return toMcp(ok({ selectedTabId: tabId }));
    },
  );

  // ---------- 页面与 DOM ----------
  server.registerTool(
    'page_get_info',
    {
      description: '获取页面标题、URL、readyState、视口尺寸',
      inputSchema: { tabId: z.number().optional() },
    },
    async ({ tabId }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('page_info', { tabId: t.tabId }));
    },
  );

  server.registerTool(
    'page_get_html',
    {
      description:
        '获取当前动态 DOM 序列化 HTML（非服务器原始源码）。超长自动截断，可用 offset 续读或 saveToFile 落盘。',
      inputSchema: {
        tabId: z.number().optional(),
        offset: z.number().optional().describe('起始字符偏移，默认 0'),
        maxChars: z.number().optional().describe(`单次返回上限，默认 ${DEFAULT_HTML_CHARS}`),
        saveToFile: z.boolean().optional().describe('完整 HTML 保存为本机文件并返回路径'),
      },
    },
    async ({ tabId, offset = 0, maxChars = DEFAULT_HTML_CHARS, saveToFile }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('page_html', { tabId: t.tabId });
      if (!r.ok) return toMcp(r);
      const d = r.data as { html: string; url: string; title: string };
      if (saveToFile) {
        const artifact = saveArtifact(
          config.artifactsDir,
          `page-${t.tabId}-${Date.now()}.html`,
          d.html,
          'text/html',
        );
        return toMcp(
          ok({ url: d.url, title: d.title, totalChars: d.html.length }, { artifacts: [artifact] }),
        );
      }
      const slice = d.html.slice(offset, offset + maxChars);
      const truncated = offset + maxChars < d.html.length;
      return toMcp(
        ok(
          { url: d.url, title: d.title, html: slice, offset, totalChars: d.html.length },
          { truncated, nextCursor: truncated ? String(offset + maxChars) : null },
        ),
      );
    },
  );

  server.registerTool(
    'dom_query',
    {
      description:
        'CSS 选择器查询元素，返回 elementId 引用（页面导航后失效，需重查）。默认返回首个匹配。',
      inputSchema: {
        tabId: z.number().optional(),
        selector: z.string().describe('CSS 选择器'),
        all: z.boolean().optional().describe('返回全部匹配，默认 false'),
        limit: z.number().optional().describe('all=true 时单次上限，默认 20'),
        offset: z.number().optional(),
        includeRect: z.boolean().optional().describe('附带元素位置尺寸'),
      },
    },
    async ({ tabId, selector, all = false, limit = 20, offset = 0, includeRect }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('dom_query', {
          tabId: t.tabId, selector, all, limit, offset, includeRect,
        }),
      );
    },
  );

  server.registerTool(
    'dom_read',
    {
      description:
        '读取元素属性。properties 支持 textContent / innerText / value / outerHTML / attributes / computedStyle（配合 styles 指定样式名）。elementId 与 selector 二选一。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional(),
        selector: z.string().optional(),
        properties: z.array(z.string()).default(['textContent']),
        styles: z.array(z.string()).optional().describe('computedStyle 需要读取的 CSS 属性名'),
        maxChars: z.number().optional().describe('单属性字符串上限，默认 20000'),
      },
    },
    async ({ tabId, elementId, selector, properties, styles, maxChars = 20_000 }) => {
      if (!elementId && !selector) {
        return toMcp(fail('INVALID_ARGUMENT', 'elementId 与 selector 至少提供一个'));
      }
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('dom_read', {
          tabId: t.tabId, elementId, selector, properties, styles, maxChars,
        }),
      );
    },
  );

  server.registerTool(
    'dom_action',
    {
      description:
        '对元素执行 click / input / scroll / hover / select / focus / check。需授权。input 支持 clear 与追加；select 用 value（选项值/文本）或 index；check 用于 checkbox/radio（checked 默认 true）。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional().describe('元素引用，与 selector 二选一'),
        selector: z.string().optional().describe('CSS 选择器，与 elementId 二选一'),
        action: z.enum(['click', 'input', 'scroll', 'hover', 'select', 'focus', 'check']),
        value: z.string().optional().describe('input 文本 / select 选项值或文本'),
        index: z.number().optional().describe('select 选项下标'),
        clear: z.boolean().optional().describe('input 前清空，默认 true'),
        checked: z.boolean().optional().describe('check 目标态，默认 true'),
      },
    },
    async ({ tabId, elementId, selector, action, value, index, clear = true, checked }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('dom_action', {
          tabId: t.tabId, elementId, selector, action, value, index, clear, checked,
        }),
      );
    },
  );

  server.registerTool(
    'dom_drag',
    {
      description:
        'HTML5 拖拽：把源元素拖到目标元素（dragstart/dragover/drop/dragend，带 DataTransfer）。需授权。源/目标各用 elementId 或 selector 指定。',
      inputSchema: {
        tabId: z.number().optional(),
        sourceElementId: z.string().optional(),
        sourceSelector: z.string().optional(),
        targetElementId: z.string().optional(),
        targetSelector: z.string().optional(),
      },
    },
    async ({ tabId, sourceElementId, sourceSelector, targetElementId, targetSelector }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('drag_prepare', {
          tabId: t.tabId, sourceElementId, sourceSelector, targetElementId, targetSelector,
        }),
      );
    },
  );

  server.registerTool(
    'page_press_key',
    {
      description:
        '发送真实键盘事件（CDP Input，trusted）。可先聚焦 elementId/selector，再按 key 或 keys 序列（如 Enter/Tab/ArrowDown/Escape 或单字符）。需授权。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional().describe('先聚焦的元素'),
        selector: z.string().optional(),
        key: z.string().optional().describe('单个键，如 Enter / a / ArrowDown'),
        keys: z.array(z.string()).optional().describe('按键序列'),
      },
    },
    async ({ tabId, elementId, selector, key, keys }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('page_key', { tabId: t.tabId, elementId, selector, key, keys }),
      );
    },
  );

  server.registerTool(
    'page_mouse',
    {
      description:
        '真实鼠标事件（CDP Input，trusted）：click/dblclick/move/hover/down/up。坐标 x/y 为视口 CSS 像素，或用 elementId/selector 取元素中心。需授权。',
      inputSchema: {
        tabId: z.number().optional(),
        action: z.enum(['click', 'dblclick', 'move', 'hover', 'down', 'up']).optional().describe('默认 click'),
        x: z.number().optional().describe('视口 X（CSS 像素）'),
        y: z.number().optional().describe('视口 Y（CSS 像素）'),
        elementId: z.string().optional(),
        selector: z.string().optional(),
        button: z.enum(['left', 'right', 'middle']).optional().describe('默认 left'),
        clickCount: z.number().optional().describe('默认 1'),
      },
    },
    async ({ tabId, action, x, y, elementId, selector, button, clickCount }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('page_mouse', { tabId: t.tabId, action, x, y, elementId, selector, button, clickCount }),
      );
    },
  );

  // ---------- 标签页管理 ----------
  server.registerTool(
    'browser_open_tab',
    {
      description: '新建标签页并可选导航到 http(s) URL，等待加载完成，返回新 tabId。修改类（创建标签），不要求目标页授权。',
      inputSchema: {
        url: z.string().optional().describe('要打开的 http(s) 地址；省略则空白页'),
        active: z.boolean().optional().describe('是否前台激活，默认 true'),
        timeoutMs: z.number().optional().describe('等待加载上限，默认 20000'),
      },
    },
    async ({ url, active, timeoutMs }) =>
      toMcp(await bridge.sendCommand('tab_open', { url, active, timeoutMs }, (timeoutMs ?? 20_000) + 5000)),
  );

  server.registerTool(
    'browser_close_tab',
    {
      description: '关闭一个或多个标签页。修改类。',
      inputSchema: {
        tabId: z.number().optional(),
        tabIds: z.array(z.number()).optional().describe('批量关闭'),
      },
    },
    async ({ tabId, tabIds }) => toMcp(await bridge.sendCommand('tab_close', { tabId, tabIds })),
  );

  server.registerTool(
    'browser_activate_tab',
    {
      description: '激活并聚焦指定标签页（切换浏览器焦点）。修改类。',
      inputSchema: { tabId: z.number() },
    },
    async ({ tabId }) => toMcp(await bridge.sendCommand('tab_activate', { tabId })),
  );

  // ---------- 对话框 / 文件上传 ----------
  server.registerTool(
    'page_handle_dialog',
    {
      description:
        '处理 JS 对话框（alert/confirm/prompt/beforeunload）。accept 默认 true；prompt 可传 promptText。会短暂附加调试器；若对话框尚未出现，等待 timeoutMs（默认 5000）。读取/处理类，不要求授权。',
      inputSchema: {
        tabId: z.number().optional(),
        accept: z.boolean().optional().describe('确定/取消，默认 true'),
        promptText: z.string().optional().describe('prompt 输入文本'),
        timeoutMs: z.number().optional().describe('等待对话框出现上限，默认 5000'),
      },
    },
    async ({ tabId, accept, promptText, timeoutMs }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('page_handle_dialog', { tabId: t.tabId, accept, promptText, timeoutMs }, (timeoutMs ?? 5000) + 8000),
      );
    },
  );

  server.registerTool(
    'page_upload_file',
    {
      description:
        '向 <input type=file> 设置本机文件（CDP DOM.setFileInputFiles），触发 change。files 为本机绝对路径数组。需授权。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional(),
        selector: z.string().optional(),
        files: z.array(z.string()).optional().describe('本机绝对路径列表'),
        file: z.string().optional().describe('单个文件路径（与 files 二选一）'),
      },
    },
    async ({ tabId, elementId, selector, files, file }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('page_upload_file', { tabId: t.tabId, elementId, selector, files, file }),
      );
    },
  );

  server.registerTool(
    'page_reload',
    {
      description: '刷新页面并等待加载完成。会使旧 elementId 全部失效。需标签页授权。',
      inputSchema: {
        tabId: z.number().optional(),
        timeoutMs: z.number().optional().describe('等待加载上限，默认 20000'),
      },
    },
    async ({ tabId, timeoutMs = 20_000 }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(
        await bridge.sendCommand('page_reload', { tabId: t.tabId, timeoutMs }, timeoutMs + 5000),
      );
    },
  );

  // ---------- 网络抓包 ----------
  const filterShape = {
    urlContains: z.string().optional(),
    method: z.string().optional(),
    resourceType: z.string().optional().describe('如 XHR / Fetch / Document / Image'),
    statusMin: z.number().optional(),
    statusMax: z.number().optional(),
  };

  server.registerTool(
    'network_start',
    {
      description:
        '对标签页开启 CDP 抓包（会显示浏览器调试提示条）。需标签页授权。只观测不修改请求；必须从请求发生前开启。',
      inputSchema: {
        tabId: z.number().optional(),
        reload: z.boolean().optional().describe('开启后立即刷新页面以捕获首屏请求'),
      },
    },
    async ({ tabId, reload = false }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const existing = store.findActiveByTab(t.tabId);
      if (existing) {
        return toMcp(ok({ captureId: existing.captureId, alreadyActive: true }));
      }
      const captureId = `cap_${t.tabId}_${Date.now()}`;
      const r = await bridge.sendCommand('network_start', {
        tabId: t.tabId, captureId, reload,
      });
      if (!r.ok) return toMcp(r);
      store.create(captureId, t.tabId);
      return toMcp(ok({ captureId, tabId: t.tabId, reload }));
    },
  );

  server.registerTool(
    'network_list',
    {
      description: '分页列出已捕获请求摘要（不含正文）。正文用 network_get 按需读取。',
      inputSchema: {
        captureId: z.string(),
        ...filterShape,
        limit: z.number().optional().describe('默认 50'),
        cursor: z.string().optional().describe('上一页返回的 nextCursor'),
      },
    },
    async ({ captureId, limit = 50, cursor, ...filters }) => {
      const cap = store.get(captureId);
      if (!cap) return toMcp(fail('CAPTURE_NOT_FOUND', `抓包会话 ${captureId} 不存在`));
      const all = store.list(captureId, filters as NetworkFilters);
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + limit).map((r) => ({
        ...r,
        requestHeaders: maskHeaders(r.requestHeaders, false),
        responseHeaders: maskHeaders(r.responseHeaders, false),
      }));
      const next = start + limit < all.length ? String(start + limit) : null;
      return toMcp(
        ok(
          { captureId, active: cap.active, total: all.length, requests: page },
          { nextCursor: next },
        ),
      );
    },
  );

  server.registerTool(
    'network_get',
    {
      description:
        '读取单个请求详情：请求头、postData、响应头、响应体。敏感头默认脱敏（includeSensitive 需用户明确同意）。正文不可得时返回 BODY_UNAVAILABLE 等明确原因。',
      inputSchema: {
        captureId: z.string(),
        requestId: z.string(),
        includeRequestBody: z.boolean().optional().default(true),
        includeResponseBody: z.boolean().optional().default(true),
        includeSensitive: z.boolean().optional().default(false),
        maxChars: z.number().optional().describe(`文本正文单次上限，默认 ${DEFAULT_BODY_CHARS}`),
        saveToFile: z.boolean().optional().describe('完整正文落盘并返回文件路径'),
      },
    },
    async ({
      captureId, requestId, includeRequestBody, includeResponseBody,
      includeSensitive, maxChars = DEFAULT_BODY_CHARS, saveToFile,
    }) => {
      const cap = store.get(captureId);
      if (!cap) return toMcp(fail('CAPTURE_NOT_FOUND', `抓包会话 ${captureId} 不存在`));
      const summary = cap.requests.get(requestId);
      if (!summary) {
        return toMcp(fail('REQUEST_EVICTED', '请求不存在或已被滚动缓冲淘汰'));
      }
      const r = await bridge.sendCommand('network_get', {
        tabId: cap.tabId, captureId, requestId, includeRequestBody, includeResponseBody,
      });
      if (!r.ok) return toMcp(r);
      const d = r.data as {
        postData?: string | null;
        postDataError?: string | null;
        body?: string | null;
        base64Encoded?: boolean;
        bodyError?: string | null;
      };
      const warnings: string[] = [];
      const artifacts: ToolResult['artifacts'] = [];
      let requestBody: unknown = d.postData ?? null;
      if (d.postDataError) warnings.push(`请求体不可得: ${d.postDataError}`);
      let responseBody: string | null = null;
      let bodyTruncated = false;
      if (d.body != null) {
        if (d.base64Encoded) {
          const buf = Buffer.from(d.body, 'base64');
          const artifact = saveArtifact(
            config.artifactsDir,
            `body-${requestId.replace(/[^\w.-]/g, '_')}-${Date.now()}.bin`,
            buf,
            summary.mimeType ?? 'application/octet-stream',
          );
          artifacts.push(artifact);
          warnings.push('二进制正文已落盘，见 artifacts');
        } else if (saveToFile) {
          const artifact = saveArtifact(
            config.artifactsDir,
            `body-${requestId.replace(/[^\w.-]/g, '_')}-${Date.now()}.txt`,
            d.body,
            summary.mimeType ?? 'text/plain',
          );
          artifacts.push(artifact);
        } else {
          responseBody = d.body.slice(0, maxChars);
          bodyTruncated = d.body.length > maxChars;
          if (bodyTruncated) warnings.push('正文已截断，可用 saveToFile 获取完整内容');
        }
      } else if (d.bodyError) {
        warnings.push(`响应体不可得: ${d.bodyError}`);
      }
      // JSON 正文尝试结构化
      if (typeof requestBody === 'string' && summary.requestHeaders) {
        try { requestBody = JSON.parse(requestBody); } catch { /* 保留原文 */ }
      }
      let responseJson: unknown;
      if (responseBody && (summary.mimeType ?? '').includes('json')) {
        try { responseJson = JSON.parse(responseBody); } catch { /* 截断或非法 JSON */ }
      }
      return toMcp(
        ok(
          {
            summary: {
              ...summary,
              requestHeaders: maskHeaders(summary.requestHeaders, includeSensitive),
              responseHeaders: maskHeaders(summary.responseHeaders, includeSensitive),
            },
            requestBody,
            responseBody: responseJson ?? responseBody,
            responseBodyTruncated: bodyTruncated,
          },
          { warnings, artifacts, truncated: bodyTruncated },
        ),
      );
    },
  );

  server.registerTool(
    'network_stop',
    {
      description: '停止抓包并断开调试会话，已捕获摘要保留可查。',
      inputSchema: { captureId: z.string() },
    },
    async ({ captureId }) => {
      const cap = store.get(captureId);
      if (!cap) return toMcp(fail('CAPTURE_NOT_FOUND', `抓包会话 ${captureId} 不存在`));
      const r = await bridge.sendCommand('network_stop', { tabId: cap.tabId, captureId });
      store.markStopped(captureId, 'user-stop');
      if (!r.ok) {
        return toMcp(ok({ captureId, stopped: true, keptRequests: cap.requests.size }, {
          warnings: [r.error?.message ?? '扩展侧停止异常，会话已标记停止'],
        }));
      }
      return toMcp(ok({ captureId, stopped: true, keptRequests: cap.requests.size }));
    },
  );

  // ---------- 图片 ----------
  server.registerTool(
    'image_list',
    {
      description:
        '枚举页面图片：DOM（img/srcset/source）+ 可选网络抓包来源，按 URL 去重。只返回元数据。覆盖率限制见 PRD（跨域 iframe / Canvas 不保证）。',
      inputSchema: {
        tabId: z.number().optional(),
        captureId: z.string().optional().describe('合并该抓包会话中的网络图片'),
        minWidth: z.number().optional().describe('按自然宽度过滤（未知尺寸的保留）'),
        minHeight: z.number().optional(),
        urlContains: z.string().optional(),
        limit: z.number().optional().describe('默认 100'),
        cursor: z.string().optional(),
      },
    },
    async ({ tabId, captureId, minWidth, minHeight, urlContains, limit = 100, cursor }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('image_dom_list', { tabId: t.tabId });
      if (!r.ok) return toMcp(r);
      const domItems = (r.data as { items: ImageItem[]; pageUrl: string }).items;
      const byUrl = new Map<string, ImageItem>();
      for (const item of domItems) byUrl.set(item.finalUrl || item.originalUrl, item);

      const cap = captureId ? store.get(captureId) : store.findActiveByTab(t.tabId);
      if (cap) {
        for (const req of cap.requests.values()) {
          const isImage =
            (req.mimeType ?? '').startsWith('image/') ||
            req.resourceType === 'Image';
          if (!isImage) continue;
          const key = req.url;
          const existing = byUrl.get(key);
          if (existing) {
            if (!existing.source.includes('network')) existing.source.push('network');
            existing.requestId = existing.requestId ?? req.requestId;
            continue;
          }
          byUrl.set(key, {
            imageId: '',
            source: ['network'],
            pageUrl: '',
            originalUrl: req.url,
            finalUrl: req.url,
            alt: null, width: null, height: null,
            naturalWidth: null, naturalHeight: null,
            mimeType: req.mimeType,
            requestId: req.requestId,
            availability: 'fetchable',
          });
        }
      }
      let items = [...byUrl.values()];
      if (minWidth !== undefined) {
        items = items.filter((i) => i.naturalWidth === null || i.naturalWidth >= minWidth);
      }
      if (minHeight !== undefined) {
        items = items.filter((i) => i.naturalHeight === null || i.naturalHeight >= minHeight);
      }
      if (urlContains) {
        items = items.filter((i) => (i.finalUrl || i.originalUrl).includes(urlContains));
      }
      items.forEach((i, idx) => { i.imageId = `img_${idx + 1}`; });
      imageCache.set(t.tabId, items);
      const start = cursor ? Number(cursor) : 0;
      const page = items.slice(start, start + limit);
      const next = start + limit < items.length ? String(start + limit) : null;
      return toMcp(
        ok({ tabId: t.tabId, total: items.length, items: page }, { nextCursor: next }),
      );
    },
  );

  server.registerTool(
    'image_export',
    {
      description:
        '导出图片到本机目录，返回逐项结果与 manifest.json。imageIds 引用最近一次 image_list；默认不覆盖已有文件。需要登录态的远程图片可能下载失败并逐项标注原因。',
      inputSchema: {
        tabId: z.number().optional(),
        imageIds: z.array(z.string()).optional().describe('最近一次 image_list 的 imageId'),
        directory: z.string().describe('导出目录（绝对路径）'),
        overwrite: z.boolean().optional().default(false),
        maxFiles: z.number().optional().default(200),
      },
    },
    async ({ tabId, imageIds, directory, overwrite, maxFiles }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const cached = imageCache.get(t.tabId);
      if (!cached || cached.length === 0) {
        return toMcp(fail('INVALID_ARGUMENT', '请先调用 image_list 生成图片清单'));
      }
      const items = imageIds?.length
        ? cached.filter((i) => imageIds.includes(i.imageId))
        : cached;
      if (items.length === 0) {
        return toMcp(fail('INVALID_ARGUMENT', 'imageIds 未匹配到任何图片'));
      }
      const { results, manifestPath } = await exportImages({
        items, directory, overwrite, maxFiles, bridge, tabId: t.tabId,
      });
      const succeeded = results.filter((r) => r.success && r.filePath).length;
      const failed = results.filter((r) => !r.success).length;
      return toMcp(ok({ directory, succeeded, failed, results, manifestPath }));
    },
  );

  // ---------- 截图 / 快照 / 导航 / 等待 / 控制台 ----------

  interface ShotOpts {
    format?: 'png' | 'jpeg';
    quality?: number;
    fullPage?: boolean;
    /** 整页强制 CSS 像素（DPR1）控体积；仅内联截图传 true */
    cssPixel?: boolean;
    elementId?: string;
    selector?: string;
  }

  async function runScreenshot(tabId: number, opts: ShotOpts): Promise<ToolResult<ScreenshotResult>> {
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (opts.elementId || opts.selector) {
      const rr = await bridge.sendCommand('page_rect', {
        tabId, elementId: opts.elementId, selector: opts.selector,
      });
      if (!rr.ok) return rr as ToolResult<ScreenshotResult>;
      const rc = rr.data as PageRect;
      clip = { x: rc.x, y: rc.y, width: rc.width, height: rc.height, scale: 1 };
    }
    const r = await bridge.sendCommand('page_screenshot', {
      tabId,
      format: opts.format,
      quality: opts.quality,
      fullPage: opts.fullPage,
      cssPixel: opts.cssPixel,
      clip,
    });
    return r as ToolResult<ScreenshotResult>;
  }

  function shotMeta(d: ScreenshotResult, bytes: number) {
    return {
      tabId: d.tabId, url: d.url, title: d.title, format: d.format,
      fullPage: d.fullPage, width: d.width, height: d.height, bytes,
    };
  }

  server.registerTool(
    'page_screenshot',
    {
      description:
        '截取页面像素并以 base64 图片内联返回（给 AI 当轮看画面，主路径）。读取类免授权。支持视口 / 整页 fullPage / 元素 elementId|selector。整页按 DPR1 输出控体积；超过内联上限会报错，请改用 page_screenshot_export。',
      inputSchema: {
        tabId: z.number().optional(),
        format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
        quality: z.number().optional().describe('仅 jpeg，0-100，默认 80'),
        fullPage: z.boolean().optional(),
        elementId: z.string().optional().describe('元素截图，引用 dom_query 的 elementId'),
        selector: z.string().optional().describe('元素截图，CSS 选择器（与 elementId 二选一）'),
      },
    },
    async ({ tabId, format, quality, fullPage, elementId, selector }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await runScreenshot(t.tabId, {
        format, quality, fullPage, cssPixel: fullPage, elementId, selector,
      });
      if (!r.ok || !r.data) return toMcp(r);
      const d = r.data;
      const bytes = Buffer.from(d.base64, 'base64');
      if (bytes.byteLength > INLINE_MAX_BYTES) {
        return toMcp(fail(
          'SCREENSHOT_FAILED',
          `截图 ${bytes.byteLength} 字节超过内联上限 ${INLINE_MAX_BYTES}。请改用 page_screenshot_export 落盘，或缩小范围（视口 / 元素）。`,
        ));
      }
      return {
        content: [
          { type: 'image' as const, data: d.base64, mimeType: d.format === 'jpeg' ? 'image/jpeg' : 'image/png' },
          { type: 'text' as const, text: JSON.stringify(ok(shotMeta(d, bytes.byteLength))) },
        ],
        isError: false,
      };
    },
  );

  server.registerTool(
    'page_screenshot_export',
    {
      description:
        '截图落盘到本机目录，返回文件路径与元信息（留档 / 交付）。读取类免授权。整页保留原始 DPR。默认存产物目录，可用 directory 指定绝对路径。',
      inputSchema: {
        tabId: z.number().optional(),
        format: z.enum(['png', 'jpeg']).optional(),
        quality: z.number().optional(),
        fullPage: z.boolean().optional(),
        elementId: z.string().optional(),
        selector: z.string().optional(),
        directory: z.string().optional().describe('导出目录（绝对路径），默认产物目录'),
      },
    },
    async ({ tabId, format, quality, fullPage, elementId, selector, directory }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await runScreenshot(t.tabId, { format, quality, fullPage, elementId, selector });
      if (!r.ok || !r.data) return toMcp(r);
      const d = r.data;
      const bytes = Buffer.from(d.base64, 'base64');
      const mime = d.format === 'jpeg' ? 'image/jpeg' : 'image/png';
      const ext = d.format === 'jpeg' ? 'jpg' : 'png';
      const dir = directory ? resolve(directory) : config.artifactsDir;
      mkdirSync(dir, { recursive: true });
      const artifact = saveArtifact(dir, `screenshot-${t.tabId}-${Date.now()}.${ext}`, bytes, mime);
      return toMcp(ok(shotMeta(d, bytes.byteLength), { artifacts: [artifact] }));
    },
  );

  server.registerTool(
    'page_snapshot',
    {
      description:
        '一次调用获取整页 a11y 语义快照（role + name + ref 的缩进树），节点桥接回 elementId，可直接用于 dom_read / dom_action / 源码定位。读取类免授权。',
      inputSchema: {
        tabId: z.number().optional(),
        maxNodes: z.number().optional().describe('节点上限，默认 300'),
      },
    },
    async ({ tabId, maxNodes }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('page_snapshot', { tabId: t.tabId, maxNodes }));
    },
  );

  server.registerTool(
    'page_navigate',
    {
      description:
        '导航标签页到指定 http(s) URL 并等待加载完成。修改类，需先在扩展弹窗授权该标签页。',
      inputSchema: {
        tabId: z.number().optional(),
        url: z.string().describe('目标 http(s) 地址'),
        timeoutMs: z.number().optional().describe('加载等待上限，默认 20000'),
      },
    },
    async ({ tabId, url, timeoutMs }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('page_navigate', { tabId: t.tabId, url, timeoutMs }));
    },
  );

  server.registerTool(
    'page_wait_for',
    {
      description:
        '等待页面满足条件：selector 出现（visible/attached）或 text 出现在正文。读取类免授权。超时返回 TIMEOUT。',
      inputSchema: {
        tabId: z.number().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        state: z.enum(['visible', 'attached']).optional().describe('默认 visible'),
        timeoutMs: z.number().optional().describe('默认 10000'),
      },
    },
    async ({ tabId, selector, text, state, timeoutMs }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      if (!selector && !text) return toMcp(fail('INVALID_ARGUMENT', '需要 selector 或 text 之一'));
      return toMcp(await bridge.sendCommand('page_wait_for', { tabId: t.tabId, selector, text, state, timeoutMs }));
    },
  );

  server.registerTool(
    'console_start',
    {
      description:
        '开启标签页控制台采集（Runtime/Log 缓冲）。修改类，需授权。会显示 Chrome 调试提示条，与抓包可共存。',
      inputSchema: { tabId: z.number().optional() },
    },
    async ({ tabId }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('console_start', { tabId: t.tabId }));
    },
  );

  server.registerTool(
    'console_read',
    {
      description:
        '读取已采集的控制台条目（console / 异常 / 浏览器日志），可按 level 过滤、cursor 续读。需先 console_start。',
      inputSchema: {
        tabId: z.number().optional(),
        level: z.enum(['log', 'info', 'warn', 'error', 'debug', 'verbose']).optional(),
        limit: z.number().optional().describe('默认 100'),
        cursor: z.string().optional().describe('上次返回的 nextCursor（seq）'),
      },
    },
    async ({ tabId, level, limit, cursor }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('console_read', { tabId: t.tabId, level, limit, cursor }));
    },
  );

  server.registerTool(
    'console_stop',
    {
      description: '停止标签页控制台采集并释放调试会话（不影响仍在进行的抓包）。',
      inputSchema: { tabId: z.number().optional() },
    },
    async ({ tabId }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      return toMcp(await bridge.sendCommand('console_stop', { tabId: t.tabId }));
    },
  );

  // ---------- 双向源码定位 ----------

  function resolveWorkspace(
    appId: string | null,
    filePath: string,
  ): ReturnType<typeof resolveWorkspacePath> {
    return resolveWorkspacePath(config, appId, filePath);
  }

  function openInEditor(
    absolutePath: string, line: number, column: number | null, projectRoot: string | null,
  ) {
    return launchEditor({
      editor: config.editor,
      customCommand: config.editorCommand,
      absolutePath,
      line,
      column,
      projectRoot,
    });
  }

  server.registerTool(
    'workspace_register',
    {
      description:
        '注册 appId -> 项目根目录映射（持久化到 ~/.peek-web/config.json）。源码定位返回的项目相对路径据此解析为绝对路径并打开编辑器。微前端下主/子应用各注册一条。',
      inputSchema: {
        appId: z.string().describe('与页面适配器 installPeekReactAdapter({ appId }) 一致'),
        rootDir: z.string().describe('项目根目录绝对路径'),
      },
    },
    async ({ appId, rootDir }) => {
      if (!isAbsolute(rootDir)) {
        return toMcp(fail('INVALID_ARGUMENT', 'rootDir 必须是绝对路径'));
      }
      if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
        return toMcp(fail('WORKSPACE_NOT_FOUND', `目录不存在或不是文件夹: ${rootDir}`));
      }
      config.workspaces[appId] = rootDir;
      saveConfig(config);
      return toMcp(ok({ appId, rootDir, workspaces: config.workspaces }));
    },
  );

  server.registerTool(
    'workspace_list',
    {
      description: '列出已注册的工作区（appId -> 根目录）、当前编辑器与各编辑器在本机的可用性',
      inputSchema: {},
    },
    async () => toMcp(ok({
      workspaces: config.workspaces,
      editor: config.editor,
      editors: detectEditors(),
      editorCommand: config.editorCommand,
    })),
  );

  server.registerTool(
    'editor_set',
    {
      description:
        '查看/切换本机打开源码用的编辑器。内置预设：vscode、cursor、qoder、trae、webstorm（自动探测 CLI 与应用包路径）；' +
        'custom 使用 editorCommand 命令模板（占位符 {file} {line} {column}）。不传 editor 时仅返回当前配置与可用性。',
      inputSchema: {
        editor: z.enum(EDITOR_IDS as [string, ...string[]]).optional()
          .describe('目标编辑器预设；缺省仅查询'),
        editorCommand: z.string().optional()
          .describe('自定义命令模板，仅 editor=custom 时需要，如 \'my-ide --goto "{file}:{line}:{column}"\''),
      },
    },
    async ({ editor, editorCommand }) => {
      if (editor !== undefined) {
        config.editor = editor as PeekConfig['editor'];
        if (editorCommand !== undefined) config.editorCommand = editorCommand;
        if (config.editor === 'custom' && !config.editorCommand.trim()) {
          return toMcp(fail('INVALID_ARGUMENT', 'editor=custom 需要非空的 editorCommand 模板'));
        }
        saveConfig(config);
      }
      return toMcp(ok({
        editor: config.editor,
        editors: detectEditors(),
        editorCommand: config.editorCommand,
      }));
    },
  );

  server.registerTool(
    'source_open_editor',
    {
      description:
        '在本机编辑器打开源码位置。给 appId+filePath(+line/column) 时按路径打开；' +
        '只给 tabId 时打开该标签页最近一次页面选取（source_pick_start / 扩展弹窗选取）的定位结果。',
      inputSchema: {
        tabId: z.number().optional().describe('缺省时使用最近一次选取所在标签页'),
        appId: z.string().optional().describe('与 filePath 搭配使用；缺省尝试取最近选取的 appId'),
        filePath: z.string().optional().describe('项目相对路径（如 src/components/StatusTag.tsx）或磁盘绝对路径（注入式定位结果）'),
        line: z.number().optional().describe('1 起始行号，默认 1'),
        column: z.number().optional().describe('1 起始列号，默认 1'),
      },
    },
    async ({ tabId, appId, filePath, line, column }) => {
      let targetAppId = appId ?? null;
      let targetFile = filePath ?? null;
      let targetLine = line ?? 1;
      let targetColumn = column ?? null;
      if (!targetFile) {
        const t = resolveTab(tabId);
        const pick = t !== null ? store.lastPicks.get(t) : undefined;
        if (!pick?.info?.primary) {
          return toMcp(fail(
            'INVALID_ARGUMENT',
            '未提供 filePath，且该标签页没有可用的选取结果。先页面选取，或显式传 appId+filePath。',
          ));
        }
        targetAppId = targetAppId ?? pick.info.appId;
        targetFile = pick.info.primary.filePath;
        targetLine = line ?? pick.info.primary.line;
        targetColumn = column ?? pick.info.primary.column;
      }
      const ws = resolveWorkspace(targetAppId, targetFile);
      if (!ws.absolutePath || !ws.workspaceRoot) {
        return toMcp(fail('WORKSPACE_NOT_FOUND', ws.warning ?? '工作区未注册，无法打开编辑器'));
      }
      if (!existsSync(ws.absolutePath)) {
        return toMcp(fail('INVALID_ARGUMENT', ws.warning ?? `文件不存在: ${ws.absolutePath}`));
      }
      // 注入式绝对路径：打开前同样走行号兜底
      let openLine = targetLine;
      let openColumn = targetColumn;
      let lineCorrection: LineCorrection | null = null;
      if (isAbsolute(targetFile)) {
        const ctxTab = resolveTab(tabId);
        let pageUrl: string | null = null;
        if (ctxTab !== null) {
          const pi = await bridge.sendCommand('page_info', { tabId: ctxTab });
          pageUrl = pi.ok ? ((pi.data as { url?: string }).url ?? null) : null;
        }
        lineCorrection = await correctInjectedLocation({
          pageUrl,
          absolutePath: ws.absolutePath,
          workspaceRoot: ws.workspaceRoot,
          line: targetLine,
          column: targetColumn,
        });
        openLine = lineCorrection.line;
        openColumn = lineCorrection.column;
      }
      const editor = await openInEditor(ws.absolutePath, openLine, openColumn, ws.workspaceRoot);
      if (!editor.launched) {
        return toMcp(fail('EDITOR_LAUNCH_FAILED', editor.error ?? '编辑器启动失败'));
      }
      return toMcp(ok(
        { editor, absolutePath: editor.absolutePath, lineCorrection },
        { warnings: lineCorrection?.warning ? [lineCorrection.warning] : [] },
      ));
    },
  );

  server.registerTool(
    'source_locate',
    {
      description:
        '页面 -> 源码：定位元素对应的源码位置。页面已安装适配器走精确模式；未安装时扩展自动注入注入式适配器（业务代码零改动，仅限 React 18 开发构建）。返回证据等级 EXACT/COMPONENT/UNRESOLVED、父组件链与工作区绝对路径；openEditor=true 时在本机编辑器打开对应行。无法定位时如实返回 UNRESOLVED，不猜测。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional().describe('dom_query 返回的引用'),
        selector: z.string().optional().describe('CSS 选择器（与 elementId 二选一）'),
        openEditor: z.boolean().optional().default(false),
      },
    },
    async ({ tabId, elementId, selector, openEditor }) => {
      if (!elementId && !selector) {
        return toMcp(fail('INVALID_ARGUMENT', 'elementId 与 selector 至少提供一个'));
      }
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('locator_from_element', {
        tabId: t.tabId, elementId, selector,
      });
      if (!r.ok) return toMcp(r);
      const { info } = r.data as { info: ElementSourceInfo };
      const warnings: string[] = [];
      if (info.evidence === 'UNRESOLVED' || !info.primary) {
        return toMcp(ok(
          {
            resolved: false,
            evidence: 'UNRESOLVED',
            reason: info.reason ?? 'NO_SOURCE_MAPPING',
            componentChain: info.componentChain,
          },
          { warnings: ['该节点没有可用的源码映射（可能来自未注入源码信息的依赖库），不做猜测'] },
        ));
      }
      const ws = resolveWorkspace(info.appId, info.primary.filePath);
      if (ws.warning) warnings.push(ws.warning);
      // 注入式（绝对路径）：行号无前置校准，按 sourcemap/磁盘校验兜底；安装式不经过这里
      let source = info.primary;
      let lineCorrection: LineCorrection | null = null;
      if (isAbsolute(info.primary.filePath) && ws.absolutePath) {
        const pi = await bridge.sendCommand('page_info', { tabId: t.tabId });
        const pageUrl = pi.ok ? ((pi.data as { url?: string }).url ?? null) : null;
        lineCorrection = await correctInjectedLocation({
          pageUrl,
          absolutePath: ws.absolutePath,
          workspaceRoot: ws.workspaceRoot,
          line: info.primary.line,
          column: info.primary.column,
        });
        if (lineCorrection.warning) warnings.push(lineCorrection.warning);
        source = { ...info.primary, line: lineCorrection.line, column: lineCorrection.column };
      }
      let editor: Awaited<ReturnType<typeof openInEditor>> | null = null;
      if (openEditor) {
        if (!ws.absolutePath || !ws.workspaceRoot) {
          return toMcp(fail('WORKSPACE_NOT_FOUND', ws.warning ?? '工作区未注册，无法打开编辑器'));
        }
        editor = await openInEditor(ws.absolutePath, source.line, source.column, ws.workspaceRoot);
        if (!editor.launched) {
          warnings.push(`编辑器打开失败: ${editor.error}（可用 editor_set 切换编辑器或调整自定义命令）`);
        }
      }
      return toMcp(ok(
        {
          resolved: true,
          evidence: info.evidence,
          appId: ws.appId ?? info.appId,
          source,
          absolutePath: ws.absolutePath,
          componentChain: info.componentChain,
          lineCorrection,
          editor,
        },
        { warnings },
      ));
    },
  );

  server.registerTool(
    'source_find_elements',
    {
      description:
        '源码 -> 页面：按文件与行列反查当前页面真实渲染的节点并高亮（需开发态适配器）。循环渲染一对多时全部返回；文件在映射中但位置未渲染返回 POSITION_NOT_RENDERED，文件无映射返回 FILE_NOT_IN_MAPPING，不高亮无关元素。',
      inputSchema: {
        tabId: z.number().optional(),
        filePath: z.string().describe('项目相对路径，如 src/components/StatusTag.tsx'),
        line: z.number().optional().describe('1 起始行号；缺省时匹配整个文件'),
        column: z.number().optional().describe('1 起始列号；与 line 同时提供时精确匹配'),
        highlight: z.boolean().optional().default(true).describe('在页面上框出命中节点'),
        highlightMs: z.number().optional().describe('高亮持续时间，默认 30000；persistent=true 时忽略'),
        persistent: z.boolean().optional().default(false).describe('true 时常驻高亮，直到调用 highlight_stop；框会跟随滚动/重渲染'),
        limit: z.number().optional().describe('单次返回上限，默认 20'),
      },
    },
    async ({ tabId, filePath, line, column, highlight, highlightMs, persistent, limit = 20 }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('locator_from_source', {
        tabId: t.tabId, filePath, line, column, highlight, highlightMs, persistent, limit,
      });
      if (!r.ok) return toMcp(r);
      const d = r.data as {
        appId: string | null;
        matchLevel: 'EXACT' | 'COMPONENT' | 'NONE';
        scope: string | null;
        matchCount: number;
        total: number;
        reason: string | null;
        matches: Array<{ element: unknown; source: SourceLocation }>;
      };
      if (d.matchLevel === 'NONE') {
        return toMcp(ok({
          resolved: false,
          matchLevel: 'NONE',
          reason: d.reason,
          matchCount: 0,
          matches: [],
        }, {
          warnings: [
            d.reason === 'POSITION_NOT_RENDERED'
              ? '该文件有渲染节点，但指定行列当前未渲染（条件分支/未挂载/行号漂移），未高亮任何元素'
              : '该文件不在当前页面源码映射中（可能未被此页面引用或非渲染代码），未高亮任何元素',
          ],
        }));
      }
      const warnings: string[] = [];
      if (d.matchLevel === 'COMPONENT') {
        warnings.push('按组件级源码命中（节点自身无精确 JSX 位置），高亮范围可能大于目标表达式');
      }
      if (d.total > d.matchCount) {
        warnings.push(`共 ${d.total} 个命中节点，本次返回 ${d.matchCount} 个，可用 limit 调整`);
      }
      return toMcp(ok(
        {
          resolved: true,
          appId: d.appId,
          matchLevel: d.matchLevel,
          scope: d.scope,
          matchCount: d.matchCount,
          total: d.total,
          matches: d.matches,
        },
        { warnings },
      ));
    },
  );

  server.registerTool(
    'highlight_by_selector',
    {
      description:
        '按 CSS 选择器高亮页面节点（纯 DOM 操作，无需开发态适配器，任何页面/生产页/非 React 页均可用）。用于精确圈出某个或某类具体元素，与 source_find_elements 互补：后者按源码位置命中该位置渲染出的全部实例，本工具按选择器 targeting 具体节点（如列表中的某一行）。返回命中节点引用与位置。',
      inputSchema: {
        tabId: z.number().optional(),
        selector: z.string().describe('CSS 选择器，如 .order-row:first-child'),
        highlight: z.boolean().optional().default(true).describe('在页面上框出命中节点'),
        highlightMs: z.number().optional().describe('高亮持续时间，默认 30000；persistent=true 时忽略'),
        persistent: z.boolean().optional().default(false).describe('true 时常驻高亮，直到调用 highlight_stop；框会跟随滚动/重渲染'),
        limit: z.number().optional().describe('单次返回上限，默认 20'),
      },
    },
    async ({ tabId, selector, highlight, highlightMs, persistent, limit = 20 }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('locator_highlight_selector', {
        tabId: t.tabId, selector, highlight, highlightMs, persistent, limit,
      });
      if (!r.ok) return toMcp(r);
      const d = r.data as { matchCount: number; total: number; matches: unknown[] };
      const warnings: string[] = [];
      if (d.matchCount === 0) warnings.push(`选择器无匹配: ${selector}`);
      if (d.total > d.matchCount) {
        warnings.push(`共 ${d.total} 个匹配，本次返回 ${d.matchCount} 个，可用 limit 调整`);
      }
      return toMcp(ok(
        { matchCount: d.matchCount, total: d.total, matches: d.matches },
        { warnings },
      ));
    },
  );

  server.registerTool(
    'highlight_stop',
    {
      description:
        '停止当前标签页的所有高亮（清除覆盖层）。用于结束 persistent 常驻高亮，或提前取消定时高亮。',
      inputSchema: { tabId: z.number().optional() },
    },
    async ({ tabId }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('locator_highlight_clear', { tabId: t.tabId });
      return toMcp(r);
    },
  );

  server.registerTool(
    'source_pick_start',
    {
      description:
        '开启/关闭页面选取模式：用户点击页面元素即完成一次源码定位（结果用 source_get_pick 读取）。也可由用户在扩展弹窗点「选取元素」触发。Esc 取消。',
      inputSchema: {
        tabId: z.number().optional(),
        action: z.enum(['start', 'stop']).optional().default('start'),
      },
    },
    async ({ tabId, action }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('locator_pick', { tabId: t.tabId, action });
      return toMcp(r);
    },
  );

  server.registerTool(
    'source_get_pick',
    {
      description:
        '读取最近一次页面选取的定位结果（元素引用 + 源码位置 + 父组件链）。尚无选取时返回 pick=null。',
      inputSchema: { tabId: z.number().optional() },
    },
    async ({ tabId }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const pick = store.lastPicks.get(t.tabId) ?? null;
      if (!pick) {
        return toMcp(ok({ pick: null }, {
          warnings: ['该标签页还没有选取结果。先 source_pick_start 或让用户在扩展弹窗点「选取元素」，然后在页面上点击目标。'],
        }));
      }
      const warnings: string[] = [];
      let absolutePath: string | null = null;
      if (pick.info?.primary) {
        const ws = resolveWorkspace(pick.info.appId, pick.info.primary.filePath);
        absolutePath = ws.absolutePath;
        if (ws.warning) warnings.push(ws.warning);
      }
      return toMcp(ok({ pick: { ...pick, element: { ...pick.element, tabId: t.tabId }, absolutePath } }, { warnings }));
    },
  );

  // ---------- 元素数据血缘（元素 -> 接口字段 -> 源码） ----------
  server.registerTool(
    'element_lineage',
    {
      description:
        '元素数据血缘：读取元素渲染文本，提取候选值（货币/千分位/百分数自动还原数值），在抓包会话的 JSON 响应叶子中匹配来源字段（返回 url + JSONPath + 匹配类型 + 置信度分），并给出该元素的源码位置与父组件链，形成「元素 → 接口字段 → 源码」证据链。读取类免授权。接口段需要抓包会话（缺省用该标签页活动抓包，可显式传 captureId）；未开抓包/无匹配/正文不可得均如实标注，不猜测。小整数（0/1/2…）命中区分度低，已降权并提示。',
      inputSchema: {
        tabId: z.number().optional(),
        elementId: z.string().optional().describe('dom_query 返回的引用'),
        selector: z.string().optional().describe('CSS 选择器（与 elementId 二选一）'),
        captureId: z.string().optional().describe('抓包会话；缺省用该标签页当前活动抓包'),
        value: z.string().optional().describe('手动指定要匹配的文本（缺省读元素 textContent）'),
        maxRequests: z.number().optional().describe('最多拉取多少个响应正文做匹配，默认 30（按时间倒序）'),
        limit: z.number().optional().describe('返回命中上限，默认 20'),
        openEditor: z.boolean().optional().default(false).describe('源码段解析成功时在本机编辑器打开'),
      },
    },
    async ({ tabId, elementId, selector, captureId, value, maxRequests = 30, limit = 20, openEditor }) => {
      if (!elementId && !selector) {
        return toMcp(fail('INVALID_ARGUMENT', 'elementId 与 selector 至少提供一个'));
      }
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const warnings: string[] = [];

      // 1) 元素文本
      let text = value ?? '';
      if (value === undefined) {
        const r = await bridge.sendCommand('dom_read', {
          tabId: t.tabId, elementId, selector, properties: ['textContent'], maxChars: 2000,
        });
        if (!r.ok) return toMcp(r);
        const d = r.data as { values: { textContent?: string | null } };
        text = d.values.textContent ?? '';
      }
      const candidates = extractCandidates(text);
      if (candidates.length === 0) {
        warnings.push('元素文本为空或无可提取的候选值，接口匹配段跳过；可用 value 参数手动指定要匹配的文本');
      }

      // 2) 接口段：抓包 JSON 叶子匹配
      let cap = null as ReturnType<typeof store.get> | null;
      if (captureId) {
        cap = store.get(captureId) ?? null;
        if (!cap) return toMcp(fail('CAPTURE_NOT_FOUND', `抓包会话 ${captureId} 不存在`));
      } else {
        cap = store.findActiveByTab(t.tabId) ?? null;
      }
      let scannedRequests = 0;
      let matchableTotal = 0;
      const skipped: LineageSkipped[] = [];
      let allMatches: LineageMatch[] = [];
      if (!cap) {
        warnings.push('该标签页没有可用的抓包会话，接口段缺失。先 network_start（必要时 reload=true）再重新触发数据加载');
      } else if (candidates.length > 0) {
        const reqs = [...cap.requests.values()]
          .filter(isMatchableRequest)
          .sort((a, b) => b.startTime - a.startTime);
        matchableTotal = reqs.length;
        for (const req of reqs.slice(0, Math.max(1, maxRequests))) {
          scannedRequests++;
          const r = await bridge.sendCommand('network_get', {
            tabId: cap.tabId, captureId: cap.captureId, requestId: req.requestId,
            includeRequestBody: false, includeResponseBody: true,
          });
          if (!r.ok) {
            skipped.push({ requestId: req.requestId, url: req.url, reason: r.error?.message ?? '正文获取失败' });
            continue;
          }
          const d = r.data as { body?: string | null; base64Encoded?: boolean; bodyError?: string | null };
          if (d.bodyError || d.body == null) {
            skipped.push({ requestId: req.requestId, url: req.url, reason: d.bodyError ?? '正文不可得' });
            continue;
          }
          if (d.base64Encoded) {
            skipped.push({ requestId: req.requestId, url: req.url, reason: '二进制正文，非 JSON' });
            continue;
          }
          const json = parseBodyJson(d.body);
          if (json === null) {
            skipped.push({ requestId: req.requestId, url: req.url, reason: '非 JSON 正文或超出解析上限' });
            continue;
          }
          allMatches.push(...matchBody(json, candidates, req));
        }
        if (matchableTotal > scannedRequests) {
          warnings.push(`可匹配请求共 ${matchableTotal} 个，本次按时间倒序扫描 ${scannedRequests} 个，可用 maxRequests 调整`);
        }
        if (skipped.length > 0) {
          warnings.push(`${skipped.length} 个请求正文不可得已跳过，逐项原因见 network.skipped`);
        }
      }
      const deduped = dedupeMatches(allMatches).sort((a, b) => b.score - a.score);
      const matches = deduped.slice(0, Math.max(1, limit));
      if (deduped.some((m) => m.matchType === 'PLAIN_NUMBER' && m.score <= 15)) {
        warnings.push('存在小整数裸数值命中，区分度低（任何响应都可能出现 0/1/2），仅供参考');
      }
      if (cap && candidates.length > 0 && deduped.length === 0) {
        warnings.push('已扫描的响应中没有匹配到候选值：数据可能来自抓包前的请求、WebSocket、或前端本地计算');
      }

      // 3) 源码段：复用页面 -> 源码定位
      let source: Record<string, unknown>;
      const lr = await bridge.sendCommand('locator_from_element', {
        tabId: t.tabId, elementId, selector,
      });
      if (!lr.ok) {
        source = { resolved: false, reason: 'LOCATOR_FAILED' };
        warnings.push(`源码定位失败: ${lr.error?.message ?? '未知错误'}（接口段结果不受影响）`);
      } else {
        const { info } = lr.data as { info: ElementSourceInfo };
        if (info.evidence === 'UNRESOLVED' || !info.primary) {
          source = {
            resolved: false,
            evidence: 'UNRESOLVED',
            reason: info.reason ?? 'NO_SOURCE_MAPPING',
            componentChain: info.componentChain,
          };
          warnings.push('该节点没有可用的源码映射（非开发态 React / 依赖库节点），不做猜测');
        } else {
          const ws = resolveWorkspace(info.appId, info.primary.filePath);
          if (ws.warning) warnings.push(ws.warning);
          let src = info.primary;
          let lineCorrection: LineCorrection | null = null;
          if (isAbsolute(info.primary.filePath) && ws.absolutePath) {
            const pi = await bridge.sendCommand('page_info', { tabId: t.tabId });
            const pageUrl = pi.ok ? ((pi.data as { url?: string }).url ?? null) : null;
            lineCorrection = await correctInjectedLocation({
              pageUrl,
              absolutePath: ws.absolutePath,
              workspaceRoot: ws.workspaceRoot,
              line: info.primary.line,
              column: info.primary.column,
            });
            if (lineCorrection.warning) warnings.push(lineCorrection.warning);
            src = { ...info.primary, line: lineCorrection.line, column: lineCorrection.column };
          }
          let editor: Awaited<ReturnType<typeof openInEditor>> | null = null;
          if (openEditor) {
            if (!ws.absolutePath || !ws.workspaceRoot) {
              warnings.push(ws.warning ?? '工作区未注册，无法打开编辑器');
            } else {
              editor = await openInEditor(ws.absolutePath, src.line, src.column, ws.workspaceRoot);
              if (!editor.launched) {
                warnings.push(`编辑器打开失败: ${editor.error}（可用 editor_set 切换编辑器）`);
              }
            }
          }
          source = {
            resolved: true,
            evidence: info.evidence,
            appId: ws.appId ?? info.appId,
            source: src,
            absolutePath: ws.absolutePath,
            componentChain: info.componentChain,
            lineCorrection,
            editor,
          };
        }
      }

      return toMcp(ok(
        {
          element: { tabId: t.tabId, elementId: elementId ?? null, selector: selector ?? null, textPreview: text.slice(0, 200) },
          candidates,
          network: {
            captureId: cap?.captureId ?? null,
            matchableTotal,
            scannedRequests,
            skipped,
            totalMatches: deduped.length,
            matches,
          },
          source,
        },
        { warnings, truncated: deduped.length > matches.length },
      ));
    },
  );

  // ---------- 用户元素对话（人 -> AI 反向通道） ----------
  server.registerTool(
    'wait_for_user_message',
    {
      description:
        '长轮询等待用户从页面发来的消息（人 -> AI 反向通道）。用户在扩展弹窗点「元素对话」，在页面上点击目标元素后于浮动面板中输入并发送；消息包含页面 URL/标题、用户文本与元素上下文（selector、outerHTML 截断、位置）。有积压立即返回；超时返回 messages=[] 且 timedOut=true，继续调用本工具即可持续等待。收到消息后可用现有工具读取/操作页面，并用 reply_to_user 把回复展示到页面面板。',
      inputSchema: {
        timeoutSec: z.number().optional().default(60).describe('等待上限秒数，默认 60，范围 1~180'),
      },
    },
    async ({ timeoutSec }, extra: { signal: AbortSignal }) => {
      const ms = Math.min(Math.max(timeoutSec ?? 60, 1), 180) * 1000;
      const { messages: list, reason } = await messages.wait(ms, extra.signal);
      return toMcp(ok({
        messages: list,
        reason,
        timedOut: reason === 'timeout',
        aborted: reason === 'aborted',
        pendingCount: messages.pendingCount,
      }));
    },
  );

  server.registerTool(
    'user_message_status',
    {
      description:
        '只读查看用户消息队列积压情况（不消费消息）：返回待取走消息数与最近若干条消息摘要。用于确认是否有用户消息尚未被 wait_for_user_message 取走。',
      inputSchema: {
        limit: z.number().optional().describe('返回最近条数，默认 20'),
      },
    },
    async ({ limit = 20 }) => {
      const { pendingCount, recent } = messages.peek(limit);
      return toMcp(ok({ pendingCount, recent }));
    },
  );

  server.registerTool(
    'reply_to_user',
    {
      description:
        '把 AI 的回复文本推送到页面浮动对话面板（配合 wait_for_user_message 形成对话闭环）。面板已关闭时 delivered=false，内容不会展示，此时应直接在 AI 客户端会话中回复。',
      inputSchema: {
        tabId: z.number().optional(),
        text: z.string().describe('回复文本，展示在页面对话面板中'),
      },
    },
    async ({ tabId, text }) => {
      const t = requireTab(tabId);
      if ('err' in t) return toMcp(t.err);
      const r = await bridge.sendCommand('chat_reply', { tabId: t.tabId, text });
      if (!r.ok) return toMcp(r);
      const d = r.data as { delivered: boolean };
      const warnings: string[] = [];
      if (!d.delivered) warnings.push('页面对话面板未打开，回复未展示；请在 AI 客户端会话中回复用户');
      return toMcp(ok({ delivered: d.delivered }, { warnings }));
    },
  );
}