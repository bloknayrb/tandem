import type { Readable, Writable } from "node:stream";

import {
  type JsonRpcEnvelope,
  JsonRpcEnvelopeSchema,
  type JsonRpcError,
  type JsonRpcId,
} from "./protocol.js";

/**
 * NDJSON JSON-RPC 2.0 stdio transport for ACP v1 (ADR-060).
 *
 * Security & resilience invariants:
 * - **4 MiB pre-split line buffer cap** (`MAX_LINE_BYTES`) prevents an
 *   unbounded stdout stream without newlines from exhausting server heap.
 * - **Non-blocking inbound request dispatch**: inbound requests (e.g.,
 *   `session/request_permission`) are dispatched asynchronously while an
 *   outbound `session/prompt` request is still awaiting its response.
 * - **Unsupported client methods** (e.g., `fs/*`, `terminal/*`) receive a
 *   standard JSON-RPC `-32601` Method Not Found error immediately.
 * - **Non-JSON stdout noise** is logged to stderr and ignored rather than
 *   tearing down the session.
 * - **`spawnEpoch` guard** lets callers ignore late callbacks from a prior child.
 */

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INTERNAL_ERROR = -32603;

export class AcpRpcError extends Error {
  override readonly name = "AcpRpcError";
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export class AcpTransportClosedError extends Error {
  override readonly name = "AcpTransportClosedError";
  constructor(message = "ACP transport closed") {
    super(message);
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AcpTransportHandlers {
  onNotification?: (method: string, params: unknown, epoch: number) => void;
  onRequest?: (method: string, params: unknown, epoch: number) => Promise<unknown>;
  onProtocolOverflow?: (bytes: number, epoch: number) => void;
  onWriteError?: (err: Error, epoch: number) => void;
}

export interface AcpTransport {
  readonly epoch: number;
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params: unknown): void;
  close(reason?: string): void;
  isClosed(): boolean;
}

export function createAcpTransport(opts: {
  stdin: Writable;
  stdout: Readable;
  epoch: number;
  handlers?: AcpTransportHandlers;
}): AcpTransport {
  const { stdin, stdout, epoch, handlers } = opts;
  const pending = new Map<JsonRpcId, PendingCall>();
  let nextId = 1;
  let closed = false;
  let lineBuffer = "";
  let lineBufferBytes = 0;

  const writeFrame = (payload: Record<string, unknown>): void => {
    if (closed) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      handlers?.onWriteError?.(e, epoch);
      close(`stdin write failed: ${e.message}`);
    }
  };

  const sendResponse = (id: JsonRpcId, result: unknown): void => {
    writeFrame({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id: JsonRpcId, code: number, message: string): void => {
    writeFrame({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handleInboundRequest = (id: JsonRpcId, method: string, params: unknown): void => {
    if (!handlers?.onRequest) {
      sendError(id, JSONRPC_METHOD_NOT_FOUND, `Method not supported: ${method}`);
      return;
    }
    void handlers
      .onRequest(method, params, epoch)
      .then((result) => {
        if (!closed) sendResponse(id, result);
      })
      .catch((err: unknown) => {
        if (closed) return;
        if (err instanceof AcpRpcError) {
          sendError(id, err.code, err.message);
        } else {
          sendError(
            id,
            JSONRPC_INTERNAL_ERROR,
            err instanceof Error ? err.message : "Internal error",
          );
        }
      });
  };

  const handleResponse = (
    id: JsonRpcId,
    result: unknown,
    error: JsonRpcError | undefined,
  ): void => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (error) {
      entry.reject(new AcpRpcError(error.code, error.message, error.data));
    } else {
      entry.resolve(result);
    }
  };

  const dispatchMessage = (msg: JsonRpcEnvelope): void => {
    if (msg.method !== undefined && msg.id !== undefined) {
      handleInboundRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (msg.method !== undefined) {
      try {
        handlers?.onNotification?.(msg.method, msg.params, epoch);
      } catch (err) {
        console.error("[Tandem][ACP] notification handler error:", err);
      }
      return;
    }
    if (msg.id !== undefined) {
      handleResponse(msg.id, msg.result, msg.error);
    }
  };

  const processLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      console.error(`[Tandem][ACP] Ignoring non-JSON stdout line (${trimmed.length} chars)`);
      return;
    }
    const env = JsonRpcEnvelopeSchema.safeParse(parsed);
    if (!env.success) {
      console.error("[Tandem][ACP] Ignoring malformed JSON-RPC frame");
      return;
    }
    dispatchMessage(env.data);
  };

  const onData = (chunk: string | Buffer): void => {
    if (closed) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const chunkBytes = Buffer.byteLength(text, "utf8");
    // Enforce the 4 MiB line buffer cap BEFORE splitting so a single huge
    // non-newline chunk cannot allocate unbounded memory.
    if (lineBufferBytes + chunkBytes > MAX_LINE_BYTES && !text.includes("\n")) {
      const total = lineBufferBytes + chunkBytes;
      lineBuffer = "";
      lineBufferBytes = 0;
      handlers?.onProtocolOverflow?.(total, epoch);
      close(`ACP stdout line exceeded ${MAX_LINE_BYTES} bytes`);
      return;
    }
    const combined = lineBuffer + text;
    const parts = combined.split("\n");
    const remainder = parts.pop() ?? "";
    const remainderBytes = Buffer.byteLength(remainder, "utf8");
    for (const line of parts) {
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        lineBuffer = "";
        lineBufferBytes = 0;
        handlers?.onProtocolOverflow?.(Buffer.byteLength(line, "utf8"), epoch);
        close(`ACP stdout line exceeded ${MAX_LINE_BYTES} bytes`);
        return;
      }
      processLine(line);
      if (closed) return;
    }
    if (remainderBytes > MAX_LINE_BYTES) {
      lineBuffer = "";
      lineBufferBytes = 0;
      handlers?.onProtocolOverflow?.(remainderBytes, epoch);
      close(`ACP stdout line exceeded ${MAX_LINE_BYTES} bytes`);
      return;
    }
    lineBuffer = remainder;
    lineBufferBytes = remainderBytes;
  };

  const onEnd = (): void => {
    if (!closed && lineBuffer.trim().length > 0) {
      processLine(lineBuffer);
    }
    close("ACP stdout closed");
  };

  const onStdinError = (err: Error): void => {
    handlers?.onWriteError?.(err, epoch);
    close(`ACP stdin error: ${err.message}`);
  };

  const onStdoutError = (err: Error): void => {
    close(`ACP stdout error: ${err.message}`);
  };

  stdout.setEncoding("utf8");
  stdout.on("data", onData);
  stdout.on("end", onEnd);
  stdout.on("error", onStdoutError);
  stdin.on("error", onStdinError);

  const close = (reason = "ACP transport closed"): void => {
    if (closed) return;
    closed = true;
    lineBuffer = "";
    lineBufferBytes = 0;
    stdout.off("data", onData);
    stdout.off("end", onEnd);
    stdout.off("error", onStdoutError);
    stdin.off("error", onStdinError);
    const err = new AcpTransportClosedError(reason);
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const request = (method: string, params: unknown, timeoutMs?: number): Promise<unknown> => {
    if (closed) return Promise.reject(new AcpTransportClosedError());
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const entry: PendingCall = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      pending.set(id, entry);
      writeFrame({ jsonrpc: "2.0", id, method, params });
    });
  };

  const notify = (method: string, params: unknown): void => {
    if (closed) return;
    writeFrame({ jsonrpc: "2.0", method, params });
  };

  return {
    epoch,
    request,
    notify,
    close,
    isClosed: () => closed,
  };
}
