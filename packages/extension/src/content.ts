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
    // 推送类消息（presence / 投递回执）不走 handle 的应答通道
    if (r?.type === 'presence') {
      updatePresence(r.payload as PresenceInfo);
      return false;
    }
    if (r?.type === 'chat_message_status') {
      const p = r.payload as { clientMsgIds?: string[] };
      (p.clientMsgIds ?? []).forEach((id) => setMsgStatus(id, 'received'));
      return false;
    }
    if (r?.type === 'auth_state') {
      dockAuthorized = Boolean((r.payload as { authorized?: boolean })?.authorized);
      applyDockAuth();
      return false;
    }
    handle(r)
      .then(sendResponse)
      .catch((e) => sendResponse(err('INTERNAL_ERROR', e instanceof Error ? e.message : String(e))));
    return true; // async sendResponse
  });

  // 心跳新鲜度兜底：12s 未更新降级为 unknown（中性，不判死；gone 只由显式挂断事件触发）
  setInterval(() => {
    if (!currentPresence || !chatPanelRoot()) return;
    if (currentPresence.state !== 'gone' && currentPresence.state !== 'unknown'
      && Date.now() - lastPresenceAt > 12_000) {
      currentPresence = { ...currentPresence, state: 'unknown', reason: null };
      applyPresenceBadge();
    }
  }, 3_000);

  function resolveElement(r: Record<string, any>): { el: Element } | { error: ContentResponse } {
    if (r.elementId) {
      const node = registry.get(r.elementId as string);
      if (!node || !node.isConnected) {
        return { error: err('ELEMENT_STALE', '元素引用已失效（页面可能已导航或节点被移除），请重新 dom_query') };
      }
      return { el: node };
    }
    if (r.selector) {
      try {
        const node = document.querySelector(r.selector as string);
        if (!node) return { error: err('ELEMENT_NOT_FOUND', `选择器无匹配: ${r.selector}`) };
        return { el: node };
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
        const elements: ElementRef[] = picked.map((node) => {
          const elementId = `el_${++counter}`;
          registry.set(elementId, node);
          const ref: ElementRef = {
            elementId,
            tabId: 0,
            documentToken,
            selector: r.selector as string,
            tagName: node.tagName.toLowerCase(),
            textPreview: (node.textContent ?? '').trim().slice(0, 80),
          };
          if (r.includeRect) {
            const b = node.getBoundingClientRect();
            ref.rect = { x: b.x, y: b.y, width: b.width, height: b.height };
          }
          return ref;
        });
        if (registry.size > 3000) {
          const keys = [...registry.keys()].slice(0, 1000);
          keys.forEach((k) => registry.delete(k));
        }
        return { ok: true, data: { elements, total, offset, documentToken } };
      }

      case 'dom_read': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const node = resolved.el;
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
            for (const a of Array.from(node.attributes)) attrs[a.name] = a.value;
            values[prop] = attrs;
            continue;
          }
          if (prop === 'computedStyle') {
            const cs = getComputedStyle(node);
            const styles: string[] = r.styles ?? ['display', 'visibility', 'color', 'font-size'];
            const out: Record<string, string> = {};
            styles.forEach((s) => { out[s] = cs.getPropertyValue(s); });
            values[prop] = out;
            continue;
          }
          let v = (node as any)[prop];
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
        const node = resolved.el as HTMLElement;
        const action = r.action as string;
        const urlBefore = location.href;
        if (action === 'click') {
          node.scrollIntoView({ block: 'center' });
          node.click();
        } else if (action === 'input') {
          const value = (r.value as string) ?? '';
          node.scrollIntoView({ block: 'center' });
          node.focus();
          if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
            const proto = node instanceof HTMLInputElement
              ? HTMLInputElement.prototype
              : HTMLTextAreaElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const next = r.clear === false ? node.value + value : value;
            setter?.call(node, next);
            node.dispatchEvent(new Event('input', { bubbles: true }));
            node.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (node.isContentEditable) {
            if (r.clear !== false) node.textContent = '';
            node.textContent = (node.textContent ?? '') + value;
            node.dispatchEvent(new InputEvent('input', { bubbles: true }));
          } else {
            return err('INVALID_ARGUMENT', '该元素不支持输入（非 input/textarea/contenteditable）');
          }
        } else if (action === 'scroll') {
          node.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        } else if (action === 'hover') {
          node.scrollIntoView({ block: 'center' });
          const b = node.getBoundingClientRect();
          const cx = b.x + b.width / 2;
          const cy = b.y + b.height / 2;
          const init = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };
          node.dispatchEvent(new PointerEvent('pointerover', init));
          node.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false }));
          node.dispatchEvent(new MouseEvent('mouseover', init));
          node.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }));
          node.dispatchEvent(new MouseEvent('mousemove', init));
        } else if (action === 'select') {
          if (!(node instanceof HTMLSelectElement)) {
            return err('INVALID_ARGUMENT', 'select 动作仅适用于 <select> 元素');
          }
          node.scrollIntoView({ block: 'center' });
          node.focus();
          const opts = Array.from(node.options);
          let idx = -1;
          if (r.value !== undefined) {
            const want = String(r.value);
            idx = opts.findIndex((o) => o.value === want || o.text === want || o.label === want);
          } else if (r.index !== undefined) {
            idx = Number(r.index);
          }
          if (idx < 0 || idx >= opts.length) {
            return err('INVALID_ARGUMENT', `未找到匹配选项（value/index 无命中），共 ${opts.length} 项`);
          }
          node.selectedIndex = idx;
          node.dispatchEvent(new Event('input', { bubbles: true }));
          node.dispatchEvent(new Event('change', { bubbles: true }));
          return {
            ok: true,
            data: {
              action, selectedIndex: idx, selectedValue: opts[idx].value,
              selectedText: opts[idx].text, urlBefore, urlAfter: location.href, documentToken,
            },
          };
        } else if (action === 'focus') {
          node.scrollIntoView({ block: 'center' });
          node.focus();
        } else if (action === 'check') {
          if (!(node instanceof HTMLInputElement) || (node.type !== 'checkbox' && node.type !== 'radio')) {
            return err('INVALID_ARGUMENT', 'check 动作仅适用于 checkbox / radio');
          }
          const want = r.checked !== false;
          if (node.checked !== want) node.click();
        } else {
          return err('INVALID_ARGUMENT', `未知动作: ${action}`);
        }
        return {
          ok: true,
          data: { action, urlBefore, urlAfter: location.href, documentToken },
        };
      }

      case 'drag_prepare': {
        const src = resolveElement({ elementId: r.sourceElementId, selector: r.sourceSelector });
        if ('error' in src) return src.error;
        const dst = resolveElement({ elementId: r.targetElementId, selector: r.targetSelector });
        if ('error' in dst) return dst.error;
        const source = src.el as HTMLElement;
        const target = dst.el as HTMLElement;
        source.scrollIntoView({ block: 'center' });
        const dt = new DataTransfer();
        const fire = (type: string, el: HTMLElement, cx: number, cy: number) => {
          const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: cx, clientY: cy });
          el.dispatchEvent(ev);
        };
        const sb = source.getBoundingClientRect();
        const tb = target.getBoundingClientRect();
        const sx = sb.x + sb.width / 2, sy = sb.y + sb.height / 2;
        const tx = tb.x + tb.width / 2, ty = tb.y + tb.height / 2;
        fire('dragstart', source, sx, sy);
        fire('dragenter', target, tx, ty);
        fire('dragover', target, tx, ty);
        fire('drop', target, tx, ty);
        fire('dragend', source, sx, sy);
        return {
          ok: true,
          data: {
            dragged: true,
            sourceRect: { x: sb.x + window.scrollX, y: sb.y + window.scrollY, width: sb.width, height: sb.height },
            targetRect: { x: tb.x + window.scrollX, y: tb.y + window.scrollY, width: tb.width, height: tb.height },
            documentToken,
          },
        };
      }

      case 'page_wait_for': {
        const timeoutMs = (r.timeoutMs as number) ?? 10_000;
        const selector = r.selector as string | undefined;
        const text = r.text as string | undefined;
        const state = (r.state as string) ?? 'visible';
        if (!selector && !text) return err('INVALID_ARGUMENT', '需要 selector 或 text 之一');
        const start = Date.now();
        const check = (): boolean => {
          if (selector) {
            let node: Element | null = null;
            try { node = document.querySelector(selector); } catch { return false; }
            if (!node) return false;
            if (state === 'attached') return true;
            const b = node.getBoundingClientRect();
            const style = window.getComputedStyle(node);
            return b.width > 0 && b.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
          }
          return (document.body?.innerText ?? '').includes(text as string);
        };
        if (check()) return { ok: true, data: { matched: true, elapsedMs: Date.now() - start, documentToken } };
        const matched = await new Promise<boolean>((resolve) => {
          let done = false;
          const finish = (v: boolean) => {
            if (done) return;
            done = true;
            observer.disconnect();
            clearTimeout(timer);
            resolve(v);
          };
          const observer = new MutationObserver(() => { if (check()) finish(true); });
          observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
          const timer = setTimeout(() => finish(false), timeoutMs);
        });
        if (!matched) return err('TIMEOUT', `等待 ${timeoutMs}ms 未满足条件（selector=${selector ?? ''} text=${text ?? ''}）`);
        return { ok: true, data: { matched: true, elapsedMs: Date.now() - start, documentToken } };
      }

      case 'page_rect': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const b = resolved.el.getBoundingClientRect();
        return {
          ok: true,
          data: { x: b.x + window.scrollX, y: b.y + window.scrollY, width: b.width, height: b.height, documentToken },
        };
      }

      case 'element_viewport_rect': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const el = resolved.el as HTMLElement;
        // CDP 鼠标事件只在视口内命中，先把元素滚动到视口中央再取坐标
        el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const b = el.getBoundingClientRect();
        return { ok: true, data: { x: b.x, y: b.y, width: b.width, height: b.height, documentToken } };
      }

      case 'mark_element': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const node = resolved.el as HTMLElement;
        const token = `pkup_${++counter}_${Date.now()}`;
        node.setAttribute('data-peek-upload', token);
        return { ok: true, data: { selector: `[data-peek-upload="${token}"]`, documentToken } };
      }

      case 'unmark_element': {
        const sel = r.selector as string | undefined;
        if (sel) {
          document.querySelectorAll(sel).forEach((n) => n.removeAttribute('data-peek-upload'));
        } else {
          document.querySelectorAll('[data-peek-upload]').forEach((n) => n.removeAttribute('data-peek-upload'));
        }
        return { ok: true, data: { cleaned: true } };
      }

      case 'snapshot_collect': {
        const map: Record<string, string> = {};
        const marked = document.querySelectorAll('[data-peek-snap]');
        for (const node of Array.from(marked)) {
          const ref = node.getAttribute('data-peek-snap');
          node.removeAttribute('data-peek-snap');
          if (!ref) continue;
          const elementId = `el_${++counter}`;
          registry.set(elementId, node);
          map[ref] = elementId;
        }
        if (registry.size > 3000) {
          const keys = [...registry.keys()].slice(0, 1000);
          keys.forEach((k) => registry.delete(k));
        }
        return { ok: true, data: { map, documentToken } };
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
        const probe = await askAdapterWithInjection('probe', {});
        if (!probe.ok) return { ok: false, error: probe.error };
        return { ok: true, data: probe.data };
      }

      case 'locator_from_element': {
        const resolved = resolveElement(r);
        if ('error' in resolved) return resolved.error;
        const marker = `t${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        resolved.el.setAttribute(LOCATOR_TARGET_ATTR, marker);
        const res = await askAdapterWithInjection('resolveElement', { marker });
        resolved.el.removeAttribute(LOCATOR_TARGET_ATTR);
        if (!res.ok) return { ok: false, error: res.error };
        return { ok: true, data: { info: res.data, documentToken } };
      }

      case 'locator_from_source': {
        const marker = `m${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        const res = await askAdapterWithInjection('resolveSource', {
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
          const node = document.querySelector(`[${LOCATOR_MARK_ATTR}="${m.mark}"]`);
          if (!node) continue;
          node.removeAttribute(LOCATOR_MARK_ATTR);
          const elementId = `el_${++counter}`;
          registry.set(elementId, node);
          const b = node.getBoundingClientRect();
          matches.push({
            element: {
              elementId,
              tabId: 0,
              documentToken,
              selector: `[${LOCATOR_MARK_ATTR}]`,
              tagName: node.tagName.toLowerCase(),
              textPreview: (node.textContent ?? '').trim().slice(0, 80),
              rect: { x: b.x, y: b.y, width: b.width, height: b.height },
            },
            source: m.source,
          });
          highlightItems.push({ el: node, label: `${m.source.filePath}:${m.source.line}` });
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
        const probe = await askAdapterWithInjection('probe', {});
        if (!probe.ok) return { ok: false, error: probe.error };
        startPick('locate');
        return {
          ok: true,
          data: {
            picking: true,
            adapter: probe.data,
            hint: '在页面上点击目标元素即可定位源码；↑↓ 切换层级，Enter 确认，Esc 取消。',
          },
        };
      }

      case 'locator_highlight_clear': {
        clearHighlights();
        return { ok: true, data: { cleared: true } };
      }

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
        const matches = picked.map((node, i) => {
          const elementId = `el_${++counter}`;
          registry.set(elementId, node);
          const b = node.getBoundingClientRect();
          return {
            elementId,
            tabId: 0,
            documentToken,
            selector,
            tagName: node.tagName.toLowerCase(),
            textPreview: (node.textContent ?? '').trim().slice(0, 80),
            rect: { x: b.x, y: b.y, width: b.width, height: b.height },
            index: i,
          };
        });
        if (r.highlight !== false && picked.length > 0) {
          drawHighlights(
            picked.map((node, i) => ({
              el: node,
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
          stopPick();
          return { ok: true, data: { chatPicking: false } };
        }
        startPick('chat');
        return {
          ok: true,
          data: {
            chatPicking: true,
            hint: '点击页面元素打开对话面板，输入问题发送给 AI；Esc 取消。',
          },
        };
      }

      case 'chat_reply': {
        const delivered = appendAiReply((r.text as string) ?? '');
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
            message: '页面定位适配器无应答（未安装且未注入，或页面非 React 18 开发构建）。',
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

  /** 请求 background 向页面主世界注入 locator-main.js（方案 D 零侵入兜底） */
  function requestMainWorldInjection(): Promise<{ ok: boolean; message?: string }> {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ensure-locator' }, (r) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, message: chrome.runtime.lastError.message });
            return;
          }
          resolve((r as { ok: boolean; message?: string }) ?? { ok: false });
        });
      } catch (e) {
        resolve({ ok: false, message: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  /**
   * 适配器调用（含零侵入兜底）：先按现有契约探测；无应答时请求扩展注入
   * 注入式适配器再重试。页面已安装适配器时首次即成功，不触发注入（精确模式优先）。
   */
  async function askAdapterWithInjection(
    op: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: ToolError }> {
    const first = await askAdapter(op, params, 800);
    if (first.ok || first.error.code !== 'ADAPTER_NOT_FOUND') return first;
    const injected = await requestMainWorldInjection();
    if (!injected.ok) {
      return {
        ok: false,
        error: {
          code: 'ADAPTER_NOT_FOUND',
          message: `页面无定位适配器且注入失败：${injected.message ?? '未知原因'}。仅支持 React 18 开发构建页面。`,
        },
      };
    }
    const second = await askAdapter(op, params, 2000);
    if (!second.ok && second.error.code === 'ADAPTER_NOT_FOUND') {
      return {
        ok: false,
        error: {
          code: 'ADAPTER_NOT_FOUND',
          message: '注入式适配器已注入但无应答。页面可能不是 React 18 开发构建，或存在多个隔离的 window。',
        },
      };
    }
    return second;
  }

  // ============================================================
  // HUD 视觉体系：深色玻璃，绿=源码定位，紫=AI 对话
  // ============================================================

  const OVERLAY_ID = '__peek_locator_overlay__';
  const UI_ROOT_ID = '__peek_ui_root__';
  const STYLE_ID = '__peek_style__';

  const PEEK_CSS = `
[data-peek-ui],#__peek_locator_overlay__{
  --pk-green:#10b981;--pk-green-soft:rgba(16,185,129,.10);
  --pk-violet:#8b5cf6;--pk-violet-soft:rgba(139,92,246,.10);
  --pk-bg:rgba(19,22,31,.92);--pk-bg-solid:#13161f;
  --pk-border:rgba(255,255,255,.10);
  --pk-text:#e8eaf2;--pk-text-dim:#9aa1b5;--pk-text-faint:#6b7186;
  --pk-shadow:0 12px 40px rgba(0,0,0,.45),0 2px 8px rgba(0,0,0,.3);
  --pk-mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  --pk-sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;
  font-family:var(--pk-sans);
}
.pk-hover{position:fixed;pointer-events:none;transition:all .09s cubic-bezier(.2,.7,.3,1);border-radius:4px}
.pk-hover .pk-fill{position:absolute;inset:0;border-radius:4px}
.pk-hover.pk-m-locate .pk-fill{background:var(--pk-green-soft);box-shadow:inset 0 0 0 1px rgba(16,185,129,.55)}
.pk-hover.pk-m-chat .pk-fill{background:var(--pk-violet-soft);box-shadow:inset 0 0 0 1px rgba(139,92,246,.55)}
.pk-corner{position:absolute;width:10px;height:10px;border:2.5px solid var(--pk-green)}
.pk-m-chat .pk-corner{border-color:var(--pk-violet)}
.pk-corner.pk-tl{left:-2px;top:-2px;border-right:none;border-bottom:none;border-radius:4px 0 0 0}
.pk-corner.pk-tr{right:-2px;top:-2px;border-left:none;border-bottom:none;border-radius:0 4px 0 0}
.pk-corner.pk-bl{left:-2px;bottom:-2px;border-right:none;border-top:none;border-radius:0 0 0 4px}
.pk-corner.pk-br{right:-2px;bottom:-2px;border-left:none;border-top:none;border-radius:0 0 4px 0}
.pk-hover-tag{position:absolute;left:-2px;top:-30px;display:flex;align-items:center;gap:8px;
  background:var(--pk-bg);border:1px solid var(--pk-border);color:var(--pk-text);
  font:11.5px/1 var(--pk-mono);padding:6px 9px;border-radius:7px;white-space:nowrap;box-shadow:var(--pk-shadow)}
.pk-hover-tag.pk-below{top:auto;bottom:-30px}
.pk-hover-tag .pk-t{color:#6ee7b7;font-weight:600}
.pk-m-chat .pk-hover-tag .pk-t{color:#c4b5fd}
.pk-hover-tag .pk-cls{color:var(--pk-text-dim)}
.pk-hover-tag .pk-size{color:var(--pk-text-faint);border-left:1px solid var(--pk-border);padding-left:8px}
.pk-pin{position:fixed;pointer-events:none;border-radius:4px;transition:all .12s ease}
.pk-pin.pk-m-locate{box-shadow:inset 0 0 0 2px var(--pk-green),0 0 0 4px rgba(16,185,129,.15)}
.pk-pin.pk-m-chat{box-shadow:inset 0 0 0 2px var(--pk-violet),0 0 0 4px rgba(139,92,246,.15)}
.pk-hl{position:fixed;border:2px solid #7c5cff;border-radius:3px;background:rgba(124,92,255,.08);pointer-events:none}
.pk-hl-tag{position:absolute;left:-2px;top:-22px;max-width:420px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;
  background:#7c5cff;color:#fff;font:11px/18px ui-monospace,Menlo,monospace;padding:0 6px;border-radius:3px 3px 3px 0}
#pk-modebar{position:fixed;top:14px;left:50%;transform:translateX(-50%) translateY(-80px);
  display:flex;align-items:center;gap:14px;max-width:min(860px,92vw);
  background:var(--pk-bg);border:1px solid var(--pk-border);border-radius:999px;
  padding:8px 10px 8px 16px;box-shadow:var(--pk-shadow);color:var(--pk-text);
  transition:transform .28s cubic-bezier(.2,.8,.25,1);z-index:2147483647}
#pk-modebar.pk-show{transform:translateX(-50%) translateY(0)}
#pk-modebar .pk-mode-name{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;flex:none}
#pk-modebar .pk-mode-dot{width:8px;height:8px;border-radius:50%;background:var(--pk-green);box-shadow:0 0 8px var(--pk-green);animation:pk-pulse 1.6s infinite}
#pk-modebar.pk-m-chat .pk-mode-dot{background:var(--pk-violet);box-shadow:0 0 8px var(--pk-violet)}
@keyframes pk-pulse{50%{opacity:.45}}
#pk-crumbs{display:flex;align-items:center;gap:2px;overflow:hidden;font:11.5px/1 var(--pk-mono);min-width:0}
#pk-crumbs button{background:none;border:none;color:var(--pk-text-dim);font:inherit;cursor:pointer;padding:4px 5px;border-radius:5px;white-space:nowrap}
#pk-crumbs button:hover{background:rgba(255,255,255,.08);color:var(--pk-text)}
#pk-crumbs button.pk-cur{color:#6ee7b7;background:rgba(16,185,129,.12)}
#pk-modebar.pk-m-chat #pk-crumbs button.pk-cur{color:#c4b5fd;background:rgba(139,92,246,.14)}
#pk-crumbs .pk-sep{color:var(--pk-text-faint);flex:none}
#pk-modebar .pk-keys{flex:none;display:flex;gap:6px;align-items:center;color:var(--pk-text-faint);font-size:11px;border-left:1px solid var(--pk-border);padding-left:12px}
.pk-kbd{display:inline-block;min-width:18px;text-align:center;background:rgba(255,255,255,.09);border:1px solid var(--pk-border);border-bottom-width:2px;border-radius:4px;padding:1px 5px;font:10.5px/1.5 var(--pk-mono);color:var(--pk-text-dim)}
#pk-modebar .pk-esc{flex:none;background:rgba(255,255,255,.07);border:1px solid var(--pk-border);color:var(--pk-text-dim);font-size:11px;padding:5px 11px;border-radius:999px;cursor:pointer}
#pk-modebar .pk-esc:hover{color:var(--pk-text);background:rgba(255,255,255,.13)}
#pk-dock{position:fixed;display:flex;align-items:center;gap:4px;background:var(--pk-bg);
  border:1px solid var(--pk-border);border-radius:16px;padding:7px;box-shadow:var(--pk-shadow);
  transition:left .28s cubic-bezier(.2,.8,.25,1),top .28s cubic-bezier(.2,.8,.25,1),transform .28s cubic-bezier(.2,.8,.25,1);z-index:2147483646}
#pk-dock.pk-dragging{transition:none;box-shadow:0 18px 50px rgba(0,0,0,.6);opacity:.95}
#pk-dock-edge{position:fixed;pointer-events:auto;cursor:pointer;border-radius:4px;
  background:linear-gradient(180deg,#7c5cff,#10b981);opacity:.7;transition:opacity .15s,box-shadow .15s;
  box-shadow:0 0 10px rgba(124,92,255,.45)}
#pk-dock-edge:hover{opacity:1;box-shadow:0 0 16px rgba(16,185,129,.75)}
#pk-dock-edge.pk-horizontal{background:linear-gradient(90deg,#7c5cff,#10b981)}
#pk-dock.pk-vertical{flex-direction:column;align-items:stretch;gap:2px;padding:6px 5px;border-radius:14px}
#pk-dock.pk-vertical .pk-brand{flex-direction:column;align-items:center;gap:4px;border-right:none;border-bottom:1px solid var(--pk-border);margin:0 0 4px;padding:2px 4px 8px;justify-content:center}
#pk-dock.pk-vertical .pk-grip{margin:0;letter-spacing:0;font-size:9px;line-height:1}
#pk-dock.pk-vertical .pk-brand b{font-size:10px}
#pk-dock.pk-vertical .pk-dock-btn{flex-direction:column;justify-content:center;gap:3px;padding:7px 4px;font-size:10.5px;text-align:center}
#pk-dock.pk-vertical .pk-dock-btn .pk-kbd{min-width:0;font-size:9px;padding:0 4px}
#pk-dock.pk-vertical #pk-dock-hide{align-self:center;width:22px;height:22px;font-size:11px}
#pk-dock .pk-brand{display:flex;align-items:center;gap:7px;padding:0 10px 0 7px;border-right:1px solid var(--pk-border);margin-right:4px;cursor:grab;user-select:none}
#pk-dock.pk-dragging .pk-brand{cursor:grabbing}
#pk-dock .pk-grip{color:var(--pk-text-faint);font-size:11px;letter-spacing:-2px;margin-right:-2px}
#pk-dock .pk-brand i{width:20px;height:20px;border-radius:6px;background:linear-gradient(135deg,#7c5cff,#10b981);display:inline-block}
#pk-dock .pk-brand b{color:var(--pk-text);font-size:12.5px}
#pk-dock .pk-conn{width:7px;height:7px;border-radius:50%;background:#8b949e}
#pk-dock .pk-conn.pk-on{background:var(--pk-green);box-shadow:0 0 6px var(--pk-green)}
.pk-dock-btn{display:flex;align-items:center;gap:8px;background:transparent;border:1px solid transparent;
  color:var(--pk-text-dim);font-size:12.5px;padding:8px 13px;border-radius:11px;cursor:pointer;transition:all .15s;font-family:var(--pk-sans)}
.pk-dock-btn:hover{background:rgba(255,255,255,.07);color:var(--pk-text)}
.pk-dock-btn.pk-active{background:rgba(16,185,129,.14);border-color:rgba(16,185,129,.4);color:#6ee7b7}
.pk-dock-btn svg{width:15px;height:15px;flex:none}
#pk-dock-hide{flex:none;width:26px;height:26px;padding:0;display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--pk-text-faint)}
.pk-card{position:fixed;width:340px;background:var(--pk-bg);border:1px solid var(--pk-border);
  border-radius:12px;box-shadow:var(--pk-shadow);color:var(--pk-text);overflow:hidden;
  animation:pk-pop .22s cubic-bezier(.2,.9,.3,1.2);z-index:2147483647;font-size:12px}
@keyframes pk-pop{from{opacity:0;transform:translateY(8px) scale(.96)}}
.pk-card-head{display:flex;align-items:center;gap:9px;padding:11px 14px;border-bottom:1px solid var(--pk-border)}
.pk-card-head .pk-badge{width:26px;height:26px;border-radius:8px;background:rgba(16,185,129,.15);display:flex;align-items:center;justify-content:center;flex:none;color:#6ee7b7;font-size:12px}
.pk-card.pk-error .pk-card-head .pk-badge{background:rgba(251,191,36,.14);color:#fbbf24}
.pk-card-head .pk-comp{font:600 13px var(--pk-mono);color:#6ee7b7;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pk-card.pk-error .pk-card-head .pk-comp{color:#fbbf24}
.pk-card-head .pk-conf{flex:none;font-size:10px;color:var(--pk-text-faint);border:1px solid var(--pk-border);padding:2px 7px;border-radius:999px}
.pk-x{flex:none;width:24px;height:24px;border:none;background:transparent;color:var(--pk-text-faint);cursor:pointer;border-radius:6px;font-size:15px;line-height:1}
.pk-x:hover{background:rgba(255,255,255,.08);color:var(--pk-text)}
.pk-src-path{margin:12px 14px 4px;background:rgba(0,0,0,.3);border:1px solid var(--pk-border);border-radius:9px;padding:9px 11px;font:11.5px/1.7 var(--pk-mono);word-break:break-all}
.pk-src-path .pk-dir{color:var(--pk-text-faint)}
.pk-src-path .pk-file{color:var(--pk-text)}
.pk-src-path .pk-pos{color:#fbbf24}
.pk-src-meta{display:flex;gap:14px;padding:6px 16px 2px;font-size:11px;color:var(--pk-text-dim)}
.pk-src-meta b{color:var(--pk-text);font-weight:600}
.pk-card-actions{display:flex;gap:7px;padding:11px 14px 13px}
.pk-btn{flex:1;display:flex;align-items:center;justify-content:center;gap:6px;padding:8px 6px;border-radius:8px;
  border:1px solid var(--pk-border);background:rgba(255,255,255,.05);color:var(--pk-text);font-size:12px;cursor:pointer;transition:all .15s;white-space:nowrap;font-family:var(--pk-sans)}
.pk-btn:hover{background:rgba(255,255,255,.11)}
.pk-btn:disabled{opacity:.6;cursor:default}
.pk-btn.pk-violet{background:linear-gradient(135deg,rgba(139,92,246,.85),rgba(124,92,255,.85));border-color:transparent;font-weight:600;color:#fff}
.pk-btn.pk-violet:hover{filter:brightness(1.12)}
.pk-err-body{padding:10px 16px 4px;font-size:12px;color:var(--pk-text-dim);line-height:1.7}
.pk-err-body code{display:block;margin-top:8px;background:rgba(0,0,0,.3);border:1px solid var(--pk-border);border-radius:8px;padding:8px 10px;font:11px/1.6 var(--pk-mono);color:#6ee7b7}
.pk-open-err{padding:0 16px 8px;font-size:11px;color:#f87171;word-break:break-all;display:none}
#pk-chat{position:fixed;display:flex;flex-direction:column;background:var(--pk-bg);
  border:1px solid var(--pk-border);border-radius:14px;box-shadow:var(--pk-shadow);color:var(--pk-text);
  overflow:hidden;animation:pk-pop .24s cubic-bezier(.2,.9,.3,1.15);min-width:300px;min-height:240px;z-index:2147483647}
.pk-chat-head{display:flex;align-items:center;gap:9px;padding:10px 12px;border-bottom:1px solid var(--pk-border);cursor:grab;user-select:none;
  background:linear-gradient(90deg,rgba(139,92,246,.12),transparent 60%)}
.pk-chat-head:active{cursor:grabbing}
.pk-chat-head .pk-avatar{width:26px;height:26px;border-radius:8px;background:linear-gradient(135deg,#8b5cf6,#4cc2ff);display:flex;align-items:center;justify-content:center;flex:none;font-size:13px;color:#fff}
.pk-chat-title{flex:none;font-size:12.5px;font-weight:700}
.pk-chat-status{flex:1;min-width:0;display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--pk-text-faint);overflow:hidden;white-space:nowrap}
.pk-presence{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;border:1px solid var(--pk-border)}
.pk-presence .pk-dot{width:6px;height:6px;border-radius:50%;flex:none}
.pk-presence.pk-p-online{color:#6ee7b7}
.pk-presence.pk-p-online .pk-dot{background:var(--pk-green);box-shadow:0 0 5px var(--pk-green);animation:pk-pulse 1.6s infinite}
.pk-presence.pk-p-unknown{color:var(--pk-text-dim)}
.pk-presence.pk-p-unknown .pk-dot{background:#8b949e}
.pk-presence.pk-p-gone{color:#f87171;border-color:rgba(248,113,113,.35)}
.pk-presence.pk-p-gone .pk-dot{background:#f87171;box-shadow:0 0 5px rgba(248,113,113,.7)}
.pk-icon-btn{flex:none;width:26px;height:26px;border:none;background:transparent;color:var(--pk-text-dim);cursor:pointer;border-radius:7px;font-size:13px;line-height:1;display:flex;align-items:center;justify-content:center}
.pk-icon-btn:hover{background:rgba(255,255,255,.09);color:var(--pk-text)}
.pk-target{display:flex;align-items:center;gap:8px;margin:9px 12px 0;padding:7px 10px;
  background:rgba(139,92,246,.10);border:1px solid rgba(139,92,246,.3);border-radius:9px;font:11px/1.5 var(--pk-mono)}
.pk-target .pk-tag{color:#c4b5fd;font-weight:700;flex:none}
.pk-target .pk-sel{color:var(--pk-text-dim);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pk-target .pk-repick{flex:none;border:none;background:rgba(139,92,246,.2);color:#c4b5fd;font-size:10.5px;padding:3px 9px;border-radius:6px;cursor:pointer;font-family:var(--pk-sans)}
.pk-target .pk-repick:hover{background:rgba(139,92,246,.35)}
.pk-chat-list{flex:1;min-height:70px;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.pk-chat-list::-webkit-scrollbar{width:5px}
.pk-chat-list::-webkit-scrollbar-thumb{background:rgba(255,255,255,.14);border-radius:3px}
.pk-msg{max-width:86%;padding:8px 11px;border-radius:11px;font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;animation:pk-msgin .18s ease}
@keyframes pk-msgin{from{opacity:0;transform:translateY(5px)}}
.pk-msg.pk-user{align-self:flex-end;background:linear-gradient(135deg,#8b5cf6,#7c5cff);color:#fff;border-bottom-right-radius:4px}
.pk-msg.pk-ai{align-self:flex-start;background:rgba(255,255,255,.07);border:1px solid var(--pk-border);color:var(--pk-text);border-bottom-left-radius:4px}
.pk-msg.pk-sys{align-self:center;background:none;color:var(--pk-text-faint);font-size:10.5px;padding:2px 8px;text-align:center}
.pk-msg-status{align-self:flex-end;font-size:10px;color:var(--pk-text-faint);margin-top:-4px}
.pk-msg-status.pk-s-received{color:#9aa1b5}
.pk-msg-status.pk-s-replied{color:#6ee7b7}
.pk-msg-status.pk-s-failed{color:#f87171}
.pk-caret{display:inline-block;width:6px;height:13px;background:#c4b5fd;vertical-align:-2px;animation:pk-pulse 1s infinite;border-radius:1px}
.pk-chips{display:flex;gap:6px;padding:0 12px 8px;flex-wrap:wrap}
.pk-chip{border:1px solid rgba(139,92,246,.35);background:rgba(139,92,246,.08);color:#c4b5fd;font-size:11px;padding:4px 10px;border-radius:999px;cursor:pointer;transition:all .15s;font-family:var(--pk-sans)}
.pk-chip:hover{background:rgba(139,92,246,.22)}
.pk-chat-input{display:flex;gap:8px;align-items:flex-end;padding:9px 12px 11px;border-top:1px solid var(--pk-border)}
.pk-chat-input textarea{flex:1;resize:none;background:rgba(0,0,0,.28);border:1px solid var(--pk-border);border-radius:9px;
  color:var(--pk-text);font:12.5px/1.55 var(--pk-sans);padding:8px 10px;height:56px;outline:none;transition:border-color .15s}
.pk-chat-input textarea:focus{border-color:rgba(139,92,246,.6)}
.pk-chat-input textarea::placeholder{color:var(--pk-text-faint)}
.pk-send{flex:none;width:36px;height:36px;border:none;border-radius:10px;background:linear-gradient(135deg,#8b5cf6,#7c5cff);
  color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:15px}
.pk-send:hover{filter:brightness(1.15)}
.pk-resize{position:absolute;right:0;bottom:0;width:18px;height:18px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,rgba(255,255,255,.22) 50%);border-bottom-right-radius:14px}
#pk-chat-orb{position:fixed;right:22px;bottom:86px;width:48px;height:48px;border-radius:50%;
  background:linear-gradient(135deg,#8b5cf6,#4cc2ff);box-shadow:0 8px 24px rgba(139,92,246,.5);
  display:none;align-items:center;justify-content:center;cursor:pointer;font-size:20px;transition:transform .15s;z-index:2147483646}
#pk-chat-orb:hover{transform:scale(1.08)}
#pk-chat-orb .pk-unread{position:absolute;top:-3px;right:-3px;min-width:18px;height:18px;border-radius:9px;background:#f43f5e;color:#fff;font-size:10.5px;font-weight:700;display:flex;align-items:center;justify-content:center;padding:0 4px;border:2px solid var(--pk-bg-solid)}
#pk-toast{position:fixed;bottom:84px;left:50%;transform:translateX(-50%) translateY(16px);opacity:0;
  background:var(--pk-bg);border:1px solid var(--pk-border);color:var(--pk-text);
  font-size:12.5px;padding:9px 18px;border-radius:999px;box-shadow:var(--pk-shadow);
  transition:all .25s cubic-bezier(.2,.8,.3,1);pointer-events:none;z-index:2147483647}
#pk-toast.pk-show{opacity:1;transform:translateX(-50%) translateY(0)}
`;

  function injectStyles(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = PEEK_CSS;
    document.documentElement.appendChild(style);
  }

  function overlayRoot(): HTMLDivElement {
    let root = document.getElementById(OVERLAY_ID) as HTMLDivElement | null;
    if (!root) {
      injectStyles();
      root = document.createElement('div');
      root.id = OVERLAY_ID;
      root.setAttribute('data-peek-ui', '');
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483645;pointer-events:none;';
      document.documentElement.appendChild(root);
    }
    return root;
  }

  function uiRoot(): HTMLDivElement {
    let root = document.getElementById(UI_ROOT_ID) as HTMLDivElement | null;
    if (!root) {
      injectStyles();
      root = document.createElement('div');
      root.id = UI_ROOT_ID;
      root.setAttribute('data-peek-ui', '');
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
      document.documentElement.appendChild(root);
    }
    return root;
  }

  function isPeekUi(node: Element | null): boolean {
    return !node || node.closest('[data-peek-ui]') !== null;
  }

  function clamp(v: number, min: number, max: number): number {
    return Math.min(Math.max(v, min), max);
  }

  function makeEl(tag: string, cls: string, parent?: Element): HTMLElement {
    const node = document.createElement(tag);
    node.className = cls;
    parent?.appendChild(node);
    return node;
  }

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function toast(text: string): void {
    const root = uiRoot();
    let t = root.querySelector('#pk-toast') as HTMLDivElement | null;
    if (!t) {
      t = makeEl('div', '', root) as HTMLDivElement;
      t.id = 'pk-toast';
      t.style.pointerEvents = 'none';
    }
    t.textContent = text;
    t.classList.add('pk-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t?.classList.remove('pk-show'), 2000);
  }

  function shortCls(node: Element): string {
    const c = (typeof node.className === 'string' && node.className.trim())
      ? node.className.trim().split(/\s+/)[0] : '';
    return c ? `.${c}` : (node.id ? `#${node.id}` : '');
  }
  function labelOf(node: Element): string {
    return node.tagName.toLowerCase() + shortCls(node);
  }

  // ---------------- 高亮覆盖层（MCP 工具用，保留原语义） ----------------

  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightPairs: Array<{ el: Element; box: HTMLDivElement }> = [];
  let highlightRaf: number | null = null;
  let highlightTracking = false;

  function repositionHighlights(): void {
    highlightRaf = null;
    for (const { el: node, box } of highlightPairs) {
      if (!node.isConnected) { box.style.display = 'none'; continue; }
      const b = node.getBoundingClientRect();
      box.style.display = '';
      box.style.left = `${b.x - 2}px`;
      box.style.top = `${b.y - 2}px`;
      box.style.width = `${b.width + 4}px`;
      box.style.height = `${b.height + 4}px`;
    }
    positionPin();
    positionResultCard();
    if (pickMode && hoverEl) renderHover(hoverEl);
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
    highlightPairs = [];
    overlayRoot().querySelectorAll('.pk-hl').forEach((n) => n.remove());
    if (!pinEl && !resultCard && !pickMode) stopTracking();
  }

  function drawHighlights(
    items: Array<{ el: Element; label: string }>,
    ttlMs: number,
    persistent = false,
  ): void {
    clearHighlights();
    const root = overlayRoot();
    highlightPairs = items.map(({ el: node, label }) => {
      const box = makeEl('div', 'pk-hl', root) as HTMLDivElement;
      const tag = makeEl('div', 'pk-hl-tag', box);
      tag.textContent = label;
      return { el: node, box };
    });
    repositionHighlights();
    startTracking();
    if (!persistent && ttlMs > 0) highlightTimer = setTimeout(clearHighlights, ttlMs);
  }

  // ---------------- 选取引擎（统一手势：locate / chat 两种结果） ----------------

  let pickMode: 'locate' | 'chat' | null = null;
  let hoverEl: Element | null = null;
  let hoverBox: HTMLDivElement | null = null;
  let modebar: HTMLDivElement | null = null;
  let pinEl: Element | null = null;
  let pinBox: HTMLDivElement | null = null;

  function ensureModebar(): HTMLDivElement {
    if (modebar) return modebar;
    const root = uiRoot();
    modebar = makeEl('div', '', root) as HTMLDivElement;
    modebar.id = 'pk-modebar';
    modebar.style.pointerEvents = 'auto';
    const name = makeEl('span', 'pk-mode-name', modebar);
    makeEl('span', 'pk-mode-dot', name);
    const label = makeEl('span', '', name);
    label.id = 'pk-mode-label';
    const crumbs = makeEl('div', '', modebar);
    crumbs.id = 'pk-crumbs';
    const keys = makeEl('span', 'pk-keys', modebar);
    keys.innerHTML = '<span class="pk-kbd">↑</span><span class="pk-kbd">↓</span> 层级 <span class="pk-kbd">⏎</span> 选中';
    const esc = makeEl('button', 'pk-esc', modebar);
    esc.textContent = 'Esc 退出';
    esc.addEventListener('click', () => stopPick());
    return modebar;
  }

  function renderCrumbs(node: Element): void {
    const bar = ensureModebar();
    const box = bar.querySelector('#pk-crumbs') as HTMLDivElement;
    box.textContent = '';
    const chain: Element[] = [];
    let cur: Element | null = node;
    while (cur && cur !== document.documentElement) { chain.unshift(cur); cur = cur.parentElement; }
    chain.slice(-5).forEach((n, i) => {
      if (i > 0) {
        const s = makeEl('span', 'pk-sep', box);
        s.textContent = '›';
      }
      const b = makeEl('button', n === node ? 'pk-cur' : '', box);
      b.textContent = n === document.body ? 'body' : labelOf(n);
      b.addEventListener('click', () => { hoverEl = n; renderHover(n); });
    });
  }

  function renderHover(node: Element): void {
    const root = overlayRoot();
    if (!hoverBox) {
      hoverBox = makeEl('div', 'pk-hover', root) as HTMLDivElement;
      hoverBox.innerHTML =
        '<div class="pk-fill"></div>' +
        '<div class="pk-corner pk-tl"></div><div class="pk-corner pk-tr"></div>' +
        '<div class="pk-corner pk-bl"></div><div class="pk-corner pk-br"></div>' +
        '<div class="pk-hover-tag"><span class="pk-t"></span><span class="pk-cls"></span><span class="pk-size"></span></div>';
    }
    hoverBox.className = `pk-hover pk-m-${pickMode}`;
    const b = node.getBoundingClientRect();
    hoverBox.style.left = `${b.left - 2}px`;
    hoverBox.style.top = `${b.top - 2}px`;
    hoverBox.style.width = `${b.width + 4}px`;
    hoverBox.style.height = `${b.height + 4}px`;
    const tag = hoverBox.querySelector('.pk-hover-tag') as HTMLDivElement;
    (tag.querySelector('.pk-t') as HTMLElement).textContent = node.tagName.toLowerCase();
    (tag.querySelector('.pk-cls') as HTMLElement).textContent = shortCls(node);
    (tag.querySelector('.pk-size') as HTMLElement).textContent = `${Math.round(b.width)} × ${Math.round(b.height)}`;
    tag.classList.toggle('pk-below', b.top < 40);
    renderCrumbs(node);
  }

  function removeHover(): void {
    hoverBox?.remove();
    hoverBox = null;
  }

  function setPin(node: Element, mode: 'locate' | 'chat'): void {
    clearPin();
    pinEl = node;
    pinBox = makeEl('div', `pk-pin pk-m-${mode}`, overlayRoot()) as HTMLDivElement;
    positionPin();
    startTracking();
  }
  function positionPin(): void {
    if (!pinBox || !pinEl) return;
    if (!pinEl.isConnected) { pinBox.style.display = 'none'; return; }
    const b = pinEl.getBoundingClientRect();
    pinBox.style.display = '';
    pinBox.style.left = `${b.left - 2}px`;
    pinBox.style.top = `${b.top - 2}px`;
    pinBox.style.width = `${b.width + 4}px`;
    pinBox.style.height = `${b.height + 4}px`;
  }
  function clearPin(): void {
    pinBox?.remove();
    pinBox = null;
    pinEl = null;
  }

  function setModeUI(): void {
    const bar = ensureModebar();
    const dockBtn = document.getElementById('pk-dock-pick');
    dockBtn?.classList.toggle('pk-active', pickMode !== null);
    if (pickMode) {
      bar.classList.add('pk-show');
      bar.classList.toggle('pk-m-chat', pickMode === 'chat');
      (bar.querySelector('#pk-mode-label') as HTMLElement).textContent =
        pickMode === 'locate' ? '选取元素 · 点击查看源码' : '元素对话 · 点击选择目标';
      document.body.style.cursor = 'crosshair';
    } else {
      bar.classList.remove('pk-show');
      document.body.style.cursor = '';
    }
  }

  function startPick(mode: 'locate' | 'chat'): void {
    if (pickMode === mode) { stopPick(); return; }
    closeResultCard();
    pickMode = mode;
    hoverEl = null;
    removeHover();
    setModeUI();
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('click', onPickClick, true);
    document.addEventListener('keydown', onPickKey, true);
  }

  function stopPick(): void {
    if (!pickMode) return;
    pickMode = null;
    hoverEl = null;
    removeHover();
    setModeUI();
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
  }

  function onPickMove(ev: MouseEvent): void {
    const node = ev.target as Element | null;
    if (isPeekUi(node) || !node || node === hoverEl) return;
    if (node === document.body || node === document.documentElement) return;
    hoverEl = node;
    renderHover(node);
  }

  function confirmPick(target: Element): void {
    const mode = pickMode;
    stopPick();
    if (mode === 'chat') {
      openChatPanel(buildElementContext(target));
      setPin(target, 'chat');
    } else {
      void confirmLocate(target);
    }
  }

  function onPickClick(ev: MouseEvent): void {
    const node = ev.target as Element | null;
    if (isPeekUi(node)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const target = (node && node !== document.body && node !== document.documentElement) ? node : hoverEl;
    if (!target) return;
    confirmPick(target);
  }

  function onPickKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') { stopPick(); return; }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const p = hoverEl?.parentElement;
      if (p && p !== document.documentElement && p !== document.body) { hoverEl = p; renderHover(p); }
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const c = hoverEl?.firstElementChild;
      if (c) { hoverEl = c; renderHover(c); }
      return;
    }
    if (ev.key === 'Enter' && hoverEl) {
      ev.preventDefault();
      confirmPick(hoverEl);
    }
  }

  /** locate 确认：适配器解析 + 结果卡 + 推送 MCP 缓存（保留 locator-pick 事件语义） */
  async function confirmLocate(target: Element): Promise<void> {
    const marker = `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    target.setAttribute(LOCATOR_TARGET_ATTR, marker);
    const res = await askAdapterWithInjection('resolveElement', { marker });
    target.removeAttribute(LOCATOR_TARGET_ATTR);
    const elementId = `el_${++counter}`;
    registry.set(elementId, target);
    const b = target.getBoundingClientRect();
    const element: ElementRef = {
      elementId,
      tabId: 0,
      documentToken,
      selector: '',
      tagName: target.tagName.toLowerCase(),
      textPreview: (target.textContent ?? '').trim().slice(0, 80),
      rect: { x: b.x, y: b.y, width: b.width, height: b.height },
    };
    const info: ElementSourceInfo | null = res.ok ? (res.data as ElementSourceInfo) : null;
    setPin(target, 'locate');
    showResultCard(target, info, res.ok ? null : res.error);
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

  // ---------------- 选取结果卡 ----------------

  let resultCard: HTMLDivElement | null = null;

  function closeResultCard(): void {
    resultCard?.remove();
    resultCard = null;
    if (!chatPanelRoot()) clearPin();
  }

  function placeNear(rect: DOMRect, w: number, h: number): { x: number; y: number } {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const m = 10;
    const candidates = [
      { x: clamp(rect.left, m, vw - w - m), y: rect.bottom + 10 },
      { x: rect.right + 10, y: clamp(rect.top, m, vh - h - m) },
      { x: rect.left - w - 10, y: clamp(rect.top, m, vh - h - m) },
      { x: clamp(rect.left, m, vw - w - m), y: rect.top - h - 10 },
    ];
    const fit = candidates.find(
      (c) => c.x >= m && c.y >= m && c.x + w <= vw - m && c.y + h <= vh - m,
    );
    return fit ?? { x: clamp(rect.left, m, vw - w - m), y: clamp(rect.bottom + 10, m, vh - h - m) };
  }

  function positionResultCard(): void {
    if (!resultCard || !pinEl) return;
    const b = pinEl.getBoundingClientRect();
    const p = placeNear(b, resultCard.offsetWidth, resultCard.offsetHeight);
    resultCard.style.left = `${p.x}px`;
    resultCard.style.top = `${p.y}px`;
  }

  function showResultCard(target: Element, info: ElementSourceInfo | null, error: ToolError | null): void {
    closeResultCard();
    const root = uiRoot();
    const card = makeEl('div', info?.primary ? 'pk-card' : 'pk-card pk-error', root) as HTMLDivElement;
    card.style.pointerEvents = 'auto';
    resultCard = card;

    if (info?.primary) {
      const primary = info.primary;
      const pos = `${primary.filePath}:${primary.line}${primary.column ? `:${primary.column}` : ''}`;
      const segs = primary.filePath.split('/');
      const file = segs.pop() ?? primary.filePath;
      const dir = segs.length ? `${segs.join('/')}/` : '';
      const comp = primary.componentName ?? target.tagName.toLowerCase();

      const head = makeEl('div', 'pk-card-head', card);
      const badge = makeEl('span', 'pk-badge', head);
      badge.textContent = '</>';
      const compEl = makeEl('span', 'pk-comp', head);
      compEl.textContent = `<${comp}>`;
      const conf = makeEl('span', 'pk-conf', head);
      conf.textContent = info.evidence;
      const close = makeEl('button', 'pk-x', head);
      close.textContent = '✕';
      close.addEventListener('click', closeResultCard);

      const path = makeEl('div', 'pk-src-path', card);
      const dirEl = makeEl('span', 'pk-dir', path); dirEl.textContent = dir;
      const fileEl = makeEl('span', 'pk-file', path); fileEl.textContent = file;
      const posEl = makeEl('span', 'pk-pos', path);
      posEl.textContent = `:${primary.line}${primary.column ? `:${primary.column}` : ''}`;

      const meta = makeEl('div', 'pk-src-meta', card);
      const metaEl = makeEl('span', '', meta);
      metaEl.innerHTML = `元素 <b>${labelOf(target)}</b>`;
      const metaFw = makeEl('span', '', meta);
      metaFw.innerHTML = `框架 <b>${info.framework}</b>`;

      const actions = makeEl('div', 'pk-card-actions', card);
      const copyBtn = makeEl('button', 'pk-btn', actions);
      copyBtn.textContent = '复制路径';
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(pos).then(() => toast(`已复制 ${pos}`)).catch(() => toast('复制失败'));
      });
      const openBtn = makeEl('button', 'pk-btn', actions) as HTMLButtonElement;
      openBtn.textContent = '编辑器打开';
      // 异步取当前编辑器名，按钮文案跟随配置
      void chrome.runtime.sendMessage({ type: 'popup-editor-info' }).then((r: any) => {
        const label = r?.data?.editors?.find((e: any) => e.id === r.data.editor)?.label;
        if (label && openBtn.textContent === '编辑器打开') openBtn.textContent = label;
      }).catch(() => {});
      const askBtn = makeEl('button', 'pk-btn pk-violet', actions);
      askBtn.textContent = '问 AI';
      askBtn.addEventListener('click', () => {
        const ctx = buildElementContext(target);
        closeResultCard();
        openChatPanel(ctx);
        setPin(target, 'chat');
      });

      const errLine = makeEl('div', 'pk-open-err', card);
      openBtn.addEventListener('click', () => {
        openBtn.disabled = true;
        const base = openBtn.textContent;
        openBtn.textContent = '打开中…';
        errLine.style.display = 'none';
        chrome.runtime.sendMessage({
          type: 'open-editor',
          payload: { appId: info.appId, filePath: primary.filePath, line: primary.line, column: primary.column },
        }).then((r: { ok?: boolean; error?: { message?: string } } | undefined) => {
          if (r?.ok) {
            openBtn.textContent = '已打开 ✓';
            setTimeout(() => { openBtn.disabled = false; openBtn.textContent = base ?? '编辑器打开'; }, 1500);
            return;
          }
          openBtn.disabled = false;
          openBtn.textContent = '重试打开';
          errLine.textContent = r?.error?.message ?? '打开失败：本地服务无响应';
          errLine.style.display = '';
        }).catch((e: unknown) => {
          openBtn.disabled = false;
          openBtn.textContent = '重试打开';
          errLine.textContent = e instanceof Error ? e.message : String(e);
          errLine.style.display = '';
        });
      });
    } else {
      const head = makeEl('div', 'pk-card-head', card);
      const badge = makeEl('span', 'pk-badge', head);
      badge.textContent = '!';
      const compEl = makeEl('span', 'pk-comp', head);
      compEl.textContent = '未找到源码映射';
      const conf = makeEl('span', 'pk-conf', head);
      conf.textContent = error?.code ?? 'ADAPTER';
      const close = makeEl('button', 'pk-x', head);
      close.textContent = '✕';
      close.addEventListener('click', closeResultCard);

      const body = makeEl('div', 'pk-err-body', card);
      body.innerHTML =
        '该区域没有接入 Peek 定位适配器（或不是组件渲染节点）。React 18 项目请在<b style="color:var(--pk-text)">开发入口</b>接入：' +
        '<code>installPeekReactAdapter({ appId, rootDir })</code>' +
        '<div style="margin-top:7px;color:var(--pk-text-faint);font-size:11px">仅开发构建启用，生产环境自动关闭。</div>';

      const actions = makeEl('div', 'pk-card-actions', card);
      const askBtn = makeEl('button', 'pk-btn pk-violet', actions);
      askBtn.textContent = '仍要问 AI（带 DOM 上下文）';
      askBtn.addEventListener('click', () => {
        const ctx = buildElementContext(target);
        closeResultCard();
        openChatPanel(ctx);
        setPin(target, 'chat');
      });
    }
    positionResultCard();
    startTracking();
  }

  // ---------------- 元素上下文 ----------------

  const OUTER_HTML_LIMIT = 4000;

  function cssPath(node: Element): string {
    if (node.id) {
      const sel = `#${CSS.escape(node.id)}`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch { /* 非法 id 走路径 */ }
    }
    const parts: string[] = [];
    let cur: Element | null = node;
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

  function buildElementContext(node: Element): UserElementContext {
    const outer = node.outerHTML ?? '';
    const b = node.getBoundingClientRect();
    return {
      selector: cssPath(node),
      tagName: node.tagName.toLowerCase(),
      textPreview: (node.textContent ?? '').trim().slice(0, 120),
      outerHTML: outer.slice(0, OUTER_HTML_LIMIT),
      outerHTMLTruncated: outer.length > OUTER_HTML_LIMIT,
      rect: { x: b.x, y: b.y, width: b.width, height: b.height },
    };
  }

  // ---------------- presence（弱化：参考信号，不判死） ----------------

  let currentPresence: PresenceInfo | null = null;
  let lastPresenceAt = 0;

  const PRESENCE_UI: Record<PresenceState, { cls: string; label: string }> = {
    waiting: { cls: 'pk-p-online', label: 'AI 在线' },
    idle: { cls: 'pk-p-online', label: 'AI 在线' },
    unknown: { cls: 'pk-p-unknown', label: '状态未知' },
    gone: { cls: 'pk-p-gone', label: 'AI 已结束' },
  };

  function applyPresenceBadge(): void {
    const badge = chatPanelRoot()?.querySelector('#pk-presence') as HTMLSpanElement | null;
    if (!badge || !currentPresence) return;
    const ui = PRESENCE_UI[currentPresence.state] ?? PRESENCE_UI.unknown;
    badge.className = `pk-presence ${ui.cls}`;
    badge.textContent = '';
    makeEl('span', 'pk-dot', badge);
    const label = makeEl('span', '', badge);
    label.textContent = ui.label;
    badge.title = currentPresence.state === 'unknown'
      ? '心跳超时，状态未知——不代表会话已结束，消息仍可入队'
      : 'AI 会话参考信号；准确投递状态看消息下方的勾';
  }

  function updatePresence(info: PresenceInfo): void {
    const prev = currentPresence?.state;
    currentPresence = info;
    lastPresenceAt = Date.now();
    applyPresenceBadge();
    if (info.state === 'gone' && prev !== 'gone') {
      appendChatBubble('system',
        info.reason === 'disconnected' ? '与本地 MCP 服务断开连接' : 'AI 会话已结束（显式挂断）');
    }
  }

  // ---------------- 对话面板 ----------------

  const CHAT_PANEL_ID = '__peek_chat_panel__';
  const PANEL_SMALL = { w: 360, h: 380 };
  const PANEL_LARGE = { w: 560, h: 480 };
  const PANEL_MIN = { w: 300, h: 240 };
  const PANEL_MARGIN = 8;

  let chatContext: UserElementContext | null = null;
  let chatPanelMode: 'small' | 'large' = 'small';
  let chatMinimized = false;
  let unreadCount = 0;
  /** clientMsgId -> 投递状态节点 */
  const msgStatusEls = new Map<string, HTMLDivElement>();
  const msgStatusStage = new Map<string, string>();

  function chatPanelRoot(): HTMLDivElement | null {
    return document.getElementById(CHAT_PANEL_ID) as HTMLDivElement | null;
  }

  function chatList(): HTMLDivElement | null {
    return chatPanelRoot()?.querySelector('#pk-chat-list') as HTMLDivElement | null;
  }

  function scrollChat(): void {
    const list = chatList();
    if (list) list.scrollTop = list.scrollHeight;
  }

  function appendChatBubble(role: 'user' | 'ai' | 'system', text: string): boolean {
    const list = chatList();
    if (!list) return false;
    const bubble = makeEl('div', `pk-msg pk-${role === 'system' ? 'sys' : role}`, list);
    bubble.textContent = text;
    scrollChat();
    return true;
  }

  function setMsgStatus(clientMsgId: string, stage: 'queued' | 'received' | 'replied' | 'failed'): void {
    const node = msgStatusEls.get(clientMsgId);
    if (!node) return;
    const map = {
      queued: { cls: '', text: '✓ 已入队', tip: '消息已入队，AI 上线后消费' },
      received: { cls: 'pk-s-received', text: '✓✓ 已被 AI 接收', tip: 'AI 会话已消费该消息' },
      replied: { cls: 'pk-s-replied', text: '✓✓ 已回复', tip: 'AI 已针对该消息回复' },
      failed: { cls: 'pk-s-failed', text: '✗ 未送达', tip: '发送失败，见系统提示' },
    } as const;
    const s = map[stage];
    node.className = `pk-msg-status ${s.cls}`;
    node.textContent = s.text;
    node.title = s.tip;
    msgStatusStage.set(clientMsgId, stage);
  }

  /** AI 回复：流式渲染 + 把最近一条已接收的用户消息标记为已回复 */
  function appendAiReply(text: string): boolean {
    const list = chatList();
    if (!list) return false;
    const bubble = makeEl('div', 'pk-msg pk-ai', list);
    const span = makeEl('span', '', bubble);
    const caret = makeEl('span', 'pk-caret', bubble);
    let i = 0;
    const timer = setInterval(() => {
      i += 2 + Math.floor(Math.random() * 3);
      span.textContent = text.slice(0, i);
      scrollChat();
      if (i >= text.length) {
        clearInterval(timer);
        caret.remove();
        const ids = [...msgStatusStage.entries()];
        for (let k = ids.length - 1; k >= 0; k--) {
          const [id, stage] = ids[k];
          if (stage === 'received' || stage === 'queued') { setMsgStatus(id, 'replied'); break; }
        }
        if (chatMinimized) { unreadCount++; updateUnread(); }
      }
    }, 24);
    scrollChat();
    return true;
  }

  function refreshChatTarget(): void {
    const panel = chatPanelRoot();
    if (!panel || !chatContext) return;
    (panel.querySelector('#pk-t-tag') as HTMLElement).textContent = `<${chatContext.tagName}>`;
    const sel = panel.querySelector('#pk-t-sel') as HTMLElement;
    sel.textContent = chatContext.selector;
    sel.title = chatContext.textPreview;
  }

  async function sendChatMessage(text: string): Promise<void> {
    if (!chatContext) {
      appendChatBubble('system', '请先点击「重选」选择对话目标');
      return;
    }
    appendChatBubble('user', text);
    const list = chatList();
    const clientMsgId = `cm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (list) {
      const status = makeEl('div', 'pk-msg-status', list) as HTMLDivElement;
      msgStatusEls.set(clientMsgId, status);
      setMsgStatus(clientMsgId, 'queued');
      scrollChat();
    }
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'chat-user-message',
        payload: {
          url: location.href,
          title: document.title,
          text,
          element: chatContext,
          createdAt: Date.now(),
          clientMsgId,
        },
      })) as { ok: boolean; message?: string } | undefined;
      if (!r?.ok) {
        setMsgStatus(clientMsgId, 'failed');
        appendChatBubble('system', `发送失败：${r?.message ?? '本地 MCP 服务未连接'}`);
      }
    } catch (e) {
      setMsgStatus(clientMsgId, 'failed');
      appendChatBubble('system', `发送失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function applyPanelSize(panel: HTMLDivElement, w: number, h: number): void {
    panel.style.width = `${w}px`;
    panel.style.height = `${h}px`;
    const curX = parseFloat(panel.style.left) || PANEL_MARGIN;
    const curY = parseFloat(panel.style.top) || PANEL_MARGIN;
    panel.style.left = `${clamp(curX, PANEL_MARGIN, window.innerWidth - w - PANEL_MARGIN)}px`;
    panel.style.top = `${clamp(curY, PANEL_MARGIN, window.innerHeight - h - PANEL_MARGIN)}px`;
  }

  function attachDrag(panel: HTMLDivElement, header: HTMLDivElement): void {
    header.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const baseX = panel.offsetLeft;
      const baseY = panel.offsetTop;
      e.preventDefault();
      const onMove = (ev: MouseEvent) => {
        panel.style.left = `${clamp(baseX + ev.clientX - startX, 0, window.innerWidth - panel.offsetWidth)}px`;
        panel.style.top = `${clamp(baseY + ev.clientY - startY, 0, window.innerHeight - panel.offsetHeight)}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  function attachResize(panel: HTMLDivElement): void {
    const handle = makeEl('div', 'pk-resize', panel);
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const baseW = panel.offsetWidth;
      const baseH = panel.offsetHeight;
      const onMove = (ev: MouseEvent) => {
        panel.style.width = `${clamp(baseW + ev.clientX - startX, PANEL_MIN.w, window.innerWidth - 16)}px`;
        panel.style.height = `${clamp(baseH + ev.clientY - startY, PANEL_MIN.h, window.innerHeight - 16)}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  function updateUnread(): void {
    const orb = document.getElementById('pk-chat-orb');
    const badge = orb?.querySelector('.pk-unread') as HTMLSpanElement | null;
    if (!badge) return;
    badge.style.display = unreadCount > 0 ? 'flex' : 'none';
    badge.textContent = String(unreadCount);
  }

  function minimizeChat(): void {
    const panel = chatPanelRoot();
    if (!panel) return;
    chatMinimized = true;
    panel.style.display = 'none';
    let orb = document.getElementById('pk-chat-orb') as HTMLDivElement | null;
    if (!orb) {
      orb = makeEl('div', '', uiRoot()) as HTMLDivElement;
      orb.id = 'pk-chat-orb';
      orb.style.pointerEvents = 'auto';
      orb.title = '展开对话';
      orb.textContent = '💬';
      const badge = makeEl('span', 'pk-unread', orb);
      badge.style.display = 'none';
      orb.addEventListener('click', unminimizeChat);
    }
    orb.style.display = 'flex';
    updateUnread();
  }

  function unminimizeChat(): void {
    const panel = chatPanelRoot();
    if (!panel) return;
    chatMinimized = false;
    unreadCount = 0;
    updateUnread();
    panel.style.display = 'flex';
    const orb = document.getElementById('pk-chat-orb');
    if (orb) orb.style.display = 'none';
    if (pinEl) {
      const b = pinEl.getBoundingClientRect();
      const p = placeNear(b, panel.offsetWidth, panel.offsetHeight);
      panel.style.left = `${p.x}px`;
      panel.style.top = `${p.y}px`;
    }
  }

  function closeChatPanel(): void {
    document.getElementById(CHAT_PANEL_ID)?.remove();
    const orb = document.getElementById('pk-chat-orb');
    if (orb) orb.style.display = 'none';
    chatContext = null;
    chatPanelMode = 'small';
    chatMinimized = false;
    unreadCount = 0;
    msgStatusEls.clear();
    msgStatusStage.clear();
    if (!resultCard) clearPin();
  }

  function openChatPanel(context: UserElementContext): void {
    const existing = chatPanelRoot();
    chatContext = context;
    if (existing) {
      refreshChatTarget();
      appendChatBubble('system', `已切换目标元素：<${context.tagName}>`);
      if (chatMinimized) unminimizeChat();
      (existing.querySelector('textarea') as HTMLTextAreaElement | null)?.focus();
      return;
    }
    const root = uiRoot();
    const panel = makeEl('div', '', root) as HTMLDivElement;
    panel.id = CHAT_PANEL_ID;
    panel.style.pointerEvents = 'auto';
    applyPanelSize(panel, PANEL_SMALL.w, PANEL_SMALL.h);
    const rect = new DOMRect(context.rect.x, context.rect.y, context.rect.width, context.rect.height);
    const p = placeNear(rect, PANEL_SMALL.w, PANEL_SMALL.h);
    panel.style.left = `${p.x}px`;
    panel.style.top = `${p.y}px`;

    const header = makeEl('div', 'pk-chat-head', panel) as HTMLDivElement;
    const avatar = makeEl('span', 'pk-avatar', header);
    avatar.textContent = '✦';
    const title = makeEl('span', 'pk-chat-title', header);
    title.textContent = '元素对话';
    const status = makeEl('span', 'pk-chat-status', header);
    const presence = makeEl('span', 'pk-presence pk-p-unknown', status);
    presence.id = 'pk-presence';
    makeEl('span', 'pk-dot', presence);
    const pLabel = makeEl('span', '', presence);
    pLabel.textContent = '状态未知';

    const sizeBtn = makeEl('button', 'pk-icon-btn', header);
    sizeBtn.title = '小窗 / 大窗切换';
    sizeBtn.textContent = '⤢';
    sizeBtn.addEventListener('click', () => {
      chatPanelMode = chatPanelMode === 'small' ? 'large' : 'small';
      const s = chatPanelMode === 'small' ? PANEL_SMALL : PANEL_LARGE;
      applyPanelSize(panel, s.w, s.h);
      sizeBtn.textContent = chatPanelMode === 'small' ? '⤢' : '⤡';
    });
    const minBtn = makeEl('button', 'pk-icon-btn', header);
    minBtn.title = '最小化';
    minBtn.textContent = '—';
    minBtn.addEventListener('click', minimizeChat);
    const closeBtn = makeEl('button', 'pk-icon-btn', header);
    closeBtn.title = '关闭';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closeChatPanel);

    const target = makeEl('div', 'pk-target', panel);
    const tTag = makeEl('span', 'pk-tag', target); tTag.id = 'pk-t-tag';
    const tSel = makeEl('span', 'pk-sel', target); tSel.id = 'pk-t-sel';
    const repick = makeEl('button', 'pk-repick', target);
    repick.textContent = '重选';
    repick.addEventListener('click', () => startPick('chat'));

    const list = makeEl('div', 'pk-chat-list', panel) as HTMLDivElement;
    list.id = 'pk-chat-list';

    const chips = makeEl('div', 'pk-chips', panel);
    ['这个元素是干什么的？', '源码在哪个文件？', '把它改成品牌紫', '样式为什么没生效？'].forEach((q) => {
      const chip = makeEl('button', 'pk-chip', chips);
      chip.textContent = q;
      chip.addEventListener('click', () => void sendChatMessage(q));
    });

    const inputRow = makeEl('div', 'pk-chat-input', panel);
    const textarea = document.createElement('textarea');
    textarea.placeholder = '问问 AI 这个元素…（Enter 发送，Shift+Enter 换行）';
    inputRow.appendChild(textarea);
    const send = makeEl('button', 'pk-send', inputRow);
    send.title = '发送';
    send.textContent = '➤';
    const doSend = (): void => {
      const text = textarea.value.trim();
      if (!text) return;
      textarea.value = '';
      void sendChatMessage(text);
    };
    send.addEventListener('click', doSend);
    textarea.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        doSend();
      }
    });

    attachDrag(panel, header);
    attachResize(panel);
    refreshChatTarget();
    applyPresenceBadge();
    appendChatBubble('system', '消息先入队，由 AI 会话消费；投递状态看气泡下方的勾');
    textarea.focus();
  }

  // ---------------- Dock（拖拽贴边 + 隐藏，位置持久化） ----------------

  interface DockState { edge: 'top' | 'bottom' | 'left' | 'right'; along: number; hidden: boolean }
  const dockState: DockState = { edge: 'bottom', along: window.innerWidth / 2, hidden: false };
  let dockPreview = false;
  let dock: HTMLDivElement | null = null;
  let dockEdge: HTMLDivElement | null = null;
  // Dock 仅在本标签页已授权（Popup 开关 / ⌥A）时显示
  let dockAuthorized = false;

  function applyDockAuth(): void {
    if (dockAuthorized && !dock) createDock();
    if (dock) dock.style.display = dockAuthorized ? '' : 'none';
    if (dockEdge && !dockAuthorized) dockEdge.style.display = 'none';
    if (dock && dockAuthorized) dockTransform();
  }
  let dockSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const HIDE_ARROW: Record<DockState['edge'], string> = { bottom: '˅', top: '˄', left: '‹', right: '›' };

  function saveDockState(): void {
    if (dockSaveTimer) clearTimeout(dockSaveTimer);
    dockSaveTimer = setTimeout(() => {
      void chrome.storage.local.set({ dockState: { ...dockState } });
    }, 300);
  }

  function dockTransform(): void {
    if (!dock) return;
    const w = dock.offsetWidth;
    const h = dock.offsetHeight;
    const stowed = dockState.hidden && !dockPreview;
    let t = 'none';
    if (stowed) {
      // 完全收进屏幕外，只留独立发光边条，避免切出残片
      t = {
        bottom: `translateY(${h + 24}px)`,
        top: `translateY(${-(h + 24)}px)`,
        left: `translateX(${-(w + 24)}px)`,
        right: `translateX(${w + 24}px)`,
      }[dockState.edge];
    }
    dock.style.transform = t;
    dock.style.pointerEvents = stowed ? 'none' : 'auto';
    // 光条在预览期间保持可见，作为鼠标锚点，避免触发区消失导致闪收
    if (dockEdge) dockEdge.style.display = dockAuthorized && dockState.hidden ? 'block' : 'none';
  }

  let dockStowTimer: ReturnType<typeof setTimeout> | null = null;
  function cancelStow(): void {
    if (dockStowTimer) clearTimeout(dockStowTimer);
    dockStowTimer = null;
  }
  function scheduleStow(): void {
    cancelStow();
    dockStowTimer = setTimeout(() => {
      dockStowTimer = null;
      if (dockState.hidden && !dock?.matches(':hover') && !dockEdge?.matches(':hover')) {
        dockPreview = false;
        dockTransform();
      }
    }, 260);
  }

  function dockApply(): void {
    if (!dock) return;
    const vertical = dockState.edge === 'left' || dockState.edge === 'right';
    // 预览态贴近边条（重叠消缝），常驻态留 10px 呼吸位
    const off = dockState.hidden && dockPreview ? 6 : 10;
    dock.classList.toggle('pk-vertical', vertical);
    const w = dock.offsetWidth;
    const h = dock.offsetHeight;
    let x: number;
    let y: number;
    if (vertical) {
      y = clamp(dockState.along - h / 2, 8, window.innerHeight - h - 8);
      x = dockState.edge === 'left' ? off : window.innerWidth - w - off;
    } else {
      x = clamp(dockState.along - w / 2, 8, window.innerWidth - w - 8);
      y = dockState.edge === 'top' ? off : window.innerHeight - h - off;
    }
    dock.style.left = `${x}px`;
    dock.style.top = `${y}px`;
    const hideBtn = dock.querySelector('#pk-dock-hide') as HTMLElement | null;
    if (hideBtn) hideBtn.textContent = HIDE_ARROW[dockState.edge];
    // 发光边条：贴边居中于 along，隐藏态才显示
    if (dockEdge) {
      const L = 64;
      const T = 5;
      const gap = 3;
      if (vertical) {
        const ey = clamp(dockState.along - L / 2, 8, window.innerHeight - L - 8);
        dockEdge.style.width = `${T}px`;
        dockEdge.style.height = `${L}px`;
        dockEdge.style.top = `${ey}px`;
        dockEdge.style.left = dockState.edge === 'left' ? `${gap}px` : `${window.innerWidth - T - gap}px`;
        dockEdge.classList.remove('pk-horizontal');
      } else {
        const ex = clamp(dockState.along - L / 2, 8, window.innerWidth - L - 8);
        dockEdge.style.width = `${L}px`;
        dockEdge.style.height = `${T}px`;
        dockEdge.style.left = `${ex}px`;
        dockEdge.style.top = dockState.edge === 'top' ? `${gap}px` : `${window.innerHeight - T - gap}px`;
        dockEdge.classList.add('pk-horizontal');
      }
    }
    dockTransform();
  }

  function refreshDockConn(): void {
    void chrome.runtime.sendMessage({ type: 'popup-status' }).then((s: any) => {
      const dot = dock?.querySelector('.pk-conn') as HTMLElement | null;
      if (!dot) return;
      dot.classList.toggle('pk-on', s?.state === 'connected');
      dot.title = s?.state === 'connected' ? `本地 MCP 已连接 :${s.port}` : '本地 MCP 未连接';
    }).catch(() => {});
  }

  function createDock(): void {
    if (dock) return;
    const root = uiRoot();
    dock = makeEl('div', '', root) as HTMLDivElement;
    dock.id = 'pk-dock';
    dock.style.pointerEvents = 'auto';
    dock.style.display = dockAuthorized ? '' : 'none';

    // 隐藏态的独立发光边条（悬停浮出预览，点击恢复）
    dockEdge = makeEl('div', '', root) as HTMLDivElement;
    dockEdge.id = 'pk-dock-edge';
    dockEdge.title = 'Peek 已贴边隐藏：悬停浮出，点击恢复';
    dockEdge.style.display = 'none';
    dockEdge.addEventListener('mouseenter', () => {
      cancelStow();
      dockPreview = true;
      dockApply();
    });
    dockEdge.addEventListener('mouseleave', scheduleStow);
    dockEdge.addEventListener('click', () => {
      cancelStow();
      dockState.hidden = false;
      dockPreview = false;
      dockApply();
      saveDockState();
    });

    const brand = makeEl('span', 'pk-brand', dock);
    brand.title = '拖拽移动（松手自动贴边）';
    const grip = makeEl('span', 'pk-grip', brand); grip.textContent = '⠿';
    makeEl('i', '', brand);
    const b = makeEl('b', '', brand); b.textContent = 'Peek';
    const conn = makeEl('span', 'pk-conn', brand);
    conn.title = '本地 MCP 连接状态';

    const pickBtn = makeEl('button', 'pk-dock-btn', dock);
    pickBtn.id = 'pk-dock-pick';
    pickBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/><circle cx="12" cy="12" r="3"/></svg>' +
      '选取元素 <span class="pk-kbd">⌥ G</span>';
    pickBtn.addEventListener('click', () => startPick('locate'));

    const hideBtn = makeEl('button', 'pk-dock-btn', dock);
    hideBtn.id = 'pk-dock-hide';
    hideBtn.title = '贴边隐藏（悬停边条浮出，点击恢复）';
    hideBtn.textContent = '˅';
    hideBtn.addEventListener('click', () => {
      dockState.hidden = true;
      dockPreview = false;
      dockApply();
      saveDockState();
    });

    brand.addEventListener('mousedown', (e) => {
      if (dockState.hidden || !dock) return;
      e.preventDefault();
      const sx = e.clientX;
      const sy = e.clientY;
      const bx = dock.offsetLeft;
      const by = dock.offsetTop;
      let moved = false;
      dock.classList.add('pk-dragging');
      dock.style.transform = 'none';
      const move = (ev: MouseEvent) => {
        moved = true;
        dock!.style.left = `${clamp(bx + ev.clientX - sx, -dock!.offsetWidth + 40, window.innerWidth - 40)}px`;
        dock!.style.top = `${clamp(by + ev.clientY - sy, 0, window.innerHeight - 30)}px`;
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        dock!.classList.remove('pk-dragging');
        if (!moved) { dockApply(); return; }
        const cx = dock!.offsetLeft + dock!.offsetWidth / 2;
        const cy = dock!.offsetTop + dock!.offsetHeight / 2;
        const dist = { left: cx, right: window.innerWidth - cx, top: cy, bottom: window.innerHeight - cy };
        dockState.edge = (Object.keys(dist) as Array<keyof typeof dist>).reduce((a, k) => dist[a] < dist[k] ? a : k);
        dockState.along = (dockState.edge === 'left' || dockState.edge === 'right') ? cy : cx;
        dockApply();
        saveDockState();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    dock.addEventListener('mouseenter', () => {
      cancelStow();
      if (dockState.hidden) { dockPreview = true; dockApply(); }
    });
    dock.addEventListener('mouseleave', () => {
      if (dockState.hidden) scheduleStow();
    });
    dock.addEventListener('click', (ev) => {
      if (!dockState.hidden) return;
      ev.stopPropagation();
      ev.preventDefault();
      cancelStow();
      dockState.hidden = false;
      dockPreview = false;
      dockApply();
      saveDockState();
    }, true);

    window.addEventListener('resize', dockApply);
    dockApply();
    refreshDockConn();
    setInterval(refreshDockConn, 15_000);

    // 恢复持久化位置
    void chrome.storage.local.get('dockState').then((s) => {
      const saved = s.dockState as DockState | undefined;
      if (saved && saved.edge) {
        dockState.edge = saved.edge;
        dockState.along = saved.along;
        dockState.hidden = Boolean(saved.hidden);
        dockApply();
      }
    }).catch(() => {});
  }

  // ---------------- 全局快捷键（⌥G 选取 / ⌥A 授权，受总开关控制） ----------------

  let hotkeysEnabled = true;
  void chrome.storage.local.get('hotkeysEnabled').then((s) => {
    hotkeysEnabled = s.hotkeysEnabled !== false;
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.hotkeysEnabled) {
      hotkeysEnabled = changes.hotkeysEnabled.newValue !== false;
    }
  });

  document.addEventListener('keydown', (ev) => {
    const ae = document.activeElement as HTMLElement | null;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ae?.tagName ?? '') || ae?.isContentEditable === true;
    if (typing) return;
    if (!hotkeysEnabled) return;
    // 用 ev.code 判定，避免 macOS 上 ⌥ 改变 ev.key（⌥G=©）
    if (ev.altKey && !ev.metaKey && !ev.ctrlKey) {
      if (ev.code === 'KeyG') {
        ev.preventDefault();
        createDock();
        startPick('locate');
        return;
      }
      if (ev.code === 'KeyA') {
        ev.preventDefault();
        void chrome.runtime.sendMessage({ type: 'content-auth-toggle' }).then((r: any) => {
          if (r?.ok) toast(r.authorized ? '已授权当前标签页（DOM 操作 / 抓包）' : '已取消当前标签页授权');
        }).catch(() => {});
      }
    }
  }, true);

  // ---------------- 启动 ----------------

  injectStyles();
  // Dock 显隐跟随本标签页授权态；未授权页面不创建可见 Dock
  void chrome.runtime.sendMessage({ type: 'content-auth-state' }).then((r: any) => {
    dockAuthorized = Boolean(r?.authorized);
    applyDockAuth();
  }).catch(() => {});
}