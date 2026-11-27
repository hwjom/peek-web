/**
 * Peek Web 开发态定位适配器（React 18）
 *
 * 原理：开发构建下 @babel/plugin-transform-react-jsx-source 会给每个 JSX 元素
 * 附加 __source，React 18 将其保存在 fiber._debugSource。本适配器：
 *   1. 页面 -> 源码：从 DOM 节点找到 fiber，读取自身/最近组件的 _debugSource；
 *   2. 源码 -> 页面：遍历 fiber 树建立 源码位置 -> DOM 元素 的反向索引。
 *
 * 微前端（qiankun 等）支持：
 *   - 主/子应用各自 install，注册进真实 window 上的共享注册表（锚定 document.defaultView，
 *     不受 qiankun ProxySandbox 私有状态池影响）；消息监听器全局只装一次，分发给所有适配器。
 *   - 元素归属按 _debugSource.fileName 是否落在适配器 rootDir 内判定（最长前缀优先），
 *     应答带正确 appId；单适配器时不做归属门槛，保持单应用旧行为。
 *   - 各适配器索引只收录归属自己应用的 fiber；反查按文件归属路由。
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
  /** 项目根目录绝对路径（构建时注入），用于归属判定与把 __source.fileName 归一为相对路径 */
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
const ADAPTER_VERSION = '0.2.0';

interface ProbeInfo {
  appId: string;
  framework: 'react';
  adapterVersion: string;
  diagnostics: { roots: number; exactEntries: number; componentEntries: number };
}

interface ResolveSourceResult {
  appId: string;
  matchLevel: 'EXACT' | 'COMPONENT' | 'NONE';
  scope: 'POSITION' | 'LINE' | 'FILE' | null;
  marks: Array<{ mark: string; source: SourceLocation }>;
  total: number;
  reason: string | null;
}

interface AdapterEntry {
  appId: string;
  rootDir: string | null;
  probe(): ProbeInfo;
  resolveElement(el: Element): { info: ElementSourceInfo; owned: boolean };
  resolveSource(params: {
    filePath: string;
    line?: number;
    column?: number;
    marker: string;
    limit?: number;
  }): ResolveSourceResult;
}

declare global {
  interface Window {
    __peekReactAdapterInstalled?: boolean;
    /** 共享注册表：跨主/子应用的不同打包副本共用同一实例 */
    __peekAdapterRegistry__?: Map<string, AdapterEntry>;
    __peekLocatorDispatcherInstalled__?: boolean;
  }
}

/** 真实 window 锚点：qiankun 沙箱内 document.defaultView 仍指向真实 window */
function realWindow(): Window {
  return (document.defaultView ?? window) as Window;
}

function ownsPath(rootDir: string | null, fileName: string): boolean {
  if (!rootDir) return false;
  const prefix = rootDir.endsWith('/') ? rootDir : `${rootDir}/`;
  return fileName.startsWith(prefix);
}

function getFiber(el: Element): FiberLike | null {
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  return key ? ((el as unknown as Record<string, FiberLike>)[key] ?? null) : null;
}

function isComponentFiber(fiber: FiberLike): boolean {
  // 函数组件(0)/类组件(1)/memo(14)/forwardRef(11) 等，type 为对象或函数
  return typeof fiber.type === 'function' ||
    (typeof fiber.type === 'object' && fiber.type !== null);
}

function componentName(fiber: FiberLike): string | null {
  const t = fiber.type as { displayName?: string; name?: string } | string | null;
  if (!t || typeof t === 'string') return null;
  return t.displayName || t.name || null;
}

/** 沿自身与 return 链找第一个带源码的 fiber（归属判定用原始 fileName） */
function firstSourceFiber(fiber: FiberLike | null): FiberLike | null {
  let cur = fiber;
  let depth = 0;
  while (cur && depth < MAX_CHAIN + 1) {
    if (cur._debugSource?.fileName) return cur;
    cur = cur.return;
    depth += 1;
  }
  return null;
}

function createEntry(options: PeekReactAdapterOptions): AdapterEntry {
  const appId = options.appId;
  const rootDir = options.rootDir ?? null;

  function normalizePath(fileName: string): string {
    if (rootDir && fileName.startsWith(rootDir)) {
      return fileName.slice(rootDir.length).replace(/^\//, '');
    }
    const srcIdx = fileName.lastIndexOf('/src/');
    if (srcIdx >= 0) return fileName.slice(srcIdx + 1);
    return fileName.split('/').slice(-2).join('/');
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

  /** 页面 -> 源码 */
  function resolveElement(el: Element): { info: ElementSourceInfo; owned: boolean } {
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
      return { info: base, owned: false };
    }
    const srcFiber = firstSourceFiber(fiber);
    const owned = ownsPath(rootDir, srcFiber?._debugSource?.fileName ?? '');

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
    return { info: base, owned };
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

  /** 源码 -> 页面：即时重建索引；只收录归属本应用的 fiber（无 rootDir 时不过滤，兼容旧接入） */
  function buildIndex(): { exact: IndexEntry[]; component: IndexEntry[]; ownedRoots: number } {
    const exact: IndexEntry[] = [];
    const component: IndexEntry[] = [];
    let ownedRoots = 0;
    const visit = (fiber: FiberLike | null, ctx: { hasOwned: boolean }): void => {
      if (!fiber) return;
      if (fiber.tag === HOST_COMPONENT_TAG && fiber.stateNode instanceof Element) {
        const raw = fiber._debugSource?.fileName ?? '';
        const mine = !rootDir || ownsPath(rootDir, raw);
        if (mine && raw) {
          ctx.hasOwned = true;
          const el = fiber.stateNode;
          const own = toLocation(fiber, 'EXACT');
          if (own) exact.push({ el, loc: own });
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
      }
      visit(fiber.child, ctx);
      visit(fiber.sibling, ctx);
    };
    for (const root of findRoots()) {
      const ctx = { hasOwned: false };
      visit(root, ctx);
      if (ctx.hasOwned) ownedRoots += 1;
    }
    return { exact, component, ownedRoots };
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
  }): ResolveSourceResult {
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

  function probe(): ProbeInfo {
    const index = buildIndex();
    return {
      appId,
      framework: 'react',
      adapterVersion: ADAPTER_VERSION,
      diagnostics: {
        roots: index.ownedRoots,
        exactEntries: index.exact.length,
        componentEntries: index.component.length,
      },
    };
  }

  return { appId, rootDir, probe, resolveElement, resolveSource };
}

/** 全局唯一消息分发器：读共享注册表，按归属路由应答 */
function ensureDispatcher(win: Window): void {
  if (win.__peekLocatorDispatcherInstalled__) return;
  win.__peekLocatorDispatcherInstalled__ = true;

  win.addEventListener('message', (ev: MessageEvent) => {
    // 沙箱兼容：与真实 window 比较，而非可能为 Proxy 的当前 window
    if (ev.source !== win) return;
    const d = ev.data as Record<string, unknown> | null;
    if (!d || d[LOCATOR_MSG_REQ] !== true) return;
    const id = d.id as string;
    const op = d.op as string;
    const entries = [...(win.__peekAdapterRegistry__?.values() ?? [])];
    const reply = (ok: boolean, payload: unknown): void => {
      win.postMessage({ [LOCATOR_MSG_RES]: true, id, ok, payload }, '*');
    };
    if (entries.length === 0) return;
    try {
      if (op === 'probe') {
        const apps = entries.map((e) => e.probe());
        // 兼容旧字段（取首个适配器），同时给出多应用列表
        reply(true, { ...apps[0], apps });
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
        const results = entries.map((e) => e.resolveElement(el));
        // 归属路由：优先取「有归属」且 rootDir 最长者。
        const owned = results
          .map((r, i) => ({ r, len: entries[i].rootDir?.length ?? 0 }))
          .filter((x) => x.r.owned)
          .sort((a, b) => b.len - a.len);
        let chosen: { info: ElementSourceInfo; owned: boolean } | undefined;
        if (owned.length > 0) {
          chosen = owned[0].r;
        } else if (entries.length === 1 && !entries[0].rootDir) {
          // 旧接入省略 rootDir：无门槛兜底，保持单应用旧行为
          chosen = results[0];
        } else if (entries.length > 1) {
          // 多应用都无归属：降级到无 rootDir 的兜底适配器
          chosen = results.find((_, i) => !entries[i].rootDir);
        }
        // 单应用且声明了 rootDir（子应用-only 模式）：非本应用元素不代答，
        // chosen 保持 undefined → 如实 UNRESOLVED/OWNERSHIP_UNMATCHED。
        if (chosen) {
          reply(true, chosen.info);
        } else {
          reply(true, {
            appId: null,
            framework: 'react',
            evidence: 'UNRESOLVED',
            primary: null,
            componentChain: [],
            reason: 'OWNERSHIP_UNMATCHED',
          });
        }
        return;
      }
      if (op === 'resolveSource') {
        const marker = String(d.marker ?? '');
        const requestedApp = d.appId as string | undefined;
        const targets = requestedApp
          ? entries.filter((e) => e.appId === requestedApp)
          : entries;
        if (targets.length === 0) {
          reply(false, { code: 'ADAPTER_NOT_FOUND', message: `未注册的应用: ${requestedApp}` });
          return;
        }
        const params = {
          filePath: String(d.filePath ?? ''),
          line: d.line as number | undefined,
          column: d.column as number | undefined,
          limit: d.limit as number | undefined,
        };
        // 各适配器用独立 mark 前缀，避免跨应用标记串扰
        const results = targets.map((e, i) =>
          e.resolveSource({ ...params, marker: `${marker}~${i}` }));
        const nonNone = results.filter((r) => r.matchLevel !== 'NONE');
        const chosen = [...nonNone].sort((a, b) => b.total - a.total)[0] ?? results[0];
        // 清理落选适配器打上的标记
        const keep = new Set(chosen.marks.map((m) => m.mark));
        document.querySelectorAll(`[${LOCATOR_MARK_ATTR}]`).forEach((node) => {
          const v = node.getAttribute(LOCATOR_MARK_ATTR) ?? '';
          if (v.startsWith(marker) && !keep.has(v)) node.removeAttribute(LOCATOR_MARK_ATTR);
        });
        const otherApps = nonNone.filter((r) => r !== chosen).map((r) => r.appId);
        reply(true, otherApps.length > 0 ? { ...chosen, otherApps } : chosen);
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

export function installPeekReactAdapter(options: PeekReactAdapterOptions): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const win = realWindow();
  if (!win.__peekAdapterRegistry__) {
    win.__peekAdapterRegistry__ = new Map<string, AdapterEntry>();
  }
  // 同 appId 重复安装（HMR）：替换条目而非叠加
  win.__peekAdapterRegistry__.set(options.appId, createEntry(options));
  win.__peekReactAdapterInstalled = true;
  ensureDispatcher(win);
}