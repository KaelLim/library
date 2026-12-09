import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  server: {
    port: 8973,
    host: '0.0.0.0',  // 允許 Docker 容器連接
    allowedHosts: ['host.docker.internal', 'localhost'],
    // Supabase 只開 auth；資料、進度（SSE）與公開檔案都經 worker
    proxy: {
      '/auth': 'http://localhost:8000',
      '/storage': 'http://localhost:3001', // worker 公開檔案代理（worker 再打 localhost:8000）
      '/api': 'http://localhost:3001',
      '/books/r': 'http://localhost:3001', // 本機也能開閱讀器
      '/worker': {
        target: 'http://localhost:3001',
        rewrite: (path) => path.replace(/^\/worker/, ''),
      },
    },
  },
  build: {
    outDir: 'dist/client',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
      },
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
});
