/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { build as esbuild } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appCsp } from './shared/csp';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * virtual:sandbox-worker-source
 * Bundles src/ai/sandbox/workerEntry.ts (plus the indicators `ta` library) into ONE
 * self-contained IIFE string. The sandbox host creates a Blob worker from this string
 * inside a CSP-locked, opaque-origin iframe, so user/AI-written indicator code cannot
 * touch the network, storage, or the app.
 */
function sandboxWorkerSource(): Plugin {
  const id = 'virtual:sandbox-worker-source';
  const resolved = '\0' + id;
  const entry = path.join(root, 'src/ai/sandbox/workerEntry.ts');
  return {
    name: 'sandbox-worker-source',
    resolveId(source) {
      return source === id ? resolved : null;
    },
    async load(source) {
      if (source !== resolved) return null;
      const result = await esbuild({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
        minify: true,
        logLevel: 'silent',
      });
      const code = result.outputFiles[0].text;
      this.addWatchFile(entry);
      return `export default ${JSON.stringify(code)};`;
    },
  };
}

/**
 * Adds the Content-Security-Policy as a <meta> tag to the BUILT index.html (not in dev: Vite's dev server needs inline scripts).
 * A plain static host (GitHub/Cloudflare Pages, Netlify) cannot be relied on to send headers; the meta tag works everywhere. The hub
 * additionally sends the same policy as a header. Set VITE_EXTRA_CONNECT="https://my-hub.example.com" to allow one more origin.
 */
function cspMeta(): Plugin {
  const extra = (process.env.VITE_EXTRA_CONNECT ?? '').split(/[\s,]+/).filter((h) => /^(https?|wss?):\/\/[A-Za-z0-9.:-]+$/.test(h));
  const csp = appCsp(extra);
  return {
    name: 'csp-meta',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (html) => html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`) },
  };
}

export default defineConfig({
  plugins: [preact(), sandboxWorkerSource(), cspMeta()],
  resolve: {
    alias: {
      '@': path.join(root, 'src'),
      '@shared': path.join(root, 'shared'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8787', changeOrigin: false },
      '/ws': { target: 'ws://localhost:8787', ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts', 'server/**/*.test.ts', 'shared/**/*.test.ts'],
    testTimeout: 20000,
  },
});
