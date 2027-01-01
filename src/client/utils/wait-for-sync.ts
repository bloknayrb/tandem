/** The slice of a Hocuspocus provider that reports its unacknowledged updates. */
export interface SyncState {
  unsyncedChanges: number;
  on(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
  off(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
}

/** How long an HTTP request waits for this window's updates. */
const SYNC_WAIT_MS = 5000;

/**
 * Resolves `true` once the server has acknowledged every update this window has
 * sent, `false` after `timeoutMs`. A request travels over HTTP and the edits it
 * is about over the WebSocket, and nothing orders the two, so one sent before
 * they have landed acts on a document without them.
 */
export function waitForSync(provider: SyncState, timeoutMs = SYNC_WAIT_MS): Promise<boolean> {
  if (provider.unsyncedChanges === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (synced: boolean) => {
      clearTimeout(timer);
      provider.off("unsyncedChanges", onChange);
      resolve(synced);
    };
    const onChange = ({ number }: { number: number }) => {
      if (number === 0) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    provider.on("unsyncedChanges", onChange);
  });
}
