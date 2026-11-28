/**
 * Peek Web 定位适配器 · 注入式入口（方案 D，业务代码零改动）
 *
 * 由扩展打包为 locator-main.js，在内容脚本探测不到安装式适配器时，
 * 经 chrome.scripting.executeScript({ world: 'MAIN' }) 按需注入页面主世界。
 *
 * 与安装式的差异：
 *   - 无 appId/rootDir 业务声明：appId 固定 LOCATOR_INJECTED_APP_ID，
 *     filePath 返回磁盘绝对路径，归属由服务端按已注册工作区最长前缀匹配；
 *   - 行号来自业务自身开发管线的 jsx-source 默认产物，无前置校准，
 *     漂移兜底由服务端负责；
 *   - 共存让位：注册表已有安装式条目时本入口不注册；即便先注入后安装，
 *     分发器也会在安装式出现后忽略注入式条目（精确模式优先）。
 *
 * 注入读活 DOM，无加载时序约束；重复注入按同 appId 替换，幂等。
 */
import { LOCATOR_INJECTED_APP_ID } from '@peek/protocol';
import { createEntry, hasInstalledAdapter, installEntry, realWindow } from './core.js';

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const win = realWindow();
  if (!hasInstalledAdapter(win)) {
    installEntry(
      win,
      createEntry({
        appId: LOCATOR_INJECTED_APP_ID,
        rootDir: null,
        absolutePaths: true,
        injected: true,
      }),
    );
  }
}