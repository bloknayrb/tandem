/**
 * The launcher supervisor's files import each other in one direction only, and
 * the state they share is reached one way.
 *
 * `src/server/launcher/supervisor.ts` was one 4,700-line file, almost all of it
 * the closure `createSupervisor`, until tech-debt plan step D4 split it into
 * the eighteen files of `src/server/launcher/supervisor/`. Inside the closure
 * every function could reach every variable, and nothing outside could reach
 * any. As separate files the variables are fields of two objects, the
 * supervisor's (`SupervisorState`, always named `sup`) and one spawn's
 * (`SpawnState`, always named `sp`), and every function takes them as
 * arguments. What the closure guaranteed is held here instead:
 *
 * - a file imports only files earlier in `SUPERVISOR_LAYERS`, and the three
 *   calls that run upward go through the `up` table;
 * - only `supervisor.ts` reaches into the directory, for a listed set of names;
 * - the two objects are made in one place each and never go by another name,
 *   so the text scans that key on `sup.` and `sp.` (the one-writer pins in
 *   `ownership-source-pins.test.ts`, the turn-writer lists in
 *   `ai-surface-inventory-claims.test.ts`) see every write. That is checked
 *   with the TypeScript checker, which resolves a write to the field it
 *   reaches whatever the object is called.
 *
 * A state object is also only ever read through (`sup.x`) or passed to a
 * parameter typed as exactly its class, so it cannot be cast, handed to a
 * helper that takes any object (`Object.assign(sup, …)`), returned or stored.
 *
 * What this cannot see: a write through `this` inside a method added to a
 * state class is caught only as a write outside `sup.`/`sp.`, and a field
 * that itself holds an object can be handed on (`sup.opts`).
 */
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { IMPORTS, isLocalSpec, resolveSpec, specifiers } from "../../helpers/import-graph.js";
import { REPO_ROOT, readTree, SRC_FILES } from "../../helpers/src-tree.js";
import {
  SUPERVISOR_DIR,
  SUPERVISOR_DIR_FILES,
  SUPERVISOR_ENTRY,
  SUPERVISOR_FILES,
  SUPERVISOR_LAYERS,
  supervisorShortName as short,
  stateField,
  supervisorSites,
} from "../../helpers/supervisor-source.js";

const STATE = `${SUPERVISOR_DIR}/state.ts`;
const SPAWN_STATE = `${SUPERVISOR_DIR}/spawn-state.ts`;
const SPAWN = `${SUPERVISOR_DIR}/spawn.ts`;

/** The three calls that run upward, and the file that declares each. */
const UP_CALLS: Record<string, string> = {
  scheduleRestart: `${SUPERVISOR_DIR}/run.ts`,
  stopByChoice: `${SUPERVISOR_DIR}/stop.ts`,
  setStandby: `${SUPERVISOR_DIR}/standby.ts`,
};

/** The directory files `file` imports: all of them, and those that survive compilation. */
function directoryImports(file: string): { all: string[]; runtime: string[] } {
  const text = SRC_FILES.get(file) as string;
  const resolve = (specs: string[]) =>
    specs
      .filter(isLocalSpec)
      .map((spec) => resolveSpec(file, spec))
      .filter((to): to is string => to !== null && SUPERVISOR_DIR_FILES.includes(to));
  return {
    all: resolve(specifiers(text)),
    runtime: resolve(specifiers(text, { runtimeOnly: true })),
  };
}

describe("the supervisor's files are layered (tech-debt D4 step 1)", () => {
  it("the layer list is the directory", () => {
    expect(SUPERVISOR_DIR_FILES.length).toBe(18);
    expect([...SUPERVISOR_LAYERS].sort()).toEqual([...SUPERVISOR_DIR_FILES]);
  });

  it("a file imports only files earlier in the list, but for the up table's three types", () => {
    const upward: string[] = [];
    const typeOnlyUpward: string[] = [];
    let edges = 0;
    SUPERVISOR_LAYERS.forEach((file, index) => {
      const { all, runtime } = directoryImports(file);
      for (const to of all) {
        edges += 1;
        if (SUPERVISOR_LAYERS.indexOf(to) < index) continue;
        (runtime.includes(to) ? upward : typeOnlyUpward).push(`${short(file)} -> ${short(to)}`);
      }
    });
    // The positive anchor: the walk saw the directory's own edges.
    expect(edges).toBeGreaterThan(80);
    expect(upward).toEqual([]);
    // `state.ts` names the three upward functions' types to derive the `up`
    // table's signatures from them. Statement-level `import type`, which the
    // compiler erases and the import-cycle test does not count.
    expect(typeOnlyUpward.sort()).toEqual(["state -> run", "state -> standby", "state -> stop"]);
    // The same answer from the shared graph, which keeps type-only edges.
    expect(
      (IMPORTS.get(STATE) ?? []).filter((to) => SUPERVISOR_DIR_FILES.includes(to)).sort(),
    ).toEqual([`${SUPERVISOR_DIR}/events.ts`, ...Object.values(UP_CALLS)].sort());
  });

  it("the up table holds exactly the three upward calls, and only a lower file calls through it", () => {
    const state = SRC_FILES.get(STATE) as string;
    const table = /export interface SupervisorUpCalls \{\n([\s\S]*?)\n\}/.exec(state)?.[1];
    expect(table?.split("\n").map((line) => line.trim())).toEqual(
      Object.keys(UP_CALLS).map((name) => `${name}: Bound<typeof ${name}>;`),
    );
    // Filled once, where the state object is made, each entry forwarding to its function.
    const entry = SRC_FILES.get(SUPERVISOR_ENTRY) as string;
    for (const name of Object.keys(UP_CALLS)) {
      expect(entry, name).toContain(`    ${name}: (...a) => ${name}(sup, ...a),\n`);
    }
    expect(supervisorSites((node) => (stateField(node) === "up" ? "" : null)).length).toBe(
      supervisorSites((node) =>
        ts.isPropertyAccessExpression(node) && stateField(node.expression) === "up" ? "" : null,
      ).length,
    );
    const calls = supervisorSites((node) =>
      ts.isPropertyAccessExpression(node) && stateField(node.expression) === "up"
        ? node.name.text
        : null,
    );
    expect(calls).toEqual(
      [
        "exit/onSpawnError:scheduleRestart",
        "exit/onSpawnExit:scheduleRestart",
        "holds/holdForLocalPeriod:setStandby",
        "holds/holdInStandby:setStandby",
        "spawn/spawnOnce:scheduleRestart",
        "spawn/spawnOnce:setStandby",
        "stop/stopAndSpawnSteps:setStandby",
        "stop/stopByChoice:setStandby",
        "turns/onIdle:stopByChoice",
      ].sort(),
    );
    // Through the table only from below the function's own file: a file at or
    // above it imports the function, so the table never hides a plain call.
    for (const call of calls) {
      const [where, name] = [call.split("/")[0], call.split(":")[1]];
      const from = SUPERVISOR_LAYERS.indexOf(`${SUPERVISOR_DIR}/${where}.ts`);
      expect(from, call).toBeGreaterThan(-1);
      expect(from, call).toBeLessThan(SUPERVISOR_LAYERS.indexOf(UP_CALLS[name]));
    }
  });
});

/**
 * Every name `supervisor.ts` imports from each file of the directory. Exact: a
 * name here is part of what `createSupervisor` wires or returns.
 */
const ENTRY_IMPORTS: Record<string, readonly string[]> = {
  api: [
    "licenceRefusal",
    "refreshConfigured",
    "resumeAfterLicence",
    "startAfterSetup",
    "startFresh",
    "status",
    "stop",
    "updateSettings",
    "wokenAt",
  ],
  flags: ["withLock"],
  "greeting-state": [
    "classifyGreetingReply",
    "isOwnChildReply",
    "isOwnChildSession",
    "ownSpawn",
    "spendGreeting",
  ],
  holds: ["skipsSafetyCheck"],
  presence: ["launcherFacts"],
  run: ["scheduleRestart", "start"],
  standby: ["onAcpHoldChange", "onLocalPeriodChange", "requestWake", "setStandby", "startOrWake"],
  state: ["SupervisorState"],
  stop: ["carryOnAfterAccountSwitch", "relaunch", "startByUser", "stopByChoice"],
};

/** Named imports of `file` from the directory, by directory file; anything else in `other`. */
function namedDirectoryImports(file: string, text: string) {
  const named: Record<string, string[]> = {};
  const other: string[] = [];
  const target = (specifier: string): string | null => {
    const to = isLocalSpec(specifier) ? resolveSpec(file, specifier) : null;
    return to && SUPERVISOR_DIR_FILES.includes(to) ? to : null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const to = target(node.moduleSpecifier.text);
      const bindings = node.importClause?.namedBindings;
      if (to && (!bindings || !ts.isNamedImports(bindings) || node.importClause?.name)) {
        other.push(`${file}: ${node.getText()}`);
      } else if (to && bindings && ts.isNamedImports(bindings)) {
        const names = (named[short(to)] ??= []);
        for (const element of bindings.elements) {
          names.push((element.propertyName ?? element.name).text);
          // A name brought in under another name is invisible to every scan
          // that looks for a call by its name.
          if (element.propertyName) other.push(`${file}: renames ${element.getText()}`);
        }
        names.sort();
      }
    } else if (
      (ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        target(node.moduleSpecifier.text)) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        target(node.arguments[0].text))
    ) {
      other.push(`${file}: ${node.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return { named, other };
}

describe("what leaves the supervisor's directory is listed (tech-debt D4 step 1)", () => {
  // `onRestartFailed` compares the epoch it is handed with the live one, to
  // tell a failure a stop or relaunch has overtaken. An epoch read where the
  // failure is handled is the live one, so the comparison could never differ.
  // The epoch is therefore a local read before the start, and the handler
  // that makes the call (a `.catch` callback or a `catch` clause) never reads
  // `stopEpoch`.
  const lateEpochReads = (files?: ReadonlyMap<string, string>) =>
    supervisorSites((node) => {
      if (!ts.isCallExpression(node) || node.expression.getText() !== "onRestartFailed") {
        return null;
      }
      const epoch = node.arguments[2];
      // The handler: the `catch` clause or the callback holding the call.
      let handler: ts.Node = node;
      while (handler.parent && !ts.isFunctionLike(handler) && !ts.isCatchClause(handler)) {
        handler = handler.parent;
      }
      const late = !epoch || !ts.isIdentifier(epoch) || /\bstopEpoch\b/.test(handler.getText());
      return late ? "late" : "captured";
    }, files);

  it("a failed start is judged against the epoch read before it, never one read in its handler", () => {
    expect(lateEpochReads()).toEqual(
      [
        "api/resumeAfterLicence:captured",
        "run/scheduleRestart:captured",
        "standby/onLocalPeriodChange:captured",
        "standby/startAfterAcp:captured",
      ].sort(),
    );
    const planted = (body: string) =>
      lateEpochReads(new Map([[`${SUPERVISOR_DIR}/planted.ts`, `function f() { ${body} }`]]));
    expect(
      planted(
        "start(sup, sup.stopEpoch).catch((err) => onRestartFailed(sup, err, sup.stopEpoch));",
      ),
    ).toEqual(["planted/f:late"]);
    expect(
      planted(
        "start(sup).catch((err) => { const epoch = sup.stopEpoch; onRestartFailed(sup, err, epoch); });",
      ),
    ).toEqual(["planted/f:late"]);
    expect(
      planted(
        "const epoch = sup.stopEpoch; start(sup, epoch).catch((err) => onRestartFailed(sup, err, epoch));",
      ),
    ).toEqual(["planted/f:captured"]);
    expect(
      planted(
        "try { await start(sup); } catch (err) { onRestartFailed(sup, err, sup.stopEpoch); }",
      ),
    ).toEqual(["planted/f:late"]);
  });

  it("only supervisor.ts imports from the directory, and exactly these names", () => {
    const importers = [...IMPORTS]
      .filter(
        ([file, to]) =>
          !SUPERVISOR_DIR_FILES.includes(file) && to.some((t) => SUPERVISOR_DIR_FILES.includes(t)),
      )
      .map(([file]) => file);
    // So nothing but the supervisor's own files can name `SupervisorState` or
    // `SpawnState`, or call a function that takes one.
    expect(importers).toEqual([SUPERVISOR_ENTRY]);
    const found = namedDirectoryImports(
      SUPERVISOR_ENTRY,
      SRC_FILES.get(SUPERVISOR_ENTRY) as string,
    );
    // No namespace, default, side-effect or dynamic import and no re-export.
    expect(found.other).toEqual([]);
    expect(found.named).toEqual(ENTRY_IMPORTS);
  });

  it("no supervisor file takes a sibling's name under another name or as a namespace", () => {
    // In one file a function had one name. The site lists (who calls
    // `sendTurn`, who calls the licence decision, who starts or wakes) find a
    // call by that name, so `import { sendTurn as deliver }` or
    // `import * as turns` would hide a caller from all of them.
    const other = SUPERVISOR_FILES.flatMap(
      (file) => namedDirectoryImports(file, SRC_FILES.get(file) as string).other,
    );
    expect(other).toEqual([]);
    const planted = namedDirectoryImports(
      `${SUPERVISOR_DIR}/output.ts`,
      'import { sendTurn as deliver } from "./turns.js";\nimport * as turns from "./turns.js";\n',
    ).other;
    expect(planted).toHaveLength(2);
  });

  it("a test imports from the directory only the two default subscriptions", () => {
    const tests = readTree(path.join(REPO_ROOT, "tests"), (name) => /\.(ts|mts)$/.test(name));
    const actual: Record<string, Record<string, string[]>> = {};
    const other: string[] = [];
    for (const [file, text] of tests) {
      if (!text.includes("supervisor/")) continue;
      const found = namedDirectoryImports(file, text);
      other.push(...found.other);
      // A mock of a directory file replaces what `createSupervisor` runs.
      for (const m of text.matchAll(
        /\bvi\.(?:mock|doMock|importActual|importMock)\(\s*["'`][^"'`]*\/supervisor\/[^"'`]*["'`]/g,
      )) {
        other.push(`${file}: ${m[0]}`);
      }
      if (Object.keys(found.named).length > 0) actual[file] = found.named;
    }
    // The dynamic imports are source readers' own helpers, never the directory.
    expect(other).toEqual([]);
    // Behaviour is tested through `createSupervisor`, as before the split: a
    // test that called a directory function with a hand-built state object
    // would pass on a state no supervisor can be in.
    expect(actual).toEqual({
      "tests/server/event-queue.test.ts": { events: ["defaultSubscribeToEvents"] },
      "tests/server/launcher/gap-watch-gate.test.ts": { events: ["defaultSubscribeDuringGap"] },
      "tests/server/license-armed-restricted.test.ts": { events: ["defaultSubscribeDuringGap"] },
    });
  });
});

/** The supervisor's files as one checked program: a write resolves to the field it reaches. */
function checkedProgram() {
  const configPath = path.join(REPO_ROOT, "tsconfig.server.json");
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config,
    ts.sys,
    REPO_ROOT,
  );
  const program = ts.createProgram(
    SUPERVISOR_FILES.map((file) => path.join(REPO_ROOT, file)),
    { ...config.options, noEmit: true },
  );
  return { program, checker: program.getTypeChecker() };
}

const STATE_CLASSES = ["SupervisorState", "SupervisorBase", "SpawnState"];

/** The state class a property symbol belongs to, or null. */
function stateClassOf(symbol: ts.Symbol | undefined): string | null {
  const declaration = symbol?.declarations?.[0];
  if (!declaration) return null;
  const owner = ts.isParameter(declaration) ? declaration.parent.parent : declaration.parent;
  return ts.isClassDeclaration(owner) && owner.name && STATE_CLASSES.includes(owner.name.text)
    ? owner.name.text
    : null;
}

interface StateFacts {
  /** `Class.field` to its writes, each `file/function` (sorted). */
  writes: Map<string, string[]>;
  /** A write whose receiver is not the bare name `sup` or `sp`. */
  aliasedWrites: string[];
  /** `x[...]` on a state object. */
  elementAccesses: string[];
  /** A variable or parameter of a state type under another name, or a state object passed on
   *  under one. */
  otherNames: string[];
  /** `new SupervisorState(…)` / `new SpawnState(…)`, each `file/function:Class`. */
  constructions: string[];
  /** A state object used as anything but a receiver (`sup.x`) or an argument to a parameter
   *  typed as its own class. */
  handedOn: string[];
}

function stateFacts(): StateFacts {
  const { program, checker } = checkedProgram();
  const facts: StateFacts = {
    writes: new Map(),
    aliasedWrites: [],
    elementAccesses: [],
    otherNames: [],
    constructions: [],
    handedOn: [],
  };
  const typeName = (node: ts.Node): string | undefined =>
    checker.getTypeAtLocation(node).getSymbol()?.name;
  for (const file of SUPERVISOR_FILES) {
    const sf = program.getSourceFile(path.join(REPO_ROOT, file));
    if (!sf) throw new Error(`${file}: not in the program`);
    const enclosing = (node: ts.Node): string => {
      for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) return n.name.text;
      }
      return "(top level)";
    };
    const at = (node: ts.Node) => `${short(file)}/${enclosing(node)}`;
    /** A variable or parameter (never a class name or an import) whose type is a state class. */
    const isStateValue = (node: ts.Identifier): boolean => {
      const symbol = checker.getSymbolAtLocation(node);
      return (
        symbol !== undefined &&
        (symbol.flags & ts.SymbolFlags.Variable) !== 0 &&
        STATE_CLASSES.includes(typeName(node) ?? "")
      );
    };
    /**
     * The three things a state object may be: declared, read through
     * (`sup.x`), or passed to a parameter typed as exactly its own class. So
     * it never reaches a helper under a looser type (`{ lastError: unknown }`,
     * `object`, a union), is never cast, returned, stored or spread.
     */
    const usedAsItself = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent)) return parent.expression === node;
      if (ts.isParameter(parent) || ts.isVariableDeclaration(parent)) return parent.name === node;
      if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
        const index = (parent.arguments ?? ([] as readonly ts.Expression[])).indexOf(node);
        const parameter = checker.getResolvedSignature(parent)?.parameters[index];
        if (index < 0 || !parameter) return false;
        // The type as written on the parameter, not as resolved for this call:
        // a generic `target: T` resolves to the class for `Object.assign(sup, …)`.
        const declared = parameter.valueDeclaration;
        return (
          declared !== undefined &&
          ts.isParameter(declared) &&
          declared.type?.getText() === typeName(node)
        );
      }
      return false;
    };
    const recordWrite = (target: ts.Expression): void => {
      if (ts.isParenthesizedExpression(target)) return recordWrite(target.expression);
      if (ts.isArrayLiteralExpression(target)) {
        for (const e of target.elements) if (!ts.isOmittedExpression(e)) recordWrite(e);
        return;
      }
      if (ts.isObjectLiteralExpression(target)) {
        for (const p of target.properties)
          if (ts.isPropertyAssignment(p)) recordWrite(p.initializer);
        return;
      }
      if (!ts.isPropertyAccessExpression(target)) return;
      const owner = stateClassOf(checker.getSymbolAtLocation(target.name));
      if (owner === null) return;
      const key = `${owner}.${target.name.text}`;
      facts.writes.set(key, [...(facts.writes.get(key) ?? []), at(target)].sort());
      if (stateField(target) === null)
        facts.aliasedWrites.push(`${at(target)}: ${target.getText()}`);
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        recordWrite(node.left);
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        recordWrite(node.operand);
      }
      if (
        ts.isElementAccessExpression(node) &&
        STATE_CLASSES.includes(typeName(node.expression) ?? "")
      ) {
        facts.elementAccesses.push(`${at(node)}: ${node.getText()}`);
      }
      if (ts.isNewExpression(node) && STATE_CLASSES.includes(typeName(node) ?? "")) {
        facts.constructions.push(`${at(node)}:${typeName(node)}`);
      }
      if (
        ts.isShorthandPropertyAssignment(node) &&
        STATE_CLASSES.includes(typeName(node.name) ?? "")
      ) {
        facts.handedOn.push(`${at(node)}: { ${node.name.text} }`);
      }
      if (ts.isIdentifier(node) && isStateValue(node) && !usedAsItself(node)) {
        facts.handedOn.push(`${at(node)}: ${node.parent.getText().slice(0, 80)}`);
      }
      // A state object goes by one name. Declared: a parameter or variable of
      // a state type. Used: any identifier of a state type that is not `this`
      // inside the class (the field initialisers).
      if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name)) {
        const type = typeName(node.name);
        const want = type === "SpawnState" ? "sp" : "sup";
        if (type && STATE_CLASSES.includes(type) && node.name.text !== want) {
          facts.otherNames.push(`${at(node)}: ${node.name.text} is a ${type}`);
        }
        // The same under an optional or a union (`state?: SupervisorState`),
        // where the resolved type carries no single class: read the annotation.
        const written = node.type?.getText() ?? "";
        const named = STATE_CLASSES.find((cls) => new RegExp(`\\b${cls}\\b`).test(written));
        const optional = ts.isParameter(node) && node.questionToken !== undefined;
        const wanted = named === "SpawnState" ? "sp" : "sup";
        if (named && (written !== named || optional || node.name.text !== wanted)) {
          facts.otherNames.push(`${at(node)}: ${node.name.text} is typed ${written}`);
        }
      } else if (
        (ts.isParameter(node) || ts.isVariableDeclaration(node)) &&
        !ts.isIdentifier(node.name)
      ) {
        // A destructuring that takes fields out of a state object by name.
        const source = ts.isVariableDeclaration(node) ? node.initializer : undefined;
        const type = source ? typeName(source) : typeName(node);
        if (type && STATE_CLASSES.includes(type)) {
          facts.otherNames.push(`${at(node)}: destructures a ${type}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return facts;
}

describe("the supervisor's two state objects are reached one way (tech-debt D4 step 1)", () => {
  // One program for the block: about two seconds.
  let cached: StateFacts | undefined;
  const facts = (): StateFacts => cached as StateFacts;
  beforeAll(() => {
    cached = stateFacts();
  }, 60_000);

  it("each is made in one place", () => {
    expect(facts().constructions.sort()).toEqual([
      "spawn/spawnOnce:SpawnState",
      "supervisor/createSupervisor:SupervisorState",
    ]);
    // And only the directory and the entry can import the classes (the
    // importer pin above), so no other file can make or name one.
    for (const file of [STATE, SPAWN_STATE]) {
      const importers = [...IMPORTS].filter(([, to]) => to.includes(file)).map(([f]) => f);
      expect(
        importers.every((f) => SUPERVISOR_FILES.includes(f)),
        file,
      ).toBe(true);
      expect(importers.length, file).toBeGreaterThan(3);
    }
  });

  it("a state object is always `sup` or `sp`: no alias, no destructuring, no element access", () => {
    expect(facts().otherNames).toEqual([]);
    expect(facts().elementAccesses).toEqual([]);
    // So every write the checker resolves to a state field is spelled
    // `sup.field` or `sp.field`, which is what the text scans key on.
    expect(facts().aliasedWrites).toEqual([]);
    expect(facts().writes.size).toBeGreaterThan(80);
  });

  it("a state object is only read through or passed on as its own class", () => {
    // When the state was closure variables, a write had to name its variable.
    // A field can be written by anything handed the object, so the object is
    // handed only to a parameter typed as its class: never to a structural
    // type, `object`, a union, a cast, a return, a spread or a property.
    expect(facts().handedOn).toEqual([]);
  });

  it("the checker's writes are the text scan's writes", () => {
    const byText = supervisorSites((node) => {
      const isWrite =
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          stateField(node.left) !== null) ||
        ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken ||
            node.operator === ts.SyntaxKind.MinusMinusToken) &&
          stateField(node.operand) !== null);
      return isWrite ? "" : null;
    }).length;
    const byChecker = [...facts().writes.values()].reduce((n, sites) => n + sites.length, 0);
    expect(byChecker).toBe(byText);
    expect(byChecker).toBeGreaterThan(200);
  });

  it("the two objects share no field name", () => {
    const fieldsOf = (file: string, cls: string): string[] => {
      const sf = ts.createSourceFile(
        file,
        SRC_FILES.get(file) as string,
        ts.ScriptTarget.Latest,
        true,
      );
      const names: string[] = [];
      sf.forEachChild((node) => {
        if (!ts.isClassDeclaration(node) || node.name?.text !== cls) return;
        for (const member of node.members) {
          if (ts.isPropertyDeclaration(member)) names.push(member.name.getText());
          if (ts.isConstructorDeclaration(member)) {
            for (const p of member.parameters) names.push(p.name.getText());
          }
        }
      });
      return names;
    };
    const sup = [...fieldsOf(STATE, "SupervisorBase"), ...fieldsOf(STATE, "SupervisorState")];
    const sp = fieldsOf(SPAWN_STATE, "SpawnState");
    expect(sup.length).toBeGreaterThan(90);
    expect(sp.length).toBeGreaterThan(30);
    expect(new Set(sup).size).toBe(sup.length);
    expect(sup.filter((name) => sp.includes(name))).toEqual([]);
    // What the supervisor is handed and its upward calls are never reassigned.
    const state = SRC_FILES.get(STATE) as string;
    expect(state).toContain(
      "    readonly opts: SupervisorOpts,\n    readonly up: SupervisorUpCalls,\n",
    );
  });

  it("what one spawn is given once is assigned once, in spawnOnce", () => {
    // `plan` and `run` are the constructor's; the rest were `const`s of the
    // old `spawnOnce` that its handlers read. The compiler no longer refuses
    // a second assignment or a read before the first, so this does.
    const spawnState = SRC_FILES.get(SPAWN_STATE) as string;
    expect(spawnState).toContain(
      "    readonly plan: SpawnPlan,\n    readonly run: SpawnRun | null,\n",
    );
    for (const field of [
      "spawned",
      "onStdinGone",
      "spawnedAt",
      "noteNoConversation",
      "unsubscribeFromEvents",
    ]) {
      expect(facts().writes.get(`SpawnState.${field}`), field).toEqual(["spawn/spawnOnce"]);
    }
    expect(facts().writes.has("SpawnState.plan")).toBe(false);
    expect(facts().writes.has("SpawnState.run")).toBe(false);
    expect(facts().writes.has("SupervisorBase.opts")).toBe(false);
    expect(facts().writes.has("SupervisorBase.up")).toBe(false);
    // Every other field of a spawn is first assigned in `spawnOnce` too: none
    // is written only by a handler, which would leave it unset until that runs.
    const spawnOnly = [...facts().writes]
      .filter(([key]) => key.startsWith("SpawnState."))
      .filter(([, sites]) => !sites.includes("spawn/spawnOnce"))
      .map(([key]) => key);
    expect(spawnOnly).toEqual([]);
    expect(SRC_FILES.get(SPAWN) as string).toContain("const sp = new SpawnState(");
  });
});
