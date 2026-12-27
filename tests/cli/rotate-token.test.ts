/**
 * Tests for `tandem rotate-token` (src/cli/rotate-token.ts).
 *
 * vi.mock calls are hoisted to file top by Vitest — factories cannot reference
 * variables. We use module-level vi.fn() stubs that `beforeEach` reconfigures
 * via `.mockResolvedValue` / `.mockRejectedValue`.
 */

import { createHash, randomBytes } from "node:crypto";
import { format, inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPreviousToken,
  getPreviousToken,
  setPreviousToken,
} from "../../src/server/auth/middleware.js";

// ── Top-level stubs (referenced by vi.mock factories) ────────────────────────

const _writeFileSpy = vi.fn().mockResolvedValue(undefined);
const _renameSpy = vi.fn().mockResolvedValue(undefined);
const _readTokenSpy = vi.fn().mockResolvedValue("oldtoken_oldtoken_oldtoken_oldtoken");
const _getTokenPathSpy = vi.fn().mockReturnValue("/tmp/tandem/token");
const _applyConfigSpy = vi.fn().mockResolvedValue({
  updated: 2,
  errors: [],
  unconnected: [],
  tokenless: [],
  staleTokenTargets: [],
});

// ── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("node:fs")>()) as typeof import("node:fs");
  return {
    ...actual,
    promises: {
      ...actual.promises,
      writeFile: _writeFileSpy,
      rename: _renameSpy,
    },
  };
});

vi.mock(import("../../src/shared/auth/token-file.js"), () => ({
  readTokenFromFile: _readTokenSpy,
  getTokenFilePath: _getTokenPathSpy,
}));

vi.mock(import("../../src/server/integrations/apply.js"), () => ({
  applyConfigWithToken: _applyConfigSpy,
}));

// ── Constants ─────────────────────────────────────────────────────────────────

const OLD_TOKEN = "oldtoken_oldtoken_oldtoken_oldtoken"; // 35 chars
const NEW_TOKEN = "newtoken_newtoken_newtoken_newtoken"; // 35 chars

// ── middleware grace-window unit tests ────────────────────────────────────────

describe("setPreviousToken / getPreviousToken", () => {
  afterEach(() => {
    clearPreviousToken();
  });

  it("returns undefined before any token is set", () => {
    expect(getPreviousToken()).toBeUndefined();
  });

  it("returns the slot immediately after setting", () => {
    setPreviousToken(OLD_TOKEN, 5000);
    const slot = getPreviousToken();
    expect(slot).toBeDefined();
    expect(slot!.value).toBe(OLD_TOKEN);
    expect(slot!.expiresAt).toBeGreaterThan(Date.now());
  });

  it("returns undefined after the TTL elapses (fake timers)", () => {
    vi.useFakeTimers();
    setPreviousToken(OLD_TOKEN, 100);
    vi.advanceTimersByTime(200);
    expect(getPreviousToken()).toBeUndefined();
    vi.useRealTimers();
  });

  it("overwrites previous slot on second call", () => {
    setPreviousToken(OLD_TOKEN, 5000);
    setPreviousToken("another_token_another_token_another_token", 5000);
    expect(getPreviousToken()!.value).toBe("another_token_another_token_another_token");
  });
});

// ── middleware two-slot auth ──────────────────────────────────────────────────

describe("createAuthMiddleware grace window", () => {
  afterEach(() => {
    clearPreviousToken();
  });

  function makeReq(remoteAddress: string, authHeader?: string) {
    return {
      socket: { remoteAddress },
      headers: authHeader !== undefined ? { authorization: authHeader } : {},
    } as unknown as import("express").Request;
  }

  function makeRes() {
    return {
      _status: 0,
      _body: null as unknown,
      status(code: number) {
        this._status = code;
        return this;
      },
      json(body: unknown) {
        this._body = body;
        return this;
      },
    };
  }

  it("accepts current token", async () => {
    const { createAuthMiddleware } = await import("../../src/server/auth/middleware.js");
    const mw = createAuthMiddleware(() => OLD_TOKEN);
    const req = makeReq("192.168.1.1", `Bearer ${OLD_TOKEN}`);
    const res = makeRes();
    const next = vi.fn();
    mw(
      req,
      res as unknown as import("express").Response,
      next as unknown as import("express").NextFunction,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("accepts previous token during grace window", async () => {
    const { createAuthMiddleware } = await import("../../src/server/auth/middleware.js");
    setPreviousToken(OLD_TOKEN, 60_000);
    const mw = createAuthMiddleware(() => NEW_TOKEN);
    const req = makeReq("192.168.1.1", `Bearer ${OLD_TOKEN}`);
    const res = makeRes();
    const next = vi.fn();
    mw(
      req,
      res as unknown as import("express").Response,
      next as unknown as import("express").NextFunction,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("rejects previous token after grace window expires", async () => {
    vi.useFakeTimers();
    const { createAuthMiddleware } = await import("../../src/server/auth/middleware.js");
    setPreviousToken(OLD_TOKEN, 100);
    const mw = createAuthMiddleware(() => NEW_TOKEN);
    vi.advanceTimersByTime(200);
    const req = makeReq("192.168.1.1", `Bearer ${OLD_TOKEN}`);
    const res = makeRes();
    const next = vi.fn();
    mw(
      req,
      res as unknown as import("express").Response,
      next as unknown as import("express").NextFunction,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res._status).toBe(401);
    vi.useRealTimers();
  });
});

// ── rotate-token CLI integration ──────────────────────────────────────────────

describe("rotateToken CLI", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    delete process.env.TANDEM_AUTH_TOKEN;
    delete process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN;

    // Reset module-level stubs to defaults
    _writeFileSpy.mockReset().mockResolvedValue(undefined);
    _renameSpy.mockReset().mockResolvedValue(undefined);
    _readTokenSpy.mockReset().mockResolvedValue(OLD_TOKEN);
    _getTokenPathSpy.mockReset().mockReturnValue("/tmp/tandem/token");
    _applyConfigSpy.mockReset().mockResolvedValue({
      updated: 2,
      errors: [],
      unconnected: [],
      tokenless: [],
      staleTokenTargets: [],
    });

    // Mock global fetch
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true }),
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("AbortSignal", { timeout: vi.fn().mockReturnValue({}) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearPreviousToken();
    delete process.env.TANDEM_AUTH_TOKEN;
    delete process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN;
  });

  it("writes new token to disk atomically and calls server rotate endpoint", async () => {
    // Dynamic import so module mocks are applied
    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    // New token was written to a temp file first (atomic write pattern)
    expect(_writeFileSpy).toHaveBeenCalledOnce();
    const [writtenPath, writtenToken] = _writeFileSpy.mock.calls[0] as [string, string, unknown];
    // Temp path sits in the same dir as the final path, with a random suffix.
    // Use cross-platform match: path separator may be / or \ on Windows.
    expect(writtenPath).toMatch(/\.auth-token-tmp-[0-9a-f]{8}$/);
    expect(typeof writtenToken).toBe("string");
    expect(writtenToken.length).toBeGreaterThanOrEqual(32);

    // rename() moves the temp file to the final path atomically
    expect(_renameSpy).toHaveBeenCalledOnce();
    const [renameFrom, renameTo] = _renameSpy.mock.calls[0] as [string, string];
    expect(renameFrom).toBe(writtenPath);
    // Final path matches the mocked token path (cross-platform: may use \ or /)
    expect(renameTo).toMatch(/token$/);

    // Server was called with old token in Authorization header
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toContain("/api/rotate-token");
    expect(init.headers["Authorization"]).toBe(`Bearer ${OLD_TOKEN}`);
    // previousToken is no longer sent in the body — the server derives it from its own state
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty("previousToken");
  });

  it("calls applyConfigWithToken with the new token", async () => {
    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    expect(_applyConfigSpy).toHaveBeenCalledOnce();
    const [passedToken] = _applyConfigSpy.mock.calls[0] as [string];
    // New token — not the old one
    expect(passedToken).not.toBe(OLD_TOKEN);
    expect(typeof passedToken).toBe("string");
    expect(passedToken.length).toBeGreaterThanOrEqual(32);
  });

  it("says an install that isn't connected had no token to replace, not that it was missed", async () => {
    _applyConfigSpy.mockReset().mockResolvedValue({
      updated: 0,
      errors: [],
      unconnected: ["OpenCode"],
      tokenless: [],
      staleTokenTargets: [],
    });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    const messages = stderrSpy.mock.calls.flat().join("\n");
    expect(messages).toContain("Found OpenCode, which isn't connected to Tandem");
    expect(messages).not.toContain("still holds the OLD");
    stderrSpy.mockRestore();
  });
  it("says a Codex-only setup has no token to replace", async () => {
    _applyConfigSpy.mockReset().mockResolvedValue({
      updated: 0,
      errors: [],
      unconnected: [],
      tokenless: ["Codex"],
      staleTokenTargets: [],
    });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    const messages = stderrSpy.mock.calls.flat().join("\n");
    expect(messages).toContain("Codex connects without a token");
    expect(messages).not.toContain("still holds the OLD");
    stderrSpy.mockRestore();
  });

  it("names a preserved shim that still holds the old token", async () => {
    // Security review of #1760. A no-push target whose `tandem-channel` entry is
    // PRESERVED is not re-derived, so its `env.TANDEM_AUTH_TOKEN` survives the
    // rotation — while the target is still counted in `updated`. Rotation is
    // what a user runs after a leak, so the superseded credential has to be
    // named rather than folded into "Updated 2 config file(s)".
    _applyConfigSpy.mockReset().mockResolvedValue({
      updated: 2,
      errors: [],
      unconnected: [],
      tokenless: [],
      staleTokenTargets: [{ label: "Claude Desktop", kind: "claude-desktop" }],
    });
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    const messages = stderrCalls.flat().join("\n");
    expect(messages).toContain("Claude Desktop");
    expect(messages).toContain("still holds the OLD token");
    // The removal remedy is TARGETED. `--without-channel-shim` on its own means
    // "remove, on every detected kind", so the untargeted form would delete a
    // Claude Code shim the user had deliberately opted into — the
    // implicit-deletion class #1760 exists to eliminate, re-created by the
    // fix-it line for a different target.
    expect(messages).toContain("--target=claude-desktop --without-channel-shim");
    expect(messages).not.toMatch(/setup --apply --without-channel-shim/);
    stderrSpy.mockRestore();
  });

  it("says nothing about stale tokens when no entry was preserved", async () => {
    // The default mock returns an empty list; the warning must not be
    // unconditional or it fires on every clean rotation.
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    expect(stderrCalls.flat().join("\n")).not.toContain("still holds the OLD token");
    stderrSpy.mockRestore();
  });

  it("warns and continues when server is not reachable", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken(); // should not throw

    expect(_writeFileSpy).toHaveBeenCalledOnce();
    expect(_applyConfigSpy).toHaveBeenCalledOnce();
    const messages = stderrCalls.flat().join("\n");
    expect(messages).toContain("not reachable");
    // "not reachable" path still prints success since disk write succeeded
    expect(messages).toContain("Rotated auth token");
    // Must NOT print WARNING (that's the rejected case)
    expect(messages).not.toContain("WARNING");

    stderrSpy.mockRestore();
  });

  it("rolls back rather than half-rotating when the server returns non-2xx", async () => {
    // Until #1320 this branch left the client on the new token — written to disk
    // AND propagated into every MCP config — while a reachable server kept the
    // old one, with no grace window. It printed a warning and called that
    // acceptable. It is not: the credential the client now presents is one
    // nothing will ever accept. A refusal must leave nothing changed.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: vi.fn().mockResolvedValue({ error: "Token is managed by Tauri; rotate via the app." }),
    });
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken(); // should not throw

    const messages = stderrCalls.flat().join("\n");
    expect(messages).toContain("409");
    expect(messages).not.toContain("[tandem] Rotated auth token.");
    expect(messages).toContain("No token was rotated and no config file was changed.");
    // The load-bearing assertions. Stderr text alone would pass for a rollback
    // that wrote nothing at all — which is the entire behaviour under test.
    expect(_applyConfigSpy).not.toHaveBeenCalled();
    const lastWrite = _writeFileSpy.mock.calls.at(-1);
    expect(lastWrite?.[1], "the rollback must write the OLD token back").toBe(OLD_TOKEN);
    expect(_renameSpy.mock.calls.at(-1)?.[1], "and rename it into place").toBe("/tmp/tandem/token");

    stderrSpy.mockRestore();
  });

  it("flushes both the new token and the rolled-back one before the rename", async () => {
    // A rename publishes whatever the temp holds on disk; unflushed, a power cut
    // can leave the token file empty. Both write-and-rename pairs are checked:
    // the first flush must not stand in for the rollback's.
    fetchMock.mockResolvedValue({ ok: false, status: 409, json: vi.fn().mockResolvedValue({}) });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    expect(_writeFileSpy).toHaveBeenCalledTimes(2);
    for (const call of _writeFileSpy.mock.calls) {
      expect(call[2], "written with flush: true").toMatchObject({ flush: true });
    }
    stderrSpy.mockRestore();
  });

  it("a filesystem that cannot fsync still rotates", async () => {
    const refused = Object.assign(new Error("EINVAL: invalid argument, fsync"), {
      code: "EINVAL",
      syscall: "fsync",
    });
    _writeFileSpy.mockRejectedValueOnce(refused);
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue({}) });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    expect(_renameSpy, "the write landed; only the fsync was refused").toHaveBeenCalledOnce();
    stderrSpy.mockRestore();
  });

  it("the rollback lands the old token even when its fsync fails outright", async () => {
    // The server still accepts only the old token, so the old token on disk,
    // perhaps not durable, beats the rejected new one staying there.
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: vi.fn().mockResolvedValue({}) });
    const eio = Object.assign(new Error("EIO: i/o error, fsync"), {
      code: "EIO",
      syscall: "fsync",
    });
    _writeFileSpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(eio);
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    expect(_renameSpy).toHaveBeenCalledTimes(2);
    expect(stderrCalls.flat().join("\n")).toContain("No token was rotated");
    stderrSpy.mockRestore();
  });

  it("names the loopback rule when the refusal is a 403", async () => {
    // #1320 makes 403 the standard outcome for `tandem rotate-token` against a
    // remote TANDEM_URL, so the generic "server rejected" message would leave a
    // user with no idea what to do differently.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: vi.fn().mockResolvedValue({ error: "FORBIDDEN" }),
    });
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await rotateToken();

    const messages = stderrCalls.flat().join("\n");
    expect(messages).toContain("loopback-only");
    // Naming the resolved URL is the point: on a LAN-bound host whose shell
    // exports TANDEM_URL, the CLI IS on the server machine and still presents a
    // LAN peer, so "run it on the server" alone tells the user to redo what
    // they already did.
    expect(messages).toContain("unset TANDEM_URL");
    expect(_applyConfigSpy).not.toHaveBeenCalled();
    expect(_writeFileSpy.mock.calls.at(-1)?.[1]).toBe(OLD_TOKEN);

    stderrSpy.mockRestore();
  });

  it("exits non-zero when the rollback itself fails, instead of claiming nothing changed", async () => {
    // The state this describes — token file holding a credential the running
    // server rejects — is the worst outcome in this function, and it used to
    // print "No token was rotated and no config file was changed." four lines
    // later and return 0. Both halves were false.
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: vi.fn().mockResolvedValue({}) });
    _renameSpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("EACCES"));
    const stderrCalls: unknown[][] = [];
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => stderrCalls.push(args));
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as never);

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await expect(rotateToken()).rejects.toThrow("process.exit called");

    const messages = stderrCalls.flat().join("\n");
    expect(messages).toContain("could not be restored");
    expect(messages).not.toContain("No token was rotated");
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it("exits with code 1 and names the source when TANDEM_AUTH_TOKEN env is set", async () => {
    process.env.TANDEM_AUTH_TOKEN = "some-env-token";
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((_code?: string | number | null) => {
        throw new Error("process.exit called");
      });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await expect(rotateToken()).rejects.toThrow("process.exit called");
    expect(exitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(messages).toContain("TANDEM_AUTH_TOKEN");
    expect(messages).toContain("env-token mode");

    stderrSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("exits with code 1 and names the source when CLAUDE_PLUGIN_OPTION_AUTH_TOKEN env is set", async () => {
    process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN = "some-plugin-token";
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((_code?: string | number | null) => {
        throw new Error("process.exit called");
      });
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await expect(rotateToken()).rejects.toThrow("process.exit called");
    expect(exitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(messages).toContain("CLAUDE_PLUGIN_OPTION_AUTH_TOKEN");
    expect(messages).toContain("plugin host");

    stderrSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("exits with code 1 when no token file exists", async () => {
    _readTokenSpy.mockResolvedValue(null);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((_code?: string | number | null) => {
        throw new Error("process.exit called");
      });

    const { rotateToken } = await import("../../src/cli/rotate-token.js");
    await expect(rotateToken()).rejects.toThrow("process.exit called");
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
  });
});

// ── no token ever reaches a log line (#2631) ─────────────────────────────────

/**
 * `rotateToken` prints only SHA-256 fingerprints, never a token (the
 * `fingerprint` doc comment). Nothing checked it: making `fingerprint()` return
 * its input, or adding a line that interpolates either token, left every test
 * green. Rotation is what a user runs after a LEAK, and its output is the kind
 * pasted into an issue, so the check runs over EVERY path the function can
 * take and over every output sink (console.* and the raw stderr/stdout
 * streams), with random tokens so a partial echo cannot match by accident.
 */
describe("rotateToken never logs a token, on any path (#2631)", () => {
  const fp = (t: string) => createHash("sha256").update(t, "utf8").digest("hex").slice(0, 8);
  /** The shape `generateToken` makes: 32 random bytes, base64url. */
  const randomToken = () => randomBytes(32).toString("base64url");
  /**
   * Every spelling of a token the leak check looks for: the token itself, the
   * hex and standard base64 of its text, and the hex and standard base64 of
   * the bytes it encodes. A line printing `Buffer.from(token).toString("hex")`
   * is as much a leak as one printing the token.
   */
  const leakForms = (token: string): string[] => {
    const text = Buffer.from(token, "utf8");
    const bytes = Buffer.from(token, "base64url");
    return [
      token,
      text.toString("hex"),
      text.toString("base64"),
      bytes.toString("hex"),
      bytes.toString("base64"),
    ];
  };

  // `String(a)` would flatten an object to "[object Object]" and let a token
  // inside it through, so each line is recorded the way console renders it
  // (`util.format`) AND with every argument fully expanded: no depth limit,
  // and an Error's message, stack, own enumerable props and `cause` chain.
  const full = { depth: Infinity, breakLength: Infinity, maxStringLength: Infinity };
  const expand = (a: unknown, seen: Set<unknown> = new Set()): string => {
    if (typeof a === "string") return a;
    if (!(a instanceof Error) || seen.has(a)) return inspect(a, full);
    seen.add(a);
    const own = Object.entries(a).map(([k, v]) => `${k}=${expand(v, seen)}`);
    const cause = "cause" in a ? [expand(a.cause, seen)] : [];
    return [a.message, a.stack ?? "", inspect(a, full), ...own, ...cause].join("\n");
  };

  let output: string[];
  let oldToken: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  /** Every sink a CLI line can reach. Nothing is passed through. */
  function captureAllOutput(): void {
    output = [];
    const record = (...args: unknown[]) => {
      output.push(format(...args), ...args.map((a) => expand(a)));
    };
    // Every console method that prints its arguments. `dir` and friends write
    // to the console's stream directly, past the `write` spies below, so each
    // is spied by name. (`assert` records its arguments whether or not the
    // assertion holds: over-recording can only make the check stricter.)
    const methods = [
      "error",
      "log",
      "warn",
      "info",
      "debug",
      "trace",
      "dir",
      "dirxml",
      "table",
      "group",
      "groupCollapsed",
      "timeLog",
      "assert",
    ] as const;
    for (const m of methods) {
      vi.spyOn(console, m).mockImplementation(record);
    }
    for (const stream of [process.stderr, process.stdout]) {
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        record(
          typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"),
        );
        // `write(chunk, cb)` / `write(chunk, encoding, cb)`: call the callback
        // as a real stream would, so callback-style or promisified writes in
        // the code under test complete instead of hanging the test.
        const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
        if (cb) queueMicrotask(cb);
        return true;
      }) as typeof process.stderr.write);
    }
  }

  beforeEach(() => {
    delete process.env.TANDEM_AUTH_TOKEN;
    delete process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN;
    oldToken = randomToken();
    _writeFileSpy.mockReset().mockResolvedValue(undefined);
    _renameSpy.mockReset().mockResolvedValue(undefined);
    _readTokenSpy.mockReset().mockResolvedValue(oldToken);
    _getTokenPathSpy.mockReset().mockReturnValue("/tmp/tandem/token");
    _applyConfigSpy.mockReset().mockResolvedValue({
      updated: 2,
      errors: [],
      unconnected: [],
      tokenless: [],
      staleTokenTargets: [],
    });
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("AbortSignal", { timeout: vi.fn().mockReturnValue({}) });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as never);
    captureAllOutput();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.TANDEM_AUTH_TOKEN;
    delete process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN;
  });

  type Scenario = {
    name: string;
    setup?: () => void;
    /** The path ends in `process.exit(1)`. */
    exits?: boolean;
    /** The path ends with `rotateToken` rejecting (an error the CLI's top
     *  level prints), so the rejection is leak-checked as output too. */
    rejects?: boolean;
    /** Fingerprints the path must print, so the "no token" check is not
     *  satisfied by a path that printed nothing at all. */
    prints: Array<"old" | "new">;
    /** Text only this branch prints. The "Rotating auth token..." banner
     *  prints on every path, so without these a scenario that silently took
     *  another branch would still pass. */
    marks: string[];
  };

  const scenarios: Scenario[] = [
    {
      name: "success, grace window active",
      prints: ["old", "new"],
      marks: ["Old token remains valid for 60 seconds"],
    },
    {
      name: "server unreachable (offline rotation)",
      setup: () => fetchMock.mockRejectedValue(new Error("ECONNREFUSED")),
      prints: ["old", "new"],
      marks: ["server is not reachable", "Server was not running"],
    },
    {
      name: "server rejected with 403 (loopback-only)",
      setup: () => fetchMock.mockResolvedValue({ ok: false, status: 403 }),
      prints: [],
      marks: ["status: 403", "loopback-only", "No token was rotated"],
    },
    {
      name: "server rejected with another status (409)",
      setup: () => fetchMock.mockResolvedValue({ ok: false, status: 409 }),
      prints: [],
      marks: ["status: 409", "No token was rotated"],
    },
    {
      name: "server rejected AND the restore failed",
      setup: () => {
        fetchMock.mockResolvedValue({ ok: false, status: 403 });
        _renameSpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("EACCES"));
      },
      exits: true,
      prints: ["old"],
      marks: ["could not be restored", "status: 403"],
    },
    {
      name: "zero config files updated",
      setup: () =>
        _applyConfigSpy.mockResolvedValue({
          updated: 0,
          errors: [],
          unconnected: [],
          tokenless: [],
          staleTokenTargets: [],
        }),
      prints: ["old", "new"],
      marks: ["no config file was updated"],
    },
    {
      name: "config errors reported",
      setup: () =>
        _applyConfigSpy.mockResolvedValue({
          updated: 1,
          errors: ["Claude Desktop: EACCES"],
          unconnected: [],
          tokenless: [],
          staleTokenTargets: [],
        }),
      prints: ["old", "new"],
      marks: ["could not update config — Claude Desktop: EACCES"],
    },
    {
      name: "a preserved shim still holds the old token",
      setup: () =>
        _applyConfigSpy.mockResolvedValue({
          updated: 2,
          errors: [],
          unconnected: [],
          tokenless: [],
          staleTokenTargets: [{ label: "Claude Desktop", kind: "claude-desktop" }],
        }),
      prints: ["old", "new"],
      marks: ["--target=claude-desktop --without-channel-shim"],
    },
    {
      name: "applyConfigWithToken throws",
      setup: () => _applyConfigSpy.mockRejectedValue(new Error("disk full")),
      prints: ["old", "new"],
      marks: ["failed to update MCP configs: disk full"],
    },
    {
      name: "TANDEM_AUTH_TOKEN set in the environment (refused)",
      setup: () => {
        process.env.TANDEM_AUTH_TOKEN = oldToken;
      },
      exits: true,
      prints: [],
      marks: ["TANDEM_AUTH_TOKEN is set in the environment"],
    },
    {
      name: "CLAUDE_PLUGIN_OPTION_AUTH_TOKEN set in the environment (refused)",
      setup: () => {
        process.env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN = oldToken;
      },
      exits: true,
      prints: [],
      marks: ["CLAUDE_PLUGIN_OPTION_AUTH_TOKEN is set in the environment"],
    },
    {
      name: "the first atomic write fails (writeFile)",
      setup: () => _writeFileSpy.mockRejectedValueOnce(new Error("ENOSPC: no space left")),
      rejects: true,
      prints: [],
      marks: ["ENOSPC: no space left"],
    },
    {
      name: "the first atomic write fails (rename)",
      setup: () => _renameSpy.mockRejectedValueOnce(new Error("EXDEV: cross-device rename")),
      rejects: true,
      prints: [],
      marks: ["EXDEV: cross-device rename"],
    },
    {
      name: "no token file",
      setup: () => _readTokenSpy.mockResolvedValue(null),
      exits: true,
      prints: [],
      marks: ["no token file found"],
    },
  ];

  for (const s of scenarios) {
    it(`prints no token: ${s.name}`, async () => {
      s.setup?.();
      const { rotateToken } = await import("../../src/cli/rotate-token.js");
      let thrown = "";
      if (s.exits) {
        await expect(rotateToken()).rejects.toThrow("process.exit called");
      } else if (s.rejects) {
        const err = await rotateToken().then(
          () => expect.unreachable("rotateToken should have rejected"),
          (e: unknown) => e,
        );
        thrown = expand(err);
      } else {
        await rotateToken();
      }

      // The new token is whatever the first write put on disk.
      const newToken = _writeFileSpy.mock.calls[0]?.[1] as string | undefined;
      const text = [...output, thrown].join("\n");
      for (const mark of s.marks) {
        expect(text, "the scenario took the branch it names").toContain(mark);
      }
      for (const [label, token] of [
        ["old", oldToken],
        ["new", newToken],
      ] as const) {
        if (token === undefined) continue;
        expect(token.length).toBeGreaterThanOrEqual(32);
        // Any 12-character run of any spelling of a token, not only the whole
        // of it: a truncated echo (`token.slice(0, 16)`) is a leak too.
        for (const form of leakForms(token)) {
          for (let i = 0; i + 12 <= form.length; i++) {
            const run = form.slice(i, i + 12);
            expect(text.includes(run), `${label} token fragment "${run}" in output`).toBe(false);
          }
        }
      }

      if (s.prints.includes("old")) {
        expect(text).toContain(fp(oldToken));
        expect(text).toMatch(new RegExp(`fingerprint: ${fp(oldToken)}\\b`));
      }
      if (s.prints.includes("new")) {
        expect(newToken).toBeDefined();
        expect(text).toContain(`New fingerprint: ${fp(newToken as string)}`);
        expect(text).toContain(`Old fingerprint: ${fp(oldToken)}`);
      }
    });
  }
});
