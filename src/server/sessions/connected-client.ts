import { type ClientAttribution, classifyClientName } from "../../shared/client-attribution.js";

interface Transport {
  readonly clientName?: string;
  readonly ownerId?: string;
  readonly openStreams: number;
  readonly streamEver?: boolean;
}

interface Session {
  readonly ownerId: string;
  readonly clientName?: string;
}

/** The client name of each live transport, by record: one that lost its stream is not live. */
function liveClientNames(transports: Iterable<Transport>): Map<string, Array<string | undefined>> {
  const live = new Map<string, Array<string | undefined>>();
  for (const t of transports) {
    if (t.ownerId === undefined || (t.streamEver === true && t.openStreams === 0)) continue;
    const names = live.get(t.ownerId) ?? [];
    names.push(t.clientName);
    live.set(t.ownerId, names);
  }
  return live;
}

/**
 * `OwnershipSummary.connectedClient` (#2455) for `sessions`, the records that
 * count. Read from the transports and not from a record's `clientName`, which
 * is the last `initialize`'s: a client started inside Claude Code can share its
 * record, and its name would outlive it there. A record in its grace has no
 * live transport, so its own name stands in. Known gap: a client that never
 * opened a stream counts until the idle reaper, as it does for attachment.
 */
export function connectedClientOf(
  sessions: Iterable<Session>,
  transports: Iterable<Transport>,
): ClientAttribution | null {
  const live = liveClientNames(transports);
  const kinds = new Set<ClientAttribution>();
  for (const session of sessions) {
    for (const name of live.get(session.ownerId) ?? [session.clientName]) {
      kinds.add(classifyClientName(name) ?? "claude");
    }
  }
  if (kinds.has("claude")) return "claude";
  const [first = null, ...rest] = kinds;
  return rest.length === 0 ? first : "other";
}
