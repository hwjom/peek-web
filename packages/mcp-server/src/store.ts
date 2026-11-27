import type {
  ElementRef, ElementSourceInfo, ImageItem, NetworkRequestSummary, ToolError,
  PresenceInfo, PresenceReleaseReason, PresenceState, UserMessage, UserMessagePayload,
} from '@peek/protocol';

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

  /** 清除痕迹：丢弃选取缓存、图片缓存与全部抓包缓冲（不 detach 活动调试会话） */
  clearCaches(): void {
    this.lastPicks.clear();
    this.imageCache.clear();
    for (const cap of this.captures.values()) cap.requests.clear();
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

interface WaitResult {
  messages: UserMessage[];
  reason: PresenceReleaseReason;
}

interface MessageWaiter {
  id: string;
  resolve: (result: WaitResult) => void;
  timer: NodeJS.Timeout;
  createdAt: number;
}

/**
 * 用户从页面发来的消息队列：
 * - 有 AI 正在长轮询等待时，消息到达即刻交付（不入队）；
 * - 无人等待时入队缓冲，下次 wait 一次性取走；
 * - 队列超限淘汰最旧消息，避免无人消费时无界增长。
 * 同时维护 AI 会话在线状态快照（presence），供心跳推送给扩展面板。
 */
export class UserMessageStore {
  private queue: UserMessage[] = [];
  private seq = 0;
  private waitSeq = 0;
  private waiters: MessageWaiter[] = [];
  private lastReason: PresenceReleaseReason = null;
  /** 消息被 AI 会话消费时的回执回调（index.ts 接线为 bridge 推送 message-status 事件） */
  onDelivered: (messages: UserMessage[]) => void = () => {};

  push(payload: UserMessagePayload): UserMessage {
    const msg: UserMessage = {
      ...payload,
      messageId: `um_${++this.seq}`,
      seq: this.seq,
    };
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      this.lastReason = 'delivered';
      waiter.resolve({ messages: [msg], reason: 'delivered' });
      this.onDelivered([msg]);
      return msg;
    }
    this.queue.push(msg);
    if (this.queue.length > MAX_USER_MESSAGES) this.queue.shift();
    return msg;
  }

  /** 长轮询：有消息立即返回全部积压；否则等待至超时/被中止/连接断开 */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<WaitResult> {
    if (this.queue.length > 0) {
      const messages = this.queue;
      this.queue = [];
      this.lastReason = 'delivered';
      this.onDelivered(messages);
      return Promise.resolve({ messages, reason: 'delivered' });
    }
    return new Promise((resolve) => {
      const waiter: MessageWaiter = {
        id: `wait_${++this.waitSeq}`,
        resolve,
        timer: null as unknown as NodeJS.Timeout,
        createdAt: Date.now(),
      };
      const release = (reason: PresenceReleaseReason): void => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', onAbort);
        this.lastReason = reason;
        resolve({ messages: [], reason });
      };
      const onAbort = (): void => release('aborted');
      waiter.timer = setTimeout(() => release('timeout'), timeoutMs);
      signal?.addEventListener('abort', onAbort);
      this.waiters.push(waiter);
    });
  }

  /** 桥接断开：释放所有在途 waiter 并标记会话已结束 */
  markDisconnected(): void {
    this.lastReason = 'disconnected';
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve({ messages: [], reason: 'disconnected' });
    }
    this.waiters = [];
  }

  /** 在线状态快照：waiting=有在途等待；gone=被中止/断开；其余 idle */
  presence(): PresenceInfo {
    const state: PresenceState = this.waiters.length > 0
      ? 'waiting'
      : this.lastReason === 'aborted' || this.lastReason === 'disconnected'
        ? 'gone'
        : 'idle';
    return {
      state,
      waitingCount: this.waiters.length,
      activeWaitId: this.waiters[0]?.id ?? null,
      reason: this.lastReason,
      updatedAt: Date.now(),
    };
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /** 清除痕迹：丢弃未消费的用户消息（在途 waiter 不动） */
  clearQueue(): void {
    this.queue = [];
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