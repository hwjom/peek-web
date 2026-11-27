/**
 * Peek Web 定位适配器 · Webpack 前置 loader
 *
 * 与 vite.ts 同一固化机制：在【原始源码】上同一趟完成
 *   jsx-source（写入原始行列）+ JSX -> jsxDEV（__source 随源码参数固化）。
 * 以 enforce:'pre' 抢在 ts-loader / babel-loader 等之前运行，
 * 下游 loader 再处理时已无 JSX 节点，无法覆写 __source，行号不被改坏。
 *
 * 由 peekReactLocatorWebpack() 自动注入，无需业务手动配置 loader。
 */
import { createRequire } from 'node:module';
import { transformSync } from '@babel/core';

const require = createRequire(import.meta.url);

const jsxSource = require('@babel/plugin-transform-react-jsx-source');
const jsxDev = require('@babel/plugin-transform-react-jsx-development');
const tsTransform = require('@babel/plugin-transform-typescript');

export default function peekReactLocatorLoader(this: { resourcePath?: string }, source: string): string {
  const id = (this.resourcePath ?? '').split('?')[0];
  if (!/\.[jt]sx$/.test(id) || id.includes('node_modules')) return source;
  const isTsx = id.endsWith('.tsx');
  const result = transformSync(source, {
    filename: id,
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
  return result?.code ?? source;
}