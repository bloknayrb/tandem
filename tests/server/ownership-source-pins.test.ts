import type { Server } from "node:http";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { docIdFromPath } from "../../src/server/mcp/document-model.js";
import { closeMcpSession, startMcpServerHttp } from "../../src/server/mcp/server.js";
import { allocPort } from "../helpers/alloc-port.js";
import { inboxFilesMatching, inboxSources } from "../helpers/inbox-source.js";
import {
  namedInsideOwnership,
  namedOutsideOwnership,
  OWNERSHIP_FILES,
  ownershipCode,
  ownershipCodeNoComments,
  ownershipFunction,
  ownershipImportsOf,
} from "../helpers/ownership-source.js";
import { filesMentioning, SRC_FILES, stripComments } from "../helpers/src-tree.js";
import {
  SUPERVISOR_ENTRY,
  SUPERVISOR_FILES,
  SUPERVISOR_SOURCES,
  stateField,
  supervisorCodeNoComments,
  supervisorFunction,
  supervisorShortName,
} from "../helpers/supervisor-source.js";

// The supervisor's options and public types (tech-debt plan D4 step 0).
const SUPERVISOR_OPTIONS = "src/server/launcher/supervisor-options.ts";
const SUPERVISOR_TYPES = "src/server/launcher/supervisor-types.ts";

/**
 * Source and wire pins the ownership identity rests on (#2358, ADR-054).
 */

describe("each transport branch tells the ownership module its mode before serving (ownership design §3.1 rule 4)", () => {
  // `main()` cannot be run in a unit test (tests/server/index.startup-ordering.test.ts
  // says why), so its order is pinned from source, as that file pins others.
  const src = SRC_FILES.get("src/server/index.ts") as string;
  const at = (needle: string) => {
    const i = src.indexOf(needle);
    expect(i, `index.ts no longer contains ${needle}`).toBeGreaterThan(-1);
    return i;
  };

  it("HTTP: mode, then the boot default rule, then the servers start", () => {
    const branch = at('if (transportMode === "http") {\n    // Ownership');
    const mode = at('setOwnershipTransportMode("http");');
    const boot = src.indexOf("applyUserOpenDefaultToDocuments(getOpenDocs().keys());", branch);
    const start = at("const [srv] = await Promise.all([");
    expect(branch < mode && mode < boot && boot < start).toBe(true);
  });

  it("stdio: mode, then the boot default rule, then Hocuspocus and MCP start", () => {
    const mode = at('setOwnershipTransportMode("stdio");');
    const boot = src.indexOf("applyUserOpenDefaultToDocuments(getOpenDocs().keys());", mode);
    const hocus = src.indexOf("await startHocuspocus(wsPort);", mode);
    const mcp = at("await startMcpServerStdio({ wsPort, mcpPort });");
    expect(mode < boot && boot < hocus && hocus < mcp).toBe(true);
    // Each mode is set exactly once, as a literal, never from the env string.
    expect(src.match(/setOwnershipTransportMode\(/g)).toHaveLength(2);
    expect(src).not.toMatch(/setOwnershipTransportMode\(\s*transportMode/);
  });
});

describe("the delivery-round seam is wired in a running server (the delivery-rounds PR)", () => {
  // Unwired, rounds stay master's one global round even flag on, and no unit
  // test would notice: `main()` cannot run in a unit test, so the call is
  // pinned from source, beside `setOwnershipSeqSource`.
  const src = SRC_FILES.get("src/server/index.ts") as string;

  it("index.ts wires the ownership side's keyedDeliveryRounds and the registry, once, before either transport branch", () => {
    const call =
      "setDeliveryRoundSeam({\n    keyed: keyedDeliveryRounds,\n    isDocumentOpen: (documentId) => getOpenDocs().has(documentId),\n  });";
    expect(src.split(call)).toHaveLength(2);
    const wired = src.indexOf(call);
    expect(wired).toBeGreaterThan(
      src.indexOf("setOwnershipSeqSource(() => deliveryRegistry.counter);"),
    );
    expect(wired).toBeLessThan(src.indexOf('if (transportMode === "http") {\n    // Ownership'));
    const callers = [...SRC_FILES]
      .filter(([, text]) => /\bsetDeliveryRoundSeam\(/.test(text))
      .map(([file]) => file)
      .sort();
    expect(callers).toEqual(["src/server/events/delivery-state.ts", "src/server/index.ts"]);
    const ownership = ownershipCode();
    expect(ownership).toMatch(
      /export function keyedDeliveryRounds\(\): boolean \{\n {2}return ownershipEnabled\(\);\n\}/,
    );
  });

  it("exactly one call in index.ts, an unconditional statement of main() in the same block as setOwnershipSeqSource (review round 1)", () => {
    // Every use of the name, whatever its form: a second call (say
    // `setDeliveryRoundSeam(undefined)`) would unwire the first, and so would
    // an alias (`const f = setDeliveryRoundSeam; f(undefined)`) or a `.call`
    // (`setDeliveryRoundSeam.call(null, undefined)`), which a count of
    // `setDeliveryRoundSeam(` cannot see (the keyed-rounds suites PR, R2). So
    // the identifier itself is counted, over index.ts's parsed syntax tree:
    // comments are not in it (a mention in a comment neither adds one nor
    // hides one), and neither is text inside a string. Exactly two, and each
    // in its role: the import specifier, unrenamed, from the delivery-state
    // module (so another function imported under this name is refused), and
    // the call, a statement of the same block as `setOwnershipSeqSource`'s
    // (so a call commented out, with a stray reference to keep the count,
    // is refused). Between those two statements, no `return` or `throw` at
    // any depth outside a nested function.
    //
    // What this pin of source cannot see (limits accepted by Bryan on
    // 2026-11-17, D-own-6, recorded in ADR-054: the pin guards against an
    // accidental second writer, and a deliberate bypass is a review matter):
    // an exit earlier in `main()`, before `setOwnershipSeqSource`; between the
    // two statements, a conditional exit that is not a `return` or `throw`
    // statement (a call that throws, say); braces or comment markers inside
    // strings, which the text depth check below counts as code; a call
    // through a namespace import by element access
    // (`ns["setDeliveryRoundSeam"]`, or a computed name such as
    // `ns["set" + name]`); and calls from other `src` files through an alias
    // or `.call` (the callers check above matches `setDeliveryRoundSeam(`
    // only). A behavioural pin that boots `main()` would see each of them.
    const tree = ts.createSourceFile("index.ts", src, ts.ScriptTarget.Latest, true);
    const uses: ts.Identifier[] = [];
    let seqStatement: ts.Statement | undefined;
    const visit = (node: ts.Node): void => {
      // `forEachChild`, never `getChildren`: the latter walks JSDoc too.
      if (ts.isIdentifier(node) && node.text === "setDeliveryRoundSeam") uses.push(node);
      if (
        ts.isExpressionStatement(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "setOwnershipSeqSource"
      ) {
        seqStatement = node;
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(uses).toHaveLength(2);
    const [imported, called] = uses as [ts.Identifier, ts.Identifier];
    const specifier = imported.parent;
    expect(ts.isImportSpecifier(specifier) && specifier.propertyName === undefined).toBe(true);
    const declaration = specifier.parent.parent.parent;
    expect(
      ts.isImportDeclaration(declaration) &&
        ts.isStringLiteral(declaration.moduleSpecifier) &&
        declaration.moduleSpecifier.text,
    ).toBe("./events/delivery-state.js");
    const call = called.parent;
    expect(ts.isCallExpression(call) && call.expression === called).toBe(true);
    const callStatement = call.parent;
    expect(ts.isExpressionStatement(callStatement)).toBe(true);
    expect(seqStatement, "setOwnershipSeqSource's statement").toBeDefined();
    const block = (seqStatement as ts.Statement).parent;
    expect(callStatement.parent).toBe(block);
    const statements = (block as ts.Block).statements;
    const seqAt = statements.indexOf(seqStatement as ts.Statement);
    const callAt = statements.indexOf(callStatement as ts.Statement);
    expect(seqAt).toBeGreaterThan(-1);
    expect(seqAt).toBeLessThan(callAt);
    const exits: string[] = [];
    const findExits = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) exits.push(node.getText());
      ts.forEachChild(node, findExits);
    };
    for (const statement of statements.slice(seqAt + 1, callAt)) findExits(statement);
    expect(exits).toEqual([]);
    const lines = src.split("\n");
    // The call's own line, from the syntax tree, so a comment mentioning the
    // call above it is not taken for it.
    const at = tree.getLineAndCharacterOfPosition(called.getStart(tree)).line;
    // Two spaces and nothing before the call: not wrapped in a condition on
    // its own line.
    expect(lines[at]).toBe("  setDeliveryRoundSeam({");
    // Between `setOwnershipSeqSource` (pinned as a statement of main()) and
    // this call every brace closes, so the call is in the same block, not
    // inside a branch or a function opened between them.
    const from = lines.findIndex((l) => l.includes("setOwnershipSeqSource(() =>"));
    expect(from).toBeGreaterThan(-1);
    expect(from).toBeLessThan(at);
    const between = lines
      .slice(from, at)
      .map((l) => l.replace(/\/\/.*$/, ""))
      .join("\n");
    let depth = 0;
    for (const ch of between) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });

  it("the seam has one writer: setDeliveryRoundSeam itself, which its own module never calls (the keyed-rounds suites PR)", () => {
    // A second assignment inside delivery-state.ts, or a call of the setter
    // there (the callers check above exempts this file, whose definition
    // matches it), would unwire the seam with every pin on index.ts still
    // passing. So the setter's name is counted over this module's syntax tree,
    // as `setOwnershipSeqSource`'s is in its own: exactly one identifier, the
    // declaration's (no call, alias or `.call`). A text pin for the
    // assignment: it does not see a compound (`??=`), destructuring or
    // parenthesised (`(roundSeam) = x`) assignment, or a mutation of the seam
    // object (`roundSeam.keyed = ...`) (limits accepted by Bryan on 2026-11-17,
    // D-own-6, recorded in ADR-054).
    const module = SRC_FILES.get("src/server/events/delivery-state.ts") as string;
    const tree = ts.createSourceFile("delivery-state.ts", module, ts.ScriptTarget.Latest, true);
    const named: ts.Identifier[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === "setDeliveryRoundSeam") named.push(node);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(named).toHaveLength(1);
    expect(ts.isFunctionDeclaration((named[0] as ts.Identifier).parent)).toBe(true);
    expect(module.match(/\broundSeam\s*=(?!=)/g)).toHaveLength(1);
    expect(module).toMatch(
      /export function setDeliveryRoundSeam\(seam: DeliveryRoundSeam \| undefined\): void \{\n {2}roundSeam = seam;\n\}/,
    );
  });

  it("no src file imports a round seam, drop or close under another name", () => {
    for (const [file, text] of SRC_FILES) {
      expect(text, file).not.toMatch(
        /\b(?:setDeliveryRoundSeam|dropDocumentDeliveryRound|dropMessageDeliveryRounds|closeMessageDeliveryRound)\s+as\s+\w/,
      );
    }
  });

  it("the drops sit where the brief puts them: the close in closeDocumentById, Clear chat in clearCtrlChatDurably, never the chat observer", () => {
    const callersOf = (name: string) =>
      [...SRC_FILES]
        .filter(
          ([file, text]) =>
            file !== "src/server/events/delivery-state.ts" && text.includes(`${name}(`),
        )
        .map(([file]) => file)
        .sort();
    expect(callersOf("dropDocumentDeliveryRound")).toEqual(["src/server/mcp/document-service.ts"]);
    expect(callersOf("dropMessageDeliveryRounds")).toEqual(["src/server/session/manager.ts"]);
    expect(callersOf("closeMessageDeliveryRound")).toEqual([
      "src/server/mcp/channel-routes.ts",
      "src/server/mcp/inbox-tools.ts",
    ]);
  });
});

describe("an ownership entry's sinceSeq has a real source in a running server (ownership design §2; PR 2a)", () => {
  // `setOwnershipSeqSource` is a seam that answers 0 when nothing wires it, so
  // every unit test passes without the wiring: an unwired server would stamp
  // `sinceSeq: 0` on every entry and nothing would notice until PR 2b's
  // handed-or-not test read it. `main()` cannot be run in a unit test, so the
  // call is pinned from source. (`ownership-claim-at-outcome.test.ts` drives
  // the same source expression against the real registry.)
  const src = SRC_FILES.get("src/server/index.ts") as string;

  it("index.ts wires the delivery registry's counter, once, before either transport branch", () => {
    const call = "setOwnershipSeqSource(() => deliveryRegistry.counter);";
    expect(src.split(call)).toHaveLength(2);
    expect(src.match(/setOwnershipSeqSource\(/g)).toHaveLength(1);
    const wired = src.indexOf(call);
    const http = src.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = src.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
    // The registry the inbox itself assigns from, not a second instance.
    expect(src).toMatch(/import \{ deliveryRegistry \} from "\.\/mcp\/inbox-cursor\.js";/);
    // Every inbox file that names the registry imports it from that one module.
    const naming = [...inboxSources()].filter(([, text]) =>
      /\bdeliveryRegistry\b/.test(stripComments(text)),
    );
    expect(naming.map(([file]) => file)).toEqual([
      "src/server/inbox/chat-settle.ts",
      "src/server/inbox/chat.ts",
      "src/server/inbox/collect-document.ts",
      "src/server/inbox/collect.ts",
      "src/server/inbox/ledgers.ts",
      "src/server/inbox/state.ts",
      "src/server/inbox/waiting.ts",
      "src/server/mcp/inbox-tools.ts",
    ]);
    for (const [file, text] of naming) {
      expect(stripComments(text), file).toMatch(
        /\bdeliveryRegistry\b[^;]*from "(?:\.\.\/mcp|\.)\/inbox-cursor\.js";/,
      );
    }
  });

  it("nothing else in src calls the seam: a second call would wire a different source", () => {
    const callers = [...SRC_FILES]
      .filter(([, text]) => /\bsetOwnershipSeqSource\(/.test(text))
      .map(([file]) => file)
      .sort();
    // the ownership module is the definition (`export function setOwnershipSeqSource(`).
    expect(callers).toEqual(["src/server/index.ts", "src/server/ownership/seams.ts"]);
    const ownership = ownershipCode();
    expect(ownership.match(/\bsetOwnershipSeqSource\(/g)).toHaveLength(1);
  });

  it("the wiring is not inside a function or a branch that may not run", () => {
    const line = src.split("\n").find((l) => l.includes("setOwnershipSeqSource(() =>")) as string;
    // Two spaces: a statement of `main()` itself, as the mode calls' branch is.
    expect(line).toBe("  setOwnershipSeqSource(() => deliveryRegistry.counter);");
  });
});

describe("the handover is wired in a running server, and reachable only through the ownership module (ownership design §6.3)", () => {
  // `setOwnershipInboxHandover` is a seam that does nothing when unwired, so
  // every unit test passes without the wiring: an unwired server would run
  // every handover and re-owe nothing. `main()` cannot be run in a unit test,
  // so the call is pinned from source. (`ownership-handover.test.ts` wires the
  // same two expressions against the real inbox.)
  const index = SRC_FILES.get("src/server/index.ts") as string;
  const ownership = ownershipCode();
  // The inbox's half lives in two files since `mcp/awareness.ts` was split.
  const inboxState = SRC_FILES.get("src/server/inbox/state.ts") as string;
  const inboxLedgers = SRC_FILES.get("src/server/inbox/ledgers.ts") as string;
  const filesNaming = (pattern: RegExp) =>
    [...SRC_FILES]
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort();
  /** The text of one top-level function in the ownership module, from its declaration to the next. */
  const functionBody = (declaration: string): string => {
    const start = ownership.indexOf(declaration);
    expect(start, declaration).toBeGreaterThan(-1);
    const next = ownership.indexOf("\n}\n", start);
    expect(next).toBeGreaterThan(start);
    return ownership.slice(start, next);
  };

  it("index.ts wires the inbox's handover once, as a statement of main(), before either transport branch", () => {
    const call = "  setOwnershipInboxHandover(handOverDocumentInbox);";
    expect(index.split("\n").filter((line) => line === call)).toHaveLength(1);
    expect(index.match(/setOwnershipInboxHandover\(/g)).toHaveLength(1);
    const wired = index.indexOf(call);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
    expect(index).toMatch(
      /import \{[^}]*\bhandOverDocumentInbox\b[^}]*\} from "\.\/inbox\/state\.js";/,
    );
  });

  it("nothing else in src wires the seam or names the inbox's handover", () => {
    expect(filesNaming(/\bsetOwnershipInboxHandover\(/)).toEqual([
      "src/server/index.ts",
      "src/server/ownership/seams.ts",
    ]);
    expect(ownership.match(/\bsetOwnershipInboxHandover\(/g)).toHaveLength(1);
    // The inbox side: its definition, and `index.ts`'s import and wiring line.
    // (Comments in the ownership module and `inbox-cursor.ts` name it in backticks.)
    expect(filesNaming(/\bhandOverDocumentInbox\b(?!`)/)).toEqual([
      "src/server/inbox/state.ts",
      "src/server/index.ts",
    ]);
    expect(index.match(/\bhandOverDocumentInbox\b/g)).toHaveLength(2);
    expect(inboxState.match(/\bhandOverDocumentInbox\b(?!`)/g)).toHaveLength(1);
  });

  it("the inbox's handover is synchronous, and reads no flag", () => {
    // A function returning a promise would run outside the ownership module's
    // guard, and a rejection there is an unhandled one.
    expect(inboxState).toMatch(
      /^export function handOverDocumentInbox\(documentId: string\): void \{$/m,
    );
    expect(inboxState).not.toMatch(/async function handOverDocumentInbox/);
    // No inbox file reads the flag: each reaches it through `inboxOwnership`.
    expect(inboxFilesMatching(/ownership-flag|ownershipEnabled/)).toEqual([]);
    const start = inboxState.indexOf("export function handOverDocumentInbox(");
    expect(start).toBeGreaterThan(-1);
    const body = inboxState.slice(start, inboxState.indexOf("\n}\n", start));
    const keysStart = inboxState.indexOf("function currentNoticeKeys(");
    expect(keysStart).toBeGreaterThan(-1);
    const keys = inboxState.slice(keysStart, inboxState.indexOf("\n}\n", keysStart));
    for (const text of [body, keys]) {
      expect(text).not.toMatch(
        /\bawait\b|\.then\(|withMcp|withInternal|withBrowser|transact\(|Refreshed|refreshAnnotations|getOrCreateDocument/,
      );
    }
    // Nothing in either half writes, pushes, wakes or touches a delivery round
    // (R1.8), on any path: the tab close runs the same functions.
    const handOverFrom = ownership.indexOf("function handOver(documentId: string): void {");
    const handOverBody = ownership.slice(handOverFrom, ownership.indexOf("\n}\n", handOverFrom));
    for (const text of [body, keys, handOverBody]) {
      expect(text).not.toMatch(
        /pushEvent|recordWakeForward|resolveDeliveryRound|recordInboxPoll|startOrWake|broadcast|stampUserChat|dropDocumentDeliveryRound|dropMessageDeliveryRounds|closeMessageDeliveryRound|getMap\([^)]*\)\s*\.(?:set|delete|clear)\(/,
      );
    }
    // The annotation read is the plain one, on a Y.Doc from the non-creating getter.
    expect(keys).toContain(".listAnnotations()");
    expect(body).toContain("getDocument(documentId)");
  });

  // Amended by the scope PR: a second caller, `undoPassOn`, retires the
  // entries a failed or unclaimed poll created (R1.7). Still the inbox only
  // (`inbox/state.ts` holds the handover, `inbox/ledgers.ts` the undo), and
  // each call is inside its named function.
  it("the registry's bulk retire has two callers, the inbox's handover and the poll's undo", () => {
    expect(filesNaming(/\bretireWhere\(/)).toEqual([
      "src/server/inbox/ledgers.ts",
      "src/server/inbox/state.ts",
      "src/server/mcp/inbox-cursor.ts",
    ]);
    expect(inboxState.match(/\bretireWhere\(/g)).toHaveLength(1);
    expect(inboxLedgers.match(/\bretireWhere\(/g)).toHaveLength(1);
    const start = inboxState.indexOf("export function handOverDocumentInbox(");
    expect(start).toBeGreaterThan(-1);
    const body = inboxState.slice(start, inboxState.indexOf("\n}\n", start));
    expect(body).toMatch(/deliveryRegistry\.retireWhere\(\s*documentId,/);
    const undoStart = inboxLedgers.indexOf("function undoPassOn(");
    expect(undoStart).toBeGreaterThan(-1);
    const undo = inboxLedgers.slice(undoStart, inboxLedgers.indexOf("\n}\n", undoStart));
    expect(undo).toMatch(
      /deliveryRegistry\.retireWhere\(documentId, \(entry\) => entry\.seq > before\)/,
    );
    // `inbox-cursor.ts`: the definition only.
    const cursor = SRC_FILES.get("src/server/mcp/inbox-cursor.ts") as string;
    expect(cursor.match(/\bretireWhere\(/g)).toHaveLength(1);
  });

  it("the ownership side runs it from exactly three places, each behind its function's first-line flag return, with no await", () => {
    // The definition plus three calls: the two ownership changes, and the
    // run start's self re-owe (#2358 PR 3b-2b4b), which moves no entry.
    expect(ownership.match(/\bhandOver\(documentId\)/g)).toHaveLength(3);
    expect(ownership.match(/\bhandOver\(/g)).toHaveLength(4);
    expect(ownership.match(/\binboxHandover\(/g)).toHaveLength(1);
    expect(ownership.match(/\binboxHandover\(documentId\)/g)).toHaveLength(1);
    // Private to the ownership directory (exported only so its sibling files
    // can call it): no file outside names it, and inside it is the
    // definition's file and the two files of its three callers.
    expect(namedOutsideOwnership("handOver")).toEqual([]);
    expect(filesNaming(/\bhandOver\(/)).toEqual([
      "src/server/ownership/changes.ts",
      "src/server/ownership/lifecycle.ts",
      "src/server/ownership/state.ts",
    ]);
    // `setDocOwner` returns the chat keys its handover re-owed (#2358 PR
    // 3b-2b5, for the run start's delivery rounds), so its flag return
    // returns none.
    for (const [declaration, head] of [
      [
        "export function setDocOwner(",
        "): readonly string[] {\n  if (!ownershipEnabled()) return [];\n",
      ],
      ["export function onDocumentClosed(", "): void {\n  if (!ownershipEnabled()) return;\n"],
      [
        "export function reOweTandemWork(",
        "): string[] {\n  if (!ownershipEnabled()) return [];\n",
      ],
    ] as const) {
      const body = functionBody(declaration);
      const open = body.indexOf(head.slice(0, head.indexOf("\n") + 1));
      expect(open, declaration).toBeGreaterThan(-1);
      // The first statement of the function is the flag return.
      expect(body.slice(open).startsWith(head), declaration).toBe(true);
      expect(body.match(/\bhandOver\(documentId\)/g), declaration).toHaveLength(1);
      // One synchronous step with the ownership change (R1.6).
      expect(body).not.toMatch(/\bawait\b|\basync\b|\.then\(/);
    }
    // The run start reaches it through the re-owe, in the same synchronous step.
    const runStart = functionBody("export function noteTandemRunStart(");
    expect(runStart).toMatch(/^[^\n]*\{\n {2}if \(!ownershipEnabled\(\)\) return;\n/);
    expect(runStart.match(/\breOweTandemWork\(\)/g)).toHaveLength(1);
    expect(runStart).not.toMatch(/\bawait\b|\basync\b|\.then\(/);
    const handOver = functionBody("function handOver(documentId: string): void {");
    expect(handOver).toContain("inboxHandover(documentId);");
    expect(handOver).not.toMatch(/\bawait\b|\basync\b|\.then\(/);
    // It runs after the entry is written or deleted, never before.
    const set = functionBody("export function setDocOwner(");
    expect(set.indexOf("ownerByDoc.set(documentId,")).toBeLessThan(
      set.indexOf("handOver(documentId)"),
    );
    expect(set.indexOf("ownerByDoc.delete(documentId)")).toBeLessThan(
      set.indexOf("handOver(documentId)"),
    );
    const closed = functionBody("export function onDocumentClosed(");
    expect(closed.indexOf("ownerByDoc.delete(documentId)")).toBeLessThan(
      closed.indexOf("handOver(documentId)"),
    );
  });

  /**
   * Each line of the ownership module on which the identifier `handoverSeq` is used
   * as the map (not as a property name, such as the snapshot's key), trimmed.
   */
  function handoverSeqUses(): string[] {
    const file = ts.createSourceFile("ownership.ts", ownership, ts.ScriptTarget.Latest, true);
    const lines = ownership.split("\n");
    const uses: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === "handoverSeq") {
        const parent = node.parent;
        const isKey =
          (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) &&
          parent.name === node;
        if (!isKey) {
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          uses.push(lines[line].trim());
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return uses;
  }

  it("only a handover writes handoverSeq (and the test setter)", () => {
    expect(ownership.match(/\bhandoverSeq\.set\(/g)).toHaveLength(2);
    expect(functionBody("function handOver(documentId: string): void {")).toContain(
      "handoverSeq.set(documentId, seqSource());",
    );
    expect(functionBody("export function setHandoverSeqForTests(")).toContain("handoverSeq.set(");
    // One reader (the notice-rule PR): a poll scope's `settledThrough`, inside
    // this module, and nothing else in it or anywhere.
    expect(ownership.match(/\bhandoverSeq\.(get|has|forEach|keys|values|entries)\(/g)).toEqual([
      "handoverSeq.get(",
    ]);
    // Every use of the map, by the AST (comments are not identifiers), with
    // the line it sits on (#2420 review, R9.7): a spread, `new Map(...)`, a
    // `.size`, passing it along, or any other read than `settledThrough`'s,
    // the snapshot's spread and the reset's `clear()` adds a line here.
    expect(handoverSeqUses()).toEqual([
      "export const handoverSeq = new Map<string, number>();",
      "handoverSeq.set(documentId, seqSource());",
      "settledThrough: (documentId) => handoverSeq.get(documentId) ?? 0,",
      "handoverSeq: [...handoverSeq],",
      "handoverSeq.set(documentId, seq);",
      "handoverSeq.clear();",
    ]);
    expect(ownership).toContain(
      "settledThrough: (documentId) => handoverSeq.get(documentId) ?? 0,",
    );
    // The map's file, its one reader (`gates.ts`), the snapshot and reset
    // (`test-seams.ts`), and two type files that name it in comments. Nothing
    // outside the directory names it.
    expect(filesNaming(/\bhandoverSeq\b/)).toEqual([
      "src/server/ownership/decision-types.ts",
      "src/server/ownership/gates.ts",
      "src/server/ownership/state.ts",
      "src/server/ownership/test-seams.ts",
      "src/server/ownership/types.ts",
    ]);
    expect(namedInsideOwnership("handoverSeq")).toEqual([
      "src/server/ownership/gates.ts",
      "src/server/ownership/state.ts",
      "src/server/ownership/test-seams.ts",
    ]);
  });

  it("a document id holds no colon, so a ledger key's document prefix is exact", () => {
    for (const filePath of [
      "C:\\Users\\me\\notes:draft.md",
      "upload://scratchpad/123e4567-e89b-12d3-a456-426614174000/Scratchpad.md",
      "/home/me/a:b/c:d.md",
      "\\\\server\\share\\x:y.txt",
    ]) {
      expect(docIdFromPath(filePath), filePath).toMatch(/^[a-z0-9-]+$/);
    }
  });
});

describe("no server log line prints a raw session id", () => {
  /**
   * Under the flag every `Mcp-Session-Id` and Claude session id a server log
   * line prints goes through `sessionIdForLog`
   * (ownership design §11.1). This walks every `console.*` call in the files
   * that log them and fails on a template span that interpolates an id-shaped
   * name unwrapped. The exemptions are reviewed: each prints no id.
   */
  const FILES = [
    "src/server/mcp/server.ts",
    "src/server/mcp/transport-registry.ts",
    // Every file of the directory, from the tree: a `console.*` added to any
    // of them is scanned without being listed.
    ...OWNERSHIP_FILES,
    // Every file under the launcher, at any depth, from the tree: the supervisor is a
    // directory since tech-debt D4 step 1, and a file moved out of it is scanned unlisted.
    ...[...SRC_FILES.keys()].filter((file) => file.startsWith("src/server/launcher/")).sort(),
  ];
  it("the launcher's files are in the scan, the supervisor's among them", () => {
    for (const file of [...SUPERVISOR_FILES, "src/server/launcher/child-streams.ts"]) {
      expect(FILES, file).toContain(file);
    }
  });
  const ID_SHAPED = /(?:^|[^A-Za-z])(?:[a-z]*[sS]essionId|clientId|ownerId|sid|id)\b/;
  const WRAPPED = /^sessionIdForLog\(/;
  const SUPERVISOR_SPAN_FLOOR = 40;

  it("every id-shaped interpolation in a console call is wrapped", () => {
    const naked: string[] = [];
    let spans = 0;
    // The supervisor's own share, with its own floor: the overall floor is met by the other
    // files alone, so it would not notice the supervisor's files leaving the scan.
    let supervisorSpans = 0;
    for (const file of FILES) {
      const text = SRC_FILES.get(file) as string;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, inConsole: boolean): void => {
        const isConsole =
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "console";
        const inside = inConsole || isConsole;
        if (inside && ts.isTemplateSpan(node)) {
          spans++;
          if (SUPERVISOR_FILES.includes(file)) supervisorSpans++;
          const expr = node.expression.getText(sf);
          // A span holding a nested template is judged by the nested spans,
          // which this walk visits on its own.
          let nested = false;
          node.expression.forEachChild(function find(n): void {
            if (ts.isTemplateExpression(n)) nested = true;
            else n.forEachChild(find);
          });
          if (!nested && ID_SHAPED.test(expr) && !WRAPPED.test(expr)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
            naked.push(`${file}:${line + 1} \${${expr}}`);
          }
        }
        ts.forEachChild(node, (child) => visit(child, inside));
      };
      visit(sf, false);
    }
    expect(spans).toBeGreaterThan(20);
    expect(supervisorSpans).toBeGreaterThan(SUPERVISOR_SPAN_FLOOR);
    expect(naked).toEqual([]);
  });
});

describe("the identity headers stay out of CORS (ownership design §11.1)", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await closeMcpSession();
    if (server) await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
  });

  it("/api allows only Content-Type as a request header, and /mcp grants no origin", async () => {
    const port = await allocPort();
    server = await startMcpServerHttp(port, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const api = await fetch(`${base}/api/open`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        // PR 3a: the owner handle header is not granted either.
        "Access-Control-Request-Headers":
          "x-tandem-client-id, x-claude-session-id, x-tandem-owner-handle",
      },
    });
    await api.text();
    expect(api.headers.get("access-control-allow-headers")).toBe("Content-Type");
    const mcp = await fetch(`${base}/mcp`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "x-tandem-client-id",
      },
    });
    await mcp.text();
    expect(mcp.headers.get("access-control-allow-origin")).toBeNull();
    expect(mcp.headers.get("access-control-allow-headers")).toBeNull();
  });
});

describe("an ownerId is never published (ADR-054; OwnerRecord.ownerId)", () => {
  // An ownerId carries a raw header value (an `Mcp-Session-Id` is a bearer
  // value for its transport), so whatever a person or another session sees
  // names the record by its label. The files that may mention `ownerId` at all
  // are the identity plumbing; a new one (PR 5's `broadcastOpenDocs`, a
  // diagnostics route) joins this list only after review shows it publishes
  // the label instead.
  it("only the identity plumbing mentions ownerId in src", () => {
    const files = [...SRC_FILES]
      .filter(([f]) => /\.(ts|svelte)$/.test(f))
      .filter(([, src]) => /\bownerId\b/.test(src))
      .map(([f]) => f)
      .sort();
    // `owned-op.ts` (PR 1c) is the one tool-side file that reads
    // `caller.ownerId`; every refusal it builds carries the holder's label and
    // display kind (`ownership-enforcement.test.ts` checks each envelope).
    // `codex-wake/` asks what is waiting for one session, by its owner id; the
    // id goes to no command, log line or route (`codex-wake/http.test.ts`).
    // `connected-client.ts` groups transports by it and answers a closed label (#2455).
    // ADR-060: the two managed-agent files compare a document's owner with the `tandem` record.
    expect(files).toEqual([
      "src/server/acp/server-wiring.ts",
      "src/server/acp/unanswered.ts",
      "src/server/codex-wake/index.ts",
      "src/server/codex-wake/session.ts",
      "src/server/codex-wake/waiting.ts",
      "src/server/codex-wake/waker.ts",
      "src/server/mcp/owned-op.ts",
      "src/server/mcp/response.ts",
      "src/server/mcp/server.ts",
      "src/server/mcp/transport-registry.ts",
      "src/server/ownership/changes.ts",
      "src/server/ownership/decision-types.ts",
      "src/server/ownership/decisions.ts",
      "src/server/ownership/gates.ts",
      "src/server/ownership/lifecycle.ts",
      "src/server/ownership/published.ts",
      "src/server/ownership/records.ts",
      "src/server/ownership/seams.ts",
      "src/server/ownership/standing.ts",
      "src/server/ownership/start-or-wake.ts",
      "src/server/ownership/state.ts",
      "src/server/ownership/test-seams.ts",
      "src/server/ownership/types.ts",
      "src/server/sessions/caller.ts",
      "src/server/sessions/connected-client.ts",
      "src/server/sessions/context.ts",
    ]);
  });
});

describe("the inbox's door into ownership (the scope PR)", () => {
  const filesNaming = (pattern: RegExp) =>
    [...SRC_FILES]
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort();

  it("the stuck-write release's clock is read only by the ownership module", () => {
    // Recorded in the queue, read only in the ownership module (the brief's amendment 3).
    expect(filesNaming(/\bdocOpBusySince\b/)).toEqual([
      "src/server/ownership/standing.ts",
      "src/server/sessions/doc-op-queue.ts",
    ]);
    expect(filesNaming(/\bdocOpWaitLimitMs\b/)).toEqual([
      "src/server/ownership/decisions.ts",
      "src/server/ownership/standing.ts",
      "src/server/sessions/doc-op-queue.ts",
    ]);
  });

  it("only the inbox handler reaches the poll scope and its claim, and Codex's wake its reads", () => {
    // Any other importer would get a claim path that bypasses the inbox
    // commit's rules (claims only after validation and the ledger commits).
    // `codex-wake/waiting.ts` asks a scope whose work is waiting, and may
    // only read from it.
    const waiting = stripComments(SRC_FILES.get("src/server/codex-wake/waiting.ts") as string);
    expect(waiting.match(/\binboxOwnership\b/g)).toHaveLength(2);
    expect(waiting).toContain("const scope = inboxOwnership.begin(");
    expect(new Set([...waiting.matchAll(/\bscope\.(\w+)/g)].map((m) => m[1]))).toEqual(
      new Set(["scoped", "scopeOf", "chatScopeOf"]),
    );
    expect(filesNaming(/\binboxOwnership\b/)).toEqual([
      "src/server/codex-wake/waiting.ts",
      "src/server/inbox/chat.ts",
      "src/server/inbox/types.ts",
      "src/server/inbox/waiting.ts",
      "src/server/mcp/inbox-tools.ts",
      "src/server/ownership/gates.ts",
      "src/server/ownership/standing.ts",
      "src/server/ownership/types.ts",
    ]);
    // (`decision-types.ts` names the first in a comment on the check's type.)
    expect(filesNaming(/\bsetInboxClaimCheckForTests\b/)).toEqual([
      "src/server/ownership/decision-types.ts",
      "src/server/ownership/gates.ts",
    ]);
    expect(filesNaming(/\bsetInboxScopeReadForTests\b/)).toEqual(["src/server/ownership/gates.ts"]);
    for (const hook of ["setInboxClaimCheckForTests", "setInboxScopeReadForTests"]) {
      expect(namedOutsideOwnership(hook), hook).toEqual([]);
    }
    expect(filesNaming(/\bsetInboxResponseCorruptorForTests\b/)).toEqual([
      "src/server/inbox/state.ts",
    ]);
    expect(filesNaming(/"poll-claim"/)).toEqual([
      "src/server/ownership/gates.ts",
      "src/server/ownership/standing.ts",
      "src/server/ownership/types.ts",
    ]);
  });
});

describe("the chat side's seams are wired in a running server (the chat owners PR, R2.2)", () => {
  // Each is a seam that answers "nothing" when unwired (no message handled,
  // none on any document, no row, a re-owe that writes nothing, a delete
  // that tells nobody), so every unit test passes without the wiring.
  // `main()` cannot be run in a unit test, so the calls are pinned from
  // source, as the two above are. `ownership-chat.test.ts` wires the same
  // expressions against the real inbox and calls each member.
  const index = SRC_FILES.get("src/server/index.ts") as string;
  const filesNaming = (pattern: RegExp) =>
    [...SRC_FILES]
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort();
  const beforeBothBranches = (line: string) => {
    expect(index.split("\n").filter((l) => l === line)).toHaveLength(1);
    const wired = index.indexOf(line);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
  };

  it("index.ts wires the chat side once, as a statement of main(), before either transport branch", () => {
    beforeBothBranches("  setOwnershipChatSide(ownershipChatSide);");
    expect(index.match(/setOwnershipChatSide\(/g)).toHaveLength(1);
    expect(filesNaming(/\bsetOwnershipChatSide\(/)).toEqual([
      "src/server/index.ts",
      "src/server/ownership/seams.ts",
    ]);
    // (A comment in the ownership module names it in backticks.)
    // `codex-wake/waiting.ts` reads what chat is owed; it wires nothing.
    expect(filesNaming(/\bownershipChatSide\b(?!`)/)).toEqual([
      "src/server/codex-wake/waiting.ts",
      "src/server/inbox/chat-settle.ts",
      "src/server/index.ts",
    ]);
  });

  it("the chat side's members are synchronous, and no inbox file reads a flag", () => {
    const chatSettle = SRC_FILES.get("src/server/inbox/chat-settle.ts") as string;
    const start = chatSettle.indexOf("export const ownershipChatSide = Object.freeze({");
    expect(start).toBeGreaterThan(-1);
    const body = chatSettle.slice(start, chatSettle.indexOf("\n});\n", start));
    for (const member of [
      "handledKeys()",
      "messagesOn(documentId: string)",
      "message(key: string)",
      "reOwe(keys: readonly string[])",
      "owedToFreshReader()",
    ]) {
      expect(body, member).toContain(member);
    }
    expect(body).not.toMatch(/\basync\b|\bawait\b|\.then\(/);
    expect(chatSettle.indexOf("function reOweChat(")).toBeGreaterThan(-1);
    const reOwe = chatSettle.slice(
      chatSettle.indexOf("function reOweChat("),
      chatSettle.indexOf("\n}\n", chatSettle.indexOf("function reOweChat(")),
    );
    expect(reOwe).not.toMatch(/\basync\b|\bawait\b|\.then\(/);
    // One server-origin transaction (Critical Rule 2), and no push.
    expect(reOwe.match(/withInternal\(/g)).toHaveLength(1);
    expect(reOwe).not.toMatch(/withMcp|withBrowser|transact\(|pushEvent/);
    expect(inboxFilesMatching(/ownership-flag|ownershipEnabled/)).toEqual([]);
  });

  it("index.ts wires the deletion listener once, as a statement of main(), before either transport branch", () => {
    beforeBothBranches("  setChatRowsDeletedListener(forgetChatMessageOwners);");
    expect(filesNaming(/\bsetChatRowsDeletedListener\(/)).toEqual([
      "src/server/chat-row-deletions.ts",
      "src/server/index.ts",
    ]);
    expect(filesNaming(/\bforgetChatMessageOwners\b/)).toEqual([
      "src/server/index.ts",
      "src/server/ownership/records.ts",
      "src/server/ownership/state.ts",
    ]);
  });

  it("index.ts wires the client-write undo once, before either transport branch and before Hocuspocus starts (the posts PR, R4.5; security review L2)", () => {
    beforeBothBranches("  setChatClientWritesUndone(undoClientChatWrites);");
    const wired = index.indexOf("  setChatClientWritesUndone(undoClientChatWrites);");
    expect(wired).toBeLessThan(index.indexOf("startHocuspocus(wsPort)"));
    // #2360: the boot restore reads it (the CTRL `settles` strip and the
    // envelope trust), so it is wired before either restore runs.
    const ctrlRestore = index.indexOf("await restoreCtrlSession()");
    const docRestore = index.indexOf("await restoreOpenDocuments(");
    expect(ctrlRestore).toBeGreaterThan(-1);
    expect(docRestore).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(ctrlRestore);
    expect(wired).toBeLessThan(docRestore);
    expect(filesNaming(/\bsetChatClientWritesUndone\(/)).toEqual([
      "src/server/chat-client-writes.ts",
      "src/server/index.ts",
    ]);
    // (The seam's docblock names it.)
    expect(filesNaming(/\bundoClientChatWrites\b/)).toEqual([
      "src/server/chat-client-writes.ts",
      "src/server/index.ts",
      "src/server/mcp/document-service.ts",
      "src/server/ownership/records.ts",
      "src/server/ownership/types.ts",
    ]);
    // The seam imports nothing; the observer and the undo never name the
    // ownership module or the flag.
    const seam = SRC_FILES.get("src/server/chat-client-writes.ts") as string;
    expect(seam).not.toMatch(/^import /m);
    for (const file of [
      "src/server/events/observers/ctrl-chat.ts",
      "src/server/events/observers/chat-client-undo.ts",
    ]) {
      expect(ownershipImportsOf(file), file).toEqual([]);
    }
  });

  it("the carried-over capture and the pending drop run after restoreCtrlDoc, inside restoreCtrlSession (review round 1, item 1)", () => {
    const service = SRC_FILES.get("src/server/mcp/document-service.ts") as string;
    const fn = service.slice(
      service.indexOf("export async function restoreCtrlSession("),
      service.indexOf("\n}\n", service.indexOf("export async function restoreCtrlSession(")),
    );
    const restored = fn.indexOf("restoreCtrlDoc(ctrlDoc, saved);");
    expect(restored).toBeGreaterThan(-1);
    expect(fn.indexOf("captureCarriedOverChat(")).toBeGreaterThan(restored);
    expect(fn.indexOf("dropPendingUpdates(ctrlDoc)")).toBeGreaterThan(restored);
    expect(service.match(/captureCarriedOverChat\(/g)).toHaveLength(1);
  });

  it("each chat-side delete path tells the seam, and neither imports the ownership module", () => {
    const observer = SRC_FILES.get("src/server/events/observers/ctrl-chat.ts") as string;
    const manager = SRC_FILES.get("src/server/session/manager.ts") as string;
    expect(observer).toContain("noteChatRowsDeleted(deleted);");
    // Before the origin skip, so every origin's delete is told.
    expect(observer.indexOf("noteChatRowsDeleted(deleted);")).toBeLessThan(
      observer.indexOf("if (shouldSkipChannel(txn.origin)) return;"),
    );
    const clear = manager.slice(
      manager.indexOf("export async function clearCtrlChatDurably("),
      manager.indexOf("\n}\n", manager.indexOf("export async function clearCtrlChatDurably(")),
    );
    expect(clear).toContain("noteChatRowsDeleted(capturedIds);");
    expect(filesNaming(/\bnoteChatRowsDeleted\(/)).toEqual([
      "src/server/chat-row-deletions.ts",
      "src/server/events/observers/ctrl-chat.ts",
      "src/server/session/manager.ts",
    ]);
    // Neither file imports a file of the ownership directory or the flag,
    // asked of the resolved import graph (a specifier's spelling cannot hide it).
    for (const file of [
      "src/server/events/observers/ctrl-chat.ts",
      "src/server/session/manager.ts",
    ]) {
      expect(ownershipImportsOf(file), file).toEqual([]);
    }
    // The delete arm fills the list it hands the seam.
    const arm = observer.slice(
      observer.indexOf("const deleted: string[] = [];"),
      observer.indexOf("noteChatRowsDeleted(deleted);"),
    );
    expect(arm).toMatch(/change\.action === "delete"[\s\S]*deleted\.push\(key\)/);
    const seam = SRC_FILES.get("src/server/chat-row-deletions.ts") as string;
    expect(seam).not.toMatch(/^import /m);
  });

  it("the reply's claim is a named unqueued change, and only the ownership module names its cause", () => {
    expect(filesNaming(/"reply-claim"/)).toEqual([
      "src/server/ownership/gates.ts",
      "src/server/ownership/standing.ts",
      "src/server/ownership/types.ts",
    ]);
    const queue = SRC_FILES.get("src/server/sessions/doc-op-queue.ts") as string;
    expect(queue).toContain("a claim made by an accepted `tandem_reply`");
  });

  it("a post's claim is a named unqueued change too, and only the ownership module names its cause (review round 1, item 13)", () => {
    expect(filesNaming(/"post-claim"/)).toEqual([
      "src/server/ownership/gates.ts",
      "src/server/ownership/standing.ts",
      "src/server/ownership/types.ts",
    ]);
    const queue = SRC_FILES.get("src/server/sessions/doc-op-queue.ts") as string;
    expect(queue).toContain("a claim made by an accepted chat post");
    expect(queue).toContain("cause\n * `post-claim`");
    expect(queue).toContain("Six run where they are");
  });
});

describe("Tandem's Claude's presence has one writer per field (#2358 PR 3b-1, R2.9)", () => {
  /**
   * Presence (R2.1) is recomputed only when a field it reads is written
   * through its setter, which marks presence dirty. A raw write anywhere else
   * (`lastError = "spawn-failed"` in a new path, say) passes every behavioural
   * case that does not reach that path, and leaves presence stale there. So
   * every assignment to each field — plain, compound, `++`/`--`, destructuring
   * or parenthesised — is found over the syntax trees of the supervisor's files, and must
   * sit inside that field's setter. The one named exception (Ruling H) is
   * `status()`'s `cli-unusable` clear, exactly one `lastError = undefined`
   * there. A field is `sup.<name>` since the split (tech-debt D4 step 1): the
   * supervisor's state is one object every function is handed. A write through
   * another name for that object (an alias, `sup["lastError"]`) is refused for
   * every state field by `launcher/supervisor-module-layers.test.ts`.
   *
   * What this pin cannot see (review round 1, item 7): a write as the head of
   * a `for (x of …)` or `for (x in …)` loop; a setter that calls
   * `markPresenceDirty` only conditionally (the check below is that the call
   * appears in the setter's body, not that it always runs); and a raw write
   * inside a nested function within the field's own setter, which is counted
   * as the setter's. Each is a review matter: none is a shape this file uses.
   */
  const SETTERS: Record<string, string> = {
    lastError: "setLastError",
    breakerTripped: "setBreakerTripped",
    configured: "setConfigured",
    restartTimer: "setRestartTimer",
    launching: "setLaunching",
    lastRunBound: "setLastRunBound",
    standby: "setStandby",
  };

  function writesOutsideSetters(
    sources: ReadonlyMap<string, string> = SUPERVISOR_SOURCES,
  ): string[] {
    return [...sources].flatMap(([file, text]) => writesOutsideSettersIn(file, text));
  }

  function writesOutsideSettersIn(file: string, text: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const where = supervisorShortName(file);
    const out: string[] = [];
    const enclosingFunction = (node: ts.Node): string | undefined => {
      for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
      }
      return undefined;
    };
    /** State fields a write targets: `sup.x`, `(sup.x)`, `[sup.x] = …`, `({ k: sup.x } = …)`. */
    const targets = (node: ts.Expression): ts.Expression[] => {
      if (ts.isParenthesizedExpression(node)) return targets(node.expression);
      if (stateField(node) !== null) return [node];
      if (ts.isArrayLiteralExpression(node)) {
        return node.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : targets(e)));
      }
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.flatMap((p) =>
          ts.isPropertyAssignment(p) ? targets(p.initializer) : [],
        );
      }
      return [];
    };
    const record = (target: ts.Expression) => {
      const field = stateField(target) as string;
      const setter = SETTERS[field];
      if (setter === undefined) return;
      const fn = enclosingFunction(target);
      if (fn === setter) return;
      const line = sf.getLineAndCharacterOfPosition(target.getStart()).line + 1;
      out.push(`${field} written in ${where}/${fn ?? "(top level)"} at line ${line}`);
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        for (const id of targets(node.left)) record(id);
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        for (const id of targets(node.operand)) record(id);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  it("each field is assigned only inside its setter, but for status()'s one cli-unusable clear", () => {
    expect(writesOutsideSetters()).toEqual([
      `lastError written in api/status at line ${statusClearLine()}`,
    ]);
    // Every setter exists, once, and marks presence dirty.
    for (const setter of Object.values(SETTERS)) {
      expect(supervisorFunction(setter), setter).toContain("markPresenceDirty(sup);");
    }
  });

  it("the pin is not vacuous: a planted raw write outside a setter is found", () => {
    const FLAGS = "src/server/launcher/supervisor/flags.ts";
    const text = SRC_FILES.get(FLAGS) as string;
    const head =
      "export function recordStartThrow(sup: SupervisorState, err: unknown, label: string): void {\n";
    const planted = text.replace(
      head,
      `${head}  sup.lastError = "spawn-failed";\n  [sup.breakerTripped] = [true];\n  (sup.launching)++;\n  ({ timer: sup.restartTimer } = { timer: null });\n`,
    );
    expect(planted).not.toBe(text);
    const found = writesOutsideSetters(new Map([[FLAGS, planted]]));
    expect(found.map((w) => w.split(" at line ")[0]).sort()).toEqual([
      "breakerTripped written in flags/recordStartThrow",
      "lastError written in flags/recordStartThrow",
      "launching written in flags/recordStartThrow",
      "restartTimer written in flags/recordStartThrow",
    ]);
    // And in a file the list of setters has never heard of: the scan is of every file.
    expect(
      writesOutsideSetters(
        new Map([
          [
            "src/server/launcher/supervisor/new.ts",
            "function f(sup: S) {\n  sup.standby = undefined;\n}\n",
          ],
        ]),
      ),
    ).toEqual(["standby written in new/f at line 2"]);
  });

  function statusClearLine(): number {
    const text = SRC_FILES.get("src/server/launcher/supervisor/api.ts") as string;
    const at = text.indexOf('sup.lastError === "cli-unusable" &&');
    expect(at).toBeGreaterThan(-1);
    const clear = text.indexOf("sup.lastError = undefined;", at);
    expect(clear).toBeGreaterThan(at);
    return text.slice(0, clear).split("\n").length;
  }

  // Matches any of the three pending-state terms the pin below keeps out of
  // `recomputePresence`.
  const PENDING_STATE_TERMS = /messageStartQueued|passesQueued|restartPending\(/;

  it("R2.1 (v) and Ruling A: a restart underway is exactly restartTimer or launching, never messageStartQueued or restartPending()", () => {
    // Not reachable at the exact moment through the public API (a message
    // start's queued flag outlives `launching` by a microtask), so pinned here:
    // presence's (v) reads these three fields and nothing else.
    const body = supervisorFunction("recomputePresence", { comments: true });
    expect(body).toContain(
      "const noError = sup.lastError === undefined || sup.restartTimer !== null || sup.launching > 0;",
    );
    // Nor a start pass in flight (3b-2b1a): a start-or-wake-only pass is not a
    // restart under way.
    expect(body).not.toMatch(PENDING_STATE_TERMS);
  });

  it("the pending-state pin is not vacuous: each term is declared under its name, and a planted read is found (3b-2b1b-R0, R0.1)", () => {
    // The positive anchor: a rename of any of the three in the supervisor fails
    // here rather than leaving the negative match above passing vacuously. On
    // the comment-stripped source, so a comment quoting a declaration cannot
    // stand in for it after a rename. The two flags are fields of the state
    // object (`state.ts`), declared once each.
    const state = stripComments(SRC_FILES.get("src/server/launcher/supervisor/state.ts") as string);
    expect(state).toContain("\n  passesQueued = 0;\n");
    expect(state).toContain("\n  messageStartQueued = false;\n");
    expect(supervisorCodeNoComments()).toContain("function restartPending(sup: SupervisorState)");
    // And the regex finds each term once it is read in the body.
    const body = supervisorFunction("recomputePresence", { comments: true });
    const anchor = "const noError = sup.lastError === undefined";
    expect(body).toContain(anchor);
    for (const read of [
      "if (sup.messageStartQueued) return;",
      "if (sup.passesQueued > 0) return;",
      "if (restartPending(sup)) return;",
    ]) {
      const planted = body.replace(anchor, `${read}\n    ${anchor}`);
      expect(planted, read).not.toBe(body);
      expect(planted, read).toMatch(PENDING_STATE_TERMS);
    }
  });

  it("the seam's diagnosticsForTests is read by no src file but its definition (review round 1, item 9)", () => {
    const readers = [...SRC_FILES.entries()]
      .filter(([, text]) => text.includes("diagnosticsForTests"))
      .map(([file, text]) => [file, text.match(/diagnosticsForTests/g)?.length ?? 0] as const);
    // Declared on `TandemPresenceSeam` (supervisor-options.ts, a file of
    // declarations only, pinned below) and defined on the seam object in
    // supervisor.ts: one mention each. A route, tool or log line reading it
    // would add a mention here or a file below.
    expect(readers.sort()).toEqual([
      ["src/server/launcher/supervisor-options.ts", 1],
      ["src/server/launcher/supervisor.ts", 1],
    ]);
  });

  it("R2.8's order: noteOwnerHandleBind records the transport's bind synchronously after confirmBind", () => {
    // The run start is a microtask queued in `onFirstBind`, which `confirmBind`
    // calls; it sees the transport as bound only because nothing awaits between
    // `confirmBind` and `entry.boundSpawn = …` (behavioural cover:
    // owner-handle-chain.test.ts, the R2.8 case).
    const server = SRC_FILES.get("src/server/mcp/server.ts") as string;
    expect(server).toMatch(
      /confirmBind\(candidate, sessionId\)\) \{\n {4}entry\.boundSpawn = candidate\.serial;/,
    );
    const fn = server.slice(server.indexOf("function noteOwnerHandleBind("));
    expect(fn.slice(0, fn.indexOf("\n}\n"))).not.toMatch(/\bawait\b/);
  });
});

describe("the supervisor's start-or-wake and requestWake are wired from ownership, each through one sink (#2358 PR 3b-2a, R2.8; 3b-2b1c-a; 3b-2b4b)", () => {
  // Token-level, not a
  // call regex: a `.startOrWake(` regex misses an optional call (`?.`), a
  // reference passed on without being called, bracket access and a
  // destructuring (including in a parameter), all of which name the token.
  // Every file of the supervisor: its entry and its directory (tech-debt D4 step 1).
  const SUPERVISOR = SUPERVISOR_FILES;
  // The supervisor's options and public types, moved out of supervisor.ts
  // (tech-debt plan D4 step 0). They name the entry points as members of
  // interfaces, and the test below holds them to declarations only, so
  // leaving the one that names a token out of its "who names this" list
  // hides no caller.

  it("the supervisor's two declaration files hold no code that could call anything", () => {
    // Everything in them is an interface, a type alias, a constant set of
    // strings, or one of the two error classes, whose only statements are a
    // `super(...)` call and assignments to `this`.
    for (const file of [SUPERVISOR_OPTIONS, SUPERVISOR_TYPES]) {
      const sf = ts.createSourceFile(
        file,
        SRC_FILES.get(file) as string,
        ts.ScriptTarget.Latest,
        true,
      );
      const calls: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls.push(node.getText());
        if (
          ts.isFunctionDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node)
        ) {
          calls.push(`function ${node.getText().slice(0, 40)}`);
        }
        if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
          calls.push(`member ${node.getText().slice(0, 40)}`);
        }
        if (ts.isTaggedTemplateExpression(node) || ts.isClassStaticBlockDeclaration(node)) {
          calls.push(`runs ${node.getText().slice(0, 40)}`);
        }
        // Nothing callable comes in or is passed on: every import is of types,
        // and nothing is re-exported from another module.
        if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true) {
          calls.push(`runtime ${node.getText()}`);
        }
        if (ts.isExportDeclaration(node)) calls.push(`re-export ${node.getText()}`);
        ts.forEachChild(node, visit);
      };
      visit(sf);
      const allowed = file === SUPERVISOR_OPTIONS ? /^new Set<StartOrWakeCause>\(/ : /^super\(/;
      expect(
        calls.filter((c) => !allowed.test(c)),
        file,
      ).toEqual([]);
    }
  });

  // ADR-060: Tandem runs one of two agents, so every question ownership asks its
  // own agent goes through the agent seam, which picks the selected one per call.
  const SEAM = "src/server/acp/agent-seam.ts";
  const seam = stripComments(SRC_FILES.get(SEAM) as string);

  it("outside the supervisor only the agent seam names requestWake, in ownership's wake sink; only the two agents' setups name the waiting decision", () => {
    // 3b-2b4b: the run start's wake. The supervisor's writer asks the licence
    // (`requestWakeOnSpawn`, pinned in ai-surface-inventory-claims.test.ts),
    // so a caller outside it needs none of its own (Critical Rule 9).
    expect(filesMentioning("requestWake", [...SUPERVISOR, SUPERVISOR_TYPES])).toEqual([SEAM]);
    expect(seam).toContain("  else claude?.requestWake?.();");
    expect(seam).toContain("  setRequestWakeSink(requestWake);");
    expect(namedOutsideOwnership("setRequestWakeSink")).toEqual([SEAM]);
    const own = ownershipCodeNoComments();
    // The declaration, the setter's and the reset's assignments, one call.
    expect(own.match(/\brequestWakeSink\s*=(?!=)/g)).toHaveLength(2);
    expect(own.match(/\brequestWakeSink\(\)/g)).toHaveLength(1);
    // Covers `index.ts`'s `createSupervisor` options however they are built
    // (a literal, an object built first, a spread).
    expect(filesMentioning("workWaiting", [...SUPERVISOR, SUPERVISOR_OPTIONS])).toEqual([
      "src/server/acp/server-wiring.ts",
      "src/server/acp/supervisor.ts",
      "src/server/acp/wake.ts",
      "src/server/index.ts",
    ]);
  });

  it("startOrWake outside the supervisor is the agent seam's sink and the ownership module's own function: its definition and three bare calls", () => {
    expect(filesMentioning("startOrWake", [...SUPERVISOR, SUPERVISOR_TYPES])).toEqual([
      SEAM,
      "src/server/ownership/changes.ts",
      "src/server/ownership/start-or-wake.ts",
    ]);
    expect(seam).toContain("  else claude?.startOrWake?.(cause);");
    const text = ownershipCodeNoComments();
    const sites = [...text.matchAll(/\bstartOrWake\b/g)].map((m) => {
      const before = text.slice(0, m.index).trimEnd();
      return {
        prev: before.slice(-1),
        next: text.slice(m.index + "startOrWake".length).slice(0, 1),
      };
    });
    // Every site is a bare call or the definition: followed by `(` (so never
    // a destructured name or a reference passed on) and not preceded by `.`
    // or `[` (so never a member or bracket access, `?.` included).
    // 3b-2b2 added the lapse's re-ask, the third bare call.
    expect(sites).toHaveLength(4);
    for (const site of sites) {
      expect(site.next).toBe("(");
      expect([".", "["]).not.toContain(site.prev);
    }
    expect(text).toMatch(
      // 3b-2b5: it answers whether the sink was called.
      /export function startOrWake\(cause: WakeCause, admit\?: \(\) => boolean\): boolean \{/,
    );
    // R5's one call (3b-2b1c-b): no admit without a change.
    expect(text).toContain(
      'startOrWake("message-owner", change === undefined ? undefined : admit);',
    );
    expect(text).toMatch(/\bif \(startOrWake\(cause\) && leavesRecord\)/);
    expect(text).toContain('startOrWake("departure");');
  });
});

describe("the document forward (#2358 PR 3b-2b1c-a)", () => {
  const index = SRC_FILES.get("src/server/index.ts") as string;
  // Re-declared from the chat-side describe above (local there), not lifted.
  const beforeBothBranches = (line: string) => {
    expect(index.split("\n").filter((l) => l === line)).toHaveLength(1);
    const wired = index.indexOf(line);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
  };

  it("only the agent seam sets the sink, and index.ts installs the seam once, as a statement of main() before either branch", () => {
    const seam = stripComments(SRC_FILES.get("src/server/acp/agent-seam.ts") as string);
    expect(namedOutsideOwnership("setStartOrWakeSink")).toEqual(["src/server/acp/agent-seam.ts"]);
    // The import and the one call, with a function that reads the agent per call.
    expect(seam.match(/\bsetStartOrWakeSink\b/g)).toHaveLength(2);
    expect(seam).toContain("  setStartOrWakeSink(startOrWake);");
    beforeBothBranches("  acpServer.installAgentSeam();");
  });

  it("index.ts passes the real decision to createSupervisor", () => {
    const text = stripComments(index);
    const start = text.indexOf("createSupervisor({");
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = start + "createSupervisor(".length;
    for (; end < text.length; end++) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    expect(text.slice(start, end)).toContain("workWaiting: tandemWorkWaiting,");
  });

  it("inside the ownership module: the sink's declaration, and exactly two assignments (the setter and the reset)", () => {
    const text = ownershipCodeNoComments();
    expect(text).toContain(
      'let startOrWakeSink: (\n  cause: "document" | "message" | "departure" | "solo-release" | "mode-known",\n) => void =',
    );
    expect(text.match(/\bstartOrWakeSink\s*=(?!=)/g)).toHaveLength(2);
    expect(text.match(/\bsetStartOrWakeSink\b/g)).toHaveLength(1);
  });
});

describe("the message forward (#2358 PR 3b-2b1c-b)", () => {
  const text = ownershipCodeNoComments();
  const fnBody = (name: string) => {
    const start = text.indexOf(`function ${name}(`);
    expect(start, name).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf("\n}\n", start));
  };

  it("the admit: not Tandem's Claude as caller, the departure gate only with no caller and not the user, then the changed key alone", () => {
    const body = fnBody("messageOwnerChanged");
    expect(body).toContain("change.caller !== TANDEM_OWNER_ID");
    // #2358 PR 5a-2: the user's Release or Assign (`byUser`) is not gated.
    expect(body).toContain(
      "(change.byUser === true || change.caller !== undefined || !anotherSessionConnected())",
    );
    expect(body).toContain("tandemChatWaiting((k) => k === change.key)");
    // In the brief's order: the caller, the gate, then the scan.
    expect(body.indexOf("change.caller !== TANDEM_OWNER_ID")).toBeLessThan(
      body.indexOf("anotherSessionConnected()"),
    );
    expect(body.indexOf("anotherSessionConnected()")).toBeLessThan(
      body.indexOf("tandemChatWaiting("),
    );
  });

  it("both sink calls run outside any MCP request context", () => {
    const body = fnBody("startOrWake");
    const calls = [...body.matchAll(/startOrWakeSink\(/g)].map((m) => m.index as number);
    expect(calls).toHaveLength(2);
    for (const at of calls) {
      expect(body.slice(at - "runOutsideMcpContext(() => ".length, at)).toBe(
        "runOutsideMcpContext(() => ",
      );
    }
  });

  it("R6's three sites and the user's: the release loop passes the key, dropChatOwners the key and its caller, setMessageOwner nothing, the controls the key and byUser", () => {
    const calls = [...text.matchAll(/\bmessageOwnerChanged\(([^)]*)\)/g)].map((m) => m[1]);
    // The definition's parameter list, then the three sites, then the
    // user's controls (#2358 PR 5a-2, `wakeForMovedMessages`), then a lapsed
    // holder's close (#2358, the closed document's chat row), a departure as
    // the release loop's.
    expect(calls).toHaveLength(6);
    expect(fnBody("forwardClosedChatAfterUntrack")).toContain(
      "for (const key of keys) if (messageOwnerChanged({ key })) forwarded = true;",
    );
    expect(fnBody("wakeForMovedMessages")).toContain(
      "if (messageOwnerChanged({ key, byUser: true })) forwarded = true;",
    );
    expect(text.match(/byUser: true/g)).toHaveLength(1);
    // 3b-2b5: the release notes whether any key was forwarded, for its rounds.
    expect(fnBody("releaseMessageOwners")).toContain(
      "if (messageOwnerChanged({ key })) forwarded = true;",
    );
    expect(text).toMatch(
      /dropChatOwners: \(out\) => \{[\s\S]*?messageOwnerChanged\(\{ key, caller: callerId \}\);/,
    );
    expect(fnBody("setMessageOwner")).toContain("messageOwnerChanged();");
  });

  it("R3.3 and its one exception (#2358 PR 5a-2): a per-message owner is written only by the check-and-set and by the user's Assign", () => {
    const writes = [...text.matchAll(/\bownerByMessage\.set\(/g)].map((m) => m.index as number);
    expect(writes).toHaveLength(2);
    const check = fnBody("setMessageOwner");
    expect(check).toContain("ownerByMessage.has(key)");
    expect(check).toContain("ownerByMessage.set(key, {");
    // The overwrite: only in the message control's write, origin "assign".
    expect(fnBody("applyMessageControl")).toContain(
      'ownerByMessage.set(key, { ownerId: next, origin: "assign" });',
    );
  });

  it("carried-over messages (Bryan's 'Let Assign own them', 2026-11-23): the check-and-set refuses one, and only the user's Assign ends the status before giving an owner", () => {
    // The check-and-set refuses a carried-over message (the posts PR, R0.1).
    expect(fnBody("setMessageOwner")).toContain(
      "if (!ownershipEnabled() || ownerByMessage.has(key) || carriedOver.has(key)) return false;",
    );
    // Joined only at the boot's capture.
    expect(text.match(/\bcarriedOver\.add\(/g)).toHaveLength(1);
    expect(fnBody("captureCarriedOverChat")).toContain("carriedOver.add(key)");
    // Left only with the row, or by the user's Assign, before its owner is written.
    const deletes = [...text.matchAll(/\bcarriedOver\.delete\(/g)];
    expect(deletes).toHaveLength(2);
    expect(fnBody("forgetChatMessageOwners")).toContain("carriedOver.delete(key);");
    const apply = fnBody("applyMessageControl");
    const ends = apply.indexOf(
      "if (endsCarriedOver && next !== undefined) carriedOver.delete(key);",
    );
    expect(ends).toBeGreaterThan(apply.indexOf("reOweChat([key])"));
    expect(ends).toBeLessThan(apply.indexOf("ownerByMessage.set("));
    // Only the carried-over control passes it.
    expect(text.match(/applyMessageControl\([^)]*\btrue\)/g)).toEqual([
      "applyMessageControl(key, target.ownerId, undefined, true)",
    ]);
  });
});

describe("waiting on a document (#2358 PR 3b-2b1b)", () => {
  const MODULE = "src/server/mcp/inbox-selection.ts";
  const index = SRC_FILES.get("src/server/index.ts") as string;
  // Re-declared from the chat-side describe above (local there), not lifted,
  // so that describe stays as it was.
  const beforeBothBranches = (line: string) => {
    expect(index.split("\n").filter((l) => l === line)).toHaveLength(1);
    const wired = index.indexOf(line);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
  };

  it("the module's imports are exactly R1.2's list (type-only statements marked)", () => {
    const text = SRC_FILES.get(MODULE) as string;
    // Whitespace folded, and a wrapped list's trailing comma dropped (biome
    // wraps the 3b-2b1b-chat schema import).
    const statements = [...text.matchAll(/^import\b[^;]*;/gm)].map((m) =>
      m[0].replace(/\s+/g, " ").replace(/\{ (.*?), \}/, "{ $1 }"),
    );
    expect(statements).toEqual([
      'import type { Annotation, AnnotationReply, ChatMessage } from "../../shared/types.js";',
      // #2460: `replyPrivacyAllows` joins deliberately (the shared privacy predicate).
      'import { isClaudeFacing, replyPrivacyAllows } from "../annotations/projection.js";',
      'import type { ModeState } from "../mode.js";',
      'import { inboxChatMessageSchema, inboxUserReplySchema, userActionSchema } from "./output-schemas.js";',
    ]);
    // Nothing reaches another module any other way (dynamic import, require).
    expect(stripComments(text)).not.toMatch(/\bimport\(|\brequire\(|^export\b[^;]*\bfrom\b/m);
  });

  it("only index.ts installs the probe and names documentWaiting, once, as a statement of main() before either transport branch", () => {
    expect(namedOutsideOwnership("setWaitingProbe")).toEqual(["src/server/index.ts"]);
    expect(filesMentioning("documentWaiting", ["src/server/inbox/waiting.ts"])).toEqual([
      "src/server/index.ts",
    ]);
    // OpenCode's end-of-turn check and Codex's wake ask the rule's inputs directly, for the session it would wake.
    expect(filesMentioning("documentWaitingInput", ["src/server/inbox/waiting.ts"])).toEqual([
      "src/server/acp/unanswered.ts",
      "src/server/codex-wake/waiting.ts",
    ]);
    beforeBothBranches("  setWaitingProbe(documentWaiting);");
    expect(stripComments(index).match(/\bsetWaitingProbe\b/g)).toHaveLength(2);
    // Inside the ownership module: the declaration, the setter and the test
    // reset are its only writes of the probe, and nothing in it calls the setter.
    const ownership = ownershipCodeNoComments();
    expect(ownership).toContain(
      "let waitingProbe: (documentId: string, ownerId: string) => boolean = () => false;",
    );
    expect(ownership.match(/\bwaitingProbe\s*=(?!=)/g)).toHaveLength(2);
    expect(ownership.match(/\bsetWaitingProbe\b/g)).toHaveLength(1);
  });
});

describe("waiting, the chat half and the decision (#2358 PR 3b-2b1b-chat)", () => {
  it("tandemWorkWaiting is named by the two agents' setups (each one's workWaiting) and the ownership module only", () => {
    const setups = ["src/server/acp/server-wiring.ts", "src/server/index.ts"];
    expect(namedOutsideOwnership("tandemWorkWaiting")).toEqual(setups);
    // The positive anchor: the scan sees the definition.
    expect(filesMentioning("tandemWorkWaiting")).toEqual([
      ...setups,
      "src/server/ownership/published.ts",
    ]);
  });

  it("the pure chat rule is reached from the inbox's chat side (inbox/chat-settle.ts) only", () => {
    expect(
      filesMentioning("chatRowsOwedToFreshReader", ["src/server/mcp/inbox-selection.ts"]),
    ).toEqual(["src/server/inbox/chat-settle.ts"]);
  });

  it("the chat side's new member is named by inbox/chat-settle.ts (its body) and its two readers, the ownership module and Codex's wake, only", () => {
    expect(namedOutsideOwnership("owedToFreshReader")).toEqual([
      "src/server/codex-wake/waiting.ts",
      "src/server/inbox/chat-settle.ts",
    ]);
    // The positive anchor: the ownership side reads it, and declares it on
    // the chat side's interface.
    expect(namedInsideOwnership("owedToFreshReader")).toEqual(
      ["changes", "published", "records", "seams", "start-or-wake", "types"].map(
        (name) => `src/server/ownership/${name}.ts`,
      ),
    );
  });

  it("inside the ownership module: tandemWorkWaiting is only defined (index.ts consumes it), tandemChatWaiting defined and called three times (by tandemWorkWaiting, the step-5 composite and the message forward's admit) (review round 1, R1.3; 3b-2b1b-chat-step5; 3b-2b1c-a; 3b-2b1c-b)", () => {
    // The per-file pin above cannot see a caller inside the ownership module, where
    // step 5 and startOrWake live. 3b-2b1c-b added the message forward's call.
    const text = ownershipCodeNoComments();
    // 3b-2b4b: and asked once by the run start's wake (`noteTandemRunStart`).
    expect(text.match(/\btandemWorkWaiting\b/g)).toHaveLength(2);
    expect(text).toContain("export function tandemWorkWaiting(): boolean {");
    // 3b-2b5: the wake opens the delivery rounds of what the run start re-owed.
    expect(text).toMatch(/if \(tandemWorkWaiting\(\)\) \{\s*wakeTandem\(\);\s*openOwedRounds\(/);
    expect(text.match(/\btandemChatWaiting\b/g)).toHaveLength(4);
    expect(text).toContain("function tandemChatWaiting(");
    expect(text).toContain("tandemChatWaiting(() => true)");
    // The message forward's admit asks the changed key alone (3b-2b1c-b, R5).
    expect(text).toContain("tandemChatWaiting((k) => k === change.key)");
  });

  it("step 5 asks the composite, once, in its condition; the composite asks the probe first and the chat that follows the document (3b-2b1b-chat-step5)", () => {
    const text = ownershipCodeNoComments();
    // Defined once and called twice: step 5, and a deferred take-back's wake
    // (3b-2b4b), which step 5 does not forward.
    expect(text.match(/\bwaitingAtDocumentChange\b/g)).toHaveLength(3);
    expect(text).toMatch(
      /\} else if \(waitingAtDocumentChange\(documentId, TANDEM_OWNER_ID\)\) \{\s*wakeTandem\(\);/,
    );
    // Found by name across the directory: the old slice ran to the function
    // that followed it in one file, which is now in another.
    const setDocOwner = ownershipFunction("setDocOwner");
    expect(setDocOwner).toMatch(
      /cause !== "take-back" &&\s*!\(cause === "release" && previousId === next\.ownerId\) &&\s*waitingAtDocumentChange\(documentId, next\.ownerId\)\s*\)\s*\{\s*if \(startOrWake\(cause\) && leavesRecord\)/,
    );
    // A Release that leaves Tandem's Claude the holder forwards nothing
    // (#2358 PR 5a, Bryan's "Skip the wake (Recommended)"); scoped to
    // `release`, so no other cause's forward changes.
    expect(setDocOwner).not.toContain("waitingProbe(");
    // The re-owe precedes step 5.
    expect(setDocOwner.indexOf("reOweDocumentChat(documentId)")).toBeGreaterThanOrEqual(0);
    expect(setDocOwner.indexOf("reOweDocumentChat(documentId)")).toBeLessThan(
      setDocOwner.indexOf("waitingAtDocumentChange("),
    );
    const start = text.indexOf("function waitingAtDocumentChange(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    expect(body).toContain("if (waitingProbe(documentId, ownerId)) return true;");
    // The chat half goes through `tandemChatWaiting` (carried from #2485's
    // review: the file-wide count above cannot tell a composite that walks
    // the chat side itself).
    expect(body).toContain("tandemChatWaiting(");
    expect(body).toContain("if (ownerId !== TANDEM_OWNER_ID) return false;");
    expect(body).toContain("facts.documentId === documentId");
    expect(body).toContain("standing.perMessage === false");
    expect(body).toContain('logLimited("waiting-step5-chat", STEP5_CHAT_FAILED)');
    expect(body.indexOf("waitingProbe(")).toBeLessThan(body.indexOf("try {"));
  });

  it("the waiting rule builds the chat item from exactly admitChatItem's fields (review round 1, R1.2)", () => {
    // Each literal, comment-stripped and whitespace-folded: `admitChatItem`'s
    // `const item = { ... };` and `chatItemAdmitted`'s `safeParse({ ... })`.
    const literal = (text: string, fn: string, open: string) => {
      // Fails when the function is missing (`slice(-1)` would leave one character).
      expect(text.indexOf(`function ${fn}(`), fn).toBeGreaterThanOrEqual(0);
      const body = text.slice(text.indexOf(`function ${fn}(`));
      const start = body.indexOf(open) + open.length;
      expect(start, `${fn}: ${open}`).toBeGreaterThan(open.length - 1);
      let depth = 1;
      let i = start;
      for (; i < body.length && depth > 0; i++) {
        if (body[i] === "{") depth++;
        else if (body[i] === "}") depth--;
      }
      return body
        .slice(start, i - 1)
        .replace(/\s+/g, " ")
        .trim();
    };
    const inboxChat = stripComments(SRC_FILES.get("src/server/inbox/chat.ts") as string);
    const selection = stripComments(SRC_FILES.get("src/server/mcp/inbox-selection.ts") as string);
    const admit = literal(inboxChat, "admitChatItem", "const item = {");
    const waiting = literal(selection, "chatItemAdmitted", "safeParse({");
    // Both sides parse with the same schema (carried from #2474's review).
    const fnBody = (text: string, fn: string) => {
      const start = text.indexOf(`function ${fn}(`);
      expect(start, fn).toBeGreaterThanOrEqual(0);
      return text.slice(start, text.indexOf("\n}\n", start));
    };
    expect(fnBody(inboxChat, "admitChatItem")).toContain("inboxChatMessageSchema.safeParse(item)");
    expect(fnBody(selection, "chatItemAdmitted")).toContain("inboxChatMessageSchema.safeParse({");
    // The positive anchor: the literal is the one with the six fields.
    expect(admit).toContain("id: msg.id");
    expect(admit).toContain("replyTo: msg.replyTo");
    expect(waiting).toBe(admit);
  });
});

describe("claimable work (#2358 PR 3b-2b1b-claimable)", () => {
  const index = SRC_FILES.get("src/server/index.ts") as string;

  it("only index.ts installs the open-documents source, once, as a statement of main() before either transport branch", () => {
    expect(namedOutsideOwnership("setOpenDocumentIdsSource")).toEqual(["src/server/index.ts"]);
    // The import and the one call.
    expect(stripComments(index).match(/\bsetOpenDocumentIdsSource\b/g)).toHaveLength(2);
    const line = "  setOpenDocumentIdsSource(() => getOpenDocs().keys());";
    const wired = index.indexOf(line);
    expect(wired).toBeGreaterThan(-1);
    expect(index.indexOf(line, wired + 1)).toBe(-1);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
    // Inside the module: the declaration (pinned by its text; the
    // assignment regex below does not match it, a type annotation sits
    // between the name and its `=`) and two assignments, the setter's and the
    // reset's; nothing in it calls the setter.
    const ownership = ownershipCodeNoComments();
    expect(ownership).toContain("let openDocumentIds: () => Iterable<string> = () => [];");
    expect(ownership.match(/\bopenDocumentIds\s*=(?!=)/g)).toHaveLength(2);
    expect(ownership.match(/\bsetOpenDocumentIdsSource\b/g)).toHaveLength(1);
  });

  it("the decision's helpers are named by no src file outside the ownership directory", () => {
    // They were unexported while ownership was one file. Two are exported now
    // so sibling files can call them; what is held is that nothing outside
    // the directory names any of them, and which files inside do.
    const ownership = ownershipCodeNoComments();
    for (const [helper, inside] of [
      ["anotherSessionConnected", ["changes", "published", "records", "start-or-wake"]],
      ["claimableByTandem", ["published"]],
      ["claimableChatWaiting", ["published", "records"]],
    ] as const) {
      // The positive anchor: the definition is there.
      expect(ownership, helper).toContain(`function ${helper}(`);
      expect(namedOutsideOwnership(helper), helper).toEqual([]);
      expect(namedInsideOwnership(helper), helper).toEqual(
        inside.map((name) => `src/server/ownership/${name}.ts`),
      );
    }
    // Used only in its own file, so still unexported.
    expect(ownership).not.toMatch(/export\s+function\s+claimableByTandem\b/);
  });
});

describe("the switch-on: the agent seam wires the own-spawn seam and presence's consumer, and index.ts connects Claude to it inside the supervisor setup (#2358 PR 3b-2b4a; Bryan, 2026-11-23: build dark, switch on with 3b-2b4; ADR-060)", () => {
  const INDEX = "src/server/index.ts";
  const SEAM = "src/server/acp/agent-seam.ts";
  const SUPERVISOR = SUPERVISOR_ENTRY;
  const index = stripComments(SRC_FILES.get(INDEX) as string);
  const seam = stripComments(SRC_FILES.get(SEAM) as string);
  const uses = (name: string) => seam.match(new RegExp(`\\b${name}\\b`, "g"))?.length ?? 0;
  // `startLauncherSupervisor`'s body between `createSupervisor({` and the
  // `start()` call: suites that build a supervisor directly never reach it.
  const setup = (() => {
    const fn = index.slice(index.indexOf("async function startLauncherSupervisor("));
    const from = fn.indexOf("launcherSupervisor = createSupervisor({");
    const to = fn.indexOf("await launcherSupervisor.start();");
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    return fn.slice(from, to);
  })();

  it("index.ts connects the supervisor to the seam once, before its start", () => {
    expect(setup).toContain("acpServer.connectClaudeLauncher(launcherSupervisor);");
    expect(index.match(/\bconnectClaudeLauncher\b/g)).toHaveLength(1);
    expect(filesMentioning("connectClaude")).toEqual([SEAM, "src/server/acp/server-wiring.ts"]);
  });

  it.each([
    ["setOwnSpawnSource", "src/server/ownership/lifecycle.ts", 2],
    ["setTandemPresenceSource", "src/server/ownership/seams.ts", 2],
    ["noteOwnSpawnStarted", "src/server/ownership/lifecycle.ts", 2],
    ["noteTandemPresence", "src/server/ownership/changes.ts", 2],
    ["onSpawnStarted", SUPERVISOR, 1],
    // The failed-bind wake (#2358 PR 3b-2b5; ownership design §8.7).
    ["noteFailedBind", "src/server/ownership/changes.ts", 2],
    ["onFailedBind", SUPERVISOR, 1],
  ] as const)("%s is named only by its module and the agent seam, once", (name, owner, inSeam) => {
    // A supervisor member is also declared on its options' seam interface.
    const declared = owner === SUPERVISOR ? [SUPERVISOR_OPTIONS] : [];
    expect(filesMentioning(name)).toEqual([SEAM, owner, ...declared].sort());
    // The import (for the ownership names), then exactly one use.
    expect(uses(name)).toBe(inSeam);
  });

  it("what Claude announces reaches ownership only while Claude is the selected agent", () => {
    for (const note of ["noteTandemRunStart", "noteFailedBind", "requestOwnershipPublish"]) {
      expect(seam).toContain(`    if (claudeSelected()) ${note}();`);
    }
  });

  it("the failed-bind subscriber is ownership's own, which defers its work out of the supervisor's emit (#2358 PR 3b-2b5)", () => {
    expect(seam).toMatch(
      /onFailedBind\(\(\) => \{\s*if \(claudeSelected\(\)\) noteFailedBind\(\);/,
    );
    const own = ownershipCodeNoComments();
    const from = own.indexOf("export function noteFailedBind(): void {");
    expect(from).toBeGreaterThan(-1);
    const body = own.slice(from, own.indexOf("\n}\n", from));
    expect(
      body.startsWith(
        "export function noteFailedBind(): void {\n  if (!ownershipEnabled()) return;\n",
      ),
    ).toBe(true);
    // Nothing but the deferral runs in the emit; the wake is inside it.
    const deferred = body.indexOf("setImmediate(");
    expect(deferred).toBeGreaterThan(-1);
    expect(body.indexOf("wakeTandem(")).toBeGreaterThan(deferred);
    expect(body.indexOf("strandedWorkWaiting()")).toBeGreaterThan(deferred);
  });

  it("the round opener is index.ts's one wiring of queue.ts's openRoundsForOwedWork, before either transport branch (#2358 PR 3b-2b5)", () => {
    expect(filesMentioning("setDeliveryRoundOpener")).toEqual([
      INDEX,
      "src/server/ownership/seams.ts",
    ]);
    expect(filesMentioning("openRoundsForOwedWork")).toEqual(["src/server/events/queue.ts", INDEX]);
    expect(filesMentioning("openOwedDeliveryRounds")).toEqual([
      "src/server/events/delivery-state.ts",
      "src/server/events/queue.ts",
    ]);
    expect(index).toContain("  setDeliveryRoundOpener(openRoundsForOwedWork);");
    expect(index.indexOf("  setDeliveryRoundOpener(openRoundsForOwedWork);")).toBeLessThan(
      index.indexOf('setOwnershipTransportMode("http");'),
    );
  });

  it("only ownership listens for a spawn's end", () => {
    // `lifecycle.ts` sets it with the own-spawn source; `test-seams.ts` clears it in the reset.
    expect(filesMentioning("setSpawnEndedListener")).toEqual([
      "src/server/ownership/lifecycle.ts",
      "src/server/ownership/test-seams.ts",
      "src/server/sessions/owner-handle-bind.ts",
    ]);
  });

  it("the supervisor's two seam reads are named only by the supervisor, the agent seam and one liveness check", () => {
    // `greeting-state.ts` holds the function; the entry file puts it on the returned object.
    expect(filesMentioning("ownSpawn")).toEqual([
      SEAM,
      SUPERVISOR_TYPES,
      SUPERVISOR,
      "src/server/launcher/supervisor/greeting-state.ts",
    ]);
    // server-wiring.ts reads it to leave Tandem's own Claude out of "another
    // AI is connected"; it routes nothing by it.
    const wiring = "src/server/acp/server-wiring.ts";
    expect(filesMentioning("isOwnChildSession")).toEqual([
      SEAM,
      wiring,
      SUPERVISOR_TYPES,
      SUPERVISOR,
      "src/server/launcher/supervisor/greeting-state.ts",
    ]);
    expect(stripComments(SRC_FILES.get(wiring) as string).split("isOwnChildSession")).toHaveLength(
      2,
    );
    for (const name of ["ownSpawn", "isOwnChildSession"]) {
      expect(uses(name), name).toBe(1);
    }
  });

  it("server.ts resolves the routed record after the bind is confirmed, from the bind outcome", () => {
    const server = stripComments(SRC_FILES.get("src/server/mcp/server.ts") as string);
    const start = server.indexOf("onsessioninitialized:");
    const body = server.slice(start, server.indexOf("onsessionclosed:", start));
    const bind = body.indexOf("noteOwnerHandleBind(");
    const routed = body.search(/resolveTransportRecord\(\{[^}]*\bbound\b[^}]*\}\)/);
    expect(bind).toBeGreaterThan(-1);
    expect(routed).toBeGreaterThan(bind);
    // The unrouted resolve keeps its place before `registry.add`.
    const unrouted = body.indexOf(
      "resolveTransportRecord({ mcpSessionId: sessionId, claudeSessionId, clientId })",
    );
    expect(unrouted).toBeGreaterThan(-1);
    expect(unrouted).toBeLessThan(body.indexOf("await registry.add("));
  });
});

describe("the ownership frame's sink (#2358 PR 3b-2d)", () => {
  // Unwired, the sink does nothing, so every unit test passes without the
  // wiring; `main()` cannot run in a unit test, so it is pinned from source.
  // `ownership-wake-frame.test.ts` wires the same expression against a real
  // wake socket, and `ownership-push-narrowing.test.ts` against a real
  // `/api/events` stream (PR 4a).
  const index = SRC_FILES.get("src/server/index.ts") as string;

  it("only index.ts sets it, once, to the wake socket's frame, the SSE nudge and Codex's wake, before either branch", () => {
    expect(namedOutsideOwnership("setOwnershipFrameSink")).toEqual(["src/server/index.ts"]);
    const line =
      "  setOwnershipFrameSink(() => {\n" +
      "    requestOwnershipFrame();\n" +
      "    requestOwnershipChangedEvent();\n" +
      "    lookForCodexWork();\n" +
      "  });\n";
    expect(index.split(line)).toHaveLength(2);
    expect(stripComments(index).match(/\bsetOwnershipFrameSink\b/g)).toHaveLength(2);
    expect(stripComments(index).match(/\brequestOwnershipChangedEvent\b/g)).toHaveLength(2);
    const wired = index.indexOf(line);
    const http = index.indexOf('if (transportMode === "http") {\n    // Ownership');
    const stdio = index.indexOf('setOwnershipTransportMode("stdio");');
    expect(http).toBeGreaterThan(-1);
    expect(stdio).toBeGreaterThan(-1);
    expect(wired).toBeLessThan(http);
    expect(wired).toBeLessThan(stdio);
  });

  it("the ownership module calls the sink in one place, outside any MCP request context, from four callers", () => {
    const text = ownershipCodeNoComments();
    // The setter's and the reset's assignments (the declaration is typed).
    expect(text.match(/\bownershipFrameSink\s*=(?!=)/g)).toHaveLength(2);
    expect(text.match(/\bownershipFrameSink\(\)/g)).toHaveLength(1);
    expect(text).toContain("runOutsideMcpContext(() => ownershipFrameSink());");
    // Step 5, a release of per-message owners, the end of presence, the
    // messages the user's control moved (#2358 PR 5a-2, `wakeForMovedMessages`),
    // a lapsed holder's close (`forwardClosedChatAfterUntrack`), and the first
    // Tandem mode after an unknown one (the restart question's other-owner
    // half), which asks only when work waits for another session or nobody.
    expect(text.match(/\bsendOwnershipFrame\(\);/g)).toHaveLength(6);
    expect(text).toMatch(
      /export function noteModeObserved\([\s\S]*?modeKnownAsked = true;[\s\S]*?const waiting = otherOwnersWorkWaiting\(\);\s*if \(waiting === undefined\) return;\s*sendOwnershipFrame\(\);\s*openOwedRounds\(waiting\.documents, waiting\.keys\);\s*\}\);\s*\}/,
    );
  });
});

describe("the mode observer's ask is replayed after the supervisor starts (#2358, the restart question)", () => {
  it("startLauncherSupervisor calls the replay once, right after `start()` resolves, inside its try", () => {
    const src = stripComments(SRC_FILES.get("src/server/index.ts") as string);
    expect(src.match(/replayModeKnownAfterSupervisorStart\(\);/g)).toHaveLength(1);
    expect(src).toMatch(
      /await launcherSupervisor\.start\(\);\s*replayModeKnownAfterSupervisorStart\(\);\s*\} catch/,
    );
    // ADR-060: the managed agent's setup asks the same, once it can hear it.
    expect(filesMentioning("replayModeKnownAfterSupervisorStart").sort()).toEqual([
      "src/server/acp/agent-seam.ts",
      "src/server/index.ts",
      "src/server/ownership/changes.ts",
    ]);
  });
});

describe("#2167: the activity stamp is written, never read, by the server", () => {
  // docs/security.md's ownership entry is void if the server reads ownership
  // back from published fields. The awareness `by` stamp is display-only: the
  // one server-side member access is the write of a fresh stamp.
  it("only typing-presence.ts touches `.by` in src/server and src/shared", () => {
    const hits = [...SRC_FILES]
      .filter(([f]) => f.startsWith("src/server/") || f.startsWith("src/shared/"))
      .filter(([, src]) => /\??\.by\b/.test(stripComments(src)))
      .map(([f]) => f);
    expect(hits).toEqual(["src/server/mcp/typing-presence.ts"]);
    const presence = stripComments(SRC_FILES.get("src/server/mcp/typing-presence.ts") as string);
    expect(presence.match(/\??\.by\b/g)).toEqual([".by", ".by"]);
    expect(presence).toContain("...(stamp.by ? { by: stamp.by } : {})");
  });
});
