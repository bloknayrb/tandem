// Tandem wake plugin, version 1. Installed by Tandem's setup, which replaces this file when it updates.
//
// Tells an OpenCode session that has used Tandem when something new is waiting
// there: a comment, a reply, a chat message or a decision. It starts nothing
// until a session calls a Tandem tool, and it never reads what Tandem sends: any
// message on the socket means only "look", and the session gets the one fixed
// sentence below. To switch it off, delete this file and restart OpenCode.
//
// One file for OpenCode 1.x (`server`) and 2.x (`setup`). It imports nothing.

const WAKE_URL = "ws://127.0.0.1:3479/api/wake";

const WAKE_TEXT =
  "Automatic message from the Tandem plugin: something new is waiting in Tandem. " +
  "Call tandem_checkInbox, then answer with Tandem's tools, where the user is reading.";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Frames that arrive together become one wake. */
const GATHER = SECOND;
const MIN_GAP = 5 * SECOND;
/** How long a wake the session has not answered with a poll holds back the next. */
const UNANSWERED = 5 * MINUTE;
const MAX_PER_HOUR = 60;
const GIVE_UP_CONNECTING = HOUR;
/** Since the user last wrote in the session. The session's own tool calls do not
 * count: something posing as Tandem could keep those coming. */
const GIVE_UP_UNATTENDED = 12 * HOUR;
/** Tandem's licence ended the connection. */
const CLOSE_LICENSE = 4403;

const TANDEM_TOOL = /(^|_)tandem_[A-Za-z]+$/;
const INBOX_TOOL = /(^|_)tandem_checkInbox$/;
/** The OpenCode that Tandem runs itself has a wake of its own. */
const MANAGED_TOOL = /^tandem[0-9a-f]{6}_/;

/** Survives OpenCode 2.x reloading this file. */
const REMEMBERED = Symbol.for("tandem-wake");

function later(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer?.unref?.();
  return timer;
}

/**
 * Wakes one session: the last one here that used Tandem.
 * `look(sessionID)` reads its messages and says when the user last wrote
 * (`wroteAt`, if it can tell); `send(sessionID, seen)` starts a turn;
 * `parentOf(sessionID)` names a subagent's parent.
 */
function createWaker(place, { look, send, parentOf }) {
  const { sessions, wrote } = (globalThis[REMEMBERED] ??= {
    sessions: new Map(),
    wrote: new Map(),
  });
  let session;
  let stopped = false;

  let socket;
  let reconnectTimer;
  let downSince = 0;
  let attempts = 0;

  let dirtyAt = 0; // when something new was first seen since the last poll or wake; 0 = nothing
  let unansweredUntil = 0;
  let sent = []; // times of the wakes in the last hour
  let wakeTimer;

  const disarm = () => {
    session = undefined;
    sessions.delete(place);
    dirtyAt = 0;
    unansweredUntil = 0;
    clearTimeout(wakeTimer);
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const open = socket;
    socket = undefined;
    try {
      open?.close();
    } catch {}
  };

  const unattended = (id) => Date.now() - (wrote.get(id) ?? 0) > GIVE_UP_UNATTENDED;

  /** Arrange the next wake, if one is due at all. */
  const schedule = () => {
    clearTimeout(wakeTimer);
    if (!dirtyAt || !session || stopped) return;
    const now = Date.now();
    sent = sent.filter((at) => now - at < HOUR);
    const due = Math.max(
      dirtyAt + GATHER,
      (sent.at(-1) ?? 0) + MIN_GAP,
      unansweredUntil,
      sent.length >= MAX_PER_HOUR ? sent[0] + HOUR : 0,
    );
    wakeTimer = later(wake, Math.max(0, due - now));
  };

  const wake = async () => {
    if (!dirtyAt || !session || stopped) return;
    const target = session;
    const now = Date.now();
    dirtyAt = 0;
    unansweredUntil = now + UNANSWERED;
    sent.push(now);
    try {
      const seen = await look(target);
      if (seen.wroteAt) wrote.set(target, seen.wroteAt);
      if (stopped || session !== target) return;
      if (unattended(target)) return disarm();
      await send(target, seen);
    } catch {
      // The session is gone, or OpenCode would not take the message. The next
      // use of a Tandem tool arms again.
      if (session === target) disarm();
    }
  };

  const somethingNew = () => {
    dirtyAt ||= Date.now();
    schedule();
  };

  const reconnect = () => {
    const now = Date.now();
    downSince ||= now;
    if (now - downSince > GIVE_UP_CONNECTING || unattended(session)) return disarm();
    const wait = now - downSince < 5 * MINUTE ? Math.min(5, 2 ** attempts++) : 30;
    reconnectTimer = later(connect, wait * SECOND);
  };

  const connect = () => {
    reconnectTimer = undefined;
    if (stopped || !session || socket) return;
    let mine;
    try {
      mine = new WebSocket(WAKE_URL);
    } catch {
      return reconnect();
    }
    socket = mine;
    mine.onopen = () => {
      if (socket !== mine) return;
      const missedSome = downSince > 0;
      downSince = 0;
      attempts = 0;
      if (missedSome) somethingNew();
    };
    mine.onmessage = () => {
      if (socket === mine) somethingNew();
    };
    mine.onerror = () => {};
    mine.onclose = (event) => {
      if (socket !== mine) return;
      socket = undefined;
      if (event?.code === CLOSE_LICENSE) disarm();
      else reconnect();
    };
  };

  const arm = (id) => {
    if (stopped) return;
    session = id;
    sessions.set(place, id);
    if (!wrote.has(id)) wrote.set(id, Date.now());
    if (!socket && !reconnectTimer) connect();
    schedule();
  };

  const remembered = sessions.get(place);
  if (remembered && !unattended(remembered)) arm(remembered);

  return {
    /** A tool is about to run in `id`. Never throws: it runs inside OpenCode's own call. */
    async used(tool, id) {
      if (typeof tool !== "string" || typeof id !== "string") return;
      if (!TANDEM_TOOL.test(tool) || MANAGED_TOOL.test(tool)) return;
      if (INBOX_TOOL.test(tool)) {
        // Before anything is awaited: what arrives from here on is new.
        dirtyAt = 0;
        unansweredUntil = 0;
        clearTimeout(wakeTimer);
      }
      try {
        // A subagent's session ends with its task, so wake the one that started it.
        for (let depth = 0; depth < 10; depth++) {
          const parent = await parentOf(id);
          if (!parent) break;
          id = parent;
        }
      } catch {}
      arm(id);
    },
    stop() {
      stopped = true;
      const keep = sessions.get(place);
      disarm();
      if (keep) sessions.set(place, keep);
    },
  };
}

const canRun = () =>
  typeof WebSocket === "function" && globalThis.process?.env?.TANDEM_MANAGED_AGENT !== "1";

/** OpenCode 1.x answers a failed request with `{ error }` rather than throwing. */
function unwrap(result) {
  if (result?.error) throw new Error("OpenCode refused the request");
  return result?.data;
}

const isWake = (message) => message?.parts?.some((part) => part?.text === WAKE_TEXT);

/** 1.x: when the user last wrote, and the agent, model and variant in use.
 * Without those a wake would move a session in Plan, which only reads, to
 * Build, which edits. */
async function lookV1(client, id) {
  const fromUser = async (query) =>
    (unwrap(await client.session.messages({ path: { id }, query })) ?? []).filter(
      (message) => message?.info?.role === "user",
    );
  // The newest 100 first; a long turn can push the user's message out of them.
  let messages = await fromUser({ limit: 100 });
  if (messages.every(isWake)) messages = await fromUser();
  const info = messages.at(-1)?.info;
  if (!info?.agent) throw new Error("no message to take the agent from");
  const { providerID, modelID } = info.model ?? {};
  const variant = info.variant ?? info.model?.variant;
  return {
    wroteAt: messages.findLast((message) => !isWake(message))?.info.time?.created,
    choice: {
      agent: info.agent,
      ...(providerID && modelID ? { model: { providerID, modelID } } : {}),
      ...(variant ? { variant } : {}),
    },
  };
}

/** 2.x keeps the session's agent itself. A compacted session may no longer hold
 * what the user wrote; then the time already known stands. */
async function lookV2(ctx, sessionID) {
  const messages = await ctx.session.context({ sessionID });
  const own = messages?.findLast((m) => m?.type === "user" && m.text !== WAKE_TEXT);
  return { wroteAt: own?.time?.created };
}

export default {
  id: "tandem-wake",

  /** OpenCode 2.x. 1.x also calls it, without `tool.hook`, and then uses `server`. */
  async setup(ctx) {
    if (typeof ctx?.tool?.hook !== "function" || !canRun()) return;
    const waker = createWaker(ctx.location?.directory ?? "", {
      look: (sessionID) => lookV2(ctx, sessionID),
      send: (sessionID) => ctx.session.prompt({ sessionID, text: WAKE_TEXT, delivery: "queue" }),
      parentOf: async (sessionID) => (await ctx.session.get({ sessionID }))?.parentID,
    });
    await ctx.tool.hook("execute.before", (event) => {
      void waker.used(event?.tool, event?.sessionID);
    });
    return () => waker.stop();
  },

  /** OpenCode 1.x. */
  async server({ client, directory }) {
    if (!canRun()) return {};
    const waker = createWaker(directory ?? "", {
      look: (id) => lookV1(client, id),
      send: async (id, { choice }) => {
        const parts = [{ type: "text", text: WAKE_TEXT }];
        unwrap(await client.session.promptAsync({ path: { id }, body: { ...choice, parts } }));
      },
      parentOf: async (id) => unwrap(await client.session.get({ path: { id } }))?.parentID,
    });
    return {
      "tool.execute.before": async (input) => {
        void waker.used(input?.tool, input?.sessionID);
      },
      dispose: async () => waker.stop(),
    };
  },
};
