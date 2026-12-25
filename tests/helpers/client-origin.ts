/**
 * The transaction origin a client's write arrives with. The only fake of that
 * shape: `tests/server/client-origin.test.ts` compares it with a real one, so
 * a library change fails there instead of leaving these suites green.
 */
export function clientOrigin(socketId: string) {
  return { source: "connection", connection: { socketId } } as const;
}
