import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { peekReactLocator } from '@peek/dev-adapter-react/vite';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const rootDir = dirname(fileURLToPath(import.meta.url));

// peekReactLocator 以 enforce:'pre' 在 plugin-react 之前用 babel 固化 __source（原始行列），
// 之后 plugin-react 再处理已无 JSX 节点，react-refresh 前导码不再污染行号。
export default defineConfig({
  plugins: [peekReactLocator(), react()],
  define: {
    __PEEK_APP_ROOT__: JSON.stringify(rootDir),
  },
});
