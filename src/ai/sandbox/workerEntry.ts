// Runs INSIDE a Web Worker that lives in a CSP-locked, opaque-origin iframe (see public/sandbox.html and host.ts).
// Receives an indicator script as text, evaluates it, and returns a sanitized result. This file is bundled (with the `ta`
// library) into one IIFE string by vite.config.ts → 'virtual:sandbox-worker-source'.
//
// Walls, from strongest to weakest:
//   1. the iframe's CSP (connect-src 'none', worker-src blob:) — the browser refuses every network request, also from this worker;
//   2. the opaque origin — no cookies, storage or DOM of the app;
//   3. the host's watchdog — a script that never returns is killed together with the whole iframe;
//   4. this file — the dangerous globals are removed/shadowed (defence in depth; do not rely on it alone).

import { handle } from './runner';
import { transferables } from './sanitize';
import type { ToWorker } from './types';

type Scope = {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  addEventListener(type: string, cb: (e: never) => void): void;
};
const scope = self as unknown as Scope;

/** globals a script has no business touching */
const BLOCKED = [
  'fetch', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel',
  'SharedWorker', 'Worker', 'RTCPeerConnection', 'localStorage', 'sessionStorage', 'openDatabase', 'FileReaderSync', 'WebAssembly',
  'self', 'globalThis', 'postMessage', 'close', 'onmessage', 'location', 'navigator',
] as const;

for (const name of BLOCKED) {
  if (name === 'self' || name === 'globalThis' || name === 'postMessage' || name === 'close' || name === 'onmessage') continue; // needed by this file
  try {
    Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
  } catch {
    /* some properties cannot be redefined; the CSP still blocks them */
  }
}

scope.addEventListener('message', (ev: { data: ToWorker }) => {
  const msg = ev.data;
  if (!msg || (msg.type !== 'describe' && msg.type !== 'run') || typeof msg.source !== 'string') return;
  const reply = handle(msg, BLOCKED);
  if (reply.type === 'run' && reply.ok) scope.postMessage(reply, transferables(reply.result));
  else scope.postMessage(reply);
});

scope.addEventListener('unhandledrejection', () => {
  /* nothing to report: every message is answered synchronously above */
});
