/**
 * Takes the worker's ways out away from it, before Mermaid is loaded. A worker
 * goes by the content policy of its own file, and the desktop app sends one with
 * pages only, so nothing else would hold a worker back. This stops a library that
 * is led astray by a document, not one that means harm: `import()` can't be removed.
 */
const WAYS_OUT = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "EventSource",
  "WebTransport",
  "importScripts",
  "FontFace",
  "fonts",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "caches",
  "indexedDB",
];

export function closeWaysOut(scope: object, names = WAYS_OUT): void {
  for (const name of names) {
    for (let at: object | null = scope; at; at = Object.getPrototypeOf(at)) {
      Reflect.deleteProperty(at, name);
    }
    Object.defineProperty(scope, name, { value: undefined, writable: false, configurable: false });
  }
}
