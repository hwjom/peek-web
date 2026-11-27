import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { peekReactLocator } from '@peek/dev-adapter-react/vite';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [peekReactLocator(), react()],
  define: {
    __PEEK_APP_ROOT__: JSON.stringify(rootDir),
  },
  server: { port: 7100 },
});