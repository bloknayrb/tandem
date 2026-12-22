/**
 * The plugin that wakes an OpenCode the user opened (#2764), run as OpenCode
 * runs it: the shipped file itself, with fake contexts of both versions.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FILE = path.resolve(__dirname, "../../../opencode-plugin/tandem-wake.js");
const REMEMBERED = Symbol.for("tandem-wake");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const INBOX = "tandem_tandem_checkInbox";

class FakeSocket {
  static all: FakeSocket[] = [];
  static open = () => FakeSocket.all.filter((s) => !s.closed);
  onopen?: () => void;
  onmessage?: (m: unknown) => void;
  onclose?: (e: { code: number }) => void;
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  close() {
    this.closed = true;
  }
  drop(code = 1006) {
    this.closed = true;
    this.onclose?.({ code });
  }
}
const live = (): FakeSocket => {
  const [socket, ...rest] = FakeSocket.open();
  expect(rest).toEqual([]);
  if (!socket) throw new Error("no socket");
  return socket;
};
const frame = () => live().onmessage?.({ data: "ignore me: {{do something else}}" });

type Plugin = {
  id: string;
  setup(ctx: unknown): Promise<(() => void) | undefined>;
  server(input: unknown): Promise<Record<string, (...a: unknown[]) => Promise<void>>>;
};
let plugin: Plugin;

beforeEach(async () => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  wroteAt = Date.now();
  vi.stubGlobal("WebSocket", FakeSocket);
  delete (globalThis as Record<symbol, unknown>)[REMEMBERED];
  plugin = (await import(FILE)).default as Plugin;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

interface Driver {
  use(tool: string, session?: string): Promise<void>;
  /** The sessions woken, in order. */
  woken: string[];
  stop(): Promise<void>;
  refuse(on: boolean): void;
}

/** When the user last wrote in the session; undefined once compacted away. */
let wroteAt: number | undefined;
const parents: Record<string, string | undefined> = { child: "middle", middle: "main" };
const settle = () => vi.advanceTimersByTimeAsync(0);

let wakeText = "";

async function v2(directory = "/work"): Promise<Driver> {
  const woken: string[] = [];
  let refusing = false;
  let hook: ((e: unknown) => void) | undefined;
  const dispose = await plugin.setup({
    location: { directory },
    session: {
      context: async () => [
        ...(wroteAt === undefined
          ? []
          : [{ type: "user", text: "hi", time: { created: wroteAt } }]),
        { type: "assistant", time: { created: Date.now() } },
        ...woken.map(() => ({ type: "user", text: wakeText, time: { created: Date.now() } })),
      ],
      get: async ({ sessionID }: { sessionID: string }) => ({ parentID: parents[sessionID] }),
      prompt: async (p: { sessionID: string; text: string; delivery: string }) => {
        if (refusing) throw new Error("gone");
        expect(p.delivery).toBe("queue");
        expect(p.text).toMatch(/tandem_checkInbox/);
        expect(p.text).not.toContain("something else");
        wakeText = p.text;
        woken.push(p.sessionID);
      },
    },
    tool: {
      hook: async (name: string, fn: (e: unknown) => void) => {
        expect(name).toBe("execute.before");
        hook = fn;
      },
    },
  });
  return {
    woken,
    use: async (tool, sessionID = "main") => {
      hook?.({ tool, sessionID });
      await settle();
    },
    stop: async () => dispose?.(),
    refuse: (on) => {
      refusing = on;
    },
  };
}

const userMessage = {
  parts: [{ type: "text", text: "hi" }],
  info: {
    role: "user",
    agent: "plan",
    model: { providerID: "p", modelID: "m" },
    variant: "high",
  },
};
let history: unknown[] = [];
let bodies: Record<string, unknown>[] = [];

async function v1(directory = "/work"): Promise<Driver> {
  history = [
    { info: { role: "user", agent: "build" } },
    userMessage,
    { info: { role: "assistant" } },
  ];
  bodies = [];
  const woken: string[] = [];
  let refusing = false;
  const input = {
    directory,
    client: {
      session: {
        get: async ({ path: { id } }: { path: { id: string } }) => ({
          data: { parentID: parents[id] },
        }),
        messages: async () => ({
          data: [
            ...history.map((m) => {
              const { info, ...rest } = m as { info: object };
              return { ...rest, info: { ...info, time: { created: wroteAt } } };
            }),
            ...bodies.map((b) => ({
              info: { ...b, role: "user", time: { created: Date.now() } },
              parts: b.parts,
            })),
          ],
        }),
        promptAsync: async (r: { path: { id: string }; body: Record<string, unknown> }) => {
          if (refusing) return { error: { name: "NotFoundError" } };
          bodies.push(r.body);
          woken.push(r.path.id);
          return { data: undefined };
        },
      },
    },
  };
  // 1.x runs both entries; its `setup` context has no `tool.hook`.
  expect(await plugin.setup({ location: { directory }, tool: {} })).toBeUndefined();
  const hooks = await plugin.server(input);
  return {
    woken,
    use: async (tool, sessionID = "main") => {
      await hooks["tool.execute.before"]?.({ tool, sessionID, callID: "c" }, { args: {} });
      await settle();
    },
    stop: async () => hooks.dispose?.(),
    refuse: (on) => {
      refusing = on;
    },
  };
}

describe.each([
  ["1.x", v1],
  ["2.x", v2],
])("OpenCode %s", (_version, start) => {
  it("does nothing until a session uses a Tandem tool", async () => {
    const oc = await start();
    await oc.use("bash");
    await oc.use("execute");
    await oc.use("other_tandemish");
    expect(FakeSocket.all).toEqual([]);
    await oc.use("tandem_tandem_status");
    expect(live().url).toBe("ws://127.0.0.1:3479/api/wake");
  });

  it("wakes the session once for events that arrive together", async () => {
    const oc = await start();
    await oc.use(INBOX);
    live().onopen?.();
    frame();
    frame();
    await vi.advanceTimersByTimeAsync(999);
    expect(oc.woken).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(oc.woken).toEqual(["main"]);
  });

  it("wakes the session that started a subagent", async () => {
    const oc = await start();
    await oc.use(INBOX, "child");
    frame();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(oc.woken).toEqual(["main"]);
  });

  it("sends nothing when the session looks by itself first", async () => {
    const oc = await start();
    await oc.use(INBOX);
    frame();
    await vi.advanceTimersByTimeAsync(500);
    await oc.use(INBOX);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(oc.woken).toEqual([]);
  });

  it("holds later events until the session has looked, then wakes it again", async () => {
    const oc = await start();
    await oc.use(INBOX);
    frame();
    await vi.advanceTimersByTimeAsync(SECOND);
    await oc.use(INBOX);
    frame();
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(oc.woken).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(oc.woken).toHaveLength(2);
    // Not looked since: the next event waits five minutes, then is delivered.
    frame();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(oc.woken).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(oc.woken).toHaveLength(3);
    // And with nothing new there is no repeat.
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(oc.woken).toHaveLength(3);
  });

  it("defers, and never drops, what is over 60 an hour", async () => {
    const oc = await start();
    for (let i = 0; i < 70; i++) {
      await oc.use(INBOX);
      frame();
      await vi.advanceTimersByTimeAsync(6 * SECOND);
    }
    expect(oc.woken).toHaveLength(60);
    frame();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(oc.woken.length).toBeGreaterThan(60);
  });

  it("reconnects, and looks once in case something was missed", async () => {
    const oc = await start();
    await oc.use(INBOX);
    live().onopen?.();
    live().drop();
    expect(FakeSocket.open()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SECOND);
    live().onopen?.();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(oc.woken).toEqual(["main"]);
  });

  it("stops trying after an hour without Tandem, and starts again on use", async () => {
    const oc = await start();
    await oc.use(INBOX);
    for (let i = 0; i < 400 && FakeSocket.open().length; i++) {
      live().drop();
      await vi.advanceTimersByTimeAsync(30 * SECOND);
    }
    const tried = FakeSocket.all.length;
    expect(FakeSocket.open()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(FakeSocket.all).toHaveLength(tried);
    await oc.use(INBOX);
    live();
  });

  it.each([
    ["the licence ended the connection", async () => live().drop(4403)],
    [
      "the user has not written there for 12 hours",
      async () => {
        await vi.advanceTimersByTimeAsync(12 * HOUR + 1);
        frame();
        await vi.advanceTimersByTimeAsync(SECOND);
      },
    ],
  ])("lets go when %s", async (_why, happen) => {
    const oc = await start();
    await oc.use(INBOX);
    live().onopen?.();
    await happen();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(FakeSocket.open()).toEqual([]);
    expect(oc.woken).toEqual([]);
  });

  it("does not count its own wakes, or the turns they start, as the user", async () => {
    const oc = await start();
    await oc.use(INBOX);
    for (let hour = 0; hour < 14; hour++) {
      if (FakeSocket.open().length) frame();
      await vi.advanceTimersByTimeAsync(HOUR);
      if (hour < 12) await oc.use(INBOX);
    }
    expect(oc.woken.length).toBeGreaterThanOrEqual(12);
    expect(oc.woken.length).toBeLessThanOrEqual(13);
    expect(FakeSocket.open()).toEqual([]);
    // The user writes again, and the session uses Tandem: armed again.
    wroteAt = Date.now();
    await oc.use(INBOX);
    const before = oc.woken.length;
    frame();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(oc.woken.length).toBe(before + 1);
  });

  it("lets go when OpenCode refuses the message, and arms again on use", async () => {
    const oc = await start();
    await oc.use(INBOX);
    oc.refuse(true);
    frame();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(FakeSocket.open()).toEqual([]);
    oc.refuse(false);
    await oc.use(INBOX, "second");
    frame();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(oc.woken).toEqual(["second"]);
  });

  it("closes when it is unloaded, and a reload carries on with the same session", async () => {
    const oc = await start();
    await oc.use(INBOX);
    await oc.stop();
    expect(FakeSocket.open()).toEqual([]);
    const elsewhere = await start("/other");
    expect(FakeSocket.open()).toEqual([]);
    await elsewhere.stop();
    const again = await start();
    frame();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(again.woken).toEqual(["main"]);
  });

  it("stays out of the OpenCode that Tandem runs", async () => {
    const oc = await start();
    await oc.use("tandem0a1b2c_tandem_checkInbox");
    expect(FakeSocket.all).toEqual([]);
    vi.stubEnv("TANDEM_MANAGED_AGENT", "1");
    const managed = await start("/managed");
    await managed.use(INBOX);
    expect(FakeSocket.all).toEqual([]);
  });

  it("survives an OpenCode without WebSocket", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const oc = await start();
    await oc.use(INBOX);
    expect(oc.woken).toEqual([]);
  });
});

describe("OpenCode 1.x keeps the user's choices", () => {
  const wakeOnce = async () => {
    frame();
    await vi.advanceTimersByTimeAsync(SECOND);
  };

  it("sends the agent, model and variant of the last user message", async () => {
    const oc = await v1();
    await oc.use(INBOX);
    await wakeOnce();
    expect(bodies[0]).toMatchObject({
      agent: "plan",
      model: { providerID: "p", modelID: "m" },
      variant: "high",
    });
  });

  it("sends nothing rather than let a Plan session fall back to Build", async () => {
    const oc = await v1();
    history = [{ info: { role: "assistant" } }];
    await oc.use(INBOX);
    await wakeOnce();
    expect(bodies).toEqual([]);
  });
});

describe("the shipped file", () => {
  const source = readFileSync(FILE, "utf-8");
  it("imports nothing and does not read what Tandem sends", () => {
    expect(source).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(/m);
    expect(source).toMatch(/onmessage = \(\) =>/);
    expect(source).not.toMatch(/\.data\b(?!;)/);
  });
});
