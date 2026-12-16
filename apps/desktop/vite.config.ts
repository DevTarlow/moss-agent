import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import react from '@vitejs/plugin-react';
import {defineConfig, type Plugin} from 'vite';

const appRoot = dirname(fileURLToPath(import.meta.url));
const DEV_PORT = 5273;

/*
 * Development serves over Vite HMR; production CSP is enforced by Tauri
 * via `src-tauri/tauri.conf.json` (`app.security.csp`).
 */
const DEV_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' ipc: http://ipc.localhost ws://localhost:${DEV_PORT} http://localhost:${DEV_PORT}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'moss-csp',
    transformIndexHtml(html, context) {
      return html.replace(
        '<!--CSP-->',
        context.server
          ? `<meta http-equiv="Content-Security-Policy" content="${DEV_POLICY}" />`
          : '',
      );
    },
  };
}

export default defineConfig({
  root: appRoot,
  base: './',
  plugins: [react(), contentSecurityPolicy()],
  server: {
    port: DEV_PORT,
    strictPort: true,
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {index: resolve(appRoot, 'index.html')},
    },
  },
});
