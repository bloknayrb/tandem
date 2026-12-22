/**
 * How many of the consumers on `/api/wake` are OpenCode's wake plugin
 * (`opencode-plugin/tandem-wake.js`, which asks for `?for=opencode`).
 *
 * They count in `getSubscriberCount()`, because something is attached. But they
 * wake OpenCode and nothing else, so they must not silence the advisory that
 * tells a Claude session nothing can reach it (`mcp/wake-advisory.ts`), nor take
 * a place under the socket's cap that a Claude session would need. The label is
 * the caller's own word: a wrong one only misplaces that advisory.
 */
const attached = new Set<object>();

/** `clientInfo.name` as OpenCode 1.x and 2.x send it. */
const OPENCODE_CLIENT_NAME = "opencode";

export function isOpencodeWatch(url: string | undefined): boolean {
  return new URL(url ?? "", "http://127.0.0.1").searchParams.get("for") === "opencode";
}

export function noteOpencodeWatch(socket: object): void {
  attached.add(socket);
}

export function forgetOpencodeWatch(socket: object): void {
  attached.delete(socket);
}

export function opencodeWatchCount(): number {
  return attached.size;
}

/** Whether OpenCode's plugin is there to wake this caller. */
export function wokenByOpencodePlugin(clientName: string | undefined): boolean {
  return clientName === OPENCODE_CLIENT_NAME && attached.size > 0;
}
