import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
  // Relative base for builds so the same bundle works at a domain root and in a
  // GitHub Pages project subpath (/stickfight/) without a rebuild. Dev stays on
  // '/' because Vite's dev server does not fully support a relative base.
  //
  // Runtime asset fetches are already relative ('models/player.glb'), so they
  // resolve against the page URL and need no configuration either way.
  base: command === 'build' ? './' : '/',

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
}));
