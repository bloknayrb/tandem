/**
 * The ownership module's files import each other in one direction only, and the
 * rest of the server takes a listed set of names from them.
 *
 * `src/server/sessions/ownership.ts` was one 6,000-line file until tech-debt
 * plan step D2 split it into the thirteen files of `src/server/ownership/`.
 * Inside one file every function could reach every other and all the module
 * state, and "private" meant "not exported". As separate files a call between
 * two of them is an export, so about 140 names that were private are exported
 * now. What kept them private is held here instead:
 *
 * - a file imports only files earlier in `OWNERSHIP_LAYERS`;
 * - every name a `src` file outside the directory imports from it is listed,
 *   per importer and per ownership file, so a new outside use of a name that
 *   exists only for a sibling file is a reviewed diff;
 * - a test may import the names `src` imports, or one listed as a test seam;
 * - module state that is assigned lives in two files, and a test that replaces
 *   part of an ownership file forwards the rest live.
 *
 * Specifiers are resolved by the import graph's own resolver
 * (`tests/helpers/import-graph.ts`), so a relative path, a tsconfig alias and a
 * missing extension all name the same file here.
 */
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { IMPORTS, isLocalSpec, resolveSpec } from "../helpers/import-graph.js";
import {
  OWNERSHIP_DIR,
  OWNERSHIP_FILES,
  OWNERSHIP_FLAG,
  OWNERSHIP_LAYERS,
} from "../helpers/ownership-source.js";
import { REPO_ROOT, readTree, SRC_FILES } from "../helpers/src-tree.js";

/** Every code file under `tests/`, repo-relative, to its text. */
const TEST_FILES = readTree(path.join(REPO_ROOT, "tests"), (name) =>
  /\.(ts|mts|svelte)$/.test(name),
);

/**
 * Every name each `src` file outside the directory imports from each ownership
 * file (`importer <- ownership file`), a type-only import marked `type `. Exact:
 * a row or a name missing here fails, and so does one that is no longer there.
 */
const OUTSIDE_IMPORTS: Record<string, readonly string[]> = {
  "src/server/acp/agent-seam.ts <- changes": [
    "noteFailedBind",
    "noteTandemPresence",
    "replayModeKnownAfterSupervisorStart",
  ],
  "src/server/acp/agent-seam.ts <- lifecycle": ["noteOwnSpawnStarted", "setOwnSpawnSource"],
  "src/server/acp/agent-seam.ts <- published": ["noteTandemRunStart"],
  "src/server/acp/agent-seam.ts <- seams": [
    "setLauncherFactsSource",
    "setRequestWakeSink",
    "setStartOrWakeSink",
    "setTandemPresenceSource",
  ],
  "src/server/acp/server-wiring.ts <- changes": ["reOweTandemWork"],
  "src/server/acp/server-wiring.ts <- published": ["noteTandemRunStart", "tandemWorkWaiting"],
  "src/server/acp/server-wiring.ts <- start-or-wake": ["getDocOwner"],
  "src/server/acp/supervisor.ts <- decision-types": ["type LauncherFacts"],
  "src/server/acp/supervisor.ts <- types": ["TANDEM_OWNER_ID"],
  "src/server/acp/unanswered.ts <- start-or-wake": ["getDocOwner", "unansweredTandemChat"],
  "src/server/acp/unanswered.ts <- types": ["TANDEM_OWNER_ID"],
  "src/server/codex-wake/waiting.ts <- decision-types": ["type InboxDocumentScope"],
  "src/server/codex-wake/waiting.ts <- gates": ["inboxOwnership"],
  "src/server/documents/registry.ts <- published": ["publishedOwnerFields"],
  "src/server/events/queue.ts <- changes": ["noteModeObserved"],
  "src/server/events/sse.ts <- published": ["pushStreamAdmits"],
  "src/server/inbox/chat.ts <- gates": ["inboxOwnership"],
  "src/server/inbox/types.ts <- gates": ["type inboxOwnership"],
  "src/server/inbox/waiting.ts <- gates": ["inboxOwnership"],
  "src/server/inbox/waiting.ts <- seams": ["logLimited"],
  "src/server/index.ts <- changes": ["replayModeKnownAfterSupervisorStart"],
  "src/server/index.ts <- lifecycle": ["applyUserOpenDefaultToDocuments"],
  "src/server/index.ts <- published": ["tandemWorkWaiting"],
  "src/server/index.ts <- records": [
    "forgetChatMessageOwners",
    "keyedDeliveryRounds",
    "undoClientChatWrites",
  ],
  "src/server/index.ts <- seams": [
    "assertOwnershipSeamsWired",
    "setDeliveryRoundOpener",
    "setOldestWaitingProbe",
    "setOpenDocumentIdsSource",
    "setOwnershipChatPublishSink",
    "setOwnershipChatSide",
    "setOwnershipFrameSink",
    "setOwnershipInboxHandover",
    "setOwnershipPublishSink",
    "setOwnershipSeqSource",
    "setWaitingProbe",
  ],
  "src/server/index.ts <- state": ["setOwnershipTransportMode"],
  "src/server/launcher/supervisor-options.ts <- decision-types": ["type LauncherFacts"],
  "src/server/launcher/supervisor/presence.ts <- decision-types": ["type LauncherFacts"],
  "src/server/listen-failure.ts <- seams": ["OwnershipWiringError"],
  "src/server/mcp/annotations.ts <- records": ["forgetThreadAnswerers"],
  "src/server/mcp/channel-routes.ts <- decision-types": ["type ReplyGate"],
  "src/server/mcp/channel-routes.ts <- gates": ["channelReplyGate"],
  "src/server/mcp/channel-routes.ts <- standing": ["greetingTransportBound"],
  "src/server/mcp/document-service.ts <- lifecycle": ["onDocumentClosed"],
  "src/server/mcp/document-service.ts <- records": [
    "captureCarriedOverChat",
    "undoClientChatWrites",
  ],
  "src/server/mcp/document.ts <- records": ["presenceStamp"],
  "src/server/mcp/inbox-tools.ts <- gates": ["inboxOwnership"],
  "src/server/mcp/owned-op.ts <- decision-types": [
    "type InboxScope",
    "type PendingClaim",
    "type ToolOwnerLabel",
  ],
  "src/server/mcp/owned-op.ts <- decisions": [
    "checkWrite",
    "decideTake",
    "settleWriteClaim",
    "takeDocument",
  ],
  "src/server/mcp/owned-op.ts <- records": [
    "callerView",
    "heldDocumentIds",
    "otherAnswererOf",
    "otherHolderOf",
    "recordAnswerer",
    "recordThreadReplyWriter",
    "toolOwnerLabel",
  ],
  "src/server/mcp/owned-op.ts <- seams": ["logLimited"],
  "src/server/mcp/owned-op.ts <- standing": ["beginWriteClaim", "dropWriteClaim", "inboxScopeOf"],
  "src/server/mcp/owned-op.ts <- start-or-wake": ["getDocOwner"],
  "src/server/mcp/owned-op.ts <- types": ["type HolderView", "type OwnershipRefusal"],
  "src/server/mcp/response.ts <- records": ["noteRecordPoll"],
  "src/server/mcp/response.ts <- seams": ["logLimited"],
  "src/server/mcp/response.ts <- types": ["TANDEM_OWNER_ID"],
  "src/server/mcp/routes/convert.ts <- changes": ["applyUserOpenDefault"],
  "src/server/mcp/routes/make-editable.ts <- changes": ["applyUserOpenDefault"],
  "src/server/mcp/routes/mode-release.ts <- start-or-wake": ["noteSoloReleased"],
  "src/server/mcp/routes/ownership.ts <- decision-types": ["type OwnershipControlAction"],
  "src/server/mcp/routes/ownership.ts <- decisions": [
    "controlDocumentOwner",
    "controlMessageOwner",
  ],
  "src/server/mcp/routes/ownership.ts <- records": ["ownersList"],
  "src/server/mcp/routes/pmd-copy.ts <- changes": ["applyUserOpenDefault"],
  "src/server/mcp/routes/replay-tutorial.ts <- changes": ["applyUserOpenDefault"],
  "src/server/mcp/routes/send-open-result.ts <- changes": ["applyUserOpenDefault"],
  "src/server/mcp/server.ts <- lifecycle": ["noteTransportChanged", "noteTransportRegistered"],
  "src/server/mcp/server.ts <- records": ["resolveTransportRecord"],
  "src/server/mcp/server.ts <- seams": ["setTransportView"],
  "src/server/mcp/server.ts <- state": ["ownSpawnRoutingActive"],
  "src/server/mcp/typing-presence.ts <- records": ["presenceStamp"],
  "src/server/ownership-publish.ts <- published": [
    "chatDocumentsToRefresh",
    "ownershipSummary",
    "publishedChatOwners",
  ],
  "src/server/ownership-publish.ts <- seams": ["freshChatLook"],
  "src/server/sessions/caller.ts <- state": ["getOwnershipTransportMode"],
  "src/server/sessions/caller.ts <- types": ["LOCAL_OWNER_ID"],
  "src/server/sessions/ownership-refusal.ts <- types": ["type ChangeCause", "type HolderView"],
};

/**
 * Names only tests import: the test seams and resets, constants a test reads to
 * avoid a copied number, and types for a test's own fixtures. A name of the
 * directory that is neither here nor in `OUTSIDE_IMPORTS` is for sibling files.
 */
const TEST_ONLY_NAMES: readonly string[] = [
  "BOOT_SEAMS",
  "CHANGE_CAUSES",
  "CLAUDE_CODE_CLIENT_NAME",
  "ChatMessageFacts",
  "CompositeStep",
  "DEFAULT_GRACE_MS",
  "InboxClaimCheck",
  "MAX_CHANGE_NOTICES",
  "MAX_DETACHED_RECORDS",
  "OwnSpawn",
  "OwnerRecord",
  "OwnershipChangeCause",
  "OwnershipChatSide",
  "RecordKind",
  "TransportViewEntry",
  "WakeCause",
  "displayKindOf",
  "getOwnerRecord",
  "messageClocksForTests",
  "ownershipSnapshotForTests",
  "recordHoldsState",
  "recordHoldsStateCallsForTests",
  "resetOwnershipForTests",
  "setChangeNoticeFaultForTests",
  "setChatOwnershipFaultForTests",
  "setCompositeObserverForTests",
  "setDocOwner",
  "setGraceMsForTests",
  "setHandoverSeqForTests",
  "setInboxClaimCheckForTests",
  "setInboxScopeReadForTests",
  "setLossForTests",
  "setPollClaimAppliedForTests",
  "setWakeObserverForTests",
  "startOrWake",
  "threadReplyWritesForTests",
];

/** What one file imports from the ownership directory, by ownership file. */
function ownershipImports(file: string, text: string) {
  const named = new Map<string, string[]>();
  const other: string[] = [];
  // The graph's own resolver: relative or through a tsconfig alias (`@server/…`), with or
  // without an extension, from a `src` file or a test.
  const target = (specifier: string): string | null => {
    const to = isLocalSpec(specifier) ? resolveSpec(file, specifier) : null;
    return to && OWNERSHIP_FILES.includes(to) ? to : null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const to = target(node.moduleSpecifier.text);
      if (to) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        if (!clause || clause.name || !bindings || !ts.isNamedImports(bindings)) {
          other.push(`${file}: ${node.getText()}`);
        } else {
          const names = named.get(to) ?? [];
          for (const element of bindings.elements) {
            const typeOnly = clause.isTypeOnly || element.isTypeOnly;
            names.push(`${typeOnly ? "type " : ""}${(element.propertyName ?? element.name).text}`);
          }
          named.set(to, names);
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      target(node.moduleSpecifier.text)
    ) {
      other.push(`${file}: ${node.getText()}`);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      target(node.arguments[0].text)
    ) {
      other.push(`${file}: ${node.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return { named, other };
}

const short = (file: string) => file.slice(OWNERSHIP_DIR.length + 1, -".ts".length);

describe("the ownership module's files are layered (tech-debt D2)", () => {
  it("the layer list is the directory", () => {
    expect(OWNERSHIP_FILES.length).toBe(13);
    expect([...OWNERSHIP_LAYERS].sort()).toEqual([...OWNERSHIP_FILES]);
  });

  it("a file imports only files earlier in the list", () => {
    const upward: string[] = [];
    let edges = 0;
    OWNERSHIP_LAYERS.forEach((file, index) => {
      for (const to of IMPORTS.get(file) ?? []) {
        const at = OWNERSHIP_LAYERS.indexOf(to);
        if (at < 0) continue;
        edges += 1;
        if (at >= index) upward.push(`${short(file)} -> ${short(to)}`);
      }
    });
    // The positive anchor: the walk saw the directory's own edges.
    expect(edges).toBeGreaterThan(40);
    expect(upward).toEqual([]);
  });

  it("the files outside the directory that it imports are these", () => {
    const reached = new Set<string>();
    for (const file of OWNERSHIP_FILES) {
      for (const to of IMPORTS.get(file) ?? []) if (!OWNERSHIP_FILES.includes(to)) reached.add(to);
    }
    // Exact, so nothing under `inbox/`, `launcher/`, `documents/`, `acp/` or
    // `events/` and no `mcp/document-service.ts` can join without a reviewed
    // diff: each of those is reached through a seam `index.ts` wires, and an
    // import would close a cycle or pull the document registry into every
    // caller's module graph.
    expect([...reached].sort()).toEqual([
      "src/server/mcp/transport-registry.ts",
      OWNERSHIP_FLAG,
      "src/server/sessions/connected-client.ts",
      "src/server/sessions/context.ts",
      "src/server/sessions/doc-op-queue.ts",
      "src/server/sessions/owner-handle-bind.ts",
      "src/server/sessions/ownership-refusal.ts",
      "src/server/sessions/tandem-agent-name.ts",
      "src/shared/cross-basename.ts",
      "src/shared/ownership-published.ts",
    ]);
  });
});

describe("what leaves the ownership directory is listed (tech-debt D2)", () => {
  it("every name a src file outside the directory imports from it, per importer and per file", () => {
    const actual: Record<string, string[]> = {};
    const other: string[] = [];
    for (const [file, text] of SRC_FILES) {
      if (OWNERSHIP_FILES.includes(file) || !/\.ts$/.test(file)) continue;
      const found = ownershipImports(file, text);
      other.push(...found.other);
      for (const [to, names] of found.named) actual[`${file} <- ${short(to)}`] = names.sort();
    }
    // No namespace, default, side-effect or dynamic import and no re-export:
    // each would take names this table cannot list.
    expect(other).toEqual([]);
    expect(actual).toEqual(OUTSIDE_IMPORTS);
    // The same importers by the resolved graph (a `.svelte` file or an aliased
    // specifier would show here and not above).
    const byGraph = [...IMPORTS]
      .filter(
        ([file, to]) =>
          !OWNERSHIP_FILES.includes(file) && to.some((t) => OWNERSHIP_FILES.includes(t)),
      )
      .map(([file]) => file)
      .sort();
    expect(byGraph).toEqual([
      ...new Set(Object.keys(OUTSIDE_IMPORTS).map((k) => k.split(" <- ")[0])),
    ]);
  });

  it("a test imports only a name src imports or a listed test seam", () => {
    const bare = (name: string) => name.replace(/^type /, "");
    const srcNames = new Set(Object.values(OUTSIDE_IMPORTS).flat().map(bare));
    const allowed = new Set([...srcNames, ...TEST_ONLY_NAMES]);
    const used = new Set<string>();
    const unlisted: string[] = [];
    const other: string[] = [];
    for (const [file, text] of TEST_FILES) {
      if (!text.includes("ownership/")) continue;
      const found = ownershipImports(file, text);
      other.push(...found.other);
      for (const name of [...found.named.values()].flat().map(bare)) {
        used.add(name);
        if (!allowed.has(name)) unlisted.push(`${file}: ${name}`);
      }
    }
    expect(unlisted).toEqual([]);
    // A namespace or dynamic import takes every name at once, so each one is
    // listed: this helper reads one name src imports too.
    expect(other).toEqual([
      'tests/helpers/ownership-caller.ts: import("../../src/server/ownership/records.js")',
    ]);
    // No stale row: every test-only name is still imported by a test, and none
    // is also imported by src (it would belong in the table above).
    expect(TEST_ONLY_NAMES.filter((name) => !used.has(name))).toEqual([]);
    expect(TEST_ONLY_NAMES.filter((name) => srcNames.has(name))).toEqual([]);
  });
});

describe("module state that is assigned stays in two files (tech-debt D2)", () => {
  it("only seams.ts and state.ts export a `let`, and no file exports through a list", () => {
    const counts: Record<string, number> = {};
    const lists: string[] = [];
    for (const file of OWNERSHIP_FILES) {
      const source = ts.createSourceFile(
        file,
        SRC_FILES.get(file) as string,
        ts.ScriptTarget.Latest,
      );
      for (const statement of source.statements) {
        // `export { x }` or `export default` would export a `let` the count below cannot see.
        if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) lists.push(file);
        if (
          ts.isVariableStatement(statement) &&
          statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
          statement.declarationList.flags & ts.NodeFlags.Let
        ) {
          counts[short(file)] =
            (counts[short(file)] ?? 0) + statement.declarationList.declarations.length;
        }
      }
    }
    // An exported `let` is a live binding only its own file can assign. Every
    // function that assigns one is in the same file (the compiler enforces
    // that); what this holds is that the set does not spread, so the mock rule
    // below stays a rule about two files.
    expect(lists).toEqual([]);
    expect(counts).toEqual({ seams: 21, state: 1 });
  });

  it("a test that mocks an ownership file forwards the rest of it live", () => {
    // `vi.mock(file, async (load) => ({ ...(await load()), x }))` copies every
    // exported `let` once, so the other ownership files (which read the real
    // module) and the code under test (which reads the copy) disagree after
    // the first setter call. `forwardingMock` reads the real module on each
    // access. Found from the syntax tree and the graph's resolver, so
    // `vi.mock(import("…"))`, a missing extension and an alias all count.
    const mocks: string[] = [];
    for (const [file, text] of TEST_FILES) {
      if (!text.includes("ownership/") || !/\bvi\s*\.\s*(?:do)?[mM]ock\b/.test(text)) continue;
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText() === "vi" &&
          /^(?:do)?[mM]ock$/.test(node.expression.name.text)
        ) {
          const first = node.arguments[0];
          const specifier =
            first &&
            ts.isCallExpression(first) &&
            first.expression.kind === ts.SyntaxKind.ImportKeyword
              ? first.arguments[0]
              : first;
          const to =
            specifier && ts.isStringLiteralLike(specifier) && isLocalSpec(specifier.text)
              ? resolveSpec(file, specifier.text)
              : null;
          if (to && OWNERSHIP_FILES.includes(to)) {
            const call = node.getText();
            const forwards = /forwardingMock\(/.test(call) && !call.includes("...");
            mocks.push(`${file} mocks ${short(to)}: ${forwards ? "forwards" : "COPIES"}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    }
    expect(mocks.sort()).toEqual([
      "tests/server/acp/acp-switch.test.ts mocks changes: forwards",
      "tests/server/acp/acp-switch.test.ts mocks published: forwards",
      "tests/server/acp/acp-switch.test.ts mocks seams: forwards",
      "tests/server/mode-release-quiet.test.ts mocks start-or-wake: forwards",
    ]);
  });
});
