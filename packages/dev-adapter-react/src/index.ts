/**
 * Peek Web 开发态定位适配器（React 18）· 安装式入口（精确模式）
 *
 * 业务代码在开发入口调用 installPeekReactAdapter({ appId, rootDir })，
 * 配合 vite/webpack 前置插件固化行号，filePath 返回项目相对路径。
 * 核心逻辑（fiber 读取/注册表/归属路由/分发器）在 core.ts，与注入式共用。
 *
 * 零侵入需求见 inject.ts（扩展按需注入，业务代码不引用本包）。
 * 共存规则：页面存在安装式适配器时，注入式整体让位，本入口行为不变。
 *
 * 仅在开发环境安装；生产构建不应包含本包。React 19 移除了
 * fiber._debugSource，本版本明确只支持 React 18。
 */
import { createEntry, installEntry, realWindow } from './core.js';

export interface PeekReactAdapterOptions {
  /** 应用唯一标识；微前端场景下主/子应用各取不同值 */
  appId: string;
  /** 项目根目录绝对路径（构建时注入），用于归属判定与把 __source.fileName 归一为相对路径 */
  rootDir?: string;
}

export function installPeekReactAdapter(options: PeekReactAdapterOptions): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  installEntry(
    realWindow(),
    createEntry({ appId: options.appId, rootDir: options.rootDir ?? null }),
  );
}