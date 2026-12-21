import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const hostPort = process.env.FORGE_PORT ?? '4317';
const clientPort = Number(process.env.FORGE_CLIENT_PORT ?? '5173');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: clientPort,
    proxy: {
      '/api': `http://127.0.0.1:${hostPort}`,
      '/ws': {
        target: `ws://127.0.0.1:${hostPort}`,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
