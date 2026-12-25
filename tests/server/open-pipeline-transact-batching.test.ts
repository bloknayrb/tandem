import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

// Match the isolation pattern in open-pipeline-lifecycle.test.ts so this file
// does not collide with concurrent test files using the same app-data dir.
vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-transact-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return {
    ...original,
    SESSION_DIR: pathMod.join(appDataDir, "sessions"),
  };
});

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
}));

// Mock node:crypto's randomUUID so the upload-path test can pre-compute the
// synthetic docId that openFromUpload will mint, then pre-subscribe to
// the matching Y.Doc before invoking the opener. The mock falls through to
// the real implementation unless an explicit one-shot return is queued.
const cryptoMocks = vi.hoisted(() => ({ randomUUID: vi.fn() }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: (...args: Parameters<typeof actual.randomUUID>) => {
      const next = cryptoMocks.randomUUID.getMockImplementation();
      if (next) return cryptoMocks.randomUUID(...args);
      return actual.randomUUID(...args);
    },
  };
});

import { openFromDisk, openFromUpload } from "../../src/server/documents/open.js";
import { removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { docIdFromPath } from "../../src/server/mcp/document-model.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { INTERNAL_ORIGIN } from "../../src/shared/origins.js";
import { UPLOAD_PREFIX } from "../../src/shared/paths.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { pmdText } from "../helpers/pmd-fixture.js";
import {
  asChangedKey,
  listenForTransactions,
  type TxnRecord,
} from "../helpers/yjs-transactions.js";

let tmpDir: string;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) {
    removeDoc(id);
  }
  setActiveDocId(null);
  vi.clearAllMocks();
  cryptoMocks.randomUUID.mockReset();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-transact-"));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

// Build a stress-shape markdown: many headings, nested lists, inline code,
// bold/italic — mirrors the document that surfaced the pre-batching freeze.
function buildStressMarkdown(sectionCount: number): string {
  const sections: string[] = ["# Stress fixture", ""];
  for (let i = 0; i < sectionCount; i++) {
    sections.push(
      `## Section ${i}`,
      "",
      `Paragraph with **bold**, *italic*, and \`inline code\` plus a [link](https://example.test).`,
      "",
      `- Bullet one with \`code\` and **emphasis**.`,
      `- Bullet two referencing \`section-${i}\`.`,
      `  - Nested bullet with *italic*.`,
      "",
      "```ts",
      `const value${i} = "fenced code block ${i}";`,
      "```",
      "",
    );
  }
  return sections.join("\n");
}

// Pre-subscribe to the Y.Doc that openFromDisk will reuse, so we capture every
// update event during the open. getOrCreateDocument returns the same instance
// the opener later picks up via the same docId.
async function captureUpdatesDuringOpen(
  filePath: string,
): Promise<{ updates: TxnRecord[]; doc: Y.Doc }> {
  const docId = docIdFromPath(filePath);
  const doc = getOrCreateDocument(docId);
  const { records: updates, detach } = listenForTransactions(doc);
  try {
    await openFromDisk(filePath);
  } finally {
    detach();
  }
  return { updates, doc };
}

// Same as above for the upload path. Pre-stubs randomUUID so we can pre-resolve
// the synthetic docId that openFromUpload will mint.
async function captureUpdatesDuringOpenFromContent(
  fileName: string,
  content: string,
): Promise<{ updates: TxnRecord[]; doc: Y.Doc }> {
  const uuid = "test-uuid-batching";
  cryptoMocks.randomUUID.mockImplementation(() => uuid);
  const syntheticPath = `${UPLOAD_PREFIX}${uuid}/${fileName}`;
  const docId = docIdFromPath(syntheticPath);
  const doc = getOrCreateDocument(docId);
  const { records: updates, detach } = listenForTransactions(doc);
  try {
    await openFromUpload(fileName, content);
  } finally {
    detach();
  }
  return { updates, doc };
}

// ---------------------------------------------------------------------------
// #609 contract: doc-content population must run inside a single MCP_ORIGIN
// transaction. Pre-fix, mdastToYDoc fired one Yjs update per fragment.insert /
// xmlText.insert — for the ~4500-token revision-request doc that meant
// thousands of tiny updates flooding y-prosemirror and freezing the client.
//
// Asserting on total transaction count would couple this test to unrelated
// finalizeDocOpen steps (writeDocMeta, initSavedBaseline, broadcastOpenDocs all
// transact too). Instead we assert on the *content-touching* contract: every
// XmlFragment change during open must arrive in a single batched transaction
// tagged MCP_ORIGIN. Applies to the success path only — the cleanup-on-failure
// path legitimately produces two XmlFragment touches (failed-populate flush +
// cleanup), so use the per-update origin loop instead.
// ---------------------------------------------------------------------------

function assertSingleBatchedPopulate(doc: Y.Doc, updates: TxnRecord[]): void {
  const fragment = doc.getXmlFragment("default");
  const fragmentTouches = updates.filter((u) => u.changedTypes.has(asChangedKey(fragment)));
  expect(fragmentTouches.length).toBe(1);
  for (const u of fragmentTouches) {
    expect(u.origin).toBe(INTERNAL_ORIGIN);
  }
}

describe("loadContentIntoDoc — batching contract (#609)", () => {
  it("md: stress-shape fixture populates inside a single XmlFragment transaction", async () => {
    const filePath = path.join(tmpDir, "stress.md");
    // ~80 sections → thousands of inline inserts pre-fix.
    await fs.writeFile(filePath, buildStressMarkdown(80));

    const { updates, doc } = await captureUpdatesDuringOpen(filePath);
    assertSingleBatchedPopulate(doc, updates);
  });

  it("txt: populate is batched into one XmlFragment transaction", async () => {
    const filePath = path.join(tmpDir, "stress.txt");
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}: ${"lorem ".repeat(8)}`);
    await fs.writeFile(filePath, lines.join("\n"));

    const { updates, doc } = await captureUpdatesDuringOpen(filePath);
    assertSingleBatchedPopulate(doc, updates);
  });

  it("pmd: populate is batched into one XmlFragment transaction", async () => {
    // The `.pmd` structural branch rather than the markdown one: guards against
    // a refactor that hoists its apply out of the shared transact closure.
    const filePath = path.join(tmpDir, "stress.pmd");
    await fs.writeFile(filePath, pmdText(buildStressMarkdown(80)));

    const { updates, doc } = await captureUpdatesDuringOpen(filePath);
    assertSingleBatchedPopulate(doc, updates);
  });
});

describe("openFromUpload — batching contract (#609)", () => {
  it("md upload: populate is batched into one XmlFragment transaction", async () => {
    const content = buildStressMarkdown(80);
    const { updates, doc } = await captureUpdatesDuringOpenFromContent("stress.md", content);
    assertSingleBatchedPopulate(doc, updates);
  });

  it("pmd upload: populate is batched into one XmlFragment transaction", async () => {
    const { updates, doc } = await captureUpdatesDuringOpenFromContent(
      "stress.pmd",
      pmdText(buildStressMarkdown(80)),
    );
    assertSingleBatchedPopulate(doc, updates);
  });
});
