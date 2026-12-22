import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { occtWithoutEvalPlugin } from './scripts/occt-without-eval.ts'

export default defineConfig({
  // Listed twice: workers get these plugins in development, and only `worker.plugins` in a build.
  plugins: [react(), occtWithoutEvalPlugin()],
  clearScreen: false,
  server: { port: 5183, strictPort: true, watch: { ignored: ['**/src-tauri/**', '**/dist-mcp/**'] } },
  // Pre-bundling would skip the plugin in development.
  optimizeDeps: { exclude: ['occt-import-js'] },
  worker: { format: 'es', plugins: () => [occtWithoutEvalPlugin()] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
