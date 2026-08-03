import { defineConfig } from 'vite';

export default defineConfig({
  server: { port: 5173, host: true },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        // three is ~600KB and never changes between builds; keeping it in its
        // own chunk means gameplay edits don't invalidate it in cache.
        // Vite 8 (rolldown) requires the function form.
        manualChunks: (id) => (id.includes('node_modules/three') ? 'three' : undefined),
      },
    },
  },
});
