/**
 * Peek Web 定位适配器 · Vite 前置插件
 *
 * 问题：@vitejs/plugin-react 的 react-refresh 前导码与导入改写会使
 * babel jsx-source 记录的 __source 行号相对原始文件整体偏移（实测 +19 行）。
 *
 * 方案：以 enforce:'pre' 在 plugin-react 之前运行一次 babel：
 *   1. retainLines 保持行号不变；
 *   2. jsx-source 以【原始文件】的行列写入 __source；
 *   3. 同一趟完成 JSX -> jsxDEV 转换，__source 随源码参数固化。
 * 之后 plugin-react 再处理时已无 JSX 节点，无法覆写 __source；
 * react-refresh 照常工作，行号保持精确。
 *
 * 仅开发态（apply:'serve'）；CRA / Next 等纯 babel 流水线无需本插件。
 */
import { createRequire } from 'node:module';
import { transformSync } from '@babel/core';

const require = createRequire(import.meta.url);

export interface PeekLocatorVitePlugin {
  name: string;
  enforce: 'pre';
  apply: 'serve';
  // map 用 any 以兼容 Vite/Rollup 的 SourceMapInput（本包不依赖 vite 类型）
  transform: (code: string, id: string) => { code: string; map: any } | null;
}

export function peekReactLocator(): PeekLocatorVitePlugin {
  const jsxSource = require('@babel/plugin-transform-react-jsx-source');
  const jsxDev = require('@babel/plugin-transform-react-jsx-development');
  const tsTransform = require('@babel/plugin-transform-typescript');

  return {
    name: 'peek-react-locator',
    enforce: 'pre',
    apply: 'serve',
    transform(code: string, id: string) {
      const cleanId = id.split('?')[0];
      if (!/\.[jt]sx$/.test(cleanId) || cleanId.includes('node_modules')) return null;
      const isTsx = cleanId.endsWith('.tsx');
      const result = transformSync(code, {
        filename: cleanId,
        babelrc: false,
        configFile: false,
        sourceType: 'module',
        retainLines: true,
        sourceMaps: true,
        plugins: [
          ...(isTsx ? [[tsTransform, { isTSX: true, allExtensions: true }]] : []),
          jsxSource,
          [jsxDev, { runtime: 'automatic', importSource: 'react' }],
        ],
      });
      if (!result?.code) return null;
      return { code: result.code, map: result.map };
    },
  };
}
