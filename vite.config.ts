import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:4320',
      '/mcp': 'http://127.0.0.1:4320',
      '/reports': 'http://127.0.0.1:4320',
    },
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
});
