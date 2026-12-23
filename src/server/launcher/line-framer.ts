/**
 * Newline framer for a child's stdout/stderr.
 *
 * `data` events carry arbitrary byte-range chunks, not lines: a single
 * stream-json object routinely arrives split across two events, and two small
 * objects routinely arrive glued into one. Parsing a raw chunk therefore
 * fails, unpredictably, under exactly the load that matters.
 *
 * Callers MUST feed this pre-decoded strings (`stream.setEncoding("utf8")`),
 * never `chunk.toString()` — a multi-byte character straddling a chunk
 * boundary is corrupted by per-chunk decoding, and the corruption survives
 * reassembly here.
 *
 * `flush()` emits any trailing partial line, for the case where the stream
 * ends without a final newline. Exported for unit testing.
 */
export function createLineFramer(onLine: (line: string) => void): {
  push(text: string): void;
  flush(): void;
} {
  let buffer = "";
  return {
    push(text: string): void {
      buffer += text;
      const parts = buffer.split("\n");
      // The last element is either "" (chunk ended on a newline) or a partial
      // line still awaiting its terminator — carry it to the next push.
      buffer = parts.pop() ?? "";
      for (const line of parts) onLine(line);
    },
    flush(): void {
      const rest = buffer;
      buffer = "";
      if (rest) onLine(rest);
    },
  };
}
