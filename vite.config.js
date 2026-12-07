import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 8787
  },
  optimizeDeps: {
    entries: ['index.html']
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('/node_modules/chart.js') || norm.includes('/node_modules/@kurkle')) {
            return 'vendor-chart';
          }
          if (norm.includes('/src/core/')) {
            return 'core';
          }
          return undefined;
        }
      }
    }
  },
  test: {
    include: ['tests/**/*.test.js'],
    exclude: ['node_modules', 'dist', 'data']
  }
});
