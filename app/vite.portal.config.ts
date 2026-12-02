import { defineConfig } from 'vite'

// One self-contained classic script (IIFE, nothing imported at runtime) for the portal window.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'src-tauri/resources',
    emptyOutDir: false,
    target: 'es2020',
    minify: false,
    lib: { entry: 'src/portal/inject.ts', formats: ['iife'], name: 'StockPortalBundle', fileName: () => 'portal-inject.js' },
  },
})
