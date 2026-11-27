import { defineConfig } from 'vite';
import qiankun from 'vite-plugin-qiankun';
import { peekReactLocator } from '@peek/dev-adapter-react/vite';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const rootDir = dirname(fileURLToPath(import.meta.url));

// useDevMode 下 react-refresh 前导码与 qiankun 注入冲突，故不启用 @vitejs/plugin-react；
// JSX 由 peekReactLocator（开发态）与 esbuild automatic runtime（构建态）处理。
export default defineConfig(({ mode }) => ({
  base: mode === 'development' ? 'http://localhost:7101/' : '/qk-sub/',
  plugins: [peekReactLocator(), qiankun('qk-sub', { useDevMode: true })],
  define: {
    __PEEK_APP_ROOT__: JSON.stringify(rootDir),
  },
  esbuild: { jsx: 'automatic' },
  server: {
    port: 7101,
    cors: true,
    origin: 'http://localhost:7101',
  },
}));