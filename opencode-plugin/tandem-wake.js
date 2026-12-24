// Tandem wake plugin, version 1. Installed by Tandem's setup, which replaces this file when it updates.
//
// Tells an OpenCode session that has used Tandem when something new is waiting
// there: a comment, a reply, a chat message or a decision. It starts nothing
// until a session calls a Tandem tool, and it never reads what Tandem sends: any
// message on the socket means only "look", and the session gets the one fixed
// sentence below. To switch it off, rename this file to tandem-wake.off, which
// setup then respects, and restart OpenCode.
//
// One file for OpenCode 1.x (`server`, from 1.4) and 2.x (`setup`), loaded as it
// is: no imports, no build step. Before 1.3 OpenCode logs an error and skips it. A change needs a higher version in the first line,
// or an installed copy reads as edited by hand.

const WAKE_URL = "ws://127.0.0.1:3479/api/wake?for=opencode";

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
const ANSWER_WITHIN = 30 * SECOND;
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
 * `get(sessionID)` reads the session itself.
 */
function createWaker(place, { look, send, get }) {
  // Kept for the whole process: `wrote` is when the user last wrote in each
  // session, `sent` the times of the last hour's wakes, everywhere.
  const { places, wrote, sent } = (globalThis[REMEMBERED] ??= {
    places: new Map(),
    wrote: new Map(),
    sent: [],
  });
  if (!places.has(place)) places.set(place, { dirtyAt: 0, held: {} });
  // `dirtyAt` is when something new was first seen since the last poll or wake
  // (0 = nothing); `held` is the session that gets no wake before `until`.
  const state = places.get(place);

  let stopped = false;
  let socket;
  let reconnectTimer;
  let wakeTimer;
  let attendedTimer;
  let downSince = 0;
  let attempts = 0;

  /** Drop the connection and every timer, but not what is remembered. */
  const release = () => {
    for (const timer of [wakeTimer, reconnectTimer, attendedTimer]) clearTimeout(timer);
    reconnectTimer = undefined;
    downSince = 0;
    attempts = 0;
    const open = socket;
    socket = undefined;
    try {
      open?.close();
    } catch {}
  };

  const letGo = () => {
    state.session = undefined;
    state.dirtyAt = 0;
    release();
  };

  /** When the next wake is due, or undefined if none is. */
  const dueAt = () => {
    if (!state.dirtyAt || !state.session || stopped) return undefined;
    while (sent.length && Date.now() - sent[0] >= HOUR) sent.shift();
    return Math.max(
      state.dirtyAt + GATHER,
      (sent.at(-1) ?? 0) + MIN_GAP,
      state.held.session === state.session ? state.held.until : 0,
      sent.length >= MAX_PER_HOUR ? sent[0] + HOUR : 0,
    );
  };

  const schedule = () => {
    clearTimeout(wakeTimer);
    const due = dueAt();
    if (due !== undefined) wakeTimer = later(wake, Math.max(0, due - Date.now()));
  };

  const lastWrote = (id) => wrote.get(id) ?? 0;

  /** Read the session, and let go of it if the user has left it. */
  const attended = async (id) => {
    const seen = await look(id);
    if (seen.wroteAt) wrote.set(id, seen.wroteAt);
    if (Date.now() - lastWrote(id) < GIVE_UP_UNATTENDED) return seen;
    if (state.session === id && !stopped) letGo();
    return undefined;
  };

  /** Look again when the 12 hours are up, whether or not anything arrives. */
  const watchAttended = () => {
    clearTimeout(attendedTimer);
    const id = state.session;
    attendedTimer = later(
      async () => {
        try {
          if (!(await attended(id))) return;
        } catch {
          if (state.session === id && !stopped) letGo();
          return;
        }
        if (state.session === id && !stopped) watchAttended();
      },
      Math.max(0, lastWrote(id) + GIVE_UP_UNATTENDED - Date.now()),
    );
  };

  const wake = async () => {
    const target = state.session;
    try {
      const seen = await attended(target);
      if (!seen) return;
      // While that ran the session may have polled, or another one taken over.
      if (state.session !== target || !(dueAt() <= Date.now())) return schedule();
      const now = Date.now();
      if ((await get(target))?.revert) {
        // The user pressed undo. A message now would make it permanent.
        state.held = { session: target, until: now + MINUTE };
        return schedule();
      }
      if (state.session !== target || !(dueAt() <= Date.now())) return schedule();
      state.dirtyAt = 0;
      state.held = { session: target, until: now + UNANSWERED };
      sent.push(now);
      await send(target, seen);
    } catch {
      // The session is gone, or OpenCode would not take the message. The next
      // use of a Tandem tool starts again, with the news still to be told.
      if (state.session !== target || stopped) return;
      letGo();
      state.dirtyAt = Date.now();
      state.held = {};
    }
  };

  const somethingNew = () => {
    state.dirtyAt ||= Date.now();
    schedule();
  };

  const reconnect = () => {
    const now = Date.now();
    downSince ||= now;
    if (now - downSince > GIVE_UP_CONNECTING) return letGo();
    const wait = now - downSince < 5 * MINUTE ? Math.min(5, 2 ** attempts++) : 30;
    reconnectTimer = later(connect, wait * SECOND);
  };

  const connect = () => {
    reconnectTimer = undefined;
    if (stopped || !state.session || socket) return;
    let mine;
    try {
      mine = new WebSocket(WAKE_URL);
    } catch {
      return reconnect();
    }
    socket = mine;
    const lost = (code) => {
      clearTimeout(tooSlow);
      if (socket !== mine) return;
      socket = undefined;
      if (code === CLOSE_LICENSE) letGo();
      else reconnect();
    };
    const tooSlow = later(() => {
      lost();
      try {
        mine.close();
      } catch {}
    }, ANSWER_WITHIN);
    mine.onopen = () => {
      clearTimeout(tooSlow);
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
    mine.onclose = (event) => lost(event?.code);
  };

  const arm = (id) => {
    if (stopped) return;
    state.session = id;
    if (!wrote.has(id)) wrote.set(id, Date.now());
    watchAttended();
    if (!socket && !reconnectTimer) connect();
    schedule();
  };

  const stop = () => {
    stopped = true;
    release();
    if (state.stop === stop) state.stop = undefined;
  };
  // OpenCode before 1.15 reloads without calling `dispose`.
  state.stop?.();
  state.stop = stop;

  if (state.session) {
    // Reloaded: something may have arrived between the two connections.
    downSince = Date.now();
    arm(state.session);
  }

  return {
    /** A tool is about to run in `id`. Never throws: it runs inside OpenCode's own call. */
    async used(tool, id) {
      if (typeof tool !== "string" || typeof id !== "string") return;
      if (!TANDEM_TOOL.test(tool) || MANAGED_TOOL.test(tool)) return;
      if (INBOX_TOOL.test(tool)) {
        // Before anything is awaited: what arrives from here on is new.
        state.dirtyAt = 0;
        state.held = {};
        clearTimeout(wakeTimer);
      }
      try {
        // A subagent's session ends with its task, so wake the one that started it.
        for (let depth = 0; depth < 10; depth++) {
          const parent = (await get(id))?.parentID;
          if (!parent) break;
          id = parent;
        }
      } catch {}
      arm(id);
    },
    stop,
  };
}

const canRun = () =>
  typeof WebSocket === "function" && globalThis.process?.env?.TANDEM_MANAGED_AGENT !== "1";

/** OpenCode 1.x answers a failed request with `{ error }` rather than throwing. */
function unwrap(result) {
  if (result?.error) throw new Error("OpenCode refused the request");
  return result?.data;
}

/** 1.x files its own messages under the user too: the note that starts a
 * compaction, and `synthetic` text such as "Continue". */
const isFromUser = (message) =>
  message.parts?.some(
    (part) => part && !part.synthetic && part.type !== "compaction" && part.text !== WAKE_TEXT,
  );

/** 1.x: when the user last wrote, and the agent, model and variant in use.
 * Without those a wake would move a session in Plan, which only reads, to
 * Build, which edits. */
async function lookV1(client, id) {
  const underUser = async (query) =>
    (unwrap(await client.session.messages({ path: { id }, query })) ?? []).filter(
      (message) => message?.info?.role === "user",
    );
  // The newest 100 first; a long turn can push the user's message out of them.
  let messages = await underUser({ limit: 100 });
  if (!messages.some(isFromUser)) messages = await underUser();
  const info = messages.at(-1)?.info;
  if (!info?.agent) throw new Error("no message to take the agent from");
  const { providerID, modelID } = info.model ?? {};
  const variant = info.variant ?? info.model?.variant;
  return {
    wroteAt: messages.findLast(isFromUser)?.info.time?.created,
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
      get: (sessionID) => ctx.session.get({ sessionID }),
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
      get: async (id) => unwrap(await client.session.get({ path: { id } })),
    });
    return {
      "tool.execute.before": async (input) => {
        void waker.used(input?.tool, input?.sessionID);
      },
      dispose: async () => waker.stop(),
    };
  },
};
