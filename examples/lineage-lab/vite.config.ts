import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 普通 Vite 配置 + 本地 mock 接口（dev server 中间件），无任何定位插件
const mockReport = {
  code: 0,
  data: {
    totalAmount: 8240,
    totalText: '8,240',
    conversionRate: 12.5,
    orderCount: 3,
    statusLabel: '已完成',
    list: [
      { id: 'A-1001', amount: 1200.5, status: '已完成' },
      { id: 'A-1002', amount: 6800, status: '已完成' },
      { id: 'A-1003', amount: 239.5, status: '待支付' },
    ],
  },
};

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'lineage-lab-mock-api',
      configureServer(server) {
        server.middlewares.use('/api/report', (_req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(mockReport));
        });
      },
    },
  ],
  server: { port: 5190, strictPort: true },
});