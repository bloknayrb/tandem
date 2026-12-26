// Tandem's wake for Claude Code: a hooks module ("mod") of the Tandem plugin.
//
// Starts a turn in a session that has used Tandem when something new is waiting
// there: a comment, a reply, a chat message or a decision. It does nothing until
// one of Tandem's tools has succeeded in the session, and it never uses what
// Tandem sends: any event means only "look", and the session gets the one fixed
// sentence below.
//
// It runs in Claude Code's own environment for mods: no Node, no DOM, no timers
// but `$.clock`. It needs `$.http.stream` (Claude Code 2.1.333); before that it
// stays idle, and the plugin's tools work without it.
//
// The limits here bound what a program that has taken Tandem's port could do
// (docs/security.md, open findings). `tests/plugin/tandem-wake.test.ts` holds them.

/** The address in the plugin's own server entry. Never read from anywhere else. */
const WAKE_URL = "http://127.0.0.1:3479/api/events?filter=wake";

const WAKE_TEXT =
  "Automatic message from the Tandem plugin: something new is waiting in Tandem. " +
  "Call tandem_checkInbox, then answer with Tandem's tools, where the user is reading.";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Events that arrive together become one wake. */
const GATHER = SECOND;
const MIN_GAP = 5 * SECOND;
/** How long a wake that no poll has answered holds back the next one. */
const UNANSWERED = 5 * MINUTE;
/** How long to wait after Claude Code failed to take a wake. */
const RETRY_FAILED = MINUTE;
const MAX_PER_HOUR = 60;
/** Claude Code ends a stream after ten minutes; the next one opens before that. */
const STREAM_LIFE = 10 * MINUTE;
const ROTATE_AFTER = 9.5 * MINUTE;
const ANSWER_WITHIN = 30 * SECOND;
/** Tandem keeps events for a minute, for a client that comes back. */
const REPLAYED = 50 * SECOND;
const GIVE_UP_CONNECTING = HOUR;
/** Since the user last wrote here. The session's own turns do not count: a
 * program posing as Tandem could keep those coming. */
const GIVE_UP_UNATTENDED = 12 * HOUR;
const MAX_BUFFER = 256 * 1024;

const TANDEM_TOOL = /^mcp__.+__tandem_[A-Za-z]+$/;
const INBOX_TOOL = /^mcp__.+__tandem_checkInbox$/;
/** What a person sent, from the terminal, a phone, or an app that hosts the session. */
const FROM_USER = new Set(["composer", "bridge", "sdk"]);

/** What survives a reload of the plugin. */
const fresh = () => ({
  /** The process's first session id. The plugin's MCP server keeps that one too. */
  sessionId: undefined,
  armed: false,
  /** When something new was first seen since the last wake or poll; 0 = nothing. */
  newsAt: 0,
  /** No wake before this time, unless the session polls first. */
  heldUntil: 0,
  /** A wake no poll has answered: "once" may be repeated, "twice" may not. */
  unanswered: "",
  /** The times of the last hour's wakes. */
  sent: [],
  wroteAt: 0,
  lastEventId: "",
});

// Claude Code requires that `$` is only ever passed to functions at the top of
// the file, so what register's hooks share lives here. It loads once a session.
let state = fresh();
let started = false;
/** Nobody can see or answer this session (`claude -p`). */
let headless = false;
let busy = false;
let submitting = false;
/** Claude Code refused a wake because the user pressed Esc. */
let stopped = false;
/** This Claude Code has no `$.http.stream`. */
let unsupported = false;

let current;
let incoming;
let lostAt = 0;
let attempts = 0;
let wakeTimer;
let reconnectTimer;
let rotateTimer;

const save = ($) => {
  void $.state.set({ plugin: "tandem", key: "wake" }, { ...state }).catch(() => {});
};

const release = () => {
  for (const timer of [wakeTimer, reconnectTimer, rotateTimer]) timer?.cancel();
  wakeTimer = reconnectTimer = rotateTimer = undefined;
  const open = [current, incoming];
  current = incoming = undefined;
  for (const stream of open) stream?.close();
  lostAt = 0;
  attempts = 0;
};

const letGo = ($) => {
  // The hour's count and the user's last message outlive it.
  const { sessionId, sent, wroteAt } = state;
  state = { ...fresh(), sessionId, sent, wroteAt };
  release();
  save($);
};

const unattended = (now) => now - state.wroteAt >= GIVE_UP_UNATTENDED;

/** Wake the session if a wake is due, or come back when it is. */
const consider = async ($) => {
  wakeTimer?.cancel();
  wakeTimer = undefined;
  if (!state.armed || headless || busy || submitting || stopped) return;
  const now = await $.clock.now();
  if (!state.armed || busy || submitting || stopped) return;
  if (!state.newsAt && state.unanswered === "once" && now >= state.heldUntil) {
    // Nobody polled. Say it once more, and then leave it to the next event.
    state.unanswered = "twice";
    state.newsAt = state.heldUntil - GATHER;
  }
  if (!state.newsAt && state.unanswered !== "once") return;
  if (unattended(now)) return letGo($);
  state.sent = state.sent.filter((at) => now - at < HOUR);
  const due = Math.max(
    state.newsAt ? state.newsAt + GATHER : 0,
    (state.sent.at(-1) ?? 0) + MIN_GAP,
    state.heldUntil,
    state.sent.length >= MAX_PER_HOUR ? state.sent[0] + HOUR : 0,
  );
  if (now < due) {
    wakeTimer?.cancel();
    wakeTimer = $.clock.after(due - now, () => void consider($));
    return;
  }
  submitting = true;
  const newsAt = state.newsAt;
  const again = state.unanswered === "twice";
  state.newsAt = 0;
  state.heldUntil = now + UNANSWERED;
  state.unanswered = again ? "twice" : "once";
  state.sent.push(now);
  save($);
  let failed = false;
  try {
    stopped = (await $.prompt.submit({ text: WAKE_TEXT }))?.drop !== undefined;
  } catch {
    failed = true;
  }
  submitting = false;
  if (stopped || failed) {
    // It never reached the session, so it is still news.
    state.newsAt ||= newsAt;
    state.unanswered = again ? "twice" : "";
    // After Esc it waits for the user. An error is tried again, and counts towards
    // the hour, because whether a turn started is not known.
    state.heldUntil = failed ? now + RETRY_FAILED : 0;
    if (stopped) state.sent = state.sent.filter((at) => at !== now);
    save($);
  }
  void consider($);
};

const somethingNew = async ($) => {
  const now = await $.clock.now();
  if (!state.armed) return;
  state.newsAt ||= now;
  save($);
  void consider($);
};

const reconnect = async ($) => {
  const now = await $.clock.now();
  if (!state.armed || current || reconnectTimer) return;
  lostAt ||= now;
  if (now - lostAt >= GIVE_UP_CONNECTING || unattended(now)) return letGo($);
  const wait = now - lostAt < 5 * MINUTE ? Math.min(5, 2 ** attempts++) : 30;
  reconnectTimer = $.clock.after(wait * SECOND, () => {
    reconnectTimer = undefined;
    void connect($);
  });
};

/** The stream is Tandem's: it takes over from the one before it. */
const opened = async ($, stream) => {
  const before = current;
  current = stream;
  if (incoming === stream) incoming = undefined;
  before?.close();
  const now = await $.clock.now();
  if (current !== stream) return;
  const missedSome = lostAt > 0 && now - lostAt >= REPLAYED;
  lostAt = 0;
  attempts = 0;
  rotateTimer?.cancel();
  rotateTimer = $.clock.after(ROTATE_AFTER, async () => {
    if (unattended(await $.clock.now())) return letGo($);
    void connect($);
  });
  if (missedSome) void somethingNew($);
};

/** One request to Tandem. It is open once Tandem's own greeting has arrived, so
 * a proxy's answer, a refusal or silence never counts. */
const connect = async ($) => {
  if (!state.armed || headless || incoming || unsupported) return;
  const abort = new AbortController();
  let isOpen = false;
  const stream = {
    close() {
      tooSlow.cancel();
      abort.abort();
    },
  };
  incoming = stream;
  const tooSlow = $.clock.after(ANSWER_WITHIN, () => abort.abort());
  const headers = { accept: "text/event-stream", "x-claude-session-id": state.sessionId };
  // An id Tandem does not know gets everything it still holds: the last minute.
  if (lostAt) headers["last-event-id"] = state.lastEventId || "0";
  let status = 0;
  let feed;
  try {
    feed = $.http.stream(
      WAKE_URL,
      { headers, timeoutMs: STREAM_LIFE, redirect: "manual" },
      { signal: abort.signal },
    );
  } catch {
    // It throws here only when it cannot be called; what goes wrong later is the
    // feed's to say. The wording differs by version, so it is not read.
    unsupported = true;
  }
  try {
    let text = "";
    let early = 0;
    for await (const piece of feed) {
      if (stream !== incoming && stream !== current) break;
      text += piece.text ?? "";
      if (text.length > MAX_BUFFER) break;
      let news = false;
      const frames = text.split("\n\n");
      text = frames.pop() ?? "";
      for (const frame of frames) {
        if (!isOpen && frame.startsWith(": connected")) {
          isOpen = true;
          tooSlow.cancel();
          await opened($, stream);
          news = early > 0;
        } else if (/^(event|data):/m.test(frame)) {
          const id = /^id: ?([\w.:-]{1,200})$/m.exec(frame)?.[1];
          if (id) state.lastEventId = id;
          // What Tandem replays comes before its greeting.
          if (isOpen) news = true;
          else early++;
        }
      }
      if (news) void somethingNew($);
    }
    if (!isOpen) status = (await feed.result)?.status ?? 0;
  } catch {
    // Tandem is closed, or the stream was dropped or aborted.
  }
  tooSlow.cancel();
  abort.abort();
  const wasCurrent = current === stream;
  const wasNext = incoming === stream;
  if (wasCurrent) current = undefined;
  if (wasNext) incoming = undefined;
  if (!wasCurrent && !wasNext) return;
  // Tandem's licence refuses AI features. Its tools say so to Claude and the user.
  if (status === 403 || unsupported) return letGo($);
  // A successor that fails while the old stream still runs costs nothing yet.
  if (!current) void reconnect($);
};

const arm = async ($) => {
  if (headless) return;
  if (!state.wroteAt) state.wroteAt = await $.clock.now();
  if (!state.armed) {
    state.armed = true;
    save($);
  }
  if (!current && !incoming && !reconnectTimer) void connect($);
};

// `next` runs what follows once: called again, as in the fallbacks here, it answers with
// that run's result, so no tool call or prompt goes through twice. A hook that throws,
// or outlasts its budget, is skipped (tried on 2.1.250, 2.1.310, 2.1.333 and 2.1.358).
export function register(on) {
  on("session.start", async ($, e, next) => {
    if (started) return next(e);
    try {
      const kept = await $.state.get({ plugin: "tandem", key: "wake" }).catch(() => undefined);
      state = { ...fresh(), ...kept?.value };
      state.sessionId ||= await $.session.id();
      headless = !e.isInteractive && (await $.session.surfaces()).length === 0;
      // The plugin was reloaded: what arrived meanwhile is still to be told.
      if (state.armed) lostAt = await $.clock.now();
      started = true;
      save($);
      if (state.armed) {
        void connect($);
        void consider($);
      }
    } catch {
      // This Claude Code lacks something it needs, so it stays idle, and says nothing.
    }
    return next(e);
  });

  on("session.attach", async ($, e, next) => {
    headless = false;
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    // After `/clear` the conversation no longer knows about Tandem. The next use
    // of one of its tools starts this again.
    if (started && (e.reason === "clear" || e.reason === "resume")) {
      busy = false;
      stopped = false;
      letGo($);
    }
    const ended = await next(e);
    // Claude Code empties a plugin's values at a `/clear`; the count must outlive it.
    if (started) save($);
    return ended;
  });

  on("prompt.submit", async ($, e, next) => {
    if (started && FROM_USER.has(e.origin?.kind)) {
      state.wroteAt = await $.clock.now();
      stopped = false;
      if (state.unanswered === "twice") state.unanswered = "";
      save($);
    }
    return next(e);
  }).catch(($, e, next) => next(e));

  on("turn.start", async ($, e, next) => {
    if (e.agentId === undefined) busy = true;
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const done = await next(e);
    if (e.agentId === undefined) {
      busy = false;
      if (started) void consider($);
    }
    return done;
  });

  on("tool.call", async ($, e, next) => {
    if (!started || !TANDEM_TOOL.test(e.tool)) return next(e);
    const polls = e.agentId === undefined && INBOX_TOOL.test(e.tool);
    const newsAt = state.newsAt;
    // Before the poll runs: what arrives from here on is new.
    if (polls) state.newsAt = 0;
    let worked = false;
    try {
      const answer = await next(e);
      worked = answer?.deny === undefined && !answer?.isError;
      return answer;
    } finally {
      if (polls && worked) {
        state.heldUntil = 0;
        state.unanswered = "";
        save($);
      } else if (polls) {
        state.newsAt ||= newsAt;
      }
      if (worked) await arm($);
    }
  }).catch((_$, e, next) => next(e));
}
