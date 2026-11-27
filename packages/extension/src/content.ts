import type {
  ContentResponse,
  ElementRef,
  ElementSourceInfo,
  ImageItem,
  PresenceInfo,
  PresenceState,
  SourceLocation,
  ToolError,
  UserElementContext,
} from '@peek/protocol';
import {
  LOCATOR_MSG_REQ,
  LOCATOR_MSG_RES,
  LOCATOR_TARGET_ATTR,
  LOCATOR_MARK_ATTR,
} from '@peek/protocol';

declare global {
  interface Window {
    __peekInjected?: boolean;
  }
}

if (!window.__peekInjected) {
  window.__peekInjected = true;
  init();
}

function err(code: ToolError['code'], message: string): ContentResponse {
  return { ok: false, error: { code, message } };
}

function init(): void {
  const registry = new Map<string, Element>();
  let counter = 0;
  const documentToken = Math.random().toString(36).slice(2, 10);

  chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
    const r = req as Record<string, any>;
    handle(r)
      .then(sendResponse)
      .catch((e) => sendResponse(err('INTERNAL_ERROR', e instanceof Error ? e.message : String(e))));
    return true; // async sendResponse
  });

  // presence 心跳快照：更新标题栏状态徽章；挂断时追加系统气泡
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'presence') updatePresence(msg.payload as PresenceInfo);
  });

  // 心跳新鲜度兜底：12s 未更新按离线降级（正常由 background 在 WS 断开时推送 gone）
  setInterval(() => {
    if (!currentPresence || !chatPanelRoot()) return;
    if (currentPresence.state !== 'gone' && Date.now() - lastPresenceAt > 12_000) {
      currentPresence = { ...currentPresence, state: 'gone', reason: 'disconnected' };
      updatePresenceBadge(currentPresence);
    }
  }, 3_000);

  function resolveElement(r: Record<string, any>): { el: Element } | { error: ContentResponse } {
    if (r.elementId) {
      const el = registry.get(r.elementId as string);
      if (!el || !el.isConnected) {
        return { error: err('ELEMENT_STALE', '元素引用已失效（页面可能已导航或节点被移除），请重新 dom_query') };
      }
      return { el };
    }
    if (r.selector) {
      try {
        const el = document.querySelector(r.selector as string);
        if (!el) return { error: err('ELEMENT_NOT_FOUND', `选择器无匹配: ${r.selector}`) };
        return { el };
      } catch {
        return { error: err('SELECTOR_INVALID', `非法选择器: ${r.selector}`) };
      }
    }
    return { error: err('INVALID_ARGUMENT', '缺少 elementId 或 selector') };
  }

  async function handle(r: Record<string, any>): Promise<ContentResponse> {
    switch (r.type) {
      case 'ping':
        return { ok: true, data: { documentToken } };

      case 'page_info':
        return {
          ok: true,
          data: {
            title: document.title,
            url: location.href,
            readyState: document.readyState,
            viewport: {
              width: window.innerWidth,
              height: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio,
            },
            documentToken,
            timestamp: Date.now(),
          },
        };

      case 'page_html': {
        const doctype = document.doctype
          ? `<!DOCTYPE ${document.doctype.name}>`
          : '';
        return {
          ok: true,
          data: {
            html: doctype + document.documentElement.outerHTML,
            url: location.href,
            title: document.title,
          },
        };
      }

      case 'dom_query': {
        let nodes: NodeListOf<Element>;
        try {
          nodes = document.querySelectorAll(r.selector as string);
        } catch {
          return err('SELECTOR_INVALID', `非法选择器: ${r.selector}`);
        }
        const total = nodes.length;
        const offset = (r.offset as number) ?? 0;
        const limit = r.all ? ((r.limit as number) ?? 20) : 1;
        const picked = Array.from(nodes).slice(offset, offset + limit);
        const elements: ElementRef[] = picked.map((el) => {
          const elementId = `el_${++counter}`;
          registry.set(elementId, el);
          const ref: ElementRef = {
            elementId,
            tabId: 0, // background 侧不回填也无碍，服务端以命令参数为准
            documentToken,
            selector: r.selector as string,
            tagName: el.tagName.toLowerCase(),
            textPreview: (el.textContent ?? '').trim().slice(0, 80),
          };
          if (r.includeRect) {
            const b = el.getBoundingClientRect();
            ref.rect = { x: b.x, y: b.y, width: b.width, height: b.height };
          }
          return ref;
        });
        // 控制注册表大小
        if (registry.size > 3000) {
          const keys = [...registry.keys()].slice(0, 1000);
          keys.forEach((k) => registry.delete(k));
        }
        return { ok: true, data: { elements, total, offset, documentToken } };
      }

      case 'dom_read': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const el = resolved.el;
        const properties: string[] = r.properties ?? ['textContent'];
        const maxChars: number = r.maxChars ?? 20_000;
        const values: Record<string, unknown> = {};
        const truncatedProps: string[] = [];
        const allowed = new Set([
          'textContent', 'innerText', 'value', 'outerHTML', 'attributes', 'computedStyle',
        ]);
        for (const prop of properties) {
          if (!allowed.has(prop)) {
            values[prop] = null;
            truncatedProps.push(`${prop}(不在白名单)`);
            continue;
          }
          if (prop === 'attributes') {
            const attrs: Record<string, string> = {};
            for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
            values[prop] = attrs;
            continue;
          }
          if (prop === 'computedStyle') {
            const cs = getComputedStyle(el);
            const styles: string[] = r.styles ?? ['display', 'visibility', 'color', 'font-size'];
            const out: Record<string, string> = {};
            styles.forEach((s) => { out[s] = cs.getPropertyValue(s); });
            values[prop] = out;
            continue;
          }
          let v = (el as any)[prop];
          if (typeof v === 'string') {
            if (v.length > maxChars) {
              v = v.slice(0, maxChars);
              truncatedProps.push(prop);
            }
          } else if (v === undefined) {
            v = null;
          }
          values[prop] = v;
        }
        return { ok: true, data: { values, truncatedProps, documentToken } };
      }

      case 'dom_action': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const el = resolved.el as HTMLElement;
        const action = r.action as string;
        const urlBefore = location.href;
        if (action === 'click') {
          el.scrollIntoView({ block: 'center' });
          el.click();
        } else if (action === 'input') {
          const value = (r.value as string) ?? '';
          el.scrollIntoView({ block: 'center' });
          el.focus();
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const proto = el instanceof HTMLInputElement
              ? HTMLInputElement.prototype
              : HTMLTextAreaElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const next = r.clear === false ? el.value + value : value;
            setter?.call(el, next);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (el.isContentEditable) {
            if (r.clear !== false) el.textContent = '';
            el.textContent = (el.textContent ?? '') + value;
            el.dispatchEvent(new InputEvent('input', { bubbles: true }));
          } else {
            return err('INVALID_ARGUMENT', '该元素不支持输入（非 input/textarea/contenteditable）');
          }
        } else if (action === 'scroll') {
          el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        } else {
          return err('INVALID_ARGUMENT', `未知动作: ${action}`);
        }
        return {
          ok: true,
          data: { action, urlBefore, urlAfter: location.href, documentToken },
        };
      }

      case 'image_dom_list': {
        const items: ImageItem[] = [];
        const seen = new Set<string>();
        const push = (
          originalUrl: string, finalUrl: string, img: HTMLImageElement | null,
        ) => {
          if (!finalUrl || seen.has(finalUrl)) return;
          seen.add(finalUrl);
          const needsBrowser = finalUrl.startsWith('blob:') || finalUrl.startsWith('data:');
          items.push({
            imageId: '',
            source: ['dom'],
            pageUrl: location.href,
            originalUrl,
            finalUrl,
            alt: img?.alt || null,
            width: img ? img.clientWidth || null : null,
            height: img ? img.clientHeight || null : null,
            naturalWidth: img?.naturalWidth || null,
            naturalHeight: img?.naturalHeight || null,
            mimeType: null,
            requestId: null,
            availability: needsBrowser ? 'needs-browser' : 'fetchable',
          });
        };
        for (const img of Array.from(document.images)) {
          push(img.getAttribute('src') ?? '', img.currentSrc || img.src, img);
          const srcset = img.getAttribute('srcset');
          if (srcset) {
            for (const cand of srcset.split(',')) {
              const url = cand.trim().split(/\s+/)[0];
              if (url) push(url, new URL(url, location.href).href, img);
            }
          }
        }
        for (const source of Array.from(document.querySelectorAll('picture source[srcset]'))) {
          const srcset = source.getAttribute('srcset') ?? '';
          for (const cand of srcset.split(',')) {
            const url = cand.trim().split(/\s+/)[0];
            if (url) push(url, new URL(url, location.href).href, null);
          }
        }
        return { ok: true, data: { items, pageUrl: location.href } };
      }

      case 'fetch_blob': {
        const url = r.url as string;
        const res = await fetch(url);
        const blob = await res.blob();
        if (blob.size > 15 * 1024 * 1024) {
          return err('DOWNLOAD_FAILED', 'blob 超过 15MB 传输上限');
        }
        const buf = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < buf.length; i += CHUNK) {
          binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
        }
        return {
          ok: true,
          data: { base64: btoa(binary), mimeType: blob.type || null },
        };
      }

      // ---------------- 双向源码定位 ----------------

      case 'locator_probe': {
        const probe = await askAdapter('probe', {});
        if (!probe.ok) return { ok: false, error: probe.error };
        return { ok: true, data: probe.data };
      }

      case 'locator_from_element': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const marker = `t${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        resolved.el.setAttribute(LOCATOR_TARGET_ATTR, marker);
        const res = await askAdapter('resolveElement', { marker });
        resolved.el.removeAttribute(LOCATOR_TARGET_ATTR);
        if (!res.ok) return { ok: false, error: res.error };
        return { ok: true, data: { info: res.data, documentToken } };
      }

      case 'locator_from_source': {
        const marker = `m${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        const res = await askAdapter('resolveSource', {
          filePath: r.filePath,
          line: r.line,
          column: r.column,
          limit: r.limit ?? 20,
          marker,
        });
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data as {
          appId: string | null;
          matchLevel: 'EXACT' | 'COMPONENT' | 'NONE';
          scope: 'POSITION' | 'LINE' | 'FILE' | null;
          marks: Array<{ mark: string; source: SourceLocation }>;
          total: number;
          reason: string | null;
        };
        const matches: Array<{ element: ElementRef; source: SourceLocation }> = [];
        const highlightItems: Array<{ el: Element; label: string }> = [];
        for (const m of d.marks) {
          const el = document.querySelector(`[${LOCATOR_MARK_ATTR}="${m.mark}"]`);
          if (!el) continue;
          el.removeAttribute(LOCATOR_MARK_ATTR);
          const elementId = `el_${++counter}`;
          registry.set(elementId, el);
          const b = el.getBoundingClientRect();
          matches.push({
            element: {
              elementId,
              tabId: 0,
              documentToken,
              selector: `[${LOCATOR_MARK_ATTR}]`,
              tagName: el.tagName.toLowerCase(),
              textPreview: (el.textContent ?? '').trim().slice(0, 80),
              rect: { x: b.x, y: b.y, width: b.width, height: b.height },
            },
            source: m.source,
          });
          highlightItems.push({ el, label: `${m.source.filePath}:${m.source.line}` });
        }
        if (r.highlight !== false && highlightItems.length > 0) {
          drawHighlights(
            highlightItems,
            (r.highlightMs as number) ?? 30000,
            r.persistent === true,
          );
        }
        return {
          ok: true,
          data: {
            appId: d.appId,
            matchLevel: d.matchLevel,
            scope: d.scope,
            matchCount: matches.length,
            total: d.total,
            reason: d.reason,
            matches,
            documentToken,
          },
        };
      }

      case 'locator_pick': {
        const action = (r.action as string) ?? 'start';
        if (action === 'stop') {
          stopPick();
          return { ok: true, data: { picking: false } };
        }
        const probe = await askAdapter('probe', {});
        if (!probe.ok) return { ok: false, error: probe.error };
        startPick();
        return {
          ok: true,
          data: {
            picking: true,
            adapter: probe.data,
            hint: '在页面上点击目标元素即可定位源码；按 Esc 取消。',
          },
        };
      }

      case 'locator_highlight_clear': {
        clearHighlights();
        return { ok: true, data: { cleared: true } };
      }

      // 纯 DOM 按选择器高亮：不依赖适配器/fiber，任何页面可用
      case 'locator_highlight_selector': {
        const selector = r.selector as string | undefined;
        if (!selector) return err('INVALID_ARGUMENT', '缺少 selector');
        let nodes: Element[];
        try {
          nodes = Array.from(document.querySelectorAll(selector));
        } catch {
          return err('SELECTOR_INVALID', `非法选择器: ${selector}`);
        }
        const limit = (r.limit as number) ?? 20;
        const picked = nodes.slice(0, limit);
        const matches = picked.map((el, i) => {
          const elementId = `el_${++counter}`;
          registry.set(elementId, el);
          const b = el.getBoundingClientRect();
          return {
            elementId,
            tabId: 0,
            documentToken,
            selector,
            tagName: el.tagName.toLowerCase(),
            textPreview: (el.textContent ?? '').trim().slice(0, 80),
            rect: { x: b.x, y: b.y, width: b.width, height: b.height },
            index: i,
          };
        });
        if (r.highlight !== false && picked.length > 0) {
          drawHighlights(
            picked.map((el, i) => ({
              el,
              label: `${selector} · ${i + 1}/${picked.length}`,
            })),
            (r.highlightMs as number) ?? 30000,
            r.persistent === true,
          );
        }
        return {
          ok: true,
          data: { matchCount: matches.length, total: nodes.length, matches, documentToken },
        };
      }

      // ---------------- 用户元素对话（人 -> AI） ----------------

      case 'chat_pick': {
        const action = (r.action as string) ?? 'start';
        if (action === 'stop') {
          stopChatPick();
          return { ok: true, data: { chatPicking: false } };
        }
        startChatPick();
        return {
          ok: true,
          data: {
            chatPicking: true,
            hint: '点击页面元素打开对话面板，输入问题发送给 AI；按 Esc 取消。',
          },
        };
      }

      case 'chat_reply': {
        const delivered = appendChatBubble('ai', (r.text as string) ?? '');
        return { ok: true, data: { delivered } };
      }

      default:
        return err('INVALID_ARGUMENT', `未知内容脚本请求: ${r.type}`);
    }
  }

  // ---------------- 定位适配器桥（内容脚本隔离世界 <-> 页面主世界） ----------------

  let msgSeq = 0;
  function askAdapter(
    op: string,
    params: Record<string, unknown>,
    timeoutMs = 2000,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: ToolError }> {
    return new Promise((resolve) => {
      const id = `loc_${++msgSeq}_${Date.now()}`;
      const timer = setTimeout(() => {
        window.removeEventListener('message', listener);
        resolve({
          ok: false,
          error: {
            code: 'ADAPTER_NOT_FOUND',
            message:
              '页面未安装 Peek 定位适配器（或无响应）。React 18 项目需在开发入口调用 ' +
              'installPeekReactAdapter({ appId, rootDir })，且仅开发构建启用。',
          },
        });
      }, timeoutMs);
      const listener = (ev: MessageEvent): void => {
        if (ev.source !== window) return;
        const d = ev.data as Record<string, unknown> | null;
        if (!d || d[LOCATOR_MSG_RES] !== true || d.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener('message', listener);
        if (d.ok) {
          resolve({ ok: true, data: d.payload });
        } else {
          const e = d.payload as { code?: string; message?: string };
          resolve({
            ok: false,
            error: {
              code: (e?.code as ToolError['code']) ?? 'INTERNAL_ERROR',
              message: e?.message ?? '适配器返回未知错误',
            },
          });
        }
      };
      window.addEventListener('message', listener);
      window.postMessage({ [LOCATOR_MSG_REQ]: true, id, op, ...params }, '*');
    });
  }

  // ---------------- 高亮覆盖层 ----------------

  const OVERLAY_ID = '__peek_locator_overlay__';
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightPairs: Array<{ el: Element; box: HTMLDivElement }> = [];
  let highlightRaf: number | null = null;
  let highlightTracking = false;

  function overlayRoot(): HTMLDivElement {
    let root = document.getElementById(OVERLAY_ID) as HTMLDivElement | null;
    if (!root) {
      root = document.createElement('div');
      root.id = OVERLAY_ID;
      root.style.cssText =
        'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
      document.documentElement.appendChild(root);
    }
    return root;
  }

  // 框跟随元素：滚动/缩放/重渲染后按当前 rect 重算坐标，节点被移除则隐藏该框
  function repositionHighlights(): void {
    highlightRaf = null;
    for (const { el, box } of highlightPairs) {
      if (!el.isConnected) { box.style.display = 'none'; continue; }
      const b = el.getBoundingClientRect();
      box.style.display = '';
      box.style.left = `${b.x - 2}px`;
      box.style.top = `${b.y - 2}px`;
      box.style.width = `${b.width + 4}px`;
      box.style.height = `${b.height + 4}px`;
    }
  }

  function scheduleReposition(): void {
    if (highlightRaf == null) highlightRaf = requestAnimationFrame(repositionHighlights);
  }

  function startTracking(): void {
    if (highlightTracking) return;
    highlightTracking = true;
    window.addEventListener('scroll', scheduleReposition, true);
    window.addEventListener('resize', scheduleReposition);
  }

  function stopTracking(): void {
    if (!highlightTracking) return;
    highlightTracking = false;
    window.removeEventListener('scroll', scheduleReposition, true);
    window.removeEventListener('resize', scheduleReposition);
  }

  function clearHighlights(): void {
    if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
    if (highlightRaf != null) { cancelAnimationFrame(highlightRaf); highlightRaf = null; }
    stopTracking();
    highlightPairs = [];
    document.getElementById(OVERLAY_ID)?.remove();
  }

  function drawHighlights(
    items: Array<{ el: Element; label: string }>,
    ttlMs: number,
    persistent = false,
  ): void {
    clearHighlights();
    const root = overlayRoot();
    highlightPairs = items.map(({ el, label }) => {
      const box = document.createElement('div');
      box.style.cssText =
        'position:fixed;border:2px solid #7c5cff;border-radius:3px;background:rgba(124,92,255,.08);';
      const tag = document.createElement('div');
      tag.textContent = label;
      tag.style.cssText =
        'position:absolute;left:-2px;top:-22px;max-width:420px;overflow:hidden;' +
        'white-space:nowrap;text-overflow:ellipsis;background:#7c5cff;color:#fff;' +
        'font:11px/18px ui-monospace,Menlo,monospace;padding:0 6px;border-radius:3px 3px 3px 0;';
      box.appendChild(tag);
      root.appendChild(box);
      return { el, box };
    });
    repositionHighlights();
    startTracking();
    // persistent=true 时常驻，仅由 locator_highlight_clear 手动停止
    if (!persistent && ttlMs > 0) highlightTimer = setTimeout(clearHighlights, ttlMs);
  }

  // ---------------- 选取模式（页面 -> 源码） ----------------

  let picking = false;
  let hoverBox: HTMLDivElement | null = null;

  function pickOverlay(): HTMLDivElement {
    const root = overlayRoot();
    if (!hoverBox) {
      hoverBox = document.createElement('div');
      hoverBox.style.cssText =
        'position:fixed;border:2px solid #1f9d6b;border-radius:3px;' +
        'background:rgba(31,157,107,.08);transition:all .05s;';
      const tip = document.createElement('div');
      tip.id = '__peek_pick_tip__';
      tip.style.cssText =
        'position:absolute;left:-2px;bottom:-22px;background:#1f9d6b;color:#fff;' +
        'font:11px/18px ui-monospace,Menlo,monospace;padding:0 6px;border-radius:0 3px 3px 3px;' +
        'white-space:nowrap;';
      hoverBox.appendChild(tip);
      root.appendChild(hoverBox);
    }
    return hoverBox;
  }

  function onPickMove(ev: MouseEvent): void {
    const el = ev.target as Element | null;
    if (!el || el === hoverBox) return;
    const b = el.getBoundingClientRect();
    const box = pickOverlay();
    box.style.left = `${b.x - 2}px`;
    box.style.top = `${b.y - 2}px`;
    box.style.width = `${b.width + 4}px`;
    box.style.height = `${b.height + 4}px`;
    const tip = box.querySelector('#__peek_pick_tip__') as HTMLDivElement | null;
    if (tip) {
      const text = (el.textContent ?? '').trim().slice(0, 30);
      tip.textContent = `<${el.tagName.toLowerCase()}> ${text} · 点击定位源码 / Esc 取消`;
    }
  }

  async function onPickClick(ev: MouseEvent): Promise<void> {
    ev.preventDefault();
    ev.stopPropagation();
    const el = ev.target as Element | null;
    if (!el) return;
    const marker = `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    el.setAttribute(LOCATOR_TARGET_ATTR, marker);
    const res = await askAdapter('resolveElement', { marker });
    el.removeAttribute(LOCATOR_TARGET_ATTR);
    const elementId = `el_${++counter}`;
    registry.set(elementId, el);
    const b = el.getBoundingClientRect();
    const element: ElementRef = {
      elementId,
      tabId: 0,
      documentToken,
      selector: '',
      tagName: el.tagName.toLowerCase(),
      textPreview: (el.textContent ?? '').trim().slice(0, 80),
      rect: { x: b.x, y: b.y, width: b.width, height: b.height },
    };
    const info: ElementSourceInfo | null = res.ok ? (res.data as ElementSourceInfo) : null;
    stopPick();
    if (info?.primary) {
      drawHighlights(
        [{ el, label: `${info.primary.filePath}:${info.primary.line}` }],
        30000,
      );
      showPickPanel(el, info);
    }
    // 结果推送给 background -> 服务端缓存，供 source_get_pick 读取
    void chrome.runtime.sendMessage({
      type: 'locator-pick',
      payload: {
        pickedAt: Date.now(),
        url: location.href,
        element,
        info,
        error: res.ok ? null : res.error,
      },
    });
  }

  function onPickKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') stopPick();
  }

  // ---------------- 选取结果面板（在编辑器中打开） ----------------

  const PICK_PANEL_ID = '__peek_pick_panel__';

  /** 选取成功后在元素附近展示源码位置 + 「在编辑器中打开」；随高亮层一起清除 */
  function showPickPanel(el: Element, info: ElementSourceInfo): void {
    const primary = info.primary;
    if (!primary) return;
    document.getElementById(PICK_PANEL_ID)?.remove();
    const root = overlayRoot();
    const panel = document.createElement('div');
    panel.id = PICK_PANEL_ID;
    panel.style.cssText =
      'position:fixed;max-width:480px;pointer-events:auto;background:#1f2430;color:#e6e6e6;' +
      'border-radius:8px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.35);' +
      'font:12px/1.6 ui-monospace,Menlo,monospace;z-index:2147483647;';

    const title = document.createElement('div');
    title.style.cssText = 'word-break:break-all;margin-bottom:8px;color:#9fd3a8;';
    title.textContent = `${primary.filePath}:${primary.line}${primary.column ? `:${primary.column}` : ''}` +
      (primary.componentName ? `  <${primary.componentName}>` : '');
    panel.appendChild(title);

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;align-items:center;';
    const openBtn = document.createElement('button');
    openBtn.textContent = '在编辑器中打开';
    openBtn.style.cssText =
      'padding:4px 12px;border:0;border-radius:6px;background:#1f6feb;color:#fff;' +
      'cursor:pointer;font:12px/1.6 -apple-system,"PingFang SC",sans-serif;';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '关闭';
    closeBtn.style.cssText =
      'padding:4px 10px;border:1px solid #444c5e;border-radius:6px;background:transparent;' +
      'color:#aab2c0;cursor:pointer;font:12px/1.6 -apple-system,"PingFang SC",sans-serif;';
    row.appendChild(openBtn);
    row.appendChild(closeBtn);
    panel.appendChild(row);

    const status = document.createElement('div');
    status.style.cssText = 'margin-top:6px;color:#f0a0a0;word-break:break-all;display:none;';
    panel.appendChild(status);

    openBtn.addEventListener('click', () => {
      openBtn.disabled = true;
      openBtn.textContent = '打开中…';
      status.style.display = 'none';
      chrome.runtime.sendMessage({
        type: 'open-editor',
        payload: {
          appId: info.appId,
          filePath: primary.filePath,
          line: primary.line,
          column: primary.column,
        },
      }).then((r: { ok?: boolean; error?: { message?: string } } | undefined) => {
        if (r?.ok) {
          openBtn.textContent = '已打开 ✓';
          setTimeout(() => {
            openBtn.disabled = false;
            openBtn.textContent = '在编辑器中打开';
          }, 1500);
          return;
        }
        openBtn.disabled = false;
        openBtn.textContent = '重试打开';
        status.textContent = r?.error?.message ?? '打开失败：本地服务无响应';
        status.style.display = '';
      }).catch((e: unknown) => {
        openBtn.disabled = false;
        openBtn.textContent = '重试打开';
        status.textContent = e instanceof Error ? e.message : String(e);
        status.style.display = '';
      });
    });
    closeBtn.addEventListener('click', () => panel.remove());

    root.appendChild(panel);
    // 定位：优先元素下方，贴边时收回视口内
    const b = el.getBoundingClientRect();
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    let left = b.x;
    let top = b.bottom + 8;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, b.y - ph - 8);
    if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8);
    panel.style.left = `${Math.max(8, left)}px`;
    panel.style.top = `${top}px`;
  }

  function startPick(): void {
    if (picking) return;
    picking = true;
    clearHighlights();
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('click', onPickClick, true);
    document.addEventListener('keydown', onPickKey, true);
  }

  function stopPick(): void {
    if (!picking) return;
    picking = false;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
    hoverBox = null;
    clearHighlights();
  }

  // ---------------- 用户元素对话（人 -> AI 反向通道） ----------------

  const CHAT_PANEL_ID = '__peek_chat_panel__';
  const CHAT_HOVER_ID = '__peek_chat_hover__';
  const OUTER_HTML_LIMIT = 4000;

  let chatPicking = false;
  let chatHoverBox: HTMLDivElement | null = null;
  let chatContext: UserElementContext | null = null;

  // AI 会话在线状态（presence 心跳）
  let currentPresence: PresenceInfo | null = null;
  let lastPresenceAt = 0;

  /** 生成尽量稳定且唯一的 CSS 选择器：优先唯一 id，否则 nth-of-type 路径（最多 6 层） */
  function cssPath(el: Element): string {
    if (el.id) {
      const sel = `#${CSS.escape(el.id)}`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch { /* 非法 id 走路径 */ }
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.documentElement && parts.length < 6) {
      if (cur.id) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      let part = cur.tagName.toLowerCase();
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const current: Element = cur;
        const siblings = Array.from(parent.children).filter((c) => c.tagName === current.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function buildElementContext(el: Element): UserElementContext {
    const outer = el.outerHTML ?? '';
    const b = el.getBoundingClientRect();
    return {
      selector: cssPath(el),
      tagName: el.tagName.toLowerCase(),
      textPreview: (el.textContent ?? '').trim().slice(0, 120),
      outerHTML: outer.slice(0, OUTER_HTML_LIMIT),
      outerHTMLTruncated: outer.length > OUTER_HTML_LIMIT,
      rect: { x: b.x, y: b.y, width: b.width, height: b.height },
    };
  }

  function isChatUi(el: Element | null): boolean {
    if (!el) return false;
    const panel = document.getElementById(CHAT_PANEL_ID);
    return Boolean(panel && (panel === el || panel.contains(el)));
  }

  function chatOverlayBox(): HTMLDivElement {
    const root = overlayRoot();
    if (!chatHoverBox) {
      chatHoverBox = document.createElement('div');
      chatHoverBox.id = CHAT_HOVER_ID;
      chatHoverBox.style.cssText =
        'position:fixed;border:2px solid #1f6feb;border-radius:3px;' +
        'background:rgba(31,111,235,.08);transition:all .05s;';
      const tip = document.createElement('div');
      tip.style.cssText =
        'position:absolute;left:-2px;bottom:-22px;background:#1f6feb;color:#fff;' +
        'font:11px/18px ui-monospace,Menlo,monospace;padding:0 6px;border-radius:0 3px 3px 3px;' +
        'white-space:nowrap;';
      chatHoverBox.appendChild(tip);
      root.appendChild(chatHoverBox);
    }
    return chatHoverBox;
  }

  function onChatMove(ev: MouseEvent): void {
    const el = ev.target as Element | null;
    if (!el || isChatUi(el)) return;
    const b = el.getBoundingClientRect();
    const box = chatOverlayBox();
    box.style.left = `${b.x - 2}px`;
    box.style.top = `${b.y - 2}px`;
    box.style.width = `${b.width + 4}px`;
    box.style.height = `${b.height + 4}px`;
    const tip = box.firstElementChild as HTMLDivElement | null;
    if (tip) {
      const text = (el.textContent ?? '').trim().slice(0, 30);
      tip.textContent = `<${el.tagName.toLowerCase()}> ${text} · 点击开始对话 / Esc 取消`;
    }
  }

  function onChatClick(ev: MouseEvent): void {
    const el = ev.target as Element | null;
    if (isChatUi(el)) return; // 面板自身的点击不拦截
    ev.preventDefault();
    ev.stopPropagation();
    if (!el) return;
    const context = buildElementContext(el);
    stopChatPick();
    openChatPanel(context);
    drawHighlights([{ el, label: `对话目标 <${context.tagName}>` }], 4000);
  }

  function onChatKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') stopChatPick();
  }

  function startChatPick(): void {
    if (chatPicking) return;
    chatPicking = true;
    document.addEventListener('mousemove', onChatMove, true);
    document.addEventListener('click', onChatClick, true);
    document.addEventListener('keydown', onChatKey, true);
  }

  function stopChatPick(): void {
    if (!chatPicking) return;
    chatPicking = false;
    document.removeEventListener('mousemove', onChatMove, true);
    document.removeEventListener('click', onChatClick, true);
    document.removeEventListener('keydown', onChatKey, true);
    chatHoverBox = null;
    clearHighlights();
  }

  // ---------------- 浮动对话面板 ----------------

  const PANEL_SMALL = { w: 340, h: 300 };
  const PANEL_LARGE = { w: 560, h: 420 };
  const PANEL_MIN = { w: 280, h: 200 };
  const PANEL_MARGIN = 8;

  let chatPanelMode: 'small' | 'large' = 'small';

  function clamp(v: number, min: number, max: number): number {
    return Math.min(Math.max(v, min), max);
  }

  function chatPanelRoot(): HTMLDivElement | null {
    return document.getElementById(CHAT_PANEL_ID) as HTMLDivElement | null;
  }

  function closeChatPanel(): void {
    document.getElementById(CHAT_PANEL_ID)?.remove();
    chatContext = null;
    chatPanelMode = 'small';
  }

  function appendChatBubble(role: 'user' | 'ai' | 'system', text: string): boolean {
    const panel = chatPanelRoot();
    if (!panel) return false;
    const list = panel.querySelector('#__peek_chat_list__') as HTMLDivElement | null;
    if (!list) return false;
    const bubble = document.createElement('div');
    const styles: Record<typeof role, string> = {
      user: 'margin:6px 0 6px 32px;background:#1f6feb;color:#fff;',
      ai: 'margin:6px 32px 6px 0;background:#f0f3f6;color:#222;',
      system: 'margin:6px 0;background:transparent;color:#888;font-size:11px;text-align:center;',
    };
    bubble.style.cssText =
      styles[role] +
      'padding:6px 10px;border-radius:8px;font:12px/1.6 -apple-system,"PingFang SC",sans-serif;' +
      'white-space:pre-wrap;word-break:break-word;';
    bubble.textContent = text;
    list.appendChild(bubble);
    list.scrollTop = list.scrollHeight;
    return true;
  }

  const PRESENCE_UI: Record<PresenceState, { dot: string; label: string }> = {
    waiting: { dot: '#2da44e', label: 'AI 等待中' },
    idle: { dot: '#8b949e', label: 'AI 空闲' },
    gone: { dot: '#cf222e', label: 'AI 已结束' },
  };

  function updatePresenceBadge(info: PresenceInfo): void {
    const panel = chatPanelRoot();
    const badge = panel?.querySelector('#__peek_chat_presence__') as HTMLSpanElement | null;
    if (!badge) return;
    const ui = PRESENCE_UI[info.state];
    badge.textContent = '';
    const dot = document.createElement('span');
    dot.style.cssText =
      `width:7px;height:7px;border-radius:50%;background:${ui.dot};display:inline-block;`;
    const label = document.createElement('span');
    label.textContent = ui.label;
    badge.append(dot, label);
  }

  function updatePresence(info: PresenceInfo): void {
    const prev = currentPresence?.state;
    currentPresence = info;
    lastPresenceAt = Date.now();
    updatePresenceBadge(info);
    if (info.state === 'gone' && prev !== 'gone') {
      appendChatBubble(
        'system',
        info.reason === 'disconnected' ? '与本地 MCP 服务断开连接' : 'AI 已结束等待',
      );
    }
  }

  function refreshChatTarget(panel: HTMLDivElement): void {
    const target = panel.querySelector('#__peek_chat_target__') as HTMLDivElement | null;
    if (target && chatContext) {
      target.textContent = `<${chatContext.tagName}> ${chatContext.selector}`;
      target.title = chatContext.textPreview;
    }
  }

  async function sendChatMessage(text: string): Promise<void> {
    if (!chatContext) {
      appendChatBubble('system', '请先点击「重选元素」选择对话目标');
      return;
    }
    appendChatBubble('user', text);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'chat-user-message',
        payload: {
          url: location.href,
          title: document.title,
          text,
          element: chatContext,
          createdAt: Date.now(),
        },
      })) as { ok: boolean; message?: string } | undefined;
      if (!r?.ok) {
        appendChatBubble('system', `发送失败：${r?.message ?? '本地 MCP 服务未连接'}`);
      }
    } catch (e) {
      appendChatBubble('system', `发送失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 依据元素视口位置选一个不盖住元素的摆放位：下方 → 左侧 → 上方 → 右侧 */
  function placePanel(
    panel: HTMLDivElement,
    rect: UserElementContext['rect'],
    w: number,
    h: number,
  ): void {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const m = PANEL_MARGIN;
    const left = rect.x;
    const top = rect.y;
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    const candidates = [
      { x: clamp(left, m, vw - w - m), y: bottom + m }, // 下方
      { x: left - w - m, y: clamp(top, m, vh - h - m) }, // 左侧
      { x: clamp(left, m, vw - w - m), y: top - h - m }, // 上方
      { x: right + m, y: clamp(top, m, vh - h - m) }, // 右侧
    ];
    const fit = candidates.find(
      (c) => c.x >= m && c.y >= m && c.x + w <= vw - m && c.y + h <= vh - m,
    );
    const pos = fit ?? {
      x: clamp(left, m, vw - w - m),
      y: clamp(bottom + m, m, vh - h - m),
    };
    panel.style.left = `${pos.x}px`;
    panel.style.top = `${pos.y}px`;
  }

  function applyPanelSize(panel: HTMLDivElement, w: number, h: number): void {
    panel.style.width = `${w}px`;
    panel.style.height = `${h}px`;
    // 尺寸变化后把面板约束回视口内
    const curX = Number(panel.style.left.replace('px', '')) || PANEL_MARGIN;
    const curY = Number(panel.style.top.replace('px', '')) || PANEL_MARGIN;
    panel.style.left = `${clamp(curX, PANEL_MARGIN, window.innerWidth - w - PANEL_MARGIN)}px`;
    panel.style.top = `${clamp(curY, PANEL_MARGIN, window.innerHeight - h - PANEL_MARGIN)}px`;
  }

  /** 标题栏拖拽（按钮区不触发） */
  function attachDrag(panel: HTMLDivElement, header: HTMLDivElement): void {
    header.style.cursor = 'grab';
    header.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const baseX = panel.offsetLeft;
      const baseY = panel.offsetTop;
      e.preventDefault();
      const onMove = (ev: MouseEvent) => {
        const x = clamp(baseX + ev.clientX - startX, 0, window.innerWidth - panel.offsetWidth);
        const y = clamp(baseY + ev.clientY - startY, 0, window.innerHeight - panel.offsetHeight);
        panel.style.left = `${x}px`;
        panel.style.top = `${y}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  /** 右下角拉伸 */
  function attachResize(panel: HTMLDivElement): void {
    const handle = document.createElement('div');
    handle.style.cssText =
      'position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;' +
      'background:linear-gradient(135deg,transparent 50%,#c9d1d9 50%);' +
      'border-bottom-right-radius:10px;';
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const baseW = panel.offsetWidth;
      const baseH = panel.offsetHeight;
      const onMove = (ev: MouseEvent) => {
        const w = clamp(baseW + ev.clientX - startX, PANEL_MIN.w, window.innerWidth - 16);
        const h = clamp(baseH + ev.clientY - startY, PANEL_MIN.h, window.innerHeight - 16);
        panel.style.width = `${w}px`;
        panel.style.height = `${h}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    panel.appendChild(handle);
  }

  function openChatPanel(context: UserElementContext): void {
    const isNew = !chatPanelRoot();
    chatContext = context;
    let panel = chatPanelRoot();
    if (!panel) {
      panel = document.createElement('div');
      panel.id = CHAT_PANEL_ID;
      panel.style.cssText =
        'position:fixed;z-index:2147483647;display:flex;flex-direction:column;background:#fff;color:#222;' +
        'border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.18);overflow:hidden;' +
        'font:12px/1.6 -apple-system,"PingFang SC",sans-serif;pointer-events:auto;';
      applyPanelSize(panel, PANEL_SMALL.w, PANEL_SMALL.h);
      placePanel(panel, context.rect, PANEL_SMALL.w, PANEL_SMALL.h);

      const header = document.createElement('div');
      header.style.cssText =
        'display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #eaeef2;background:#f6f8fa;';
      const title = document.createElement('span');
      title.textContent = '元素对话 → AI';
      title.style.cssText = 'font-weight:600;font-size:12px;flex:none;';
      const presence = document.createElement('span');
      presence.id = '__peek_chat_presence__';
      presence.style.cssText =
        'flex:none;display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#57606a;';
      if (currentPresence) updatePresenceBadge(currentPresence);
      const target = document.createElement('div');
      target.id = '__peek_chat_target__';
      target.style.cssText =
        'flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;' +
        'color:#57606a;font:11px/1.6 ui-monospace,Menlo,monospace;';

      const toggle = document.createElement('button');
      toggle.title = '小窗 / 大窗切换';
      toggle.style.cssText =
        'flex:none;width:22px;height:22px;border:none;background:transparent;cursor:pointer;' +
        'font-size:14px;line-height:1;color:#57606a;';
      const renderToggle = () => {
        toggle.textContent = chatPanelMode === 'small' ? '⤢' : '⤡';
      };
      renderToggle();
      toggle.addEventListener('click', () => {
        chatPanelMode = chatPanelMode === 'small' ? 'large' : 'small';
        const s = chatPanelMode === 'small' ? PANEL_SMALL : PANEL_LARGE;
        applyPanelSize(panel!, s.w, s.h);
        renderToggle();
      });

      const repick = document.createElement('button');
      repick.textContent = '重选元素';
      repick.style.cssText =
        'flex:none;padding:2px 8px;border:1px solid #d0d7de;border-radius:5px;background:#fff;' +
        'cursor:pointer;font-size:11px;color:#222;';
      repick.addEventListener('click', () => startChatPick());
      const close = document.createElement('button');
      close.textContent = '×';
      close.style.cssText =
        'flex:none;width:22px;height:22px;border:none;background:transparent;cursor:pointer;' +
        'font-size:16px;line-height:1;color:#57606a;';
      close.addEventListener('click', () => closeChatPanel());
      header.append(title, presence, target, toggle, repick, close);

      const list = document.createElement('div');
      list.id = '__peek_chat_list__';
      list.style.cssText = 'flex:1;min-height:80px;overflow-y:auto;padding:6px 10px;';

      const inputRow = document.createElement('div');
      inputRow.style.cssText = 'display:flex;gap:6px;padding:8px 10px;border-top:1px solid #eaeef2;';
      const textarea = document.createElement('textarea');
      textarea.rows = 2;
      textarea.placeholder = '问问 AI 这个元素…（Enter 发送，Shift+Enter 换行）';
      textarea.style.cssText =
        'flex:1;resize:none;padding:6px 8px;border:1px solid #d0d7de;border-radius:6px;' +
        'font:12px/1.5 -apple-system,"PingFang SC",sans-serif;color:#222;background:#fff;box-sizing:border-box;';
      const send = document.createElement('button');
      send.textContent = '发送';
      send.style.cssText =
        'flex:none;align-self:flex-end;padding:6px 14px;border:none;border-radius:6px;' +
        'background:#1f6feb;color:#fff;cursor:pointer;font-size:12px;';
      const doSend = (): void => {
        const text = textarea.value.trim();
        if (!text) return;
        textarea.value = '';
        void sendChatMessage(text);
      };
      send.addEventListener('click', doSend);
      textarea.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          doSend();
        }
        ev.stopPropagation(); // 避免触发页面快捷键
      });
      inputRow.append(textarea, send);

      panel.append(header, list, inputRow);
      attachDrag(panel, header);
      attachResize(panel);
      document.documentElement.appendChild(panel);
      appendChatBubble('system', '消息将发送给正在等待的 AI 会话（wait_for_user_message）');
    } else if (!isNew) {
      appendChatBubble('system', `已切换目标元素: <${context.tagName}>`);
    }
    refreshChatTarget(panel);
    panel.querySelector('textarea')?.focus();
  }
}