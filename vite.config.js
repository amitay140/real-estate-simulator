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
    emptyOutDir: true
  },
  test: {
    include: ['tests/**/*.test.js'],
    exclude: ['node_modules', 'dist', 'data']
  }
});
