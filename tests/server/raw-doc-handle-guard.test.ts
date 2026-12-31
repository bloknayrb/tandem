/**
 * Guards on who holds a raw `Y.Doc` / `Y.Map`, and who touches the annotation
 * maps with one (#1700).
 *
 * **The decision this enforces (ADR-035, amendment of 2026-12-25).** Content
 * handlers may bind the raw doc: they read and write the document's text, which
 * is what it is for. What must not happen by accident is a new file reaching the
 * ANNOTATION maps, because the lifecycle carries the ADR-027 guards, the `rev`
 * bump and the origin tag, and a direct `map.set` skips all three.
 *
 * Three checks, all inside `check` because the gate is the test, as with
 * `tests/scripts/audit-origins.test.ts`:
 *
 *   1. The files that mention `requireDocument` outside a comment equal
 *      `REQUIRE_DOCUMENT_FILES` exactly. By FILE, not by call count, so an
 *      unrelated edit to a handler in an allowlisted file does not go red.
 *   2. The files under `src/server/` that name an annotation-map key constant
 *      equal `ANNOTATION_MAP_FILES` exactly, and no `requireDocument` caller is
 *      among them. It covers a doc obtained any way, `getOrCreateDocument`
 *      included. Readers are on the list too: a scan by name cannot tell a read
 *      from a write.
 *   3. No class in a `.ts` file under `src/server/` or `src/shared/` declares a
 *      PUBLIC property, get accessor, method or constructor parameter property
 *      whose type annotation names `Y.Doc` or `Y.Map`.
 *
 * **WHAT IT DOES NOT CLAIM.** The scans are syntactic. A function handed the
 * annotations map as a PARAMETER (`positions.ts`'s `refreshRange`,
 * `documents/annotation-wiring.ts`) or the key as one (`mcp/typing-presence.ts`)
 * names no key and is invisible to check 2. So are a caller of an exported
 * accessor (`reconciledRepliesMap` in `annotations/key-identity.ts`) and a second
 * write added to a file already listed. In check 3, a
 * member with no type annotation that still reaches the doc, an aliased import
 * (`import { Doc } from "yjs"`), an interface field and an exported function
 * returning a raw doc are all invisible.
 */

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { filesMentioning, SRC_FILES } from "../helpers/src-tree.js";

/**
 * Every file under `src/` that names `requireDocument` outside a comment. The
 * definition, the re-exporting facade, and the files whose handlers bind the
 * raw doc today. Adding a row is a decision, and this edit is where it is
 * made.
 */
const REQUIRE_DOCUMENT_FILES: readonly string[] = [
  "src/server/documents/registry.ts",
  "src/server/local-model/collaborator.ts",
  "src/server/mcp/document-service.ts",
  "src/server/mcp/document.ts",
];

/** Annotation records and replies are reached under these two keys. */
const ANNOTATION_MAP_KEYS = ["Y_MAP_ANNOTATIONS", "Y_MAP_ANNOTATION_REPLIES"] as const;

/**
 * Every file under `src/server/` that names an annotation-map key outside a
 * comment, by what it does there. A new row is a decision: a write that creates,
 * resolves, edits, removes or replies belongs on the lifecycle or the store.
 */
const ANNOTATION_MAP_FILES: readonly string[] = [
  // The seam itself.
  "src/server/annotations/lifecycle.ts",
  "src/server/mcp/document-store.ts",

  // Position-only writes (ADR-035's exception). The remap and the re-anchor cover
  // every record type, notes included; the retype pass only Claude's own.
  "src/server/documents/reload-remap.ts",
  "src/server/documents/closed-file-anchors.ts",
  "src/server/documents/pmd-refill-cells.ts",
  "src/server/mcp/edit-deleted-annotations.ts",
  "src/server/mcp/edit-reanchor.ts",

  // Loads, moves or clears whole records: a file, a session, a window copy.
  "src/server/annotations/rename-recovery.ts",
  "src/server/annotations/sync.ts",
  "src/server/documents/open.ts",
  "src/server/documents/populate.ts",
  "src/server/documents/short-name-records.ts",
  "src/server/documents/window-copy.ts",

  // A `.pmd`'s own comments: the importer (its own write family, ADR-035 Unit 8h)
  // and the exporter, which only reads.
  "src/server/documents/pmd-comments-in.ts",
  "src/server/documents/pmd-comments-out.ts",

  // Repairs or arbitrates what another writer stored.
  "src/server/annotations/arbiter-deleted-keys.ts",
  "src/server/annotations/key-identity.ts",
  "src/server/annotations/thread-answers-trust.ts",
  "src/server/annotations/write-arbiter.ts",
  "src/server/events/observers/reply-client-undo.ts",

  // The Solo-mode marker, set and cleared.
  "src/server/annotations/held-in-solo.ts",
  "src/server/mcp/routes/mode-release.ts",

  // The welcome document's seeded examples.
  "src/server/mcp/tutorial-annotations.ts",

  // Names the key only to read, observe or pass it on.
  "src/server/acp/permission-view.ts",
  "src/server/documents/detached-notice.ts",
  "src/server/documents/scratchpad-saves.ts",
  "src/server/events/observers/annotations.ts",
  "src/server/events/observers/replies.ts",
  // The inbox (three of the files `mcp/awareness.ts` was split into).
  "src/server/inbox/chat-settle.ts",
  "src/server/inbox/ledgers.ts",
  "src/server/inbox/state.ts",
  "src/server/mcp/annotations.ts",
  "src/server/mcp/routes/remove-annotation.ts",
];

/** `file#Class.member` entries allowed to stay public. None today. */
const ALLOWED_PUBLIC_RAW_MEMBERS: readonly string[] = [];

const RAW_TYPE = /\bY\.(Doc|Map)\b/;

/** `Class.member` for every public class member whose type annotation names a raw handle. */
function detect(src: string): string[] {
  const sf = ts.createSourceFile("probe.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];

  const isPublic = (node: ts.Node, name: ts.Node): boolean => {
    if (ts.isPrivateIdentifier(name)) return false;
    const modifiers = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
    return !modifiers.some(
      (m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
    );
  };
  const names = (type: ts.TypeNode | undefined): boolean =>
    type !== undefined && RAW_TYPE.test(type.getText(sf));

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const cls = node.name?.text ?? "<anonymous>";
      for (const member of node.members) {
        if (
          ts.isPropertyDeclaration(member) ||
          ts.isGetAccessorDeclaration(member) ||
          ts.isMethodDeclaration(member)
        ) {
          if (isPublic(member, member.name) && names(member.type)) {
            found.push(`${cls}.${member.name.getText(sf)}`);
          }
        } else if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) {
            if (!ts.isParameterPropertyDeclaration(param, member)) continue;
            if (isPublic(param, param.name) && names(param.type)) {
              found.push(`${cls}.${param.name.getText(sf)}`);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const SCANNED = [...SRC_FILES.keys()].filter((rel) => /^src\/(server|shared)\/.+\.ts$/.test(rel));

describe("raw doc handle guard (#1700)", () => {
  it("the files that mention requireDocument are exactly REQUIRE_DOCUMENT_FILES", () => {
    expect(
      filesMentioning("requireDocument"),
      "A file started or stopped naming requireDocument, which hands out a raw Y.Doc. " +
        "Edit REQUIRE_DOCUMENT_FILES in tests/server/raw-doc-handle-guard.test.ts deliberately (#1700).",
    ).toEqual([...REQUIRE_DOCUMENT_FILES].sort());
  });

  it("the src/server files naming an annotation-map key are exactly ANNOTATION_MAP_FILES", () => {
    const naming = new Set(ANNOTATION_MAP_KEYS.flatMap((key) => filesMentioning(key)));
    expect(
      [...naming].filter((rel) => rel.startsWith("src/server/")).sort(),
      "A file started or stopped naming an annotation map. Route a write through " +
        "AnnotationLifecycle or YDocStore; otherwise edit ANNOTATION_MAP_FILES in " +
        "tests/server/raw-doc-handle-guard.test.ts deliberately (#1700).",
    ).toEqual([...ANNOTATION_MAP_FILES].sort());
  });

  it("no requireDocument caller names an annotation map", () => {
    expect(REQUIRE_DOCUMENT_FILES.filter((rel) => ANNOTATION_MAP_FILES.includes(rel))).toEqual([]);
  });

  it("detector control: a public readonly Y.Doc member is reported", () => {
    expect(detect("class A { readonly doc: Y.Doc }")).toEqual(["A.doc"]);
  });

  it("detector control: #private and private members are not reported", () => {
    expect(detect("class B { #doc: Y.Doc; private m: Y.Map<unknown> }")).toEqual([]);
  });

  it("no class under src/server or src/shared grows a public raw Y.Doc / Y.Map member", () => {
    // The walk reaches the file holding the store's private raw fields, so an
    // empty result is a scan of the place the answer would be, not of nothing.
    expect(SCANNED).toContain("src/server/mcp/document-store.ts");
    const found = SCANNED.flatMap((rel) =>
      detect(SRC_FILES.get(rel) as string).map((entry) => `${rel}#${entry}`),
    );
    expect(
      found,
      "A class exposes a raw Y.Doc / Y.Map publicly. Route the caller through the store seam " +
        "instead, or add the entry to ALLOWED_PUBLIC_RAW_MEMBERS with a reason (#1700).",
    ).toEqual([...ALLOWED_PUBLIC_RAW_MEMBERS]);
  });
});
