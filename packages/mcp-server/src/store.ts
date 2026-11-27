import type { ElementRef, ElementSourceInfo, ImageItem, NetworkRequestSummary, ToolError } from '@peek/protocol';

export interface Capture {
  captureId: string;
  tabId: number;
  startedAt: number;
  active: boolean;
  stoppedReason: string | null;
  /** requestId -> summary，插入序即时间序 */
  requests: Map<string, NetworkRequestSummary>;
}

export interface NetworkFilters {
  urlContains?: string;
  method?: string;
  resourceType?: string;
  statusMin?: number;
  statusMax?: number;
}

const MAX_REQUESTS_PER_CAPTURE = 2000;
const MAX_CAPTURES = 10;

/** 用户在页面上完成的一次选取（locator-pick 事件） */
export interface PickResult {
  tabId: number;
  pickedAt: number;
  url: string;
  element: ElementRef;
  info: ElementSourceInfo | null;
  error: ToolError | null;
}

/** 服务端抓包缓冲：默认只存摘要，正文按需向扩展获取。 */
export class CaptureStore {
  private captures = new Map<string, Capture>();
  selectedTabId: number | null = null;
  /** 最近一次 image_list 的结果（tabId -> items），跨请求共享 */
  imageCache = new Map<number, ImageItem[]>();
  /** 最近一次页面选取结果（tabId -> pick），跨请求共享 */
  lastPicks = new Map<number, PickResult>();

  create(captureId: string, tabId: number): Capture {
    // 控制内存：淘汰最旧的已停止会话
    if (this.captures.size >= MAX_CAPTURES) {
      for (const [id, cap] of this.captures) {
        if (!cap.active) {
          this.captures.delete(id);
          break;
        }
      }
    }
    const cap: Capture = {
      captureId,
      tabId,
      startedAt: Date.now(),
      active: true,
      stoppedReason: null,
      requests: new Map(),
    };
    this.captures.set(captureId, cap);
    return cap;
  }

  get(captureId: string): Capture | undefined {
    return this.captures.get(captureId);
  }

  findActiveByTab(tabId: number): Capture | undefined {
    for (const cap of this.captures.values()) {
      if (cap.tabId === tabId && cap.active) return cap;
    }
    return undefined;
  }

  upsertRequest(summary: NetworkRequestSummary): void {
    const cap = this.captures.get(summary.captureId);
    if (!cap) return;
    const existing = cap.requests.get(summary.requestId);
    if (existing) {
      cap.requests.set(summary.requestId, { ...existing, ...summary });
      return;
    }
    if (cap.requests.size >= MAX_REQUESTS_PER_CAPTURE) {
      const oldest = cap.requests.keys().next().value;
      if (oldest !== undefined) cap.requests.delete(oldest);
    }
    cap.requests.set(summary.requestId, summary);
  }

  markStopped(captureId: string, reason: string): void {
    const cap = this.captures.get(captureId);
    if (cap) {
      cap.active = false;
      cap.stoppedReason = reason;
    }
  }

  markStoppedByTab(tabId: number, reason: string): void {
    for (const cap of this.captures.values()) {
      if (cap.tabId === tabId && cap.active) {
        cap.active = false;
        cap.stoppedReason = reason;
      }
    }
  }

  list(captureId: string, filters: NetworkFilters): NetworkRequestSummary[] {
    const cap = this.captures.get(captureId);
    if (!cap) return [];
    const out: NetworkRequestSummary[] = [];
    for (const r of cap.requests.values()) {
      if (filters.urlContains && !r.url.includes(filters.urlContains)) continue;
      if (filters.method && r.method.toUpperCase() !== filters.method.toUpperCase()) continue;
      if (filters.resourceType && r.resourceType !== filters.resourceType) continue;
      if (filters.statusMin !== undefined && (r.status === null || r.status < filters.statusMin)) continue;
      if (filters.statusMax !== undefined && (r.status === null || r.status > filters.statusMax)) continue;
      out.push(r);
    }
    return out;
  }
}