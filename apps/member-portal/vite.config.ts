import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig(({ mode }) => {
  const isWp = mode === 'wp';
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@members-program': path.resolve(__dirname, '../../modules/members-program/src'),
      },
    },
    build: isWp
      ? {
          outDir: path.resolve(__dirname, '../../wordpress-plugins/smeazy-members-portal/assets'),
          emptyOutDir: true,
          cssCodeSplit: false,
          rollupOptions: {
            output: {
              entryFileNames: 'member-portal.js',
              chunkFileNames: 'member-portal-[name].js',
              assetFileNames: (assetInfo) =>
                assetInfo.name?.endsWith('.css') ? 'member-portal.css' : '[name][extname]',
            },
          },
        }
      : undefined,
    server: {
      port: 3100,
      fs: {
        allow: [path.resolve(__dirname, '../..')],
      },
    },
  };
});
