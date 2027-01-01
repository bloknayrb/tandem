// @vitest-environment happy-dom

/**
 * Coverage for `createAiReadiness` (#1054/#1018).
 *
 * The hook folds TWO signals into readiness:
 *   1. launcher `GET /api/launcher/status` (the supervised process)
 *   2. `GET /health` `hasSession` (whether ANY MCP transport is open)
 *
 * Safety-critical contract under test:
 *   - launcher `stopped` + an active MCP session → `ready` (chip suppressed).
 *     This is the #1054 fix: a manually-launched agent must not surface the
 *     restart CTA (clicking it would spawn a second agent).
 *   - `hasSession` promotes on any confident value and demotes on a confident
 *     `false` or on two consecutive dead POLL reads; a single `/health` blip
 *     never demotes (fail-safe). It was promotion-only until B1 — a fail-safe
 *     with no floor held "AI connected" against a server that had exited.
 *   - readiness stays `booting` until launcher status settles, regardless of
 *     `/health`.
 *   - Solo-mode suppresses the chip regardless.
 *
 * `createAiReadiness` calls `onDestroy` + `setInterval`, so it must run inside a
 * real component context — we mount it through `AiReadinessHarness.svelte`
 * (mirrors the `NotificationsHarness` pattern) rather than a bare `$effect.root`
 * (which gives a reactivity scope but no component lifecycle for `onDestroy`).
 */

import { cleanup, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { AiReadiness } from "../../src/client/hooks/useAiReadiness.svelte";
import type { AiChip } from "../../src/client/status/ai-cta";
import { AI_CTA, ctaHandler } from "../../src/client/status/ai-cta";
import AiReadinessHarness from "../../src/client/svelte-harness/AiReadinessHarness.svelte";
import { API_LAUNCHER_STATUS } from "../../src/shared/api-paths.js";

interface FetchResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

/** Both accessors, because the two readers in the hook use different ones:
 *  `pollLauncherStatus` calls `res.json()`, `fetchHealth` calls `res.text()`
 *  and parses separately so a body-stream failure stays distinguishable from a
 *  parse failure. */
function mkResponse(body: unknown, ok = true, status = 200): FetchResponse {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) };
}

/** A 200 carrying bytes that arrived complete and are not JSON — a squatter on
 *  :3479 serving HTML, say. Tandem's own `/health` cannot produce this. */
function mkUnparseable(): FetchResponse {
  const raw = "<!doctype html><title>not tandem</title>";
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(raw),
    text: async () => raw,
  };
}

/** Headers arrived, the body never did — the server began answering and then
 *  stopped existing (crash-looping sidecar, `kill_sidecar()` mid-poll). */
function mkStreamError(): FetchResponse {
  const boom = () => Promise.reject(new TypeError("network error"));
  return { ok: true, status: 200, json: boom, text: boom };
}

/** A route is a fixed response, an error to throw, or a thunk re-evaluated on
 *  every call — the last is what lets one stub change behaviour mid-test
 *  without rebuilding it. */
type Route = FetchResponse | Error | (() => FetchResponse);

/** Route the stub by URL so the launcher + health polls get distinct bodies. */
function routedFetch(routes: { launcher?: Route; health?: Route }): typeof fetch {
  return (async (input: string) => {
    const url = String(input);
    const pick = url.includes(API_LAUNCHER_STATUS) ? routes.launcher : routes.health;
    if (pick === undefined) throw new Error(`no stub for ${url}`);
    if (pick instanceof Error) throw pick;
    if (typeof pick === "function") return pick() as unknown as Response;
    return pick as unknown as Response;
  }) as unknown as typeof fetch;
}

/** The launcher fixture every demotion test shares: configured, not running —
 *  so readiness turns entirely on the MCP session, which is what those tests
 *  are about. */
const STOPPED_LAUNCHER = () => mkResponse({ available: true, running: false });

/** The auto-launched desktop default: the launcher believes Claude is up. Under
 *  this fixture `state` cannot observe a demotion at all — a dead launcher read
 *  keeps `running: true`, so `state` stays "ready" — which is exactly why the
 *  pill has to be asserted directly. */
const RUNNING_LAUNCHER = () => mkResponse({ available: true, running: true });

/** Wrap a route so it throws once the flag flips. Both `/health` and
 *  `/api/launcher/status` are served by the same Express app on :3479, so a
 *  dead server kills BOTH — every demotion fixture must route both through
 *  this, or it is testing a state the product cannot reach. */
function whenAlive(isDead: () => boolean, alive: () => FetchResponse): () => FetchResponse {
  return () => {
    if (isDead()) throw new Error("server gone");
    return alive();
  };
}

/** What a demotion looks like from outside, now that BOTH readers have floors.
 *  `state` is no longer the discriminator: with the whole server gone the
 *  launcher's floor clears `status` to null too, so `state` is "booting" —
 *  "we do not know" — rather than "stopped", which would assert the specific
 *  claim that Claude is configured and not running. These three are the
 *  health-reader's own observables. */
function expectDemoted(h: { get(): AiReadiness }): void {
  expect(h.get().state).toBe("booting");
  expect(h.get().liveIndicator).toBeNull();
  expect(h.get().pushDelivery).toBe("unknown");
  expect(h.get().serverUnreachable).toBe(true);
}

/** Mount the harness; `onReady` fires in an $effect after mount, so the handle
 *  is captured in a holder and read (via `.get()`) after `settle()`. */
function mount(
  props: {
    connected?: boolean;
    firstRunSettled?: boolean;
    soloMode?: boolean;
    aiNotice?: "unlicensed" | "unverifiable" | null;
    refreshLicence?: () => Promise<unknown> | void;
    chatStaleMs?: number | null;
  } = {},
): { get(): AiReadiness } {
  const holder: { readiness: AiReadiness | null } = { readiness: null };
  render(AiReadinessHarness, {
    props: { ...props, onReady: (r: AiReadiness) => (holder.readiness = r) },
  });
  return {
    get(): AiReadiness {
      if (holder.readiness === null) throw new Error("harness did not call onReady");
      return holder.readiness;
    },
  };
}

/** Let the in-flight fetches resolve, then flush Svelte reactivity. */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  await tick();
}

describe("createAiReadiness", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    // Unmount first, THEN restore fetch. This project sets no `globals: true`
    // and no setup file, so `@testing-library/svelte`'s auto-cleanup never
    // registers — without this every mounted harness leaks a component whose
    // `onDestroy` never runs and whose 8s poll keeps firing for the rest of the
    // worker's life, against the restored REAL fetch (`API_BASE` is absolute,
    // so those are live requests to 127.0.0.1:3479) and into later tests' stubs.
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("is ready when the launcher reports running", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({
        available: true,
        running: true,
        reaperPid: 1,
        cwd: "/tmp",
        sessionId: "<set>",
        resuming: false,
      }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("shows the restart chip when launcher is stopped AND no MCP session", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().chip).toBe("restart");
    expect(h.get().lastError).toBeUndefined();
  });

  // #1268: `chip` is the single source of truth for the CTA views render —
  // it must fold the "go install Claude" `lastError` into `"setup"` itself,
  // rather than leaving each view to re-derive that from `lastError`
  // (which is how StatusBar and EmptyState drifted out of sync).
  it("shows the setup chip when the launcher's lastError is cli-unusable", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false, lastError: "cli-unusable" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().lastError).toBe("cli-unusable");
    expect(h.get().chip).toBe("setup");
  });

  // This assertion is the INVERSE of the one #1268 shipped, deliberately.
  // `circuit-open` means the breaker tripped, which happens for a stale
  // --resume session, an auth failure, OOM or a bad plugin just as readily as
  // for a missing CLI — and the wizard `setup` opens cannot clear a tripped
  // breaker, only relaunch/start-fresh can. Routing it to `setup` told a
  // crash-looping user with a working install to install it again. The
  // supervisor now probes at trip time and reports `cli-unusable` when the CLI
  // really is the problem, leaving `circuit-open` to mean "it crashed".
  it("shows the restart chip (not setup) when lastError is a bare circuit-open", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false, lastError: "circuit-open" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().lastError).toBe("circuit-open");
    expect(h.get().chip).toBe("restart");
  });

  it("still shows the restart chip for other lastError values, e.g. binary-not-found", async () => {
    // binary-not-found is the reaper-missing case, not a missing Claude CLI
    // (see the AiChip doc comment) — it gets no special CTA.
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false, lastError: "binary-not-found" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().lastError).toBe("binary-not-found");
    expect(h.get().chip).toBe("restart");
  });

  // #1780: the supervisor classifies a CLI that answers "Not logged in", and the
  // chip — the single source of truth views render from — must carry it.
  it("shows the sign-in chip when lastError is needs-login", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false, lastError: "needs-login" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().lastError).toBe("needs-login");
    expect(h.get().chip).toBe("sign-in");
  });

  it("#1054: an active MCP session promotes a stopped launcher to ready (no restart chip)", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false }),
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("an active MCP session also suppresses the connect chip when launcher is unavailable", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: false, reason: "stdio-mode" }),
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("shows the connect chip when launcher unavailable and no session", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: false, reason: "stdio-mode" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("unconfigured");
    expect(h.get().chip).toBe("connect");
  });

  it("suppresses the connect CTA while the launcher is deferred by autostart", async () => {
    // #1236. A boot launch holds the Claude launcher until the window is
    // shown. Falling through to "unconfigured" would tell a fully-configured
    // user to run the integration wizard — worse than saying nothing.
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: false, reason: "deferred-autostart" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("booting");
    expect(h.get().chip).toBeNull();
  });

  it("suppresses the connect CTA during the HTTP boot window (server-starting, #1823)", async () => {
    // Between the server answering and the supervisor existing. It used to
    // read `stdio-mode`, a terminal "no launcher here", on an ordinary boot.
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: false, reason: "server-starting" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("booting");
    expect(h.get().chip).toBeNull();
  });

  it("still shows the connect CTA to a LAN viewer, who sees no reason field", async () => {
    // `reason` is loopback-only, so off-loopback the deferred state is
    // indistinguishable from any other unavailable state — and a LAN viewer
    // could not act on the deferral anyway.
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: false }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("unconfigured");
    expect(h.get().chip).toBe("connect");
  });

  it("a /health blip never demotes a connected agent (keeps prior hasSession)", async () => {
    // First poll: session active → hasSession cached true. Second poll's
    // /health throws → the prior (connected) value must survive.
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      healthCall += 1;
      if (healthCall === 1) {
        return mkResponse({ status: "ok", hasSession: true }) as unknown as Response;
      }
      throw new Error("health blip");
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");

    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  /**
   * The test above is the fail-safe; these are the defect (B1). They exist
   * because the blip tests each perform exactly ONE failed read, so they pass
   * before and after the fix — they pin the tolerance being kept, not the bug.
   *
   * A dead server fails BOTH endpoints — both routes are served by the same
   * Express app on :3479 — so any fixture simulating one kills both. They still
   * discriminate: the launcher's last good body said `running: false`, and a
   * dead launcher read keeps that prior value, so readiness turns entirely on
   * whether the MCP session is still believed in.
   */
  it("demotes after two consecutive dead poll reads", async () => {
    let dead = false;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(() => dead, STOPPED_LAUNCHER),
      health: whenAlive(
        () => dead,
        () => mkResponse({ status: "ok", hasSession: true, push: { subscribers: 2 } }),
      ),
    });

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().pushDelivery).toBe("attached");

    dead = true;
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready"); // one strike — still tolerated

    h.get().refresh();
    await settle();
    // `pushDelivery` is `unknown`, never `none` — see the hook. A server we
    // cannot reach says nothing about how many consumers are attached to it.
    expectDemoted(h);
  });

  it("knows nothing of the local-model hold until the launcher answers again after an outage", async () => {
    const held = () => mkResponse({ available: true, running: false, heldForLocalModel: true });
    let launcher: () => FetchResponse = held;
    let dead = false;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(
        () => dead,
        () => launcher(),
      ),
      health: whenAlive(
        () => dead,
        () => mkResponse({ status: "ok", hasSession: false }),
      ),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherHeldForLocalModel).toBe(true);
    expect(h.get().launcherHeldKnown).toBe(true);

    dead = true;
    for (let i = 0; i < 2; i++) {
      h.get().refresh();
      await settle();
    }
    expect(h.get().launcherHeldKnown).toBe(false);

    // `/health` is back first: "not held" would read as a switch back to Claude.
    dead = false;
    launcher = () => new Promise(() => {}) as unknown as FetchResponse;
    h.get().refresh();
    await settle();
    expect(h.get().serverUnreachable).toBe(false);
    expect(h.get().launcherHeldKnown).toBe(false);
  });

  it("knows nothing of the local-model hold where there is no launcher to hold", async () => {
    globalThis.fetch = routedFetch({
      launcher: () => mkResponse({ available: false }),
      health: () => mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherHeldForLocalModel).toBe(false);
    expect(h.get().launcherHeldKnown).toBe(false);
  });

  it("a success between two dead reads resets the count", async () => {
    let mode: "ok" | "dead" = "ok";
    const isDead = () => mode === "dead";
    globalThis.fetch = routedFetch({
      launcher: whenAlive(isDead, STOPPED_LAUNCHER),
      health: whenAlive(isDead, () => mkResponse({ status: "ok", hasSession: true })),
    });

    const h = mount();
    await settle();

    for (const step of ["dead", "ok", "dead"] as const) {
      mode = step;
      h.get().refresh();
      await settle();
    }
    // Two dead reads total, but not consecutive — the contract is a run, not a tally.
    expect(h.get().state).toBe("ready");
  });

  /**
   * The three ways a read can fail to be OUR server answering. All of them
   * demote, and that is the corrected contract — an earlier draft treated a
   * non-OK status and an unparseable body as "the server answered, so reset the
   * count", which reopened the exact hole one branch over.
   *
   * The justification is a property of the route, not a guess:
   * `makeHealthHandler` has no failure branch — it unconditionally sends a 200
   * carrying valid JSON — and the only thing that can reject ahead of it is the
   * DNS-rebinding Host check, which a 127.0.0.1 / `tauri.localhost` client never
   * trips. So on THIS route a 500 or a page of HTML is not Tandem being unwell;
   * it is evidence that Tandem is not what is on the port.
   */
  it.each([
    ["a non-OK status", () => mkResponse({}, false, 500)],
    ["an unparseable body", mkUnparseable],
    ["a body-stream failure", mkStreamError],
  ])("demotes after two consecutive reads that are not this server: %s", async (_label, bad) => {
    let mode: "ok" | "bad" = "ok";
    globalThis.fetch = routedFetch({
      launcher: STOPPED_LAUNCHER,
      health: () => (mode === "bad" ? bad() : mkResponse({ status: "ok", hasSession: true })),
    });

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");

    mode = "bad";
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready"); // one strike — still tolerated

    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("stopped");
  });

  it("a redacted body is the server declining to say, and never demotes", async () => {
    // The one case that IS "answered, but told us nothing": a genuine 200 with
    // valid JSON whose loopback-only fields are absent. It is expressed as null
    // FIELDS on an answered read, not as a failure, so it must not accrue a
    // strike however long it repeats.
    let mode: "full" | "redacted" | "dead" = "full";
    globalThis.fetch = routedFetch({
      launcher: STOPPED_LAUNCHER,
      health: () => {
        if (mode === "dead") throw new Error("server gone");
        return mode === "redacted"
          ? mkResponse({ status: "ok" }) // no hasSession, no push
          : mkResponse({ status: "ok", hasSession: true });
      },
    });

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready"); // promoted off the full body

    mode = "redacted";
    for (let i = 0; i < 4; i++) {
      h.get().refresh();
      await settle();
    }
    expect(h.get().state).toBe("ready"); // absence never demotes a known value

    // The assertion that bites: four redacted reads must leave the counter at
    // ZERO, so ONE dead read is still under the threshold. If redaction primed
    // the counter this demotes at half the intended patience.
    mode = "dead";
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready");
  });

  it("probeSession failures do not count toward demotion", async () => {
    // `probeSession` runs on every chat send and comment, so counting its reads
    // would let user activity demote well inside the intended two intervals.
    let dead = false;
    const isDead = () => dead;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(isDead, STOPPED_LAUNCHER),
      health: whenAlive(isDead, () => mkResponse({ status: "ok", hasSession: true })),
    });

    const h = mount();
    await settle();

    dead = true;
    for (let i = 0; i < 5; i++) {
      await h.get().probeSession();
      await settle();
    }
    expect(h.get().state).toBe("ready");

    // …and the poll path still demotes on its own two, unaffected by the probes.
    h.get().refresh();
    await settle();
    h.get().refresh();
    await settle();
    expectDemoted(h);

    // The seam to the send path: `useAddressedAiNotice` routes on this return value, and
    // `false` is what selects the "saved while no AI was connected" notice over
    // the delivery-delay one. That routing is the user-visible payoff of the
    // whole demotion, and it is the only assertion here that reaches it.
    await expect(h.get().probeSession()).resolves.toEqual({ answered: false, sessionLive: false });
  });

  it("drops the connected indicator when the server dies under a running launcher", async () => {
    // The auto-launched desktop default, and the configuration where `state`
    // is BLIND to the demotion: a dead launcher read keeps its last-known
    // `running: true`, so `state` stays "ready" throughout. Every other
    // demotion test asserts through `state` with a stopped launcher, so a
    // regression that latched `liveIndicator` — or re-derived it off `state`,
    // which the hook explicitly forbids — would pass all of them while leaving
    // the pill claiming "AI connected" against a process that had exited. That
    // pill is the thing B1 is about.
    let dead = false;
    const isDead = () => dead;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(isDead, RUNNING_LAUNCHER),
      health: whenAlive(isDead, () =>
        mkResponse({ status: "ok", hasSession: true, push: { subscribers: 2 } }),
      ),
    });

    const h = mount();
    await settle();
    expect(h.get().liveIndicator).not.toBeNull();

    dead = true;
    h.get().refresh();
    await settle();
    h.get().refresh();
    await settle();

    // Both floors have now engaged, so `state` is "booting" rather than the
    // launcher's retained "ready". The point of the test is the pill: under a
    // RUNNING launcher a regression that latched `liveIndicator` — or re-derived
    // it off `state`, which the hook forbids — would survive every assertion
    // that goes through `state`, because the launcher's own last-known value
    // says "ready" right up until its floor engages.
    expect(h.get().liveIndicator).toBeNull();
    expect(h.get().pushDelivery).toBe("unknown");
    expect(h.get().serverUnreachable).toBe(true);
  });

  it("re-promotes when the server comes back, at full patience", async () => {
    let dead = false;
    const isDead = () => dead;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(isDead, STOPPED_LAUNCHER),
      health: whenAlive(isDead, () => mkResponse({ status: "ok", hasSession: true })),
    });

    const h = mount();
    await settle();
    dead = true;
    h.get().refresh();
    await settle();
    h.get().refresh();
    await settle();
    expectDemoted(h);

    dead = false;
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().serverUnreachable).toBe(false);

    // The half that bites: recovery must reset the count to ZERO, not merely
    // re-promote. If it only re-promoted, the next single blip would demote at
    // half the intended patience for the rest of the session.
    dead = true;
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready");
  });

  it("still demotes when every poll read is superseded by a concurrent probe", async () => {
    // The inverse bug (see `readHasSession` for the mechanism), and the one no
    // other test here can see.
    //
    // Reproducing it needs a probe in flight over a poll read that is both
    // pending AND dead. The interleave alone is not the distinguisher — the
    // last-issued-wins test below deliberately hangs the boot poll's read and
    // probes over it — but that read resolves 200 OK, so it can never produce a
    // strike and the regression passes it. Dead is what matters, and every
    // other dead-read test awaits `settle()` between calls, so nothing is ever
    // in flight to supersede.
    //
    // Note the demotion write here is performed by the PROBE read: the poll
    // reads accrue both strikes and are then filtered by the staleness guard,
    // and the probe is the one still current when it lands. That is deliberate
    // — a probe may apply a demotion off strikes it did not earn, because the
    // strike count is a property of the server, not of who asked.
    globalThis.fetch = routedFetch({
      launcher: STOPPED_LAUNCHER,
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");

    globalThis.fetch = routedFetch({
      launcher: new Error("server gone"),
      health: new Error("server gone"),
    });
    for (let i = 0; i < 2; i++) {
      h.get().refresh(); // poll read starts…
      void h.get().probeSession(); // …and is superseded before it resolves
      await settle();
      // Makes the accumulation visible. Without it, a refactor that gave probes
      // their own sequence counter would leave nothing superseded and this test
      // would still pass — as a duplicate of the plain two-dead-reads case.
      if (i === 0) expect(h.get().state).toBe("ready");
    }
    expectDemoted(h);
  });

  it("absent hasSession (non-loopback shape) does not promote and is treated as unknown", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false }),
      health: mkResponse({ status: "ok" }), // no hasSession field
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().chip).toBe("restart");
  });

  it("Solo mode suppresses the chip even when stopped", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount({ soloMode: true });
    await settle();
    expect(h.get().state).toBe("stopped");
    expect(h.get().chip).toBeNull();
  });

  // --- probeSession (#1083): fresh moment-of-send check -----------------

  it("#1083: probeSession sees a session the stale poll missed, returns true, and clears the chip", async () => {
    // First /health read (the boot poll): no session yet. Subsequent reads
    // (the probe): an agent has since connected.
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: false, reason: "stdio-mode" }) as unknown as Response;
      }
      healthCall += 1;
      return mkResponse({
        status: "ok",
        hasSession: healthCall > 1,
      }) as unknown as Response;
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    // Stale view: launcher unavailable, no session → the false-toast state.
    expect(h.get().state).toBe("unconfigured");
    expect(h.get().chip).toBe("connect");

    await expect(h.get().probeSession()).resolves.toEqual({ answered: true, sessionLive: true });
    await tick();
    // The fresh read also folds into polled state — chip clears immediately.
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("probeSession returns false when a fresh read confirms no session", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ available: true, running: false }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().chip).toBe("restart");

    await expect(h.get().probeSession()).resolves.toEqual({ answered: true, sessionLive: false });
    await tick();
    expect(h.get().chip).toBe("restart");
  });

  it("probeSession falls back to the last-known polled value when the fresh read fails", async () => {
    // Poll established hasSession: true; the probe then blips. The probe must
    // answer true (never demote a connected agent on a hiccup).
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      healthCall += 1;
      if (healthCall === 1) {
        return mkResponse({ status: "ok", hasSession: true }) as unknown as Response;
      }
      throw new Error("health blip");
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready");

    // `sessionLive: true` is the FALLBACK, not a confirmation — and `answered:
    // false` is the only thing that says so. This pair is the whole reason the
    // return type is a record: a caller seeing the boolean alone cannot tell a
    // just-confirmed session from an 8-second-old guess, which is how a dead
    // server got a "Claude is connected" toast. `addressed-ai-notice.test.ts`
    // pins the consuming half.
    await expect(h.get().probeSession()).resolves.toEqual({ answered: false, sessionLive: true });
    expect(h.get().state).toBe("ready");
    // And the fallback must not have been laundered into polled state either.
    expect(h.get().serverUnreachable).toBe(false); // one blip is not a dead server
  });

  it("probeSession treats a redacted body (no hasSession) as unknown and keeps last-known false", async () => {
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      healthCall += 1;
      if (healthCall === 1) {
        return mkResponse({ status: "ok", hasSession: false }) as unknown as Response;
      }
      return mkResponse({ status: "ok" }) as unknown as Response; // redacted
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    expect(h.get().chip).toBe("restart");

    await expect(h.get().probeSession()).resolves.toEqual({ answered: true, sessionLive: false });
    await tick();
    expect(h.get().chip).toBe("restart");
  });

  it("a slow poll response cannot clobber a fresher probe result (last-issued-wins)", async () => {
    // The boot poll's /health read hangs; the probe's read resolves first with
    // a live session. When the stale poll response finally arrives ("no
    // session", sampled before the agent connected), it must not demote.
    let resolveFirst!: (r: Response) => void;
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      healthCall += 1;
      if (healthCall === 1) {
        return new Promise<Response>((r) => {
          resolveFirst = r;
        });
      }
      return mkResponse({ status: "ok", hasSession: true }) as unknown as Response;
    }) as unknown as typeof fetch;

    const h = mount();
    await settle(); // launcher settled; health read 1 still in flight
    expect(h.get().state).toBe("stopped");

    await expect(h.get().probeSession()).resolves.toEqual({ answered: true, sessionLive: true });
    await tick();
    expect(h.get().state).toBe("ready");

    resolveFirst(mkResponse({ status: "ok", hasSession: false }) as unknown as Response);
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("stale dead reads cannot demote against a fresher successful probe", async () => {
    // The mirror of the test above, in the direction that produces a FALSE
    // NEGATIVE — and the reason the demotion write stays BELOW the staleness
    // guard even though the strike count sits above it.
    //
    // Those two now live three lines apart with a long comment explaining why
    // the count moved up, which makes "consolidate them" an inviting edit. This
    // is what stops it: two hung poll reads that reject only after a fresh
    // probe has confirmed a live session earn both strikes, but neither is the
    // most-recently-issued read when it lands, so neither may write. Hoisting
    // the write demotes against the freshest evidence available.
    let rejectFirst!: (e: Error) => void;
    let rejectSecond!: (e: Error) => void;
    let healthCall = 0;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      healthCall += 1;
      if (healthCall === 1) return new Promise<Response>((_, rej) => (rejectFirst = rej));
      if (healthCall === 2) return new Promise<Response>((_, rej) => (rejectSecond = rej));
      return mkResponse({ status: "ok", hasSession: true }) as unknown as Response;
    }) as unknown as typeof fetch;

    const h = mount(); // poll read 1 issued, hangs
    await settle();
    h.get().refresh(); // poll read 2 issued, hangs
    await settle();

    // Probe read 3 is issued last and answers: a live session, freshest word.
    await expect(h.get().probeSession()).resolves.toEqual({ answered: true, sessionLive: true });
    await tick();
    expect(h.get().state).toBe("ready");

    // Now the two stale reads fail. deadReads reaches the threshold — correctly,
    // they are poll reads that did not answer — but they are both superseded.
    rejectFirst(new Error("server gone"));
    rejectSecond(new Error("server gone"));
    await settle();
    expect(h.get().state).toBe("ready");
    expect(h.get().chip).toBeNull();
  });

  it("stops presenting a launcher state read from a server that stopped answering", async () => {
    // The launcher reader's own floor, exercised in isolation — only the
    // launcher route dies, `/health` keeps answering. That is deliberately NOT
    // the "dead server" fixture: this floor exists precisely for the case the
    // dead-server coupling does NOT cover, where the HTTP API degrades while
    // the Hocuspocus socket survives and `deps.connected()` therefore never
    // falls. Until this floor existed, `status` was retained through every
    // subsequent failure forever once one read had succeeded.
    let launcherDead = false;
    globalThis.fetch = routedFetch({
      launcher: whenAlive(() => launcherDead, RUNNING_LAUNCHER),
      health: () => mkResponse({ status: "ok", hasSession: false }),
    });

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready"); // launcher says Claude is up

    launcherDead = true;
    h.get().refresh();
    await settle();
    expect(h.get().state).toBe("ready"); // one strike — prior value still held

    h.get().refresh();
    await settle();
    // "booting" = we do not know, chip suppressed. NOT "stopped", which would
    // assert the specific claim that Claude is configured and not running —
    // a claim nothing supports once the route reporting it went silent.
    expect(h.get().state).toBe("booting");
    expect(h.get().chip).toBeNull();
    // …and the health reader is untouched: it kept answering, so nothing about
    // the SERVER being gone is claimed. The two floors are independent.
    expect(h.get().serverUnreachable).toBe(false);
  });

  it("a launcher body that isn't a LauncherStatus never settles the status", async () => {
    // An unchecked cast here is not cosmetic. Any parseable non-LauncherStatus
    // body — `{}` from a port squatter, an error envelope — makes both
    // `available === false` and `running === true` false, which lands on
    // `state === "stopped"` with no `lastError`, which renders a working
    // "Restart Claude Code" button derived from a body nobody validated. The
    // honest answer to "I got something I don't understand" is to keep waiting.
    globalThis.fetch = routedFetch({
      launcher: mkResponse({ error: "not the launcher" }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("booting");
    expect(h.get().chip).toBeNull();
  });

  it("is booting until the launcher status settles, regardless of /health", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse({}, false, 500), // launcher never settles
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().state).toBe("booting");
    expect(h.get().chip).toBeNull();
  });

  // --- liveIndicator (WS-B): the affirmative "an agent is connected" signal ---
  describe("liveIndicator", () => {
    const runningLauncher = {
      available: true,
      running: true,
      reaperPid: 1,
      cwd: "/tmp",
      sessionId: "<set>",
      resuming: false,
    };

    it("is 'connected' when an MCP session is open in Tandem mode", async () => {
      globalThis.fetch = routedFetch({
        launcher: mkResponse(runningLauncher),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount();
      await settle();
      expect(h.get().liveIndicator).toBe("connected");
    });

    it("is 'solo-paused' when a session is open but mode is Solo", async () => {
      globalThis.fetch = routedFetch({
        launcher: mkResponse(runningLauncher),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().liveIndicator).toBe("solo-paused");
    });

    // The load-bearing negative assertion (review HIGH-2): `state === "ready"`
    // is reachable from the launcher `running: true` branch with NO open MCP
    // session (auto-launched desktop startup window). The affirmative indicator
    // must NOT fire there — keying it on `state` would render a false "AI
    // connected". It keys on `mcpSessionActive` instead.
    it("does NOT claim connected when the launcher runs but no MCP session is open", async () => {
      globalThis.fetch = routedFetch({
        launcher: mkResponse(runningLauncher),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("ready"); // launcher-running promotes state…
      expect(h.get().liveIndicator).toBeNull(); // …but no session → no claim
    });

    it("is null when no MCP session is open (stopped launcher)", async () => {
      globalThis.fetch = routedFetch({
        launcher: mkResponse({ available: true, running: false }),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().liveIndicator).toBeNull();
    });
  });
});

/**
 * `AI_CTA` is the shared chip→call-to-action map consumed by StatusBar's
 * indicator button and App's "no AI connected" toast. It exists because both
 * surfaces independently reduced a THREE-member union with a binary
 * `chip === "connect" ? … : …` ternary, and `setup` — the branch that fires
 * when the Claude CLI isn't installed — fell through to the restart handler in
 * both. Restarting is exactly the doomed spawn loop the circuit breaker tripped
 * to stop, so the wrong branch is actively harmful, not merely mislabelled.
 */
describe("AI_CTA", () => {
  const CHIPS: Exclude<AiChip, null>[] = [
    "connect",
    "setup",
    "sign-in",
    "account-choice",
    "start-refused",
    "restart",
    "start",
    "ai-off",
  ];

  it("covers every non-null chip with non-empty copy", () => {
    // Guards against a future union member landing with no entry: the type
    // catches it at compile time, this catches a `{} as any` escape hatch.
    expect(Object.keys(AI_CTA).sort()).toEqual([...CHIPS].sort());
    for (const chip of CHIPS) {
      expect(AI_CTA[chip].label).toBeTruthy();
      expect(AI_CTA[chip].title).toBeTruthy();
      expect(AI_CTA[chip].ariaLabel).toBeTruthy();
    }
  });

  it("routes 'setup' to the connect flow, not restart", () => {
    expect(AI_CTA.setup.action).toBe("connect");
    expect(AI_CTA.setup.label).toBe("Set up Claude Code");
  });

  // Positive control for the assertion above — `restart` proves the `action`
  // field can actually take the other value, so "not restart" is a real result
  // rather than an artefact of a map that only ever says "connect".
  it("routes 'connect' and 'restart' to their own flows", () => {
    expect(AI_CTA.connect.action).toBe("connect");
    expect(AI_CTA.restart.action).toBe("restart");
  });

  // #1780: Check again is a restart — the supervisor re-sends a turn on it.
  it("routes 'sign-in' to the restart flow", () => {
    expect(AI_CTA["sign-in"].action).toBe("restart");
  });

  // #1521. One entry serves both refusal kinds, so its copy names neither and
  // never says the trial ended (ADR-040 decision 5).
  it("routes 'ai-off' to license settings, with kind-neutral copy", () => {
    expect(AI_CTA["ai-off"].action).toBe("open-license-settings");
    for (const text of [
      AI_CTA["ai-off"].label,
      AI_CTA["ai-off"].title,
      AI_CTA["ai-off"].ariaLabel,
    ]) {
      expect(text).not.toMatch(/trial|expired|unlicensed|activate/i);
    }
  });
});

/**
 * `ctaHandler` is the ONE dispatcher from a CTA action to its handler (#1521).
 * Each action must call exactly its own handler — a binary ternary would route
 * the new `open-license-settings` action to connect or restart.
 */
describe("ctaHandler", () => {
  it("calls exactly the matching handler for each action", () => {
    for (const action of [
      "connect",
      "restart",
      "retry",
      "start",
      "open-claude-settings",
      "open-license-settings",
    ] as const) {
      const h = {
        connect: vi.fn(),
        restart: vi.fn(),
        retry: vi.fn(),
        start: vi.fn(),
        openClaudeSettings: vi.fn(),
        openLicenseSettings: vi.fn(),
      };
      ctaHandler(action, h)();
      expect(h.connect).toHaveBeenCalledTimes(action === "connect" ? 1 : 0);
      expect(h.restart).toHaveBeenCalledTimes(action === "restart" ? 1 : 0);
      expect(h.retry).toHaveBeenCalledTimes(action === "retry" ? 1 : 0);
      expect(h.start).toHaveBeenCalledTimes(action === "start" ? 1 : 0);
      expect(h.openClaudeSettings).toHaveBeenCalledTimes(action === "open-claude-settings" ? 1 : 0);
      expect(h.openLicenseSettings).toHaveBeenCalledTimes(
        action === "open-license-settings" ? 1 : 0,
      );
    }
  });

  it("is typed over AiCtaAction only", () => {
    const h = {
      connect: () => {},
      restart: () => {},
      retry: () => {},
      start: () => {},
      openClaudeSettings: () => {},
      openLicenseSettings: () => {},
    };
    expectTypeOf(ctaHandler)
      .parameter(0)
      .toEqualTypeOf<
        "connect" | "restart" | "retry" | "start" | "open-claude-settings" | "open-license-settings"
      >();
    // @ts-expect-error — an unknown action is a compile error.
    ctaHandler("relaunch", h);
  });

  it("every AI_CTA entry resolves to a handler", () => {
    const h = {
      connect: vi.fn(),
      restart: vi.fn(),
      retry: vi.fn(),
      start: vi.fn(),
      openClaudeSettings: vi.fn(),
      openLicenseSettings: vi.fn(),
    };
    for (const chip of Object.keys(AI_CTA) as Exclude<AiChip, null>[]) {
      expect(typeof ctaHandler(AI_CTA[chip].action, h)).toBe("function");
    }
  });
});

/**
 * `pushConsumerAttached` — the delivery half of the story.
 *
 * `liveIndicator` proves Claude CAN READ the document; this proves whether
 * anything will TELL it. They are structurally disjoint (routes/health.ts:40-45),
 * which is why a hand-launched session shows "AI connected" while a comment
 * reaches nobody until the next `tandem_checkInbox`.
 *
 * The asymmetry is the contract: only `false` is sound. `subscribers: 0` really
 * does mean no consumer, but any positive count includes an attached-but-inert
 * shim — so `true` must never be read as "push works".
 */
describe("createAiReadiness — push consumer", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    // Unmount first, THEN restore fetch. This project sets no `globals: true`
    // and no setup file, so `@testing-library/svelte`'s auto-cleanup never
    // registers — without this every mounted harness leaks a component whose
    // `onDestroy` never runs and whose 8s poll keeps firing for the rest of the
    // worker's life, against the restored REAL fetch (`API_BASE` is absolute,
    // so those are live requests to 127.0.0.1:3479) and into later tests' stubs.
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const RUNNING = {
    available: true,
    running: true,
    reaperPid: 1,
    cwd: "/tmp",
    sessionId: "<set>",
    resuming: false,
  };

  it("reports false when a session is live but no consumer is attached", async () => {
    // The case this whole change exists for: an agent is attached and readable,
    // and nothing is pushing to it.
    globalThis.fetch = routedFetch({
      launcher: mkResponse(RUNNING),
      health: mkResponse({ status: "ok", hasSession: true, push: { subscribers: 0 } }),
    });
    const h = mount();
    await settle();
    expect(h.get().liveIndicator).toBe("connected");
    expect(h.get().pushDelivery).toBe("none");
  });

  it("reports true when a consumer is attached", async () => {
    globalThis.fetch = routedFetch({
      launcher: mkResponse(RUNNING),
      health: mkResponse({ status: "ok", hasSession: true, push: { subscribers: 2 } }),
    });
    const h = mount();
    await settle();
    expect(h.get().pushDelivery).toBe("attached");
  });

  it("stays null when the loopback-only push field is absent", async () => {
    // A redacted (non-loopback) body must read as UNKNOWN, not as "no consumer"
    // — otherwise a LAN viewer would be told delivery is broken on the strength
    // of a field they were never allowed to see.
    globalThis.fetch = routedFetch({
      launcher: mkResponse(RUNNING),
      health: mkResponse({ status: "ok" }),
    });
    const h = mount();
    await settle();
    expect(h.get().pushDelivery).toBe("unknown");
  });

  it("keeps the prior count when a later /health read fails", async () => {
    // Same fail-safe as `hasSession`: a blip must not manufacture a scary
    // "nothing is delivering" state for a session that was fine a second ago.
    let fail = false;
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) return mkResponse(RUNNING) as unknown as Response;
      if (fail) throw new Error("network blip");
      return mkResponse({
        status: "ok",
        hasSession: true,
        push: { subscribers: 3 },
      }) as unknown as Response;
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    expect(h.get().pushDelivery).toBe("attached");

    fail = true;
    h.get().refresh();
    await settle();
    expect(h.get().pushDelivery).toBe("attached");
  });

  it("does not demote hasSession when a LATER body omits only the push field", async () => {
    // The two fields ride one fetch, so a partial body must not let one
    // signal's absence clobber the other's known value.
    //
    // This must start from a state where the demotion would be VISIBLE. An
    // earlier version of this test read a partial body on the first poll, so
    // `hasSession` had no prior value to clobber — it passed even with the
    // per-field guard removed, which mutation testing confirmed. Establish both
    // signals first, THEN feed a body missing one of them.
    let body: unknown = { status: "ok", hasSession: true, push: { subscribers: 0 } };
    globalThis.fetch = (async (input: string) => {
      const url = String(input);
      if (url.includes(API_LAUNCHER_STATUS)) {
        return mkResponse({ available: true, running: false }) as unknown as Response;
      }
      return mkResponse(body) as unknown as Response;
    }) as unknown as typeof fetch;

    const h = mount();
    await settle();
    expect(h.get().state).toBe("ready"); // promoted by hasSession
    expect(h.get().pushDelivery).toBe("none");

    // Now a body carrying ONLY the push field. `hasSession` must survive.
    body = { status: "ok", push: { subscribers: 2 } };
    h.get().refresh();
    await settle();
    expect(h.get().liveIndicator).toBe("connected");
    expect(h.get().state).toBe("ready");
    expect(h.get().pushDelivery).toBe("attached");
  });

  // --- D-5: the push↔pull join --------------------------------------------
  //
  // The RULES (threshold, Solo/offline precedence, unknown-state handling) are
  // `status/delivery-stall.ts`'s and are tested there. What is only observable
  // here is the WIRING, and specifically that the join is held on the opposite
  // terms from `hasSession` / `push.subscribers`.

  describe("deliveryStalledMs", () => {
    const STALLED = { state: "awaiting-poll", waitingMs: 200_000 };

    it("surfaces a stall the server reports", async () => {
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true, delivery: STALLED }),
      });
      const h = mount();
      await settle();
      expect(h.get().deliveryStalledMs).toBe(200_000);
    });

    it("clears when a later read omits the join entirely", async () => {
      // THE point of this block. `hasSession` and `pushAttached` deliberately
      // only ever promote, so a redacted field cannot demote a live session.
      // The join is the opposite: absent means "the server declined to say",
      // and holding the last number would leave the banner asserting a stall
      // off evidence that no longer exists — the exact "claim outliving its
      // evidence" failure this whole surface was built to remove. A guard
      // copied from the two fields above would pass every other test here.
      let body: unknown = { status: "ok", hasSession: true, delivery: STALLED };
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: () => mkResponse(body),
      });
      const h = mount();
      await settle();
      expect(h.get().deliveryStalledMs).toBe(200_000);

      body = { status: "ok", hasSession: true };
      h.get().refresh();
      await settle();
      expect(h.get().deliveryStalledMs).toBeNull();
      expect(h.get().liveIndicator).toBe("connected"); // …and did not demote the session
    });

    it("clears once a poll lands and the server reports the join answered", async () => {
      let body: unknown = { status: "ok", hasSession: true, delivery: STALLED };
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: () => mkResponse(body),
      });
      const h = mount();
      await settle();
      expect(h.get().deliveryStalledMs).toBe(200_000);

      body = {
        status: "ok",
        hasSession: true,
        delivery: { state: "polled", waitingMs: null, latencyMs: 200_400 },
      };
      h.get().refresh();
      await settle();
      expect(h.get().deliveryStalledMs).toBeNull();
    });

    it("clears when the server dies rather than blaming the model for it", async () => {
      let dead = false;
      globalThis.fetch = routedFetch({
        launcher: whenAlive(() => dead, RUNNING_LAUNCHER),
        health: whenAlive(
          () => dead,
          () => mkResponse({ status: "ok", hasSession: true, delivery: STALLED }),
        ),
      });
      const h = mount();
      await settle();
      expect(h.get().deliveryStalledMs).toBe(200_000);

      dead = true;

      // One dead read holds the claim, deliberately, and that is the more
      // interesting half of this test. A dropped request is not evidence the
      // stall ENDED — the message is still unanswered either way — so clearing
      // on the first blip would blink the banner off and back on 8s later at a
      // slightly larger number. The claim survives to the same two-strike floor
      // the pill uses.
      h.get().refresh();
      await settle();
      expect(h.get().deliveryStalledMs).toBe(200_000);

      // At the floor the offline story takes over, and the two must not stack:
      // with the server gone, "Claude hasn't picked this up" is still true but
      // blames the wrong party, and the disconnection banner tells it better.
      h.get().refresh();
      await settle();
      expect(h.get().serverUnreachable).toBe(true);
      expect(h.get().deliveryStalledMs).toBeNull();
    });

    it("stays silent in Solo, where the user opted out of AI surfacing", async () => {
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true, delivery: STALLED }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().deliveryStalledMs).toBeNull();
    });

    it("ignores a wait that arrives as a string", async () => {
      // The one half of the parse guard with an observable failure, so it gets
      // the valid state string: `"200000" < DELIVERY_STALL_MS` coerces to
      // `200000 < 120000` → false, so an unguarded parse would pass the
      // threshold and hand a STRING to a component that does arithmetic on it.
      // (The `state` guard is not observable the same way — any value that is
      // not the literal `"awaiting-poll"` reads as no-claim by construction, so
      // it exists to keep the declared `string | null` type honest, and no test
      // here can distinguish its presence. Said plainly rather than papered
      // over with an assertion that passes either way.)
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: mkResponse({
          status: "ok",
          hasSession: true,
          delivery: { state: "awaiting-poll", waitingMs: "200000" },
        }),
      });
      const h = mount();
      await settle();
      expect(h.get().deliveryStalledMs).toBeNull();
    });

    it("re-renders the mounted banner as the wait changes, not just the getter", async () => {
      // Every other assertion in this block reads `deliveryStalledMs` from a
      // NON-TRACKING context, which proves the logic and nothing about the
      // wiring. If the getter were ever collapsed into a value computed once at
      // construction, all of them would stay green while the banner froze at its
      // mount-time text. This one goes through the rendered DOM instead, so the
      // reactive path is what is under test.
      let body: unknown = { status: "ok", hasSession: true };
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: () => mkResponse(body),
      });
      const h = mount();
      await settle();
      expect(screen.queryByTestId("wake-stall-banner")).toBeNull();

      body = {
        status: "ok",
        hasSession: true,
        delivery: { state: "awaiting-poll", waitingMs: 200_000 },
      };
      h.get().refresh();
      await settle();
      expect(screen.getByTestId("wake-stall-banner").textContent).toContain("3 minutes");

      // The number must track the poll, not stick at whatever it first showed.
      body = {
        status: "ok",
        hasSession: true,
        delivery: { state: "awaiting-poll", waitingMs: 600_000 },
      };
      h.get().refresh();
      await settle();
      expect(screen.getByTestId("wake-stall-banner").textContent).toContain("10 minutes");

      // …and it erases itself when a poll finally lands. No dismiss control.
      body = { status: "ok", hasSession: true, delivery: { state: "polled", waitingMs: null } };
      h.get().refresh();
      await settle();
      expect(screen.queryByTestId("wake-stall-banner")).toBeNull();
    });

    // --- #2358 PR 3b-2e2: the owner's 2026-11-17 answer 3, "Hide while
    // starting, then reword". Through the mounted banner, so the reactive path
    // is what is under test.
    describe("keyed rounds (multi-session ownership, #2358 PR 3b-2e2)", () => {
      const KEYED = { state: "awaiting-poll", waitingMs: 200_000, keyed: true };
      const RESTARTING = () =>
        mkResponse({ available: true, running: false, restartPending: true });
      const banner = () => screen.queryByTestId("wake-stall-banner");

      it("hidden while Tandem's Claude was woken for what waits; back, reworded, once that turn is over", async () => {
        let body: unknown = {
          status: "ok",
          hasSession: true,
          delivery: { ...KEYED, tandemClaudeWoken: true },
        };
        globalThis.fetch = routedFetch({
          launcher: RUNNING_LAUNCHER,
          health: () => mkResponse(body),
        });
        const h = mount();
        await settle();
        expect(h.get().deliveryStalledMs).toBeNull();
        expect(banner()).toBeNull();

        body = { status: "ok", hasSession: true, delivery: KEYED };
        h.get().refresh();
        await settle();
        expect(h.get().deliveryStalledMs).toBe(200_000);
        expect(banner()?.textContent?.trim()).toBe(
          "Your AI hasn't picked this up for 3 minutes. Your message is still waiting.",
        );
        // No promise of when Claude will look, and no dismiss.
        expect(banner()?.textContent).not.toMatch(/checks in|next time|queued/);
        expect(banner()?.querySelector("button")).toBeNull();
      });

      it("hidden while Tandem's Claude is being started; back, reworded, once the start is over", async () => {
        let launcher = RESTARTING;
        globalThis.fetch = routedFetch({
          launcher: () => launcher(),
          health: () => mkResponse({ status: "ok", hasSession: true, delivery: KEYED }),
        });
        const h = mount();
        await settle();
        expect(h.get().launcherRestarting).toBe(true);
        expect(h.get().deliveryStalledMs).toBeNull();
        expect(banner()).toBeNull();

        launcher = RUNNING_LAUNCHER;
        h.get().refresh();
        await settle();
        expect(h.get().deliveryStalledMs).toBe(200_000);
        expect(banner()?.textContent).toContain("Your message is still waiting.");
      });

      it("flag off (no `keyed`): a start under way hides nothing, and the copy is today's", async () => {
        globalThis.fetch = routedFetch({
          launcher: RESTARTING,
          health: mkResponse({
            status: "ok",
            hasSession: true,
            delivery: { state: "awaiting-poll", waitingMs: 200_000 },
          }),
        });
        const h = mount();
        await settle();
        expect(h.get().launcherRestarting).toBe(true);
        expect(h.get().deliveryKeyed).toBe(false);
        expect(h.get().deliveryStalledMs).toBe(200_000);
        expect(banner()?.textContent).toContain("Your message is queued — it'll be seen the next");
        expect(banner()?.textContent).toContain("time your AI checks in.");
      });

      it("flag off: a stray woken fact without `keyed` hides nothing", async () => {
        globalThis.fetch = routedFetch({
          launcher: RUNNING_LAUNCHER,
          health: mkResponse({
            status: "ok",
            hasSession: true,
            delivery: { state: "awaiting-poll", waitingMs: 200_000, tandemClaudeWoken: true },
          }),
        });
        const h = mount();
        await settle();
        expect(h.get().deliveryStalledMs).toBe(200_000);
        expect(banner()).not.toBeNull();
      });

      // --- #2358 PR 5e: stale chat drives the banner too (Bryan, 2026-11-24,
      // "Yes, wire it (Recommended)"), under the same hide and copy rules.
      describe("stale chat (#2358 PR 5e)", () => {
        const POLLED = {
          status: "ok",
          hasSession: true,
          delivery: { state: "polled", waitingMs: null },
        };

        it("shows with no waiting round, in the keyed copy, before /health says keyed", async () => {
          globalThis.fetch = routedFetch({
            launcher: RUNNING_LAUNCHER,
            health: mkResponse(POLLED),
          });
          const h = mount({ chatStaleMs: 360_000 });
          await settle();
          expect(h.get().deliveryStalledMs).toBe(360_000);
          expect(h.get().deliveryKeyed).toBe(true);
          expect(banner()?.textContent?.trim()).toBe(
            "Your AI hasn't picked this up for 6 minutes. Your message is still waiting.",
          );
        });

        it("the longer of the two waits", async () => {
          globalThis.fetch = routedFetch({
            launcher: RUNNING_LAUNCHER,
            health: mkResponse({ status: "ok", hasSession: true, delivery: KEYED }),
          });
          const longer = mount({ chatStaleMs: 360_000 });
          await settle();
          expect(longer.get().deliveryStalledMs).toBe(360_000);
          cleanup();
          const shorter = mount({ chatStaleMs: 150_000 });
          await settle();
          expect(shorter.get().deliveryStalledMs).toBe(200_000);
        });

        it("hidden while Tandem's Claude is being started", async () => {
          globalThis.fetch = routedFetch({ launcher: RESTARTING, health: mkResponse(POLLED) });
          const h = mount({ chatStaleMs: 360_000 });
          await settle();
          expect(h.get().launcherRestarting).toBe(true);
          expect(h.get().deliveryStalledMs).toBeNull();
          expect(banner()).toBeNull();
        });

        it("hidden in Solo", async () => {
          globalThis.fetch = routedFetch({
            launcher: RUNNING_LAUNCHER,
            health: mkResponse(POLLED),
          });
          const h = mount({ chatStaleMs: 360_000, soloMode: true });
          await settle();
          expect(h.get().deliveryStalledMs).toBeNull();
        });

        it("no stale chat (a dark build): exactly the delivery round's banner", async () => {
          globalThis.fetch = routedFetch({
            launcher: RESTARTING,
            health: mkResponse({
              status: "ok",
              hasSession: true,
              delivery: { state: "awaiting-poll", waitingMs: 200_000 },
            }),
          });
          const h = mount({ chatStaleMs: null });
          await settle();
          expect(h.get().deliveryKeyed).toBe(false);
          expect(h.get().deliveryStalledMs).toBe(200_000);
          expect(banner()?.textContent).toContain("time your AI checks in.");
        });
      });

      it("a later read without `keyed` drops the reword at once", async () => {
        let body: unknown = { status: "ok", hasSession: true, delivery: KEYED };
        globalThis.fetch = routedFetch({
          launcher: RUNNING_LAUNCHER,
          health: () => mkResponse(body),
        });
        const h = mount();
        await settle();
        expect(h.get().deliveryKeyed).toBe(true);
        body = {
          status: "ok",
          hasSession: true,
          delivery: { state: "awaiting-poll", waitingMs: 200_000 },
        };
        h.get().refresh();
        await settle();
        expect(h.get().deliveryKeyed).toBe(false);
        expect(banner()?.textContent).toContain("time your AI checks in.");
      });
    });
  });
});

describe("createAiReadiness — Tandem's Claude (launcher facts)", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const runningWith =
    (extra: Record<string, unknown> = {}) =>
    () =>
      mkResponse({
        available: true,
        running: true,
        reaperPid: 1,
        cwd: "/home/ana/notes",
        sessionId: "<set>",
        resuming: false,
        ...extra,
      });

  it("reports the running launcher, its folder and its busy flag", async () => {
    globalThis.fetch = routedFetch({
      launcher: runningWith({ busy: true }),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherRunning).toBe(true);
    expect(h.get().launcherCwd).toBe("/home/ana/notes");
    expect(h.get().launcherBusy).toBe(true);
  });

  it("reads a missing busy/cwd as not busy / unknown folder (older server, off-loopback)", async () => {
    globalThis.fetch = routedFetch({
      launcher: RUNNING_LAUNCHER,
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherRunning).toBe(true);
    expect(h.get().launcherCwd).toBeNull();
    expect(h.get().launcherBusy).toBe(false);
  });

  it("is not running for a stopped or unavailable launcher", async () => {
    globalThis.fetch = routedFetch({
      launcher: STOPPED_LAUNCHER,
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherRunning).toBe(false);
    expect(h.get().launcherBusy).toBe(false);
  });

  it("drops the running claim when /health strikes out, even while the launcher route still answers running", async () => {
    // Only the `serverUnreachable` gate can turn this off: the launcher route
    // keeps returning a VALID running body, so neither its strike counter nor
    // the freshness gate fires. A fixture that also breaks the launcher route
    // would pass with this gate deleted.
    let healthDead = false;
    globalThis.fetch = routedFetch({
      launcher: runningWith({ busy: true }),
      health: () =>
        healthDead ? mkResponse({}, false, 500) : mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherRunning).toBe(true);

    healthDead = true;
    h.get().refresh();
    await settle();
    h.get().refresh();
    await settle();

    expect(h.get().serverUnreachable).toBe(true);
    expect(h.get().launcherRunning).toBe(false);
    expect(h.get().launcherCwd).toBeNull();
    expect(h.get().launcherBusy).toBe(false);
  });

  it("stops vouching for a running launcher once its route answers non-OK, with /health fine", async () => {
    // A 503 from the launcher route keeps the prior `status` for the CTA, but a
    // stale `busy: true` must not keep "Tandem's Claude is working…" up.
    let erroring = false;
    globalThis.fetch = routedFetch({
      launcher: () => (erroring ? mkResponse({}, false, 503) : runningWith({ busy: true })()),
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherBusy).toBe(true);

    erroring = true;
    h.get().refreshLauncherStatus();
    await settle();

    expect(h.get().serverUnreachable).toBe(false);
    expect(h.get().launcherRunning).toBe(false);
    expect(h.get().launcherBusy).toBe(false);
    expect(h.get().state).toBe("ready"); // the kept status still drives state

    erroring = false;
    h.get().refreshLauncherStatus();
    await settle();
    expect(h.get().launcherBusy).toBe(true); // a good answer restores it
  });

  it("counts each observed start of Tandem's Claude, not each running read", async () => {
    let running = true;
    globalThis.fetch = routedFetch({
      launcher: () => (running ? runningWith()() : STOPPED_LAUNCHER()),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    const h = mount();
    await settle();
    const first = h.get().launcherRunEpoch;
    expect(first).toBeGreaterThan(0);

    h.get().refreshLauncherStatus();
    await settle();
    expect(h.get().launcherRunEpoch).toBe(first); // still running: same run

    running = false;
    h.get().refreshLauncherStatus();
    await settle();
    running = true;
    h.get().refreshLauncherStatus();
    await settle();
    expect(h.get().launcherRunEpoch).toBe(first + 1); // stopped, then ran again
  });

  // `attached` is the only thing that turns "Tandem's Claude" green, so it must
  // obey the same freshness as `launcherRunning`: `status` keeps a stale running
  // body for the CTA, and a stale `attached: true` would be a false green.
  it("reports attached only from a fresh running read that says so", async () => {
    let erroring = false;
    globalThis.fetch = routedFetch({
      launcher: () => (erroring ? mkResponse({}, false, 503) : runningWith({ attached: true })()),
      health: mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherAttached).toBe(true);

    erroring = true;
    h.get().refreshLauncherStatus();
    await settle();
    expect(h.get().launcherAttached).toBe(false);
  });

  it("drops attached when /health strikes out", async () => {
    let healthDead = false;
    globalThis.fetch = routedFetch({
      launcher: runningWith({ attached: true }),
      health: () =>
        healthDead ? mkResponse({}, false, 500) : mkResponse({ status: "ok", hasSession: true }),
    });
    const h = mount();
    await settle();
    expect(h.get().launcherAttached).toBe(true);

    healthDead = true;
    h.get().refresh();
    await settle();
    h.get().refresh();
    await settle();
    expect(h.get().serverUnreachable).toBe(true);
    expect(h.get().launcherAttached).toBe(false);
  });

  it("reads a missing or non-true attached as not attached", async () => {
    for (const extra of [{}, { attached: "true" }, { attached: false }]) {
      globalThis.fetch = routedFetch({
        launcher: runningWith(extra),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherAttached).toBe(false);
      cleanup();
    }
  });

  // A session in the registry with none live is a client that went away
  // without disconnecting. It must not stand in for a connected AI anywhere a
  // claim or a remedy hangs on it; only the pill still shows it (hollow).
  describe("a leftover-only session (hasSession true, sessionCount 0)", () => {
    const leftover = () => mkResponse({ status: "ok", hasSession: true, sessionCount: 0 });

    it("does not promote state to ready, so the stopped remedy can show", async () => {
      globalThis.fetch = routedFetch({ launcher: STOPPED_LAUNCHER, health: leftover() });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("stopped");
      // …while the pill can still say something was attached.
      expect(h.get().liveIndicator).toBe("connected");
    });

    it("tells the send path no session is live", async () => {
      globalThis.fetch = routedFetch({ launcher: STOPPED_LAUNCHER, health: leftover() });
      const h = mount();
      await settle();
      await expect(h.get().probeSession()).resolves.toEqual({
        answered: true,
        sessionLive: false,
      });
    });

    it("does not show the Solo pill", async () => {
      globalThis.fetch = routedFetch({ launcher: STOPPED_LAUNCHER, health: leftover() });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().liveIndicator).toBeNull();
    });

    it("does not raise the 'another session is attached' failure button", async () => {
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse({ available: true, running: false, lastError: "needs-login" }),
        health: leftover(),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherFailure).toBeNull();
    });

    it("a live count restores all of it", async () => {
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
      });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("ready");
      await expect(h.get().probeSession()).resolves.toEqual({
        answered: true,
        sessionLive: true,
      });
    });
  });

  describe("sessionCount", () => {
    it("reads the count from /health", async () => {
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 3 }),
      });
      const h = mount();
      await settle();
      expect(h.get().sessionCount).toBe(3);
    });

    it("treats a missing, negative, fractional or string count as unknown", async () => {
      for (const sessionCount of [undefined, -1, 1.5, "2"]) {
        globalThis.fetch = routedFetch({
          launcher: STOPPED_LAUNCHER,
          health: mkResponse({ status: "ok", hasSession: true, sessionCount }),
        });
        const h = mount();
        await settle();
        expect(h.get().sessionCount).toBeNull();
        cleanup();
      }
    });

    it("clears the count when a later answered read omits it", async () => {
      let withCount = true;
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: () =>
          mkResponse(
            withCount
              ? { status: "ok", hasSession: true, sessionCount: 2 }
              : { status: "ok", hasSession: true },
          ),
      });
      const h = mount();
      await settle();
      expect(h.get().sessionCount).toBe(2);
      withCount = false;
      h.get().refresh();
      await settle();
      expect(h.get().sessionCount).toBeNull();
    });

    it("clears the count when the server becomes unreachable", async () => {
      let healthDead = false;
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: () =>
          healthDead
            ? mkResponse({}, false, 500)
            : mkResponse({ status: "ok", hasSession: true, sessionCount: 2 }),
      });
      const h = mount();
      await settle();
      expect(h.get().sessionCount).toBe(2);

      healthDead = true;
      h.get().refresh();
      await settle();
      expect(h.get().sessionCount).toBe(2); // one dead read is not a verdict
      h.get().refresh();
      await settle();
      expect(h.get().serverUnreachable).toBe(true);
      expect(h.get().sessionCount).toBeNull();
    });
  });

  it("refreshLauncherStatus reads only the launcher route", async () => {
    const seen: string[] = [];
    const inner = routedFetch({
      launcher: runningWith(),
      health: mkResponse({ status: "ok", hasSession: false }),
    });
    globalThis.fetch = (async (input: string) => {
      seen.push(String(input));
      return inner(input as never);
    }) as unknown as typeof fetch;
    const h = mount();
    await settle();
    seen.length = 0;

    h.get().refreshLauncherStatus();
    await settle();
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain(API_LAUNCHER_STATUS);
  });

  describe("restartPending (#2180)", () => {
    const restarting = () => mkResponse({ available: true, running: false, restartPending: true });

    it("a restart under way shows 'restarting' and offers no Restart button", async () => {
      globalThis.fetch = routedFetch({
        launcher: restarting,
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("stopped");
      expect(h.get().launcherRestarting).toBe(true);
      expect(h.get().chip).toBeNull();
    });

    it("control: the same stopped launcher without it offers Restart", async () => {
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherRestarting).toBe(false);
      expect(h.get().chip).toBe("restart");
    });

    it("still restarting beside the dead child's own live session", async () => {
      globalThis.fetch = routedFetch({
        launcher: restarting,
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherRestarting).toBe(true);
    });

    it("a failed read mid-restart does not bring the Restart button back", async () => {
      // The chip reads the RETAINED status; only the pill view is fresh-gated.
      let erroring = false;
      globalThis.fetch = routedFetch({
        launcher: () => (erroring ? mkResponse({}, false, 503) : restarting()),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().chip).toBeNull();

      erroring = true;
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().launcherRestarting).toBe(false);
      expect(h.get().chip).toBeNull();
    });

    it("not-configured offers setup, not a restart", async () => {
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse({ available: false, reason: "not-configured" }),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("unconfigured");
      expect(h.get().chip).toBe("connect");
    });

    it("launcherNotConfigured holds while a Claude Desktop session is live (#2199)", async () => {
      // A live session makes `state` read "ready" before it ever reaches
      // "unconfigured" — the reading the chat panel's offer needs must not.
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse({ available: false, reason: "not-configured" }),
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
      });
      const h = mount();
      await settle();
      expect(h.get().state).toBe("ready");
      expect(h.get().launcherNotConfigured).toBe(true);
    });

    it.each([
      ["another unavailable reason", { available: false, reason: "stdio-mode" }],
      ["a configured launcher", { available: true, running: false }],
    ])("launcherNotConfigured is false for %s", async (_l, launcherBody) => {
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse(launcherBody),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherNotConfigured).toBe(false);
    });
  });

  describe("standby (#2195)", () => {
    const standby = (kind: string) => () =>
      mkResponse({ available: true, running: false, standby: kind });

    for (const kind of ["off", "awaiting-start", "idle"] as const) {
      it(`${kind}: offers Start — never Restart, never a failure`, async () => {
        globalThis.fetch = routedFetch({
          launcher: standby(kind),
          health: mkResponse({ status: "ok", hasSession: false }),
        });
        const h = mount();
        await settle();
        expect(h.get().state).toBe("stopped");
        expect(h.get().launcherStandby).toBe(kind);
        expect(h.get().chip).toBe("start");
        expect(h.get().launcherFailure).toBeNull();
        expect(h.get().launcherRestarting).toBe(false);
      });
    }

    it("beside the stopped child's leftover live session: no failure button, standby still known", async () => {
      globalThis.fetch = routedFetch({
        launcher: standby("off"),
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherStandby).toBe("off");
      expect(h.get().launcherFailure).toBeNull();
    });

    it("Solo hides the chip, as for every other CTA", async () => {
      globalThis.fetch = routedFetch({
        launcher: standby("idle"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().chip).toBeNull();
      expect(h.get().launcherStandby).toBe("idle");
    });

    it("a restart the server reports beside a standby is a start, not a restart", async () => {
      let phase: "standby" | "pending" | "running" = "standby";
      globalThis.fetch = routedFetch({
        launcher: () =>
          phase === "standby"
            ? mkResponse({ available: true, running: false, standby: "off" })
            : phase === "pending"
              ? mkResponse({
                  available: true,
                  running: false,
                  restartPending: true,
                  standby: "off",
                })
              : mkResponse({ available: true, running: true, cwd: "/home/u/notes" }),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      phase = "pending";
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().launcherRestarting).toBe(true);
      expect(h.get().launcherStarting).toBe(true);
      phase = "running";
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().launcherStarting).toBe(false);
    });

    it("startsOnMessage (#2196): read from the status, and false without it", async () => {
      let body: Record<string, unknown> = {
        available: true,
        running: false,
        standby: "off",
        startsOnMessage: true,
      };
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse(body),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherStartsOnMessage).toBe(true);
      body = { available: true, running: false, standby: "off" };
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().launcherStartsOnMessage).toBe(false);
    });

    it("greetingLate (#2197): read from either arm, even in Solo; false without it", async () => {
      let body: Record<string, unknown> = {
        available: true,
        running: true,
        cwd: "/home/u",
        greetingLate: true,
      };
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse(body),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().greetingLate).toBe(true);
      body = { available: true, running: false, lastError: "needs-login", greetingLate: true };
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().greetingLate).toBe(true);
      body = { available: true, running: true, cwd: "/home/u" };
      h.get().refreshLauncherStatus();
      await settle();
      expect(h.get().greetingLate).toBe(false);
    });

    it("launcherRemedy (#2196) is chip's decision with neither of its gates", async () => {
      let body: Record<string, unknown> = { available: true, running: false, standby: "off" };
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse(body),
        // A live session hides `chip`; the remedy must survive it.
        health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().chip).toBeNull();
      expect(h.get().launcherRemedy).toBe("start");
      const cases: Array<[Record<string, unknown>, string | null]> = [
        [{ available: true, running: false, lastError: "needs-login" }, "sign-in"],
        [{ available: true, running: false, lastError: "cli-unusable" }, "setup"],
        [{ available: true, running: false, lastError: "account-changed" }, "account-choice"],
        [{ available: true, running: false, lastError: "start-refused" }, "start-refused"],
        [{ available: true, running: false, lastError: "spawn-failed" }, "restart"],
        [{ available: false, reason: "not-configured" }, "connect"],
        [{ available: false, reason: "deferred-autostart" }, null],
        [{ available: true, running: false, restartPending: true, standby: "off" }, null],
        [{ available: true, running: true, cwd: "/home/u" }, null],
      ];
      for (const [next, want] of cases) {
        body = next;
        h.get().refreshLauncherStatus();
        await settle();
        expect(h.get().launcherRemedy, JSON.stringify(next)).toBe(want);
      }
    });

    it("a standby is 'recent' for its first minute only", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        globalThis.fetch = routedFetch({
          launcher: standby("off"),
          health: mkResponse({ status: "ok", hasSession: false }),
        });
        const h = mount();
        await settle();
        expect(h.get().launcherStandbyRecent).toBe(true);
        vi.setSystemTime(Date.now() + 61_000);
        h.get().refreshLauncherStatus();
        await settle();
        expect(h.get().launcherStandbyRecent).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("control: a restart with no standby before it is a restart", async () => {
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse({ available: true, running: false, restartPending: true }),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherRestarting).toBe(true);
      expect(h.get().launcherStarting).toBe(false);
    });
  });

  /**
   * #1521: the licence refusal ranks FIRST. Solo is a privacy choice, the
   * refusal is a capability fact, and every other CTA would be refused by the
   * server. Once it clears, an `unlicensed` lastError maps back to Restart.
   */
  describe("licence refusal (aiNotice)", () => {
    const stoppedWith = (lastError?: string) => () =>
      mkResponse({ available: true, running: false, ...(lastError ? { lastError } : {}) });

    it("chip is 'ai-off' in Tandem mode with a stopped launcher", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith(),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount({ aiNotice: "unlicensed" });
      await settle();
      expect(h.get().chip).toBe("ai-off");
    });

    it("chip is 'ai-off' in Solo too — the refusal outranks Solo", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith(),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount({ aiNotice: "unverifiable", soloMode: true });
      await settle();
      expect(h.get().chip).toBe("ai-off");
    });

    // Once the refusal clears, a launcher still reporting `unlicensed` is the
    // server and the client's licence view disagreeing. It reads as "we don't
    // know yet" while the licence is re-read — and only that long: a server
    // that never clears the code (a CLI `tandem activate`, a licence file that
    // starts verifying, an activation after a user Stop) must not hide the
    // Restart that now succeeds.
    it("chip is 'ai-off' with lastError 'unlicensed'; cleared, it waits for one licence re-read, then offers restart", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith("unlicensed"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const off = mount({ aiNotice: "unlicensed" });
      await settle();
      expect(off.get().chip).toBe("ai-off");
      cleanup();

      let finishReread: () => void = () => {};
      const refreshLicence = vi.fn(() => new Promise<void>((resolve) => (finishReread = resolve)));
      const on = mount({ aiNotice: null, refreshLicence });
      await settle();
      expect(on.get().chip).toBeNull();
      expect(on.get().state).toBe("booting");
      // The ungated remedy waits too, or the chat panel's rows would offer a
      // Restart the server answers 403 (#2196).
      expect(on.get().launcherRemedy).toBeNull();
      expect(refreshLicence).toHaveBeenCalledTimes(1);

      // The re-read lands and the licence still admits AI; the launcher still
      // says `unlicensed`. The client's licence view is the answer: Restart.
      finishReread();
      await settle();
      expect(on.get().state).toBe("stopped");
      expect(on.get().chip).toBe("restart");
      expect(on.get().launcherRemedy).toBe("restart");
      expect(refreshLicence).toHaveBeenCalledTimes(1);
    });

    it("an earlier sighting's re-read settling late does not end a newer sighting's wait", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith("unlicensed"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const finishers: Array<() => void> = [];
      const refreshLicence = vi.fn(() => new Promise<void>((resolve) => finishers.push(resolve)));
      const holder: { r: AiReadiness | null } = { r: null };
      const onReady = (r: AiReadiness) => (holder.r = r);
      const { rerender } = render(AiReadinessHarness, {
        props: { aiNotice: null, refreshLicence, onReady },
      });
      await settle();
      await rerender({ aiNotice: "unlicensed", refreshLicence, onReady });
      await settle();
      await rerender({ aiNotice: null, refreshLicence, onReady });
      await settle();
      expect(refreshLicence).toHaveBeenCalledTimes(2);

      finishers[0]();
      await settle();
      expect(holder.r?.state).toBe("booting");

      finishers[1]();
      await settle();
      expect(holder.r?.chip).toBe("restart");
    });

    it("a re-read that fails also ends the wait", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith("unlicensed"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount({
        aiNotice: null,
        refreshLicence: vi.fn(() => Promise.reject(new Error("offline"))),
      });
      await settle();
      expect(h.get().chip).toBe("restart");
    });

    /**
     * At trial expiry the server stops Tandem's Claude (`lastError:
     * "unlicensed"`) up to 60 s before the client's licence poll notices. In
     * that window nothing may offer Restart (the server would refuse it), and
     * nothing may say "unlicensed" without a kind; the licence is re-read once.
     */
    describe("the server refuses before the client's licence knows", () => {
      it("offers no restart, surfaces no launcherFailure, and re-reads the licence once", async () => {
        vi.useFakeTimers();
        try {
          // The re-read is still in flight across the whole window.
          const refreshLicence = vi.fn(() => new Promise<void>(() => {}));
          globalThis.fetch = routedFetch({
            launcher: stoppedWith("unlicensed"),
            health: mkResponse({ status: "ok", hasSession: false }),
          });
          const h = mount({ aiNotice: null, refreshLicence });
          await vi.advanceTimersByTimeAsync(0);
          await tick();
          expect(h.get().chip).toBeNull();
          expect(h.get().state).toBe("booting");
          expect(h.get().launcherFailure).toBeNull();
          expect(refreshLicence).toHaveBeenCalledTimes(1);

          // Two more 8 s polls with the same answer call nothing more.
          await vi.advanceTimersByTimeAsync(16_000);
          await tick();
          expect(refreshLicence).toHaveBeenCalledTimes(1);
          expect(h.get().chip).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it("a live session beside it still surfaces no launcherFailure", async () => {
        globalThis.fetch = routedFetch({
          launcher: stoppedWith("unlicensed"),
          health: mkResponse({ status: "ok", hasSession: true, sessionCount: 1 }),
        });
        const h = mount({ aiNotice: null, refreshLicence: vi.fn() });
        await settle();
        expect(h.get().launcherFailure).toBeNull();
        expect(h.get().chip).toBeNull();
      });

      it("the sighting ends when aiNotice arrives; a later one re-reads again", async () => {
        const refreshLicence = vi.fn();
        globalThis.fetch = routedFetch({
          launcher: stoppedWith("unlicensed"),
          health: mkResponse({ status: "ok", hasSession: false }),
        });
        const onReady = () => {};
        const { rerender } = render(AiReadinessHarness, {
          props: { aiNotice: null, refreshLicence, onReady },
        });
        await settle();
        expect(refreshLicence).toHaveBeenCalledTimes(1);

        await rerender({ aiNotice: "unlicensed", refreshLicence, onReady });
        await settle();
        expect(refreshLicence).toHaveBeenCalledTimes(1);

        await rerender({ aiNotice: null, refreshLicence, onReady });
        await settle();
        expect(refreshLicence).toHaveBeenCalledTimes(2);
      });

      it("the twin: circuit-open with aiNotice null still offers restart, and reads no licence", async () => {
        const refreshLicence = vi.fn();
        globalThis.fetch = routedFetch({
          launcher: stoppedWith("circuit-open"),
          health: mkResponse({ status: "ok", hasSession: false }),
        });
        const h = mount({ aiNotice: null, refreshLicence });
        await settle();
        expect(h.get().state).toBe("stopped");
        expect(h.get().chip).toBe("restart");
        expect(refreshLicence).not.toHaveBeenCalled();
      });
    });

    it("launcherFailure is suppressed while refused; the twin shows it when cleared", async () => {
      globalThis.fetch = routedFetch({
        launcher: stoppedWith("circuit-open"),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const off = mount({ aiNotice: "unlicensed" });
      await settle();
      expect(off.get().launcherFailure).toBeNull();
      cleanup();

      const on = mount({ aiNotice: null });
      await settle();
      expect(on.get().launcherFailure).toBe("restart");
    });

    // The refusal clearing is what retires the stale `lastError: "unlicensed"`
    // Restart chip, however it clears — the Settings form or a CLI
    // `tandem activate` picked up by the licence poll.
    it("re-reads the launcher at once when the refusal clears, and only then", async () => {
      const seen: string[] = [];
      const inner = routedFetch({
        launcher: stoppedWith("unlicensed"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      globalThis.fetch = (async (input: string) => {
        seen.push(String(input));
        return inner(input as never);
      }) as unknown as typeof fetch;
      const holder: { r: AiReadiness | null } = { r: null };
      const onReady = (r: AiReadiness) => (holder.r = r);
      const { rerender } = render(AiReadinessHarness, {
        props: { aiNotice: "unlicensed", onReady },
      });
      await settle();
      const launcherReads = () => seen.filter((u) => u.includes(API_LAUNCHER_STATUS)).length;
      const before = launcherReads();

      // A kind change is not a clearing.
      await rerender({ aiNotice: "unverifiable", onReady });
      await settle();
      expect(launcherReads()).toBe(before);

      await rerender({ aiNotice: null, onReady });
      await settle();
      expect(launcherReads()).toBe(before + 1);
      expect(holder.r?.aiNotice).toBeNull();

      // Becoming refused again reads nothing extra.
      await rerender({ aiNotice: "unlicensed", onReady });
      await settle();
      expect(launcherReads()).toBe(before + 1);
      expect(holder.r?.aiNotice).toBe("unlicensed");
    });

    // The respawned child is usually still starting at the first read; the
    // 2s/5s follow-ups are what show it running before the next 8s poll.
    it("follows the clearing read with two more at 2s and 5s, and none after unmount", async () => {
      vi.useFakeTimers();
      try {
        const seen: string[] = [];
        const inner = routedFetch({
          launcher: stoppedWith("unlicensed"),
          health: mkResponse({ status: "ok", hasSession: false }),
        });
        globalThis.fetch = (async (input: string) => {
          seen.push(String(input));
          return inner(input as never);
        }) as unknown as typeof fetch;
        const flush = async () => {
          await vi.advanceTimersByTimeAsync(0);
          await tick();
        };
        const onReady = () => {};
        const { rerender, unmount } = render(AiReadinessHarness, {
          props: { aiNotice: "unlicensed", onReady },
        });
        await flush();
        const launcherReads = () => seen.filter((u) => u.includes(API_LAUNCHER_STATUS)).length;
        const before = launcherReads();

        await rerender({ aiNotice: null, onReady });
        await flush();
        expect(launcherReads()).toBe(before + 1);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(launcherReads()).toBe(before + 2);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(launcherReads()).toBe(before + 3);

        // A refusal returning within 5s cancels the pending follow-ups: clear,
        // wait 1s, re-refuse, and nothing more is read. The 8s poll interval
        // also reads the launcher, so each window below is placed between two
        // of its ticks (t=8s, 16s, 24s from mount): step just past one first.
        await vi.advanceTimersByTimeAsync(3_100); // t≈8.1s, past the first tick
        const beforeRecur = launcherReads();
        await rerender({ aiNotice: "unlicensed", onReady });
        await flush();
        await rerender({ aiNotice: null, onReady });
        await flush();
        expect(launcherReads()).toBe(beforeRecur + 1);
        await vi.advanceTimersByTimeAsync(1_000);
        await rerender({ aiNotice: "unlicensed", onReady });
        await flush();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(launcherReads()).toBe(beforeRecur + 1);

        // Clearing again schedules a fresh pair, and only one: no reads stacked
        // from the cancelled clearing.
        await vi.advanceTimersByTimeAsync(2_000); // t≈16.1s, past the second tick
        const beforeAgain = launcherReads();
        await rerender({ aiNotice: null, onReady });
        await flush();
        expect(launcherReads()).toBe(beforeAgain + 1);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(launcherReads()).toBe(beforeAgain + 2);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(launcherReads()).toBe(beforeAgain + 3);

        // A second clearing, then unmount before its follow-ups fire.
        await rerender({ aiNotice: "unlicensed", onReady });
        await flush();
        await rerender({ aiNotice: null, onReady });
        await flush();
        const atUnmount = launcherReads();
        unmount();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(launcherReads()).toBe(atUnmount);
      } finally {
        vi.useRealTimers();
      }
    });

    it("deliveryStalledMs is null while refused; the twin reports the stall", async () => {
      const STALLED = { state: "awaiting-poll", waitingMs: 200_000 };
      globalThis.fetch = routedFetch({
        launcher: RUNNING_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true, delivery: STALLED }),
      });
      const off = mount({ aiNotice: "unlicensed" });
      await settle();
      expect(off.get().deliveryStalledMs).toBeNull();
      cleanup();

      const on = mount({ aiNotice: null });
      await settle();
      expect(on.get().deliveryStalledMs).toBe(200_000);
    });
  });

  describe("what Claude Code itself stopped or limited (#2339, #2387)", () => {
    it.each([
      [
        { available: true, running: false, restartPending: true, startRefusal: "config" },
        "config",
        null,
      ],
      [
        { available: true, running: false, lastError: "start-refused", startRefusal: "update" },
        "update",
        null,
      ],
      [{ available: true, running: true, actionsUnchecked: "no-check" }, null, "no-check"],
      [{ available: true, running: true }, null, null],
    ])("%j", async (launcher, refusal, unchecked) => {
      globalThis.fetch = routedFetch({
        launcher: () => mkResponse(launcher),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherStartRefusal).toBe(refusal);
      expect(h.get().launcherActionsUnchecked).toBe(unchecked);
    });
  });

  describe("launcherFailure", () => {
    const tripped = (lastError: string) => () =>
      mkResponse({ available: true, running: false, lastError });

    for (const [lastError, expected] of [
      ["needs-login", "sign-in"],
      ["cli-unusable", "setup"],
      ["account-changed", "account-choice"],
      ["start-refused", "start-refused"],
      ["circuit-open", "restart"],
      ["binary-not-found", "restart"],
      ["wake-delivery-failed", "restart"],
      // #2180: a stop for good once nothing is retrying (`restartPending`).
      ["spawn-failed", "restart"],
      ["stop-failed", "restart"],
    ] as const) {
      it(`${lastError} beside a live session → ${expected}, while chip/state stay as before`, async () => {
        globalThis.fetch = routedFetch({
          launcher: tripped(lastError),
          health: mkResponse({ status: "ok", hasSession: true }),
        });
        const h = mount();
        await settle();
        expect(h.get().launcherFailure).toBe(expected);
        // #1054 unchanged: the session still promotes to ready with no chip, so
        // EmptyState and the send path see exactly what they saw before.
        expect(h.get().state).toBe("ready");
        expect(h.get().chip).toBeNull();
      });
    }

    it("status-check-failed is not a tripped failure (the route failed, not Claude)", async () => {
      globalThis.fetch = routedFetch({
        launcher: tripped("status-check-failed"),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherFailure).toBeNull();
    });

    for (const lastError of ["spawn-failed", "circuit-open"]) {
      it(`${lastError} while a restart is pending is not a failure yet (#2180)`, async () => {
        globalThis.fetch = routedFetch({
          launcher: () =>
            mkResponse({ available: true, running: false, lastError, restartPending: true }),
          health: mkResponse({ status: "ok", hasSession: true }),
        });
        const h = mount();
        await settle();
        expect(h.get().launcherFailure).toBeNull();
      });
    }

    it("is null with no lastError", async () => {
      globalThis.fetch = routedFetch({
        launcher: STOPPED_LAUNCHER,
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherFailure).toBeNull();
    });

    it("is null with no session (the ordinary chip covers that case)", async () => {
      globalThis.fetch = routedFetch({
        launcher: tripped("circuit-open"),
        health: mkResponse({ status: "ok", hasSession: false }),
      });
      const h = mount();
      await settle();
      expect(h.get().launcherFailure).toBeNull();
      expect(h.get().chip).toBe("restart");
    });

    it("is null in Solo", async () => {
      globalThis.fetch = routedFetch({
        launcher: tripped("circuit-open"),
        health: mkResponse({ status: "ok", hasSession: true }),
      });
      const h = mount({ soloMode: true });
      await settle();
      expect(h.get().launcherFailure).toBeNull();
    });
  });
});
