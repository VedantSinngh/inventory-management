import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// API/socket URLs are read at build time from VITE_* env vars (see src/config.js).
// VITE_DEV_PROXY_TARGET only affects the local `vite dev` server.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
    plugins: [react()],
    server: {
      port: Number(env.VITE_DEV_PORT) || 5173,
      host: true, // expose to Docker network
      proxy: {
        '/api': {
          target: env.VITE_DEV_PROXY_TARGET || 'http://localhost:5000',
          changeOrigin: true,
        }
      }
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      chunkSizeWarningLimit: 1000,
    }
  }
})
