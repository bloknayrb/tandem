import { createServer } from "node:net";

/**
 * A free port for a server a test starts itself. Each vitest worker draws from
 * a slice of its own, below the range the OS hands out for `listen(0)`, so no
 * other test can take the port between this probe and the server's own bind.
 * An OS-assigned port could be taken in that gap, and the test then talked to
 * a stranger's server. Occupied and Windows-reserved ports are skipped.
 */
const BASE = 21_000;
const SLICE = 250;
const slot = Number(process.env.VITEST_POOL_ID ?? 0) % 46;
let next = Math.floor(Math.random() * SLICE);

export async function allocPort(host = "127.0.0.1"): Promise<number> {
  for (let tried = 0; tried < SLICE; tried += 1) {
    const port = BASE + slot * SLICE + (next++ % SLICE);
    if (await canBind(port, host)) return port;
  }
  throw new Error(`no free port in this worker's slice (slot ${slot})`);
}

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve(false);
      else reject(err);
    });
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}
