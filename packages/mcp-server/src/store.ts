import type { ElementRef, ElementSourceInfo, ImageItem, NetworkRequestSummary, ToolError, UserMessage, UserMessagePayload } from '@peek/protocol';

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

// ---------------- 用户消息队列（人 -> AI 反向通道） ----------------

const MAX_USER_MESSAGES = 200;

interface MessageWaiter {
  resolve: (messages: UserMessage[]) => void;
  timer: NodeJS.Timeout;
}

/**
 * 用户从页面发来的消息队列：
 * - 有 AI 正在长轮询等待时，消息到达即刻交付（不入队）；
 * - 无人等待时入队缓冲，下次 wait 一次性取走；
 * - 队列超限淘汰最旧消息，避免无人消费时无界增长。
 */
export class UserMessageStore {
  private queue: UserMessage[] = [];
  private seq = 0;
  private waiters: MessageWaiter[] = [];

  push(payload: UserMessagePayload): UserMessage {
    const msg: UserMessage = {
      ...payload,
      messageId: `um_${++this.seq}`,
      seq: this.seq,
    };
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve([msg]);
      return msg;
    }
    this.queue.push(msg);
    if (this.queue.length > MAX_USER_MESSAGES) this.queue.shift();
    return msg;
  }

  /** 长轮询：有消息立即返回全部积压；否则等待至超时返回空数组 */
  wait(timeoutMs: number): Promise<UserMessage[]> {
    if (this.queue.length > 0) {
      const messages = this.queue;
      this.queue = [];
      return Promise.resolve(messages);
    }
    return new Promise((resolve) => {
      const waiter: MessageWaiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve([]);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /** 只读查看最近积压消息（不消费、不移除） */
  peek(limit = 20): { pendingCount: number; recent: UserMessage[] } {
    return {
      pendingCount: this.queue.length,
      recent: this.queue.slice(-limit),
    };
  }

  get waitingCount(): number {
    return this.waiters.length;
  }
}