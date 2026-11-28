import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 纯业务测试页：刻意不接入 @peek/dev-adapter-react，验证插件对普通页面的零侵入交互能力
export default defineConfig({
  plugins: [react()],
});