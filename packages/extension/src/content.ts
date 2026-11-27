import type { ContentResponse, ElementRef, ImageItem, ToolError } from '@peek/protocol';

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

      default:
        return err('INVALID_ARGUMENT', `未知内容脚本请求: ${r.type}`);
    }
  }
}