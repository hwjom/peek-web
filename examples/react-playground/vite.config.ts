import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const rootDir = dirname(fileURLToPath(import.meta.url));

// plugin-react 开发态默认启用 jsx-source 转换，fiber._debugSource 可用（React 18）
export default defineConfig({
  plugins: [react()],
  define: {
    __PEEK_APP_ROOT__: JSON.stringify(rootDir),
  },
});
