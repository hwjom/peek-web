import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  BridgeMessage,
  ExtensionCommand,
  ExtensionRequest,
  ToolError,
  ToolResult,
} from '@peek/protocol';
import { PROTOCOL_VERSION } from '@peek/protocol';
import type { PeekConfig } from './config.js';

const SERVER_VERSION = '0.1.0';
const COMMAND_TIMEOUT_MS = 30_000;

interface Pending {
  resolve: (r: ToolResult) => void;
  timer: NodeJS.Timeout;
}

export type BridgeEventHandler = (event: string, payload: unknown) => void;
export type BridgeRequestHandler = (
  request: ExtensionRequest,
  params: Record<string, unknown>,
) => Promise<ToolResult>;

/** 仅监听 127.0.0.1 的 WebSocket 桥；本机单用户，扩展直连、无身份校验。 */
export class Bridge {
  private wss: WebSocketServer | null = null;
  private ext: WebSocket | null = null;
  private extVersion = '';
  private pending = new Map<string, Pending>();
  private eventHandler: BridgeEventHandler = () => {};
  private requestHandler: BridgeRequestHandler = async (request) => ({
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: `服务端未注册请求处理器: ${request}` },
  });
  /** 已处理过的 commandId，防止重连后重复执行 */
  private seenCommands = new Set<string>();

  constructor(private config: PeekConfig) {}

  onEvent(handler: BridgeEventHandler): void {
    this.eventHandler = handler;
  }

  onRequest(handler: BridgeRequestHandler): void {
    this.requestHandler = handler;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: this.config.port,
        maxPayload: 64 * 1024 * 1024,
      });
      wss.on('error', reject);
      wss.on('listening', () => {
        console.error(
          `[peek] bridge listening on ws://127.0.0.1:${this.config.port}`,
        );
        resolve();
      });
      wss.on('connection', (socket) => this.handleConnection(socket));
      this.wss = wss;
    });
  }

  private handleConnection(socket: WebSocket): void {
    let authed = false;
    const helloTimer = setTimeout(() => {
      if (!authed) socket.close(4001, 'hello timeout');
    }, 5000);

    socket.on('message', (raw) => {
      let msg: BridgeMessage;
      try {
        msg = JSON.parse(String(raw)) as BridgeMessage;
      } catch {
        socket.close(4002, 'bad json');
        return;
      }
      if (!authed) {
        // 本机单用户：无身份校验，仅要求协议握手
        if (msg.kind !== 'hello') {
          socket.close(4003, 'expected hello');
          return;
        }
        authed = true;
        clearTimeout(helloTimer);
        // 单扩展连接：新连接替换旧连接
        if (this.ext && this.ext !== socket) this.ext.close(4000, 'replaced');
        this.ext = socket;
        this.extVersion = msg.extVersion;
        socket.send(
          JSON.stringify({
            kind: 'hello-ok',
            protocolVersion: PROTOCOL_VERSION,
            serverVersion: SERVER_VERSION,
          }),
        );
        console.error(`[peek] extension connected (v${msg.extVersion})`);
        return;
      }
      this.handleMessage(msg);
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (this.ext === socket) {
        this.ext = null;
        console.error('[peek] extension disconnected');
        this.failAllPending({
          code: 'EXTENSION_DISCONNECTED',
          message: '扩展连接已断开，等待自动重连后重试',
          retryable: true,
        });
      }
    });
    socket.on('error', () => socket.close());
  }

  private handleMessage(msg: BridgeMessage): void {
    if (msg.kind === 'result') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve({ ok: msg.ok, data: msg.data, error: msg.error });
      return;
    }
    if (msg.kind === 'event') {
      this.eventHandler(msg.event, msg.payload);
      return;
    }
    if (msg.kind === 'request') {
      void this.handleRequest(msg.id, msg.request, msg.params ?? {});
      return;
    }
    if (msg.kind === 'ping') {
      this.ext?.send(JSON.stringify({ kind: 'pong' }));
    }
  }

  private async handleRequest(
    id: string,
    request: ExtensionRequest,
    params: Record<string, unknown>,
  ): Promise<void> {
    let result: ToolResult;
    try {
      result = await this.requestHandler(request, params);
    } catch (e) {
      result = {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: e instanceof Error ? e.message : String(e) },
      };
    }
    if (this.ext?.readyState === WebSocket.OPEN) {
      this.ext.send(JSON.stringify({ kind: 'request-result', id, ...result }));
    }
  }

  private failAllPending(error: ToolError): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error });
    }
    this.pending.clear();
  }

  get connected(): boolean {
    return this.ext !== null && this.ext.readyState === WebSocket.OPEN;
  }

  /** 服务端主动向扩展推送事件（如 presence 心跳）；未连接返回 false */
  pushEvent(event: string, payload: unknown): boolean {
    if (!this.connected) return false;
    this.ext!.send(JSON.stringify({ kind: 'event', event, payload }));
    return true;
  }

  status() {
    return {
      serverVersion: SERVER_VERSION,
      bridge: { host: '127.0.0.1', port: this.config.port },
      extensionConnected: this.connected,
      extensionVersion: this.extVersion || null,
    };
  }

  /** 发送命令到扩展并等待结果；commandId 幂等去重。 */
  sendCommand(
    command: ExtensionCommand,
    params: Record<string, unknown> = {},
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<ToolResult> {
    if (!this.connected) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'EXTENSION_DISCONNECTED',
          message:
            'Chrome 扩展未连接。请确认扩展已加载且未被手动断开（见扩展弹窗）。',
          retryable: true,
        },
      });
    }
    const id = randomUUID();
    if (this.seenCommands.has(id)) {
      return Promise.resolve({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'duplicate command id' },
      });
    }
    this.seenCommands.add(id);
    if (this.seenCommands.size > 5000) this.seenCommands.clear();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: `命令 ${command} 超时（${timeoutMs}ms）`,
            retryable: true,
          },
        });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.ext!.send(JSON.stringify({ kind: 'command', id, command, params }));
    });
  }
}