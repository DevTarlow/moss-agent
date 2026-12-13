import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import react from '@vitejs/plugin-react';
import {defineConfig, type Plugin} from 'vite';

const appRoot = dirname(fileURLToPath(import.meta.url));
const DEV_PORT = 5273;

/*
 * The packaged window loads its bundle over `file:` rather than from a server,
 * so the policy has to allow `file:`. It reaches the machine only through IPC,
 * which is why the released build needs no network privileges at all — the main
 * process is what talks to the model server.
 */
const BUILD_POLICY = [
  "default-src 'self' file:",
  "script-src 'self' file:",
  "style-src 'self' 'unsafe-inline' file:",
  "img-src 'self' data: blob: file:",
  "font-src 'self' file:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * Development needs inline scripts (the React refresh preamble), inline styles
 * and a websocket for HMR — but not `unsafe-eval`, which is the one concession
 * Electron's security check actually complains about. Keeping a policy here
 * means the warning never trains us to ignore it, and dev stays close to the
 * posture the packaged app ships with.
 */
const DEV_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' ws://localhost:${DEV_PORT} http://localhost:${DEV_PORT}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'moss-csp',
    transformIndexHtml(html, context) {
      const policy = context.server ? DEV_POLICY : BUILD_POLICY;
      return html.replace(
        '<!--CSP-->',
        `<meta http-equiv="Content-Security-Policy" content="${policy}" />`,
      );
    },
  };
}

export default defineConfig({
  root: appRoot,
  // Relative asset URLs, because the packaged window has no server to be
  // relative to.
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
