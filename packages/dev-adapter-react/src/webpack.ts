/**
 * Peek Web 定位适配器 · Webpack 插件
 *
 * 一行接入，等价于 Vite 侧 peekReactLocator() + __PEEK_APP_ROOT__ 宏：
 *   1. 注入 enforce:'pre' 的固化 loader（原始行列 jsx-source + JSX->jsxDEV），
 *      抢在 ts-loader / babel-loader 之前，行号不被下游 loader 改坏；
 *   2. 通过 DefinePlugin 注入 __PEEK_APP_ROOT__ = 项目根（compiler.context），
 *      业务入口的 installPeekReactAdapter({ rootDir: __PEEK_APP_ROOT__ }) 无需手写路径。
 *
 * 仅开发态使用；生产构建不应引入本包。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface WebpackCompilerLike {
  context: string;
  webpack?: { DefinePlugin: new (defs: Record<string, string>) => unknown };
  options: {
    plugins: unknown[];
    module: { rules: unknown[] };
  };
}

export function peekReactLocatorWebpack() {
  const loaderPath = require.resolve('./webpack-loader.js');
  return {
    apply(compiler: WebpackCompilerLike): void {
      const DefinePlugin = compiler.webpack?.DefinePlugin;
      if (DefinePlugin) {
        compiler.options.plugins.push(
          new DefinePlugin({ __PEEK_APP_ROOT__: JSON.stringify(compiler.context) }),
        );
      }
      compiler.options.module.rules.unshift({
        test: /\.[jt]sx$/,
        exclude: /node_modules/,
        enforce: 'pre',
        use: [{ loader: loaderPath }],
      });
    },
  };
}