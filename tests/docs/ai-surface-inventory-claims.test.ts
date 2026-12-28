import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  AI_REFUSAL_LOCAL_MODEL_UNLICENSED_MESSAGE,
  AI_REFUSAL_UNLICENSED_MESSAGE,
} from "../../src/shared/license-copy.js";
import {
  callArguments,
  SUPERVISOR_FILES,
  stateField,
  supervisorCodeNoComments,
  supervisorSites,
} from "../helpers/supervisor-source.js";

/**
 * Guards the AI-surface inventory in `docs/licensing-explained.md` — the
 * discovery step for #1346 / the ADR-040 amendment.
 *
 * The amendment asks whether every AI surface shares one enforcement point. That
 * question was unanswerable as written because nothing enumerated the surfaces:
 * the "gated set" list in the same document is an inventory of **operations**,
 * a different axis, which is why chat, the push/wake paths and the local-model
 * loop appear nowhere in it despite all three being AI surfaces.
 *
 * An enumeration that silently goes short is worse than none — Critical Rule 9
 * establishes that this repo uses such lists as review inventories, so a
 * reviewer reads an omission as "covered". Hence this test, and hence the rule
 * it follows from its sibling `loopback-gate-claims.test.ts`: **the sets are
 * DERIVED FROM SOURCE, never seeded from the prose.** A test built from the
 * names the doc already claims only confirms the doc against itself; this one
 * has to be able to fail when a *new* AI surface appears.
 *
 * The enforcement assertions flipped with #1521, as this header predicted: they
 * now pin that every AI choke point CONSULTS the licence decision
 * (`license/ai-refusal.ts`), derived from source, and that the local-model
 * loop's private copy is gone.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const DOC = join(REPO_ROOT, "docs", "licensing-explained.md");

function read(...parts: string[]): string {
  return readFileSync(join(REPO_ROOT, ...parts), "utf-8");
}

/** Drop comments so an identifier NAMED in prose isn't mistaken for one CALLED. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Repo-relative source files under the given directories. */
function sourcesUnder(...dirs: string[]): Array<{ path: string; src: string }> {
  const out: Array<{ path: string; src: string }> = [];
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs)) {
      const childAbs = join(abs, entry);
      const childRel = `${rel}/${entry}`;
      if (statSync(childAbs).isDirectory()) walk(childAbs, childRel);
      else if (entry.endsWith(".ts"))
        out.push({ path: childRel, src: readFileSync(childAbs, "utf-8") });
    }
  };
  for (const dir of dirs) walk(join(REPO_ROOT, dir), dir);
  return out;
}

describe("AI surface inventory (#1346 discovery)", () => {
  /**
   * Choke point for row 4. Every AI-authored chat message goes through this one
   * function; the surface gate's chat check has exactly one place to live only
   * for as long as that stays true.
   */
  it("chat has exactly one write choke point, with exactly four callers", () => {
    const callers = sourcesUnder("src")
      .filter(({ path, src }) => {
        if (path.endsWith("src/server/chat/writes.ts")) return false; // the definition
        return /\bappendClaudeChatMessage\s*\(/.test(stripComments(src));
      })
      .map(({ path }) => path)
      .sort();

    expect(
      callers,
      [
        "A new caller of appendClaudeChatMessage means a new AI chat write surface.",
        "Add it to the 'AI surfaces' table in docs/licensing-explained.md, or route it",
        "through an existing surface. Do not just widen this list.",
      ].join(" "),
    ).toEqual([
      "src/server/local-model/collaborator.ts",
      // #1123 part B, R11: Tandem's line at the user's own switch back to
      // Claude, a notice routed through the choke point (licence-refused).
      "src/server/local-period-wiring.ts",
      "src/server/mcp/channel-routes.ts",
      // `tandem_reply`, pinned to one call below.
      "src/server/mcp/inbox-tools.ts",
    ]);

    // A file in that list is not enough for the module that registers
    // `tandem_reply`: a SECOND chat write added there, the likeliest place for
    // one, would leave the list unchanged. So count its call sites, and pin
    // which tool the one call belongs to.
    const awareness = stripComments(read("src", "server", "mcp", "inbox-tools.ts"));
    const callSites = awareness.match(/\bappendClaudeChatMessage\s*\(/g) ?? [];
    expect(
      callSites.length,
      [
        "mcp/inbox-tools.ts gained (or lost) an appendClaudeChatMessage call. A new one is a",
        "new AI chat write; add it to the 'AI surfaces' table in docs/licensing-explained.md.",
      ].join(" "),
    ).toBe(1);
    // The defining module (`chat/writes.ts`, since the tech-debt plan's step
    // D1) holds the definition and no call of its own.
    const writes = stripComments(read("src", "server", "chat", "writes.ts"));
    expect(writes.match(/\bappendClaudeChatMessage\s*\(/g) ?? []).toHaveLength(1);
    expect(writes).toMatch(/export function appendClaudeChatMessage\s*\(/);
    expect(awareness).toMatch(/tandem_reply[\s\S]{0,600}appendClaudeChatMessage\s*\(/);
  });

  /**
   * Choke point for row 5. `"external"` is the kind that means "leaves this
   * process toward a model" — the Solo gate is keyed on it, and so is the
   * licence refusal (#1521).
   *
   * The regex accepts an optional third argument (`{ onRevoke }`, #1521) after
   * `"external"`. It was WIDENED for that rather than the expected list being
   * shrunk: with the old `"external"\s*\)` anchor, SSE and the wake socket —
   * which now pass `onRevoke` — would have silently dropped out of the match,
   * and a guard that only sees the supervisor sees nothing.
   */
  it("push/wake has exactly one subscription choke point, with three consumers", () => {
    const consumers = sourcesUnder("src")
      .filter(({ path, src }) => {
        if (path.endsWith("src/server/events/queue.ts")) return false; // the definition
        return /\bsubscribe\s*\(\s*[\w.]+\s*,\s*"external"\s*[,)]/.test(stripComments(src));
      })
      .map(({ path }) => path)
      .sort();

    expect(
      consumers,
      [
        "A new external subscriber is a new push surface: it tells a model that",
        "document state changed. Add it to the 'AI surfaces' table in",
        "docs/licensing-explained.md.",
      ].join(" "),
    ).toEqual([
      "src/server/events/sse.ts",
      "src/server/events/wake-socket.ts",
      // The supervisor's one subscription (tech-debt D4 step 1 moved it
      // out of `launcher/supervisor.ts`).
      "src/server/launcher/supervisor/events.ts",
    ]);
  });

  /**
   * The load-bearing positive (#1521). Every AI choke point calls the licence
   * decision. Derived from source: each module named here must CALL it (not
   * merely mention it), so a refactor that drops the call turns this red.
   */
  it("every AI choke point consults the licence decision", () => {
    const CHOKE_POINTS: Record<string, RegExp> = {
      // row 1: POST + GET /mcp and stdio server mode
      "src/server/mcp/server.ts": /\baiRefusal\(\)/,
      // row 4: the chat write, and the shim's reply (the approval relay was deleted in #1885)
      "src/server/chat/writes.ts": /\baiRefusal\(\)/,
      "src/server/mcp/channel-routes.ts": /\baiRefusal\(\)/,
      // row 5: fan-out, SSE, wake socket, launcher spawn
      "src/server/events/queue.ts": /\baiRefusal\(\)/,
      "src/server/events/sse.ts": /\baiRefusal\(\)/,
      "src/server/events/wake-socket.ts": /\baiRefusal\(\)/,
      // (the launcher's supervisor is several files: its callers of the decision are
      // listed exactly in the next test)
      // row 5: each wake of a Codex the user opened (an "internal" subscriber,
      // so the scan above does not list it), right before its command
      "src/server/codex-wake/index.ts": /\baiRefusal\(\)/,
      // row 6: the local-model loop, per run
      "src/server/local-model/collaborator.ts": /\bdecideRefusal\(\)/,
      // row 7: managed ACP agent (OpenCode, ADR-060). Its one gate, read at every spawn
      // and before every prompt, is wired to the decision; its routes ask it themselves.
      "src/server/acp/gates.ts": /\bdeps\.refusal\(\)/,
      "src/server/acp/server-wiring.ts": /\brefusal: aiRefusal\b/,
      "src/server/acp/api-routes.ts": /\baiRefusal\(\)/,
    };
    const missing = Object.entries(CHOKE_POINTS)
      .filter(([file, call]) => !call.test(stripComments(read(file))))
      .map(([file]) => file);
    expect(missing, "These AI choke points no longer consult the licence decision").toEqual([]);
  });

  /**
   * Row 5's launcher half. "Some file of the supervisor calls it" would pass with the spawn
   * admission gone, so the callers are an exact list, and the decision they call is pinned
   * to the live one where the state object takes it.
   */
  it("the supervisor's callers of the licence decision are exactly the known ones", () => {
    const callers = supervisorSites((node) =>
      ts.isCallExpression(node) && stateField(node.expression) === "decideRefusal" ? "" : null,
    );
    expect(callers, "Row 5: the supervisor's licence admissions changed").toEqual(
      [
        "api/startAfterSetup:", // an Apply's start
        "api/status:", // what the status reports, not an admission
        "presence/launcherFacts:", // the same, for presence
        "run/planAndSpawn:", // the spawn's admission
        "run/planAndSpawn:", // and its re-check after the awaits
        "standby/startOrWake:",
        "stop/respawn:", // refuses before it stops the child
        "stop/stopAndSpawnSteps:", // the re-check after the run files are written
        "turns/requestWakeOnSpawn:",
      ].sort(),
    );
    // No other spelling reaches the decision: the field is read only as `sup.decideRefusal`,
    // and nothing in the supervisor names `aiRefusal` but the field's default.
    const code = supervisorCodeNoComments();
    expect(code.match(/\bdecideRefusal\b/g)).toHaveLength(callers.length + 1);
    expect(code.match(/\baiRefusal\b/g)).toHaveLength(2);
    expect(code).toContain("readonly decideRefusal = this.opts.aiRefusal ?? aiRefusal;");
  });

  /**
   * Row 6's private copy is gone (#1521): the loop is refused per run in the
   * collaborator, so the dispatcher carries no licence check of its own.
   */
  it("the local-model dispatcher carries no licence check of its own", () => {
    const tools = stripComments(read("src", "server", "local-model", "tools.ts"));
    expect(tools).not.toMatch(/licenseGate|LICENSE_REQUIRED|isLicenseRestricted|aiRefusal/);
  });

  /**
   * Decision 5 ("always unlicensed, never expired") reached the refusal copy
   * with #1521, and the doc's "contradicts decision 5" debt paragraph went with it.
   */
  it("the refusal copy says unlicensed, never that a trial ended", () => {
    // The runtime values, not a source slice: the messages are composed from
    // shared openings, so the literal no longer sits after each constant's name.
    for (const message of [
      AI_REFUSAL_UNLICENSED_MESSAGE,
      AI_REFUSAL_LOCAL_MODEL_UNLICENSED_MESSAGE,
    ]) {
      expect(message).toMatch(/^Tandem is unlicensed/);
      expect(message).not.toMatch(/trial has ended|expired/i);
    }
    expect(readFileSync(DOC, "utf-8")).not.toMatch(/contradicts decision 5/);
  });

  /**
   * Row 3's correction, derived rather than asserted.
   *
   * The doc claims the gated `/api` routes are the BROWSER's write path, which
   * is why the reshape ungates them instead of giving them an admission point.
   * That claim is load-bearing and counter-intuitive — read the other way it
   * says "an unlicensed install serves POST /api/apply-changes ungated", which
   * looks like a security hole — so it cannot rest on prose agreeing with
   * itself. The first cut of this guard did exactly that (two `toMatch` calls
   * against the doc's own sentences) and would have passed unchanged after a
   * server-side caller appeared, which is the one event that falsifies it.
   *
   * A "caller" is a file that both names the path constant and calls `fetch` —
   * the route modules name the constant for `assertOriginAllowlisted` without
   * ever fetching it, and this separates the two without a path allowlist.
   */
  it("the formerly gated /api routes are called only from the browser client", () => {
    const ROUTE_CONSTS = [
      "API_ANNOTATION_REPLY",
      "API_REMOVE_ANNOTATION",
      "API_SCRATCHPAD",
      "API_DOCUMENT_RELOAD",
      "API_BACKUPS_RESTORE",
      "API_EXTERNAL_CONFLICT_RESOLVE",
      // Row 3's former "+1 in-handler": the force:true sub-path of open.
      "API_OPEN",
    ];

    const nonClientCallers = sourcesUnder("src")
      .filter(({ path }) => !path.startsWith("src/client/"))
      .filter(({ src }) => {
        const clean = stripComments(src);
        return (
          /\bfetch\s*\(/.test(clean) &&
          ROUTE_CONSTS.some((c) => new RegExp(`\\b${c}\\b`).test(clean))
        );
      })
      .map(({ path }) => path)
      .sort();

    expect(
      nonClientCallers,
      [
        "A non-client caller of a formerly gated /api route appeared. #1521 ungated these",
        "routes on the grounds that only the browser calls them — if that is no longer",
        "true, the route is an AI surface and needs an admission point. Fix the code or",
        "the 'Row 3 is the browser' paragraph in docs/licensing-explained.md, not this list.",
      ].join(" "),
    ).toEqual([]);
  });

  it("the doc enumerates all six surfaces", () => {
    const doc = readFileSync(DOC, "utf-8");
    const section = /## AI surfaces — the #1346 inventory([\s\S]*?)\n## Delivery/.exec(doc)?.[1];
    expect(section, "the AI surfaces section is gone").toBeDefined();

    for (const row of [
      "MCP over HTTP",
      "MCP over stdio",
      "`/api` mutating twins",
      "Chat",
      "Event push / wake",
      "Local-model collaborator",
    ]) {
      expect(section).toContain(row);
    }
    // Surface A is explicitly excluded rather than forgotten.
    expect(section).toMatch(/not\* an AI surface/i);

    expect(section).toMatch(/Row 3 is the browser/);
  });
});

/** The innermost named function around `node`: a declaration, a method, or a
 *  function or arrow bound to a name (`const f = () => …`, `f: () => …`). */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) {
      if (n.name) return n.name.getText();
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && p.name) {
        return p.name.getText();
      }
    }
  }
  return "<top>";
}

/** Every node of `src` that `pick` keys, as `enclosingName:key`. Parsed, so a
 *  comment or a string that mentions a name is never a site. */
function sitesIn(src: string, pick: (node: ts.Node) => string | null): string[] {
  const file = ts.createSourceFile("s.ts", src, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    const key = pick(node);
    if (key !== null) out.push(`${enclosingName(node)}:${key}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out.sort();
}

/** An identifier named `name` that is not the name a declaration declares. */
function isReferenceTo(node: ts.Node, names: readonly string[]): node is ts.Identifier {
  if (!ts.isIdentifier(node) || !names.includes(node.text)) return false;
  const p = node.parent;
  return !((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p)) && p.name === node);
}

/** An assignment to the state field `name` (`sup.name` or `sp.name`) whose value is not the
 *  literal `false`. The supervisor's flags are fields of its two state objects since the
 *  split (tech-debt D4 step 1); a bare identifier of that name would be a local, not the flag. */
function raisesStateFlag(node: ts.Node, name: string): boolean {
  if (!ts.isBinaryExpression(node) || stateField(node.left) !== name) return false;
  const op = node.operatorToken.kind;
  if (op === ts.SyntaxKind.EqualsToken) return node.right.kind !== ts.SyntaxKind.FalseKeyword;
  return (
    op === ts.SyntaxKind.BarBarEqualsToken ||
    op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    op === ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

describe("the launcher's turn writers (#2358 PR 3b-2a, R3.1)", () => {
  // Every turn written to Tandem's Claude's stdin is an AI surface (Critical
  // Rule 9): a new writer must consult the licence decision, as `requestWake`
  // does at its writer (`requestWakeOnSpawn`) and as a spawn does at its
  // admission. A choke-point check that passes the supervisor if it calls
  // `decideRefusal()` anywhere cannot see a new site; these multisets can.
  // Keyed `file/enclosing named function:argument` over every file of the
  // supervisor (`supervisorSites`: `launcher/supervisor.ts` and the whole
  // `launcher/supervisor/` directory, taken from the tree), and compared as
  // sorted lists, so a second site with an existing key is a second entry,
  // not hidden behind the first, and a new file cannot hold an unlisted site.
  const OBLIGATION = [
    "A new turn writer in the supervisor (or a moved one). Every turn written to",
    "Tandem's Claude is an AI surface: it must consult the licence decision",
    "(decideRefusal(), Critical Rule 9) before it writes or owes a wake, and be",
    "listed in docs/licensing-explained.md's launcher row. Then update this list.",
  ].join(" ");

  it("sendTurn's call sites, and every other reference to it", () => {
    // Keyed `function:argument` for a call, `function:<ref>` for a reference
    // that is not called (passed on or aliased). The argument is the turn's
    // text: the leading state objects every supervisor function takes are
    // dropped.
    const sites = supervisorSites((node) => {
      if (!isReferenceTo(node, ["sendTurn"])) return null;
      const call = node.parent;
      if (ts.isCallExpression(call) && call.expression === node) {
        return callArguments(call)[0] ?? "";
      }
      return "<ref>";
    });
    expect(sites, OBLIGATION).toEqual(
      [
        "turns/flushPendingWake:SUPERVISOR_WAKE_PROMPT",
        "turns/onTandemEvent:SUPERVISOR_WAKE_PROMPT",
        "turns/requestWakeOnSpawn:SUPERVISOR_WAKE_PROMPT",
        "spawn/spawnOnce:SUPERVISOR_INITIAL_PROMPT",
        "spawn/spawnOnce:SUPERVISOR_WAKE_PROMPT",
        "spawn/writeGreeting:SUPERVISOR_GREETING_PROMPT",
      ].sort(),
    );
  });

  it("the writers of a pending wake", () => {
    const sites = supervisorSites((node) => (raisesStateFlag(node, "pendingWake") ? "" : null));
    expect(sites, OBLIGATION).toEqual(
      [
        "turns/onNoReceipt:",
        "turns/onTandemEvent:",
        "turns/onTandemEvent:",
        "turns/requestWakeOnSpawn:",
        "turns/requestWakeOnSpawn:",
        "turns/sendTurn:",
        // Re-owes a wake this process already admitted, when the start that was
        // handed it was refused; only the next spawn writes it, past the licence.
        "turns/takeBackUnreadTurn:",
      ].sort(),
    );
  });

  /** A raw write to a stdin, or a use of the turn serializer. */
  const rawTurnWrite = (node: ts.Node): string | null => {
    if (isReferenceTo(node, ["serializeUserTurn"])) return "serializeUserTurn";
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "write" &&
      /\bstdin\??$/.test(node.expression.getText())
    ) {
      return "stdin.write";
    }
    return null;
  };

  it("the raw writes to the child's stdin, and the turn serializer, sit only in sendTurn", () => {
    // A write that goes round `sendTurn` (`spawned.stdin.write(serializeUserTurn(…))`
    // anywhere else) would show in neither list above.
    expect(supervisorSites(rawTurnWrite), OBLIGATION).toEqual(
      ["turns/sendTurn:serializeUserTurn", "turns/sendTurn:stdin.write"].sort(),
    );
    // Only `turns.ts` imports the serializer (an import is not a site above).
    const importers = sourcesUnder("src/server")
      .filter(({ src }) => /import\s*\{[^}]*\bserializeUserTurn\b[^}]*\}\s*from/.test(src))
      .map(({ path }) => path);
    expect(importers, OBLIGATION).toEqual(["src/server/launcher/supervisor/turns.ts"]);
    // Every other file under `launcher/`, at any depth, holds no write and no
    // serializer: child-streams.ts is handed the child's stdin to attach error
    // handlers, so a write added there would be a turn writer this file's
    // lists never see. The walk is recursive and the supervisor's files are
    // the ones scanned above, so no launcher file is outside both.
    const others = sourcesUnder("src/server/launcher").filter(
      ({ path }) => !SUPERVISOR_FILES.includes(path),
    );
    expect(others.length).toBeGreaterThan(20);
    for (const { path, src } of others) {
      expect(sitesIn(src, rawTurnWrite), `${path}: ${OBLIGATION}`).toEqual([]);
    }
  });

  it("the turn-writer scan reads every supervisor file, and finds a planted write", () => {
    // The scan's file set is the directory as it is on disk plus the entry.
    const onDisk = sourcesUnder("src/server/launcher/supervisor").map(({ path }) => path);
    expect([...SUPERVISOR_FILES].sort()).toEqual(
      [...onDisk, "src/server/launcher/supervisor.ts"].sort(),
    );
    const planted = new Map([
      [
        "src/server/launcher/supervisor/planted.ts",
        "export function sneak(sup: S, sp: P): void {\n  sp.pendingWake = true;\n  sp.spawned.stdin?.write(serializeUserTurn('x'));\n  sendTurn(sup, sp, 'x');\n}\n",
      ],
    ]);
    expect(supervisorSites(rawTurnWrite, planted)).toEqual(
      ["planted/sneak:serializeUserTurn", "planted/sneak:stdin.write"].sort(),
    );
    expect(
      supervisorSites((node) => (raisesStateFlag(node, "pendingWake") ? "" : null), planted),
    ).toEqual(["planted/sneak:"]);
  });

  it("the writers of a wake owed across spawns", () => {
    // Not a write to the child by itself — such a wake is written only by a
    // spawn, which passes the licence admission — but a new owing site is
    // listed so its review sees it.
    const sites = supervisorSites((node) =>
      raisesStateFlag(node, "wakeOwedAcrossSpawns") ? "" : null,
    );
    expect(sites, OBLIGATION).toEqual(
      [
        "holds/armGapWatch:", // the gap watch's callback
        "standby/onLocalPeriodChange:",
        "standby/onLocalPeriodChange:",
        "turns/oweWakeAfterTeardown:", // a failed write, or a refused start's turn, after teardown
        "standby/setStandby:", // the standby watch's callback
        "standby/startForMessage:",
        "standby/startOrWakeStep:", // a pending restart timer is owed the wake
        "standby/startOrWakeStep:", // before its start
        "turns/teardownTurnDelivery:",
      ].sort(),
    );
  });

  it("start-or-wake and requestWake are not called inside the supervisor either (3b-2a, R2.8)", () => {
    // The R2.8 source pin excludes the supervisor's files. Within them, the
    // only references to the two entry points (and to a spawn's `requestWake`
    // member) are their declarations, the pass's own wake of a live child,
    // and the public seam. Since 3b-2b1c-a, `startOrWake` is called from
    // outside the supervisor (ownership's forward, through the sink
    // `index.ts` sets). Since 3b-2b2 it is also called inside it, once, by
    // the standby watch's widened arm.
    const sites = supervisorSites((node) => {
      if (ts.isIdentifier(node) && (node.text === "startOrWake" || node.text === "requestWake")) {
        const p = node.parent;
        if (ts.isFunctionDeclaration(p) && p.name === node) return `${node.text}<decl>`;
        if ((ts.isMethodSignature(p) || ts.isPropertySignature(p)) && p.name === node) {
          return `${node.text}<signature>`;
        }
        if (ts.isPropertyAccessExpression(p) && p.name === node) return `.${node.text}`;
        if (ts.isShorthandPropertyAssignment(p)) return `${node.text}<returned>`;
        if (ts.isPropertyAssignment(p) && p.name === node) return `${node.text}<member>`;
        return node.text;
      }
      return null;
    });
    expect(sites, OBLIGATION).toEqual(
      [
        "state/SupervisorState:requestWake<signature>", // activeTurnDelivery's type
        // The public seam: each member of the returned object forwards to its
        // function with the state object (`requestWake: (...a) => requestWake(sup, ...a)`).
        "supervisor/createSupervisor:requestWake<member>",
        "supervisor/requestWake:requestWake",
        "supervisor/createSupervisor:startOrWake<member>",
        "supervisor/startOrWake:startOrWake",
        "standby/requestWake:requestWake<decl>",
        "standby/requestWake:.requestWake", // sup.activeTurnDelivery?.requestWake()
        "spawn/spawnOnce:requestWake<member>", // requestWake: () => requestWakeOnSpawn(sup, sp)
        "standby/startOrWake:startOrWake<decl>",
        // 3b-2b2: the standby watch's widened arm hands a user comment or
        // thread reply to startOrWake, which consults decideRefusal() first.
        "standby/setStandby:startOrWake",
        "standby/startOrWakeStep:requestWake", // the pass wakes a live child
      ].sort(),
    );
  });

  it("the functions that reach a turn write are referenced only where known", () => {
    // Each function's own declaration is not a reference; every call, and any
    // reference passed on, is.
    const refs = supervisorSites((node) =>
      isReferenceTo(node, [
        "onTandemEvent",
        "flushPendingWake",
        "writeGreeting",
        "requestWakeOnSpawn",
      ])
        ? node.text
        : null,
    );
    expect(refs, OBLIGATION).toEqual(
      [
        "output/handleStdoutLine:flushPendingWake",
        "turns/sendTurn:flushPendingWake",
        "spawn/spawnOnce:onTandemEvent",
        "spawn/requestWake:requestWakeOnSpawn", // the turn-delivery record's member, in spawnOnce
        "spawn/spawnOnce:writeGreeting",
        "spawn/spawnOnce:writeGreeting",
      ].sort(),
    );
  });

  // How a start pass can be reached inside the supervisor (#2358 PR 3b-2b1a,
  // R0.1). The "not called" list above names only the two entry points; a
  // raise of `startOrWakeOwed` plus a `queueStartPass()`, or a direct
  // `startOrWakeStep()`, would reach the pass without naming either.
  const START_PASS_OBLIGATION = [
    "A new route to a start pass in the supervisor (or a moved one). A start pass",
    "can start Tandem's Claude: it must sit behind startOrWake's checks (the flag,",
    "shutdown, the live Off, the licence decision) or be today's arm (the standby",
    "watch). Then update this list.",
  ].join(" ");

  it("the writers of messageStartQueued: the standby watch only (3b-2b1a, R3.2)", () => {
    // Today's arm's pending state: raised by nothing but the watch, so a
    // start-or-wake pass never reads as a chat's start.
    const sites = supervisorSites((node) =>
      raisesStateFlag(node, "messageStartQueued") ? "" : null,
    );
    expect(sites, START_PASS_OBLIGATION).toEqual(["standby/setStandby:"]);
  });

  it("the writers of startOrWakeOwed", () => {
    const sites = supervisorSites((node) => (raisesStateFlag(node, "startOrWakeOwed") ? "" : null));
    expect(sites, START_PASS_OBLIGATION).toEqual(["standby/startOrWake:"]);
  });

  it("every reference to startOrWakeStep, queueStartPass and startForMessage", () => {
    // A call to startForMessage is keyed with its argument: `true` is the
    // authority to run today's arm, which starts from Off with no Off check
    // of its own, so only the standby watch may pass it (3b-2b1a, R3.2).
    const refs = supervisorSites((node) => {
      if (!isReferenceTo(node, ["startOrWakeStep", "queueStartPass", "startForMessage"])) {
        return null;
      }
      const call = node.parent;
      if (
        node.text === "startForMessage" &&
        ts.isCallExpression(call) &&
        call.expression === node
      ) {
        return `startForMessage(${callArguments(call).join(", ")})`;
      }
      return node.text;
    });
    expect(refs, START_PASS_OBLIGATION).toEqual(
      [
        "standby/queueStartPass:startForMessage(false)", // the start-or-wake pass
        "standby/setStandby:startForMessage(true)", // today's arm, the standby watch
        "standby/startForMessage:queueStartPass", // the finally's one re-queue
        "standby/startForMessage:startOrWakeStep", // start-or-wake's share of a pass
        "standby/startOrWake:queueStartPass",
      ].sort(),
    );
  });
});

describe("the wake socket's frame writers (#2358 PR 3b-2d)", () => {
  // Every frame written on `/api/wake` is an AI surface (Critical Rule 9). The
  // event frames ride `pushEvent`'s licence verdict and its revocation; the
  // `ownership` frame does not enter `pushEvent`, so its writer asks
  // `aiRefusal()` itself (ownership design §8.6, §11.5). A file-level "calls
  // aiRefusal() somewhere" check cannot see a new send; these multisets can.
  const WAKE = read("src", "server", "events", "wake-socket.ts");
  const OBLIGATION = [
    "A new frame writer on /api/wake (or a moved one). A frame that does not come",
    "from pushEvent's subscription must consult the licence decision (aiRefusal(),",
    "Critical Rule 9) before it writes, and end the socket 4403 on a refusal as",
    "onRevoke does; list it in docs/licensing-explained.md's WS /api/wake row.",
    "Then update this list.",
  ].join(" ");

  /** `fn:member` for every call of `.member(…)` in `src`. */
  const memberCalls = (src: string, members: readonly string[]) =>
    sitesIn(src, (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      members.includes(node.expression.name.text)
        ? node.expression.name.text
        : null,
    );

  it("every send on a socket: the event subscription's and the ownership frame's writer", () => {
    expect(memberCalls(WAKE, ["send"]), OBLIGATION).toEqual(
      ["onEvent:send", "writeOwnershipFrame:send"].sort(),
    );
  });

  it("every close of a socket is the licence close, and every caller of it is known", () => {
    expect(memberCalls(WAKE, ["close"]), OBLIGATION).toEqual(
      [
        "attachWakeSocket:close", // `wss.close()` in its detach, an unnamed arrow
        "closeLicenseRequired:close",
      ].sort(),
    );
    const refs = sitesIn(WAKE, (node) =>
      isReferenceTo(node, ["closeLicenseRequired"]) ? node.text : null,
    );
    expect(refs, OBLIGATION).toEqual(
      ["onRevoke:closeLicenseRequired", "writeOwnershipFrame:closeLicenseRequired"].sort(),
    );
  });

  it("the ownership frame's writer asks the licence before its send", () => {
    const text = stripComments(WAKE);
    const start = text.indexOf("function writeOwnershipFrame(");
    expect(start).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    const asks = body.indexOf("aiRefusal()");
    expect(asks, OBLIGATION).toBeGreaterThan(-1);
    expect(asks, OBLIGATION).toBeLessThan(body.indexOf(".send("));
  });

  it("the ownership frame is requested only through ownership's sink", () => {
    const files = sourcesUnder("src")
      .filter(({ src }) =>
        /\b(requestOwnershipFrame|writeOwnershipFrame)\b/.test(stripComments(src)),
      )
      .map(({ path }) => path)
      .sort();
    expect(files, OBLIGATION).toEqual(["src/server/events/wake-socket.ts", "src/server/index.ts"]);
    const refs = sitesIn(WAKE, (node) =>
      isReferenceTo(node, ["requestOwnershipFrame", "writeOwnershipFrame"]) ? node.text : null,
    );
    // The timer's callback is an unnamed arrow inside requestOwnershipFrame.
    expect(refs, OBLIGATION).toEqual(["requestOwnershipFrame:writeOwnershipFrame"]);
  });
});

describe("the SSE stream's writers (#2358 PR 4a)", () => {
  // Every frame written on `/api/events` is an AI surface (Critical Rule 9).
  // The event frames ride `pushEvent`'s licence verdict and its revocation
  // (and the replay is behind the handler's admission); the
  // `ownership-changed` frame does not enter `pushEvent`, so its writer asks
  // `aiRefusal()` itself (ownership design §8.6). These multisets see a new
  // write that a file-level "calls aiRefusal() somewhere" check cannot.
  const SSE = read("src", "server", "events", "sse.ts");
  const OBLIGATION = [
    "A new writer on /api/events (or a moved one). A frame that does not come from",
    "pushEvent's subscription or the admitted replay must consult the licence",
    "decision (aiRefusal(), Critical Rule 9) before it writes, and end the stream",
    "as onRevoke does on a refusal; list it in docs/licensing-explained.md's SSE",
    "/api/events row. Then update this list.",
  ].join(" ");

  const memberCalls = (src: string, members: readonly string[]) =>
    sitesIn(src, (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      members.includes(node.expression.name.text)
        ? node.expression.name.text
        : null,
    );

  it("every write and end on a stream is known", () => {
    expect(memberCalls(SSE, ["write", "end"]), OBLIGATION).toEqual(
      [
        "revoke:end", // the licence end, shared by onRevoke and the nudge's writer
        "sseHandler:write", // ": connected"
        "sseHandler:write", // the keepalive, an unnamed arrow inside the handler
        "writeEvent:write", // an event's `id:` line
        "writeEvent:write", // an event's `data:` line
        "writeOwnershipChangedEvent:write",
      ].sort(),
    );
  });

  it("the licence end is reached only from onRevoke and the nudge's writer", () => {
    // `LiveStream`'s own `revoke(): void` declares the member; it is no reference.
    const refs = sitesIn(SSE, (node) =>
      isReferenceTo(node, ["revoke"]) && !ts.isMethodSignature(node.parent) ? node.text : null,
    );
    expect(refs, OBLIGATION).toEqual(
      [
        "sseHandler:revoke", // `{ onRevoke: revoke }` and the stream's record
        "sseHandler:revoke",
        "writeOwnershipChangedEvent:revoke",
      ].sort(),
    );
  });

  it("the nudge's writer asks the licence before its write", () => {
    const text = stripComments(SSE);
    const start = text.indexOf("function writeOwnershipChangedEvent(");
    expect(start).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    const asks = body.indexOf("aiRefusal()");
    expect(asks, OBLIGATION).toBeGreaterThan(-1);
    expect(asks, OBLIGATION).toBeLessThan(body.indexOf(".write("));
  });

  it("the nudge is requested only through ownership's sink", () => {
    const files = sourcesUnder("src")
      .filter(({ src }) =>
        /\b(requestOwnershipChangedEvent|writeOwnershipChangedEvent)\b/.test(stripComments(src)),
      )
      .map(({ path }) => path)
      .sort();
    expect(files, OBLIGATION).toEqual(["src/server/events/sse.ts", "src/server/index.ts"]);
    const refs = sitesIn(SSE, (node) =>
      isReferenceTo(node, ["requestOwnershipChangedEvent", "writeOwnershipChangedEvent"])
        ? node.text
        : null,
    );
    expect(refs, OBLIGATION).toEqual(["requestOwnershipChangedEvent:writeOwnershipChangedEvent"]);
  });
});
