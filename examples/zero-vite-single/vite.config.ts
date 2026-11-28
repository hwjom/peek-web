import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 普通 Vite 配置：只有官方 plugin-react，无任何定位插件
export default defineConfig({
  plugins: [react()],
  server: { port: 7300, strictPort: true },
});