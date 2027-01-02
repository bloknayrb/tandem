/**
 * `/api/pmd/source` and `/api/pmd/source/check` (`mcp/routes/pmd-source.ts`):
 * who may ask, what a request must hold, and the answers' shapes. What an apply
 * does to the document is in `pmd-source.test.ts`.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-srcr-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

import { MAX_SOURCE_BYTES } from "../../src/server/documents/markdown-source.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import {
  makePmdSourceApplyHandler,
  makePmdSourceCheckHandler,
  makePmdSourceHandler,
} from "../../src/server/mcp/routes/pmd-source.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OWN = "http://127.0.0.1:3479";
const policy = createOwnWindowPolicy({
  getBound: () => ({ address: "127.0.0.1", port: 3479 }),
  desktop: false,
});
const read = makePmdSourceHandler(policy);
const apply = makePmdSourceApplyHandler(policy);
const check = makePmdSourceCheckHandler(policy);
type Handler = (req: Request, res: Response) => Promise<void>;

interface From {
  origin?: string;
  address?: string;
}

async function ask(
  handler: Handler,
  sent: { query?: object; body?: unknown },
  { origin = OWN, address = "127.0.0.1" }: From = {},
) {
  const got = {
    status: 200,
    body: {} as Record<string, unknown>,
    headers: {} as Record<string, string>,
  };
  const res = {
    setHeader(name: string, value: string) {
      got.headers[name] = value;
      return res;
    },
    status(code: number) {
      got.status = code;
      return res;
    },
    json(answer: Record<string, unknown>) {
      got.body = answer;
      return res;
    },
  };
  const req = { headers: { origin }, query: {}, ...sent, socket: { remoteAddress: address } };
  await handler(req as unknown as Request, res as unknown as Response);
  return got;
}

const FILE = "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nFirst.\n\nLast.\n%PMD:end\n";

let dir: string;
let id: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-srcr-"));
  file = path.join(dir, "a.pmd");
  await fs.writeFile(file, FILE);
  id = (await openFromDisk(file)).documentId;
});
afterEach(async () => {
  clearOpenDocs();
  await fs.rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await shutdownPmdPages();
  await teardownFileAppDataDir();
});

const readNow = async () =>
  (await ask(read, { query: { documentId: id } })).body as { markdown: string; revision: string };

describe("who may use a .pmd's source", () => {
  it.each([
    ["another page on this computer", { origin: "http://127.0.0.1:1" }],
    ["another computer", { address: "192.168.1.20" }],
  ])("refuses %s, and shows and changes nothing", async (_who, from) => {
    const { revision } = await readNow();
    const body = { documentId: id, markdown: "Theirs.", revision };
    for (const [handler, sent] of [
      [read, { query: { documentId: id } }],
      [apply, { body }],
      [check, { body }],
    ] as const) {
      const got = await ask(handler, sent, from);
      expect(got.status).toBe(403);
      expect(JSON.stringify(got.body)).not.toContain("First");
    }
    expect((await readNow()).markdown).toBe("First.\n\nLast.");
  });
});

describe("what a request must hold", () => {
  it("names an open .pmd", async () => {
    const md = path.join(dir, "b.md");
    await fs.writeFile(md, "# Not one\n");
    const other = (await openFromDisk(md)).documentId;
    for (const documentId of ["nope", other]) {
      expect((await ask(read, { query: { documentId } })).status).toBeGreaterThanOrEqual(400);
      const body = { documentId, markdown: "x", revision: "0".repeat(64) };
      expect((await ask(apply, { body })).status).toBe(404);
      expect((await ask(check, { body })).status).toBe(404);
    }
  });

  it("has text, under the size limit, and the revision it was made from", async () => {
    const { revision } = await readNow();
    const long = "a".repeat(MAX_SOURCE_BYTES + 1);
    const status = async (body: object) =>
      (await ask(apply, { body: { documentId: id, ...body } })).status;
    expect(await status({ revision })).toBe(400);
    expect(await status({ markdown: 7, revision })).toBe(400);
    expect(await status({ markdown: "x" })).toBe(400);
    expect(await status({ markdown: "x", revision: "latest" })).toBe(400);
    expect(await status({ markdown: long, revision })).toBe(413);
    expect((await readNow()).markdown).toBe("First.\n\nLast.");
  });
});

describe("the answers", () => {
  it("an apply gives the new source and its revision, and leaves the file alone", async () => {
    const { revision } = await readNow();
    const got = await ask(apply, {
      body: { documentId: id, markdown: "First, changed.\r\n\r\nLast.", revision },
    });
    expect(got).toMatchObject({
      status: 200,
      body: { success: true, markdown: "First, changed.\n\nLast." },
    });
    expect(got.body).toMatchObject(await readNow());
    expect(await fs.readFile(file, "utf-8")).toBe(FILE);
  });

  it("a stale apply is a 409 with the source as it is now", async () => {
    const now = await readNow();
    const body = { documentId: id, markdown: "Mine.", revision: "0".repeat(64) };
    expect(await ask(apply, { body })).toMatchObject({
      status: 409,
      body: { error: "DOCUMENT_CHANGED", ...now },
    });
  });

  it("a check names the line that stops the pages", async () => {
    const body = { documentId: id, markdown: "First.\n\n::: note\nLast." };
    const got = await ask(check, { body });
    expect(got.status).toBe(200);
    expect(got.body.problems).toMatchObject([{ code: "unclosed-directive", line: 3 }]);
  });
});
