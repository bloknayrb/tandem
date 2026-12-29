import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("channel shim stdin-EOF shutdown (#1804)", () => {
  it("registers a stdin 'end' listener beside the stdio connect", async () => {
    // Removing the retry cap deleted the shim's only self-termination path for
    // the case #1804 targets, so a shim armed while Tandem is down whose
    // session then ends uncleanly would probe forever.
    //
    // A source-text pin, deliberately: driving `runChannel()` here would need
    // a live MCP transport, and the pin's known weakness — it cannot tell a
    // firing handler from an inert one — does not bite on this host, where
    // `StdioServerTransport` puts stdin in flowing mode before the listener is
    // registered.
    // `fileURLToPath`, not `new URL(...).pathname`: the latter stays
    // percent-encoded, so a checkout under a path holding a space or a
    // non-ASCII character (`C:\Users\My Name\tandem`) would resolve to a
    // `%20` path that does not exist and fail this pin with ENOENT.
    const src = await readFile(
      fileURLToPath(new URL("../../src/channel/run.ts", import.meta.url)),
      "utf8",
    );
    expect(src).toContain('process.stdin.once("end"');
  });
});
