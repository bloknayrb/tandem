/** `POST /api/document/pictures` and `/picture`: who may ask, and about which documents. */
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _setInstallRootForTests } from "../../src/server/documents/editable-tier.js";
import { addDoc } from "../../src/server/documents/registry-testing.js";
import {
  makeFindPicturesHandler,
  makeReadPictureHandler,
} from "../../src/server/mcp/routes/note-pictures.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { npmServerPolicy } from "../helpers/own-window-policy.js";

const OWN = "http://127.0.0.1:3479";
const policy = npmServerPolicy({ address: "127.0.0.1", port: 3479 });
const find = makeFindPicturesHandler(policy);
const read = makeReadPictureHandler(policy);

/** One pixel. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

async function ask(
  handle: typeof find,
  body: unknown,
  from: { origin?: string | undefined; remoteAddress?: string } = {},
) {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    headersSent: false,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(value: unknown) {
      this.body = value;
      return this;
    },
    end(value: unknown) {
      this.body = value;
      return this;
    },
  });
  const remoteAddress = from.remoteAddress ?? "127.0.0.1";
  const req = {
    method: "POST",
    body,
    headers: { origin: "origin" in from ? from.origin : OWN },
    socket: { remoteAddress },
    ip: remoteAddress,
  };
  await handle(req as unknown as Request, res as unknown as Response);
  return {
    status: res.statusCode,
    body: res.body as Record<string, unknown>,
    headers: res.headers,
  };
}

let dir: string;
beforeEach(async () => {
  _setInstallRootForTests(null);
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pictures-route-")));
  await fs.writeFile(path.join(dir, "x.png"), PNG);
  const doc = (id: string, name: string, format: string, source: "file" | "upload" = "file") =>
    addDoc(id, { id, filePath: path.join(dir, name), format, readOnly: false, source });
  doc("md", "Me.md", "md");
  doc("txt", "Me.txt", "txt");
  doc("up", "Up.md", "md", "upload");
});
afterEach(async () => {
  clearOpenDocs();
  _setInstallRootForTests("unread");
  await fs.rm(dir, { recursive: true, force: true });
});

const targets = [
  { form: "path", text: "x.png" },
  { form: "name", text: "gone.png" },
];

describe("a note's pictures", () => {
  it("are described to Tandem's own window, and then sent one by one", async () => {
    const found = await ask(find, { documentId: "md", targets });
    expect(found.status).toBe(200);
    expect(found.headers["Cache-Control"]).toBe("no-store");
    expect(found.body.data).toEqual([
      { at: "/x.png", v: expect.any(String), type: "image/png", w: 1, h: 1 },
      { reason: "missing" },
    ]);
    const { at, v } = (found.body.data as { at: string; v: string }[])[0];
    const sent = await ask(read, { documentId: "md", at, v });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual(PNG);
    expect(sent.headers).toMatchObject({
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    const old = await ask(read, { documentId: "md", at, v: "1-1" });
    expect([old.status, old.body.reason]).toEqual([409, "changed"]);
  });

  it.each([
    ["another port", { origin: "http://127.0.0.1:5000" }],
    ["another site", { origin: "https://example.com" }],
    ["a page with no address", { origin: "null" }],
    ["no origin", { origin: undefined }],
    ["another computer", { remoteAddress: "192.168.1.9" }],
  ])("are not for %s", async (_who, from) => {
    for (const [handle, body] of [
      [find, { documentId: "md", targets }],
      [read, { documentId: "md", at: "/x.png", v: "1" }],
    ] as const) {
      expect((await ask(handle, body, from)).status).toBe(403);
    }
  });

  it("are refused by a server with no window of its own", async () => {
    expect(
      (await ask(makeFindPicturesHandler(undefined), { documentId: "md", targets })).status,
    ).toBe(403);
  });

  it("are not looked for from a document without a folder", async () => {
    const up = await ask(find, { documentId: "up", targets });
    expect(up.body.data).toEqual([{ reason: "no-folder" }, { reason: "no-folder" }]);
    const sent = await ask(read, { documentId: "up", at: "/x.png", v: "1" });
    expect([sent.status, sent.body.reason]).toEqual([409, "no-folder"]);
  });

  it.each([
    [undefined],
    [{ documentId: "txt", targets }],
    [{ documentId: "gone", targets }],
    [{ documentId: "md" }],
    [{ documentId: "md", targets: [{ form: "web", text: "x" }] }],
    [{ documentId: "md", targets: [null] }],
    [{ documentId: "md", targets: [{ form: "path", text: "x".repeat(1025) }] }],
    [{ documentId: "md", targets: Array(201).fill(targets[0]) }],
  ])("need a question that can be answered (%#)", async (body) => {
    expect((await ask(find, body)).status).toBe(400);
  });

  it("need a place and a version to be sent", async () => {
    expect((await ask(read, { documentId: "md", at: "/x.png" })).status).toBe(400);
    expect((await ask(read, { documentId: "md", v: "1" })).status).toBe(400);
  });
});
