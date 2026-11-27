/**
 * Peek Web 开发态定位适配器（React 18）
 *
 * 原理：开发构建下 @babel/plugin-transform-react-jsx-source 会给每个 JSX 元素
 * 附加 __source，React 18 将其保存在 fiber._debugSource。本适配器：
 *   1. 页面 -> 源码：从 DOM 节点找到 fiber，读取自身/最近组件的 _debugSource；
 *   2. 源码 -> 页面：遍历 fiber 树建立 源码位置 -> DOM 元素 的反向索引。
 *
 * 与内容脚本通过 window.postMessage 通信（隔离世界与主世界共享 postMessage）。
 * DOM 元素不可结构化克隆，因此用临时标记属性交接（读取后立即移除）。
 *
 * 仅在开发环境安装；生产构建不应包含本包（用 import.meta.env.DEV 守卫）。
 * React 19 移除了 fiber._debugSource，本版本明确只支持 React 18。
 */
import {
  LOCATOR_MSG_REQ,
  LOCATOR_MSG_RES,
  LOCATOR_TARGET_ATTR,
  LOCATOR_MARK_ATTR,
} from '@peek/protocol';
import type { ElementSourceInfo, SourceLocation } from '@peek/protocol';

export interface PeekReactAdapterOptions {
  /** 应用唯一标识；微前端场景下主/子应用各取不同值 */
  appId: string;
  /** 项目根目录绝对路径（构建时注入），用于把 __source.fileName 归一为相对路径 */
  rootDir?: string;
}

interface FiberLike {
  tag: number;
  type: unknown;
  stateNode: unknown;
  return: FiberLike | null;
  child: FiberLike | null;
  sibling: FiberLike | null;
  _debugSource?: { fileName: string; lineNumber: number; columnNumber?: number } | null;
}

const HOST_COMPONENT_TAG = 5;
const MAX_CHAIN = 8;
const MAX_MATCHES = 50;
const MAX_SCAN_ELEMENTS = 8000;

declare global {
  interface Window {
    __peekReactAdapterInstalled?: boolean;
  }
}

export function installPeekReactAdapter(options: PeekReactAdapterOptions): void {
  if (typeof window === 'undefined') return;
  if (window.__peekReactAdapterInstalled) return;
  window.__peekReactAdapterInstalled = true;

  const { appId, rootDir } = options;

  function normalizePath(fileName: string): string {
    if (rootDir && fileName.startsWith(rootDir)) {
      return fileName.slice(rootDir.length).replace(/^\//, '');
    }
    const srcIdx = fileName.lastIndexOf('/src/');
    if (srcIdx >= 0) return fileName.slice(srcIdx + 1);
    return fileName.split('/').slice(-2).join('/');
  }

  function componentName(fiber: FiberLike): string | null {
    const t = fiber.type as
      | { displayName?: string; name?: string }
      | string
      | null;
    if (!t || typeof t === 'string') return null;
    return t.displayName || t.name || null;
  }

  function isComponentFiber(fiber: FiberLike): boolean {
    // 函数组件(0)/类组件(1)/memo(14)/forwardRef(11) 等，type 为对象或函数
    return typeof fiber.type === 'function' ||
      (typeof fiber.type === 'object' && fiber.type !== null);
  }

  function toLocation(fiber: FiberLike, evidence: 'EXACT' | 'COMPONENT'): SourceLocation | null {
    const s = fiber._debugSource;
    if (!s?.fileName || !s.lineNumber) return null;
    return {
      filePath: normalizePath(s.fileName),
      line: s.lineNumber,
      column: s.columnNumber ?? null,
      componentName: componentName(fiber),
      evidence,
    };
  }

  function getFiber(el: Element): FiberLike | null {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    return key ? ((el as unknown as Record<string, FiberLike>)[key] ?? null) : null;
  }

  /** 页面 -> 源码 */
  function resolveElement(el: Element): ElementSourceInfo {
    const base: ElementSourceInfo = {
      appId,
      framework: 'react',
      evidence: 'UNRESOLVED',
      primary: null,
      componentChain: [],
      reason: null,
    };
    const fiber = getFiber(el);
    if (!fiber) {
      base.reason = 'NOT_REACT_NODE';
      return base;
    }
    // 1) 节点自身 JSX 源码（host 元素在开发态同样带 __source）
    const own = toLocation(fiber, 'EXACT');
    if (own) {
      base.evidence = 'EXACT';
      base.primary = own;
    }
    // 2) 沿 return 链收集组件级源码
    const chain: SourceLocation[] = [];
    const seen = new Set<string>();
    let cur = fiber.return;
    let nearestComponent: SourceLocation | null = null;
    while (cur && chain.length < MAX_CHAIN) {
      if (isComponentFiber(cur)) {
        const loc = toLocation(cur, 'COMPONENT');
        if (loc) {
          const key = `${loc.filePath}:${loc.line}:${loc.column ?? 0}`;
          if (!seen.has(key)) {
            seen.add(key);
            chain.push(loc);
            if (!nearestComponent) nearestComponent = loc;
          }
        }
      }
      cur = cur.return;
    }
    base.componentChain = chain;
    if (!base.primary && nearestComponent) {
      base.evidence = 'COMPONENT';
      base.primary = nearestComponent;
    }
    if (!base.primary) base.reason = 'NO_SOURCE_MAPPING';
    return base;
  }

  /** 找到所有 React 根 fiber：优先容器键；兜底从任意节点 fiber 沿 return 上溯到树顶 */
  function findRoots(): FiberLike[] {
    const roots = new Set<FiberLike>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let count = 0;
    let node: Node | null = walker.currentNode;
    while (node && count < MAX_SCAN_ELEMENTS) {
      const el = node as Element;
      const keys = Object.keys(el);
      const containerKey = keys.find((k) => k.startsWith('__reactContainer$'));
      if (containerKey) {
        roots.add((el as unknown as Record<string, FiberLike>)[containerKey]);
      }
      const fiberKey = keys.find((k) => k.startsWith('__reactFiber$'));
      if (fiberKey) {
        let f: FiberLike | null = (el as unknown as Record<string, FiberLike>)[fiberKey];
        while (f && f.return) f = f.return;
        if (f) roots.add(f);
      }
      count += 1;
      node = walker.nextNode();
    }
    return [...roots];
  }

  interface IndexEntry {
    el: Element;
    loc: SourceLocation;
  }

  /** 源码 -> 页面：每次查询即时重建索引（开发页面规模可控，天然容忍 HMR） */
  function buildIndex(): { exact: IndexEntry[]; component: IndexEntry[] } {
    const exact: IndexEntry[] = [];
    const component: IndexEntry[] = [];
    const visit = (fiber: FiberLike | null): void => {
      if (!fiber) return;
      if (fiber.tag === HOST_COMPONENT_TAG && fiber.stateNode instanceof Element) {
        const el = fiber.stateNode;
        const own = toLocation(fiber, 'EXACT');
        if (own) exact.push({ el, loc: own });
        // 组件级：最近带源码的祖先组件（跳过自身已有 EXACT 的情况仍记录，供组件行反查）
        let cur = fiber.return;
        while (cur) {
          if (isComponentFiber(cur)) {
            const loc = toLocation(cur, 'COMPONENT');
            if (loc) {
              component.push({ el, loc });
              break;
            }
          }
          cur = cur.return;
        }
      }
      visit(fiber.child);
      visit(fiber.sibling);
    };
    for (const root of findRoots()) visit(root);
    return { exact, component };
  }

  function fileMatches(entryPath: string, query: string): boolean {
    return entryPath === query || entryPath.endsWith(`/${query}`) || query.endsWith(`/${entryPath}`);
  }

  /** 源码 -> 页面 */
  function resolveSource(params: {
    filePath: string;
    line?: number;
    column?: number;
    marker: string;
    limit?: number;
  }): {
    appId: string;
    matchLevel: 'EXACT' | 'COMPONENT' | 'NONE';
    scope: 'POSITION' | 'LINE' | 'FILE' | null;
    marks: Array<{ mark: string; source: SourceLocation }>;
    total: number;
    reason: string | null;
  } {
    const { filePath, line, column, marker } = params;
    const limit = Math.min(params.limit ?? 20, MAX_MATCHES);
    const index = buildIndex();
    const scope: 'POSITION' | 'LINE' | 'FILE' =
      line != null && column != null ? 'POSITION' : line != null ? 'LINE' : 'FILE';

    const filter = (entries: IndexEntry[]): IndexEntry[] =>
      entries.filter((e) => {
        if (!fileMatches(e.loc.filePath, filePath)) return false;
        if (line != null && e.loc.line !== line) return false;
        if (scope === 'POSITION' && e.loc.column !== column) return false;
        return true;
      });

    const fileKnown =
      index.exact.some((e) => fileMatches(e.loc.filePath, filePath)) ||
      index.component.some((e) => fileMatches(e.loc.filePath, filePath));

    let level: 'EXACT' | 'COMPONENT' = 'EXACT';
    let hits = filter(index.exact);
    if (hits.length === 0) {
      level = 'COMPONENT';
      hits = filter(index.component);
    }
    if (hits.length === 0) {
      return {
        appId,
        matchLevel: 'NONE',
        scope: null,
        marks: [],
        total: 0,
        reason: fileKnown ? 'POSITION_NOT_RENDERED' : 'FILE_NOT_IN_MAPPING',
      };
    }
    // 同一元素可能经组件级重复命中，去重
    const unique: IndexEntry[] = [];
    const seenEl = new Set<Element>();
    for (const h of hits) {
      if (seenEl.has(h.el)) continue;
      seenEl.add(h.el);
      unique.push(h);
    }
    const picked = unique.slice(0, limit);
    const marks = picked.map((h, i) => {
      const mark = `${marker}-${i}`;
      h.el.setAttribute(LOCATOR_MARK_ATTR, mark);
      return { mark, source: h.loc };
    });
    return { appId, matchLevel: level, scope, marks, total: unique.length, reason: null };
  }

  // ---------------- postMessage 桥 ----------------
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window) return;
    const d = ev.data as Record<string, unknown> | null;
    if (!d || d[LOCATOR_MSG_REQ] !== true) return;
    const id = d.id as string;
    const op = d.op as string;
    const reply = (ok: boolean, payload: unknown): void => {
      window.postMessage({ [LOCATOR_MSG_RES]: true, id, ok, payload }, '*');
    };
    try {
      if (op === 'probe') {
        const index = buildIndex();
        reply(true, {
          appId,
          framework: 'react',
          adapterVersion: '0.1.0',
          diagnostics: {
            roots: findRoots().length,
            exactEntries: index.exact.length,
            componentEntries: index.component.length,
          },
        });
        return;
      }
      if (op === 'resolveElement') {
        const marker = d.marker as string;
        const el = document.querySelector(`[${LOCATOR_TARGET_ATTR}="${marker}"]`);
        el?.removeAttribute(LOCATOR_TARGET_ATTR);
        if (!el) {
          reply(false, { code: 'ELEMENT_NOT_FOUND', message: '目标元素标记已失效' });
          return;
        }
        reply(true, resolveElement(el));
        return;
      }
      if (op === 'resolveSource') {
        reply(true, resolveSource({
          filePath: String(d.filePath ?? ''),
          line: d.line as number | undefined,
          column: d.column as number | undefined,
          marker: String(d.marker ?? ''),
          limit: d.limit as number | undefined,
        }));
        return;
      }
      reply(false, { code: 'INVALID_ARGUMENT', message: `未知适配器操作: ${op}` });
    } catch (e) {
      reply(false, {
        code: 'INTERNAL_ERROR',
        message: e instanceof Error ? e.message : String(e),
      });
    }
  });
}
