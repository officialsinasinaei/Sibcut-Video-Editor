import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  assetsInclude: ['**/*.onnx'],
  optimizeDeps: {
    exclude: ['onnxruntime-web'],
  },
  build: {
    target: 'es2022',
    cssTarget: 'safari16',
    chunkSizeWarningLimit: 900,
  },
  server: {
    host: '127.0.0.1',
    port: 5517,
    strictPort: true,
  },
  worker: {
    format: 'es',
  },
  test: {
    environment: 'jsdom',
    pool: 'vmThreads',
    include: ['tests/**/*.test.js'],
    setupFiles: ['tests/setup.js'],
    // Accessibility scans of whole panels and the audio and optical flow
    // renders take a few seconds each; leave room on busy machines.
    testTimeout: 60_000,
  },
});
