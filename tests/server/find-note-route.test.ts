/** `POST /api/document/find-note`: who may ask, and about which documents. */
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _setInstallRootForTests } from "../../src/server/documents/editable-tier.js";
import { addDoc } from "../../src/server/documents/registry-testing.js";
import { makeFindNoteHandler } from "../../src/server/mcp/routes/find-note.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OWN = "http://127.0.0.1:3479";
const handler = makeFindNoteHandler(
  createOwnWindowPolicy({
    getBound: () => ({ address: "127.0.0.1", port: 3479 }),
    desktop: false,
  }),
);

interface From {
  origin?: string | undefined;
  remoteAddress?: string;
  handle?: typeof handler;
}

async function ask(
  body: unknown,
  { remoteAddress = "127.0.0.1", handle = handler, ...from }: From = {},
) {
  const origin = "origin" in from ? from.origin : OWN;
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
  });
  const req = {
    method: "POST",
    body,
    headers: { origin },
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
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-find-note-")));
  await fs.mkdir(path.join(dir, "sub"));
  await fs.writeFile(path.join(dir, "sub", "Note.md"), "");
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

describe("find-note", () => {
  it("tells Tandem's own window which notes a name could mean", async () => {
    const answer = await ask({ documentId: "md", target: "Note#Top" });
    expect(answer.status).toBe(200);
    expect(answer.headers["Cache-Control"]).toBe("no-store");
    expect(answer.body.data).toMatchObject({
      matches: [{ filePath: path.join(dir, "sub", "Note.md"), shown: "sub/Note.md", opens: true }],
      cut: false,
    });
  });

  it.each([
    ["another port", { origin: "http://127.0.0.1:5000" }],
    ["no origin", { origin: undefined }],
    ["another computer", { remoteAddress: "192.168.1.9" }],
    ["a server with no policy", { handle: makeFindNoteHandler(undefined) }],
  ])("refuses %s, naming nothing", async (_, from: From) => {
    const answer = await ask({ documentId: "md", target: "Note" }, from);
    expect(answer.status).toBe(403);
    expect(JSON.stringify(answer.body)).not.toContain("Note.md");
  });

  it.each([
    [{ documentId: "gone", target: "Note" }],
    [{ documentId: "txt", target: "Note" }],
    [{ documentId: "md", target: 7 }],
    [{ documentId: "md", target: "x".repeat(1025) }],
    [undefined],
  ])("refuses %j", async (body) => {
    expect((await ask(body)).status).toBe(400);
  });

  it("says why nothing was looked up", async () => {
    const reason = async (documentId: string, target: string) => {
      const { status, body } = await ask({ documentId, target });
      return [status, body.reason];
    };
    expect(await reason("md", "C:\\x")).toEqual([409, "outside"]);
    expect(await reason("up", "Note")).toEqual([409, "no-folder"]);
    // A document of Tandem's own.
    _setInstallRootForTests(dir);
    expect(await reason("md", "Note")).toEqual([409, "no-folder"]);
  });
});
