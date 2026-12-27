/**
 * errnos meaning "this filesystem cannot fsync", not "the write failed".
 * Dependency-free on purpose: the CLI's config writers import it, and
 * `file-io/index.ts` would drag the format adapters into the CLI bundle.
 */
const FLUSH_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * True when `err` carries an "fsync unsupported" errno, whatever raised it.
 * Enough where only an fsync can have raised it ({@link flushHandle}), or
 * where the writer answers by writing the whole file again without the flush
 * (`atomicWrite`, the config writer's fresh-temp arm), so a wrong guess costs
 * a rewrite. A write made with `flush: true` uses {@link isRefusedFlush}.
 */
export function isFlushUnsupported(err: unknown): boolean {
  return FLUSH_UNSUPPORTED.has((err as NodeJS.ErrnoException | undefined)?.code ?? "");
}

/**
 * True when `err` is an fsync the filesystem refused: the unsupported errno AND
 * `syscall: "fsync"`. The syscall test matters for a write made with
 * `flush: true`, where the same errno from `open` or `write` is a real failure.
 * Node writes every byte before it fsyncs, so on this error the file is whole.
 */
export function isRefusedFlush(err: unknown): boolean {
  return isFlushUnsupported(err) && (err as NodeJS.ErrnoException).syscall === "fsync";
}

/**
 * Await a write made with `flush: true`, treating a refused fsync as written.
 *
 * Every temp-then-rename writer flushes the temp before the rename publishes
 * it; without the flush a power cut can leave the renamed file empty. A
 * filesystem that cannot fsync keeps the pre-flush behaviour rather than
 * failing every write. Never retry the write on this error: with `wx` the
 * same name answers EEXIST.
 *
 * Takes the promise so the `writeFile(` call stays at its site, where
 * `tests/docs/config-writer-set-claims.test.ts` counts it.
 */
export async function tolerateFlushUnsupported(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (err) {
    if (!isRefusedFlush(err)) throw err;
  }
}

/**
 * As {@link tolerateFlushUnsupported}, for the rare write that must land even
 * when its fsync fails outright (any errno): the bytes are written before the
 * fsync, so the file is whole but perhaps not durable.
 */
export async function tolerateFlushFailure(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.syscall !== "fsync") throw err;
  }
}

/**
 * The sync form, for a flushed `writeFileSync` or a bare `fsyncSync`. **Pass `writeFileSync` a Buffer**: with a string and a UTF-8
 * encoding Node takes a fast path that drops `flush` and never fsyncs.
 */
export function tolerateFlushUnsupportedSync(op: () => void): void {
  try {
    op();
  } catch (err) {
    if (!isRefusedFlush(err)) throw err;
  }
}

/**
 * fsync an open handle, treating a refused fsync as done. The errno alone
 * decides: nothing but the fsync can have raised it.
 */
export async function flushHandle(handle: { sync(): Promise<void> }): Promise<void> {
  try {
    await handle.sync();
  } catch (err) {
    if (!isFlushUnsupported(err)) throw err;
  }
}

/**
 * `writeFile` options for a new private file that is flushed before the call
 * returns. The new NAME is not made durable (no directory fsync, as in
 * `atomicWrite`). Pass the call to {@link tolerateFlushUnsupported}, and never
 * retry it: with `wx` the same name answers EEXIST.
 */
export const FLUSHED_0600_WX = { flag: "wx", mode: 0o600, flush: true } as const;
