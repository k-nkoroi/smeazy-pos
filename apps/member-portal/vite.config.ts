import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@members-program': path.resolve(__dirname, '../../modules/members-program/src'),
    },
  },
  server: {
    port: 3100,
    fs: {
      allow: [path.resolve(__dirname, '../..')],
    },
  },
});
