import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createKeychain,
  KEYCHAIN_SERVICE_MODELS,
} from "../../../src/server/integrations/keychain.js";
import { autoDefaultHonoured } from "../../../src/server/local-model/answering-change.js";
import {
  ANSWERING_CHANGED_NOTICE_KEY,
  answeringChangedNotice,
  answeringFingerprint,
  answeringSwitchedNotice,
  baselineAdoptedNotice,
  createLocalModelCollaborator,
  DEFAULT_COLLABORATOR_DEPS,
} from "../../../src/server/local-model/collaborator.js";
import { handleNotifyStream } from "../../../src/server/mcp/routes/notify-stream.js";
import { registerModelsRoutes } from "../../../src/server/models/api-routes.js";
import {
  __flushLocalModelAnnouncedForTests,
  BASELINE_ADOPTED_NOTICE_KEY,
  LOCAL_MODEL_ANNOUNCED_FILE_NAME,
  LOCAL_MODEL_BASELINE_FILE_NAME,
  SETTINGS_CHANGED_NOTICE,
  SETTINGS_CHANGED_NOTICE_KEY,
} from "../../../src/server/models/local-model-announced.js";
import {
  __resetLocalModelSettingsForTests,
  EDITING_ON_NOTICE,
  EDITING_ON_NOTICE_KEY,
  isLocalModelEditingEnabled,
  LOCAL_MODEL_SETTINGS_FILE_NAME,
  primeLocalModelSettings,
} from "../../../src/server/models/local-model-settings.js";
import { createOwnWindowPolicy } from "../../../src/server/models/own-window.js";
import {
  __resetModelRegistryForTests,
  getModelsEtag,
  primeModelStoreCache,
} from "../../../src/server/models/registry.js";
import { createModelStore, MODELS_FILE_NAME } from "../../../src/server/models/store.js";
import {
  getBuffer,
  resetForTesting as resetNotifications,
  subscribe as subscribeNotifications,
} from "../../../src/server/notifications.js";
import { TAURI_SIDECAR_ARGV_FLAG } from "../../../src/server/platform.js";
import { clearStartupNotices, getStartupNotices } from "../../../src/server/startup-notices.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  TAURI_HOSTNAME,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../../src/shared/constants.js";
import {
  API_MODELS,
  API_MODELS_LOCAL_SETTINGS,
  type ModelsEntry,
  type ModelsFile,
} from "../../../src/shared/models/contract.js";
import { withInternal } from "../../../src/shared/origins.js";

/**
 * The notices fit the own-window rule (#2404, R3): through the REAL routes, the
 * real registry and settings modules, the real record on disk and the
 * collaborator's real wiring (`DEFAULT_COLLABORATOR_DEPS`' `answering`,
 * `announced` and `onModelsChanged`). Only the model run and the event queue
 * are doubles: no chat is sent in this file.
 *
 * `restart()` models a new process on the same app-data directory: nothing is
 * remembered but the files. `boot()` is what a lit `src/server/index.ts` does:
 * prime the registry, prime the settings, wire the collaborator.
 *
 * A record write is failed or held by replacing `atomicWriteConfigFile` for
 * that one file — never by file permissions — so the cases mean the same thing
 * on Windows and POSIX.
 */
const writeControl = vi.hoisted(() => ({
  /** Resolve / reject handles of announced-file writes being held in flight. */
  held: [] as Array<{ release: () => void; fail: () => void }>,
  hold: false,
  /** Content of every write of the announced file that was allowed through. */
  landed: [] as string[],
}));

vi.mock("../../../src/server/integrations/storage.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/server/integrations/storage.js")>();
  return {
    ...actual,
    atomicWriteConfigFile: async (file: string, content: string): Promise<void> => {
      if (!file.endsWith("local-model-announced.json")) {
        return actual.atomicWriteConfigFile(file, content);
      }
      if (writeControl.hold) {
        await new Promise<void>((resolve, reject) => {
          writeControl.held.push({
            release: resolve,
            fail: () => reject(new Error("simulated write failure")),
          });
        });
      }
      await actual.atomicWriteConfigFile(file, content);
      writeControl.landed.push(content);
    },
  };
});

const OWN_WINDOW_ORIGIN = `http://${TAURI_HOSTNAME}`;
const ALLOWANCE_ORIGIN = "http://127.0.0.1:5173";
const passthrough = (_req: Request, _res: Response, next: NextFunction) => next();

const A: ModelsEntry = {
  id: "entry-a",
  provider: "local-ollama",
  displayName: "Model A",
  modelId: "qwen2.5:14b-instruct",
  endpoint: "http://127.0.0.1:11434",
  enabled: true,
};
const B: ModelsEntry = {
  id: "entry-b",
  provider: "local-llamacpp",
  displayName: "Model B",
  modelId: "/models/secret-path/mistral.gguf",
  endpoint: "http://127.0.0.1:11435",
  enabled: true,
};
/** A third enabled local entry, with its own Endpoint (#1123's automatic default). */
const C: ModelsEntry = {
  id: "entry-c",
  provider: "local-lmstudio",
  displayName: "Model C",
  modelId: "phi-4",
  endpoint: "http://127.0.0.1:11436",
  enabled: true,
};
const CLOUD: ModelsEntry = {
  id: "entry-cloud",
  provider: "anthropic",
  displayName: "Cloud",
  modelId: "claude-sonnet",
  apiKeyRef: "ref-cloud-credential",
  enabled: true,
};
const file = (models: ModelsEntry[], defaultModelId: string | null = null): ModelsFile => ({
  schemaVersion: 1,
  models,
  defaultModelId,
});
const fp = (m: ModelsEntry) =>
  answeringFingerprint({
    entryId: m.id,
    endpoint: m.endpoint as string,
    modelId: m.modelId,
    displayName: m.displayName,
  });
const answeringOf = (m: ModelsEntry) => ({
  entryId: m.id,
  endpoint: m.endpoint as string,
  modelId: m.modelId,
  displayName: m.displayName,
});

describe("local-model notices under the own-window rule (#2404 R3)", () => {
  let dir: string;
  let recordFile: string;
  let markerFile: string;
  let settingsFile: string;
  let server: Server;
  let baseUrl: string;
  let collab: ReturnType<typeof createLocalModelCollaborator> | null = null;
  let refusing = false;
  const streamClosers: Array<() => void> = [];
  const unsubscribers: Array<() => void> = [];

  // ── the routes ──────────────────────────────────────────────────────────────

  async function save(
    next: ModelsFile,
    origin = OWN_WINDOW_ORIGIN,
    extra: Record<string, unknown> = {},
  ): Promise<globalThis.Response> {
    const res = await fetch(`${baseUrl}${API_MODELS}`, {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/json" },
      body: JSON.stringify({ file: next, ifMatch: getModelsEtag(), ...extra }),
    });
    // A refused save would make every "nothing was raised" assertion vacuous.
    expect(res.status, await res.clone().text()).toBe(200);
    return res;
  }

  async function setEditing(editing: boolean, origin = OWN_WINDOW_ORIGIN): Promise<void> {
    const res = await fetch(`${baseUrl}${API_MODELS_LOCAL_SETTINGS}`, {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/json" },
      body: JSON.stringify({ editing }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ editing, persisted: true });
  }

  // ── the process ─────────────────────────────────────────────────────────────

  /** What a lit `index.ts` does at start: prime, prime, wire. */
  async function boot(): Promise<void> {
    await primeModelStoreCache();
    primeLocalModelSettings();
    collab = createLocalModelCollaborator({
      ...DEFAULT_COLLABORATOR_DEPS,
      runTurn: async () => {
        throw new Error("no run is expected in this file");
      },
      subscribe: () => {},
      unsubscribe: () => {},
      aiRefusal: () =>
        refusing
          ? {
              error: "LICENSE_REQUIRED" as const,
              kind: "unlicensed" as const,
              message: "Tandem is unlicensed, so its AI features are turned off.",
            }
          : null,
    });
    collab.__startForTests();
  }

  function closeStreams(): void {
    for (const close of streamClosers.splice(0)) close();
    for (const stop of unsubscribers.splice(0)) stop();
  }

  /** A new process on the same directory. */
  async function shutdown(): Promise<void> {
    await collab?.stop();
    collab = null;
    closeStreams();
    await __flushLocalModelAnnouncedForTests();
    __resetLocalModelSettingsForTests(dir); // also forgets the announced module
    __resetModelRegistryForTests(dir);
    resetNotifications();
    clearStartupNotices();
  }

  async function restart(): Promise<void> {
    await shutdown();
    await boot();
  }

  // ── Tandem's own window ─────────────────────────────────────────────────────

  /** The desktop window connects to the notification stream (the real route). */
  function openOwnWindowStream(): string {
    const written: string[] = [];
    const req = {
      headers: { origin: OWN_WINDOW_ORIGIN },
      on: (event: string, cb: () => void) => {
        if (event === "close") streamClosers.push(cb);
      },
    } as unknown as Request;
    const res = {
      writableEnded: false,
      writeHead: () => res,
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
    } as unknown as Response;
    // This file's "own window" is the desktop WebView, so the stream is
    // opened on a server that is the desktop app's sidecar: the WebView's
    // origin counts as Tandem's own window only there.
    process.argv.push(TAURI_SIDECAR_ARGV_FLAG);
    try {
      handleNotifyStream(req, res);
    } finally {
      const at = process.argv.lastIndexOf(TAURI_SIDECAR_ARGV_FLAG);
      if (at !== -1) process.argv.splice(at, 1);
    }
    return written.join("");
  }

  /** The same request on an npm install's server, which has no desktop window. */
  function openDesktopOriginStreamOnNpmServer(): string {
    const written: string[] = [];
    const req = {
      headers: { origin: OWN_WINDOW_ORIGIN },
      on: (event: string, cb: () => void) => {
        if (event === "close") streamClosers.push(cb);
      },
    } as unknown as Request;
    const res = {
      writableEnded: false,
      writeHead: () => res,
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
    } as unknown as Response;
    handleNotifyStream(req, res);
    return written.join("");
  }

  /** One of Tandem's own windows is already listening when something is raised. */
  function ownWindowListening(): void {
    unsubscribers.push(subscribeNotifications(() => {}, { ownWindow: true }));
  }

  // ── what was said, and what is on disk ──────────────────────────────────────

  const warnings = () => getBuffer().filter((n) => n.severity === "warning");
  const infos = () => getBuffer().filter((n) => n.severity === "info");
  const pending = (key: string) => getStartupNotices().filter((n) => n.dedupKey === key);
  /** The one-time "this model was adopted at the first lit start" notice. */
  const adoptedRaised = () => getBuffer().filter((n) => n.dedupKey === BASELINE_ADOPTED_NOTICE_KEY);
  /** Everything raised that is NOT that notice: the warnings about a change. */
  const otherThanAdopted = () =>
    getBuffer().filter((n) => n.dedupKey !== BASELINE_ADOPTED_NOTICE_KEY);
  const expectSilent = (why = "nothing was raised") => {
    expect(getBuffer(), why).toEqual([]);
    expect(getStartupNotices(), why).toEqual([]);
  };

  /** The fingerprint of a baseline nobody was yet told about, or null. */
  async function adoptedOnDisk(): Promise<string | null> {
    await __flushLocalModelAnnouncedForTests();
    if (!fs.existsSync(recordFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(recordFile, "utf8")) as { adopted?: unknown };
    return typeof parsed.adopted === "string" ? parsed.adopted : null;
  }

  async function record(): Promise<{ editing: boolean; answering: string | null } | null> {
    await __flushLocalModelAnnouncedForTests();
    if (!fs.existsSync(recordFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
      version: number;
      editing: boolean;
      answering: string | null;
    };
    expect(parsed.version).toBe(1);
    return { editing: parsed.editing, answering: parsed.answering };
  }

  /** Change `models.json` underneath Tandem: another writer, not the route. */
  async function writeModelsUnderneath(next: ModelsFile): Promise<void> {
    await createModelStore(dir).write(next);
  }

  function writeSettingsUnderneath(editing: boolean): void {
    fs.writeFileSync(settingsFile, `${JSON.stringify({ version: 1, editing }, null, 2)}\n`);
  }

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-own-window-notices-"));
    recordFile = path.join(dir, LOCAL_MODEL_ANNOUNCED_FILE_NAME);
    markerFile = path.join(dir, LOCAL_MODEL_BASELINE_FILE_NAME);
    settingsFile = path.join(dir, LOCAL_MODEL_SETTINGS_FILE_NAME);
    __resetLocalModelSettingsForTests(dir);
    __resetModelRegistryForTests(dir);
    resetNotifications();
    clearStartupNotices();
    writeControl.hold = false;
    writeControl.held = [];
    writeControl.landed = [];
    refusing = false;
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).delete(Y_MAP_MODE));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const app = express();
    app.use(express.json());
    registerModelsRoutes(app, passthrough, passthrough, {
      keychain: createKeychain({
        service: KEYCHAIN_SERVICE_MODELS,
        backend: { get: () => null, set: () => {}, delete: () => false },
      }),
      ownWindow: createOwnWindowPolicy({
        getBound: () => null,
        allowance: ALLOWANCE_ORIGIN,
        // The "own window" in this file is the desktop WebView.
        desktop: true,
      }),
      localModelSettingsEnabled: true,
    });
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
      server.once("error", reject);
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    writeControl.hold = false;
    for (const w of writeControl.held.splice(0)) w.release();
    await collab?.stop();
    collab = null;
    closeStreams();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await __flushLocalModelAnnouncedForTests();
    __resetLocalModelSettingsForTests();
    __resetModelRegistryForTests();
    resetNotifications();
    clearStartupNotices();
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).delete(Y_MAP_MODE));
    vi.restoreAllMocks();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  // ── R3.1: the user's own change ─────────────────────────────────────────────

  describe("a change from Tandem's own window is the user's: no warning, and the record matches at once (R3.1)", () => {
    it("first-time setup — add a model, mark it default, switch commenting on — shows no warnings", async () => {
      await boot();
      await save(file([A]));
      expect(await record()).toEqual({ editing: false, answering: fp(A) });
      await save(file([A], A.id));
      await setEditing(true);

      expectSilent("first-time setup raises nothing at all");
      expect(await record()).toEqual({ editing: true, answering: fp(A) });
    });

    it("a restart after the user's own changes is silent", async () => {
      await boot();
      await save(file([A], A.id));
      await setEditing(true);
      await restart();
      expectSilent("a restart after an own-window change");
      expect(isLocalModelEditingEnabled()).toBe(true);
      expect(await record()).toEqual({ editing: true, answering: fp(A) });
      // …and the one after that.
      await restart();
      expectSilent();
    });

    it("editing the answering model's Endpoint or model id records the new identity, silently", async () => {
      await boot();
      await save(file([A], A.id));
      const moved = { ...A, endpoint: "http://127.0.0.1:12000" };
      await save(file([moved], A.id));
      expectSilent();
      expect(await record()).toEqual({ editing: false, answering: fp(moved) });
      const renamedModel = { ...moved, modelId: "llama3.2" };
      await save(file([renamedModel], A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(renamedModel));
      await restart();
      expectSilent();
    });

    it("Off and On again from the own window raise nothing, and the record follows", async () => {
      await boot();
      await setEditing(true);
      await setEditing(false);
      expect((await record())?.editing).toBe(false);
      await setEditing(true);
      expectSilent();
      expect((await record())?.editing).toBe(true);
      await restart();
      expectSilent();
    });

    it("the model stops answering and answers again, all from the own window: silent, and silent after a restart", async () => {
      await boot();
      await save(file([A], A.id));
      await save(file([{ ...A, enabled: false }], A.id));
      expect((await record())?.answering).toBeNull();
      await save(file([A], A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(A));
      await restart();
      expectSilent();
    });
  });

  // ── R1.5 / R3.1: the allowance is not the user's own window ────────────────

  describe("a write admitted through the development allowance still raises the notices, as #2403 built them", () => {
    it("saving a model: the answering-changed warning, registered for replay, and nothing recorded until a window is sent it", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);

      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({
        dedupKey: ANSWERING_CHANGED_NOTICE_KEY,
        message: answeringChangedNotice(answeringOf(A)),
        severity: "warning",
      });
      expect(infos()).toEqual([]);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.answering ?? null).toBeNull();

      // Tandem's own window connects and is sent the replay: now it is told.
      // (The stream carries JSON, so the notice's quotes arrive escaped.)
      expect(openOwnWindowStream()).toContain(
        JSON.stringify(answeringChangedNotice(answeringOf(A))),
      );
      expect((await record())?.answering).toBe(fp(A));
    });

    it("through the allowance with no window open: a model answers, then none, then it is re-enabled, then a restart — the live warning is pending before the restart and the start-up warning is raised after it, because nobody was ever told", async () => {
      await boot(); // a first lit start with nothing saved: marker written, empty record

      // 1. A model is saved through the allowance. Nobody is listening.
      await save(file([A]), ALLOWANCE_ORIGIN);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);

      // 2. It is switched off the same way: no model answers, so the pending
      //    notice (which names a model that no longer answers) is withdrawn.
      await save(file([{ ...A, enabled: false }]), ALLOWANCE_ORIGIN);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toEqual([]);
      expect((await record())?.answering ?? null).toBeNull();

      // 3. Re-enabled through the allowance, still with no window: a model
      //    answering after none did is announced afresh, live, and pending.
      const before = warnings().length;
      await save(file([A]), ALLOWANCE_ORIGIN);
      expect(warnings()).toHaveLength(before + 1);
      expect(warnings().at(-1)).toMatchObject({
        dedupKey: ANSWERING_CHANGED_NOTICE_KEY,
        message: answeringChangedNotice(answeringOf(A)),
      });
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      // Not told, so not recorded.
      expect((await record())?.answering ?? null).toBeNull();

      // 4. The server restarts. The live notice died with the process; the
      //    record does not name the model that answers, so the START-UP
      //    notice is raised — once, and it is not the adopted-model notice
      //    (the marker exists: this is not a first lit start).
      await restart();
      expect(warnings().map((n) => n.dedupKey)).toEqual([SETTINGS_CHANGED_NOTICE_KEY]);
      expect(warnings()[0]?.message).toBe(SETTINGS_CHANGED_NOTICE);
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toEqual([]);
      expect(adoptedRaised()).toEqual([]);

      // Tandem's own window is sent it: recorded, and the next start is silent.
      openOwnWindowStream();
      expect((await record())?.answering).toBe(fp(A));
      await restart();
      expectSilent();
    });

    it("switching commenting on: the editing-on warning, registered for replay, not recorded", async () => {
      await boot();
      await setEditing(true, ALLOWANCE_ORIGIN);

      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({
        dedupKey: EDITING_ON_NOTICE_KEY,
        message: EDITING_ON_NOTICE,
      });
      expect(pending(EDITING_ON_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.editing ?? false).toBe(false);

      // Nobody was sent it, so the next start says so.
      await restart();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it("with one of Tandem's own windows listening, the warning is raised and recorded as told", async () => {
      await boot();
      ownWindowListening();
      await save(file([A]), ALLOWANCE_ORIGIN);
      await setEditing(true, ALLOWANCE_ORIGIN);
      expect(warnings().map((n) => n.dedupKey)).toEqual([
        ANSWERING_CHANGED_NOTICE_KEY,
        EDITING_ON_NOTICE_KEY,
      ]);
      expect(await record()).toEqual({ editing: true, answering: fp(A) });
      await restart();
      expectSilent("told: the next start is silent");
    });

    it("a reconcile flag does not quieten an allowance write", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN, { reconcile: true });
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0].dedupKey).toBe(ANSWERING_CHANGED_NOTICE_KEY);
    });

    it("an own-window write that does not touch the answering model leaves the record and the pending warning alone", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      const before = getBuffer().length;

      // The user adds a cloud entry in Tandem's own window. A still answers,
      // and this write did not add, edit or default it.
      await save(file([A, CLOUD]));

      expect(getBuffer()).toHaveLength(before);
      expect(infos()).toEqual([]);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY), "still waiting for a window").toHaveLength(1);
      expect((await record())?.answering ?? null, "the user's edit blessed nothing").toBeNull();

      // A restart still says so.
      await restart();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });
  });

  // ── R3.1a: the side-effect switch ───────────────────────────────────────────

  describe("the one thing the user's own change can do unnoticed: make a different model answer (R3.1a)", () => {
    function expectOneInfoNaming(m: ModelsEntry): void {
      expect(warnings()).toEqual([]);
      expect(infos()).toHaveLength(1);
      const [notice] = infos();
      expect(notice.message).toBe(answeringSwitchedNotice(answeringOf(m)));
      expect(notice.message).toContain(`"${m.displayName}"`);
      expect(notice.dedupKey).toBeUndefined();
      // Activity tray only: never held for replay, never a start-up notice.
      expect(getStartupNotices()).toEqual([]);
    }

    it("A is the default and B is enabled: deleting A makes B answer → one info notice", async () => {
      await boot();
      await save(file([A, B], A.id));
      expectSilent();
      await save(file([B]));
      expectOneInfoNaming(B);
      expect((await record())?.answering).toBe(fp(B));
      await restart();
      expectSilent("the switch was recorded, so the next start is silent");
    });

    it("A and B enabled with no default (nothing answers): disabling A makes B answer → one info notice", async () => {
      await boot();
      await save(file([A, B]));
      expect((await record())?.answering ?? null).toBeNull();
      await save(file([{ ...A, enabled: false }, B]));
      expectOneInfoNaming(B);
      expect((await record())?.answering).toBe(fp(B));
    });

    it("A and B enabled with no default: deleting A makes B answer → one info notice", async () => {
      await boot();
      await save(file([A, B]));
      await save(file([B]));
      expectOneInfoNaming(B);
    });

    it("a cloud default with a local model B enabled: deleting the cloud default makes B answer → one info notice", async () => {
      await boot();
      await save(file([CLOUD, B], CLOUD.id));
      expectSilent();
      await save(file([B]));
      expectOneInfoNaming(B);
      expect((await record())?.answering).toBe(fp(B));
    });

    it("the notice never carries the Endpoint or the model id", async () => {
      await boot();
      await save(file([A, B], A.id));
      await save(file([B]));
      const text = JSON.stringify(infos());
      expect(text).not.toContain(B.endpoint as string);
      expect(text).not.toContain(B.modelId);
      expect(text).not.toContain("11435");
    });

    describe("no info notice when the user added, edited or defaulted the model that then answers", () => {
      it("adding the model that then answers", async () => {
        await boot();
        await save(file([A]));
        expectSilent();
      });

      it("adding B and deleting A in one write", async () => {
        await boot();
        await save(file([A], A.id));
        await save(file([B]));
        expectSilent();
        expect((await record())?.answering).toBe(fp(B));
      });

      it("editing the Endpoint of the model that answers", async () => {
        await boot();
        await save(file([A], A.id));
        await save(file([{ ...A, endpoint: "http://127.0.0.1:12000" }], A.id));
        expectSilent();
      });

      it("editing B (renaming it) in the same write that removes the default A", async () => {
        await boot();
        await save(file([A, B], A.id));
        await save(file([{ ...B, displayName: "Renamed" }]));
        expectSilent();
      });

      it("enabling B in the same write: B was edited", async () => {
        await boot();
        await save(file([A, { ...B, enabled: false }], A.id));
        await save(file([B]));
        expectSilent();
      });

      it("making B the default", async () => {
        await boot();
        await save(file([A, B]));
        await save(file([A, B], B.id));
        expectSilent();
        expect((await record())?.answering).toBe(fp(B));
      });

      it("switching the default from A to B", async () => {
        await boot();
        await save(file([A, B], A.id));
        await save(file([A, B], B.id));
        expectSilent();
        expect((await record())?.answering).toBe(fp(B));
      });
    });

    it("a reconcile write never raises it, even when it switches the answering model", async () => {
      await boot();
      await save(file([A, B], A.id));
      await save(file([B]), OWN_WINDOW_ORIGIN, { reconcile: true });
      expectSilent("the one-time reconcile is not announced");
      expect((await record())?.answering).toBe(fp(B));
      await restart();
      expectSilent();
    });

    it("only the literal `reconcile: true` counts", async () => {
      await boot();
      await save(file([A, B], A.id));
      await save(file([B]), OWN_WINDOW_ORIGIN, { reconcile: "true" });
      expect(infos()).toHaveLength(1);
    });

    it("disabling the default A does NOT make a spare B answer: no notice, and the record is cleared", async () => {
      await boot();
      await save(file([A, B], A.id));
      expect((await record())?.answering).toBe(fp(A));
      await save(file([{ ...A, enabled: false }, B], A.id));
      expectSilent();
      expect((await record())?.answering).toBeNull();
    });

    it("a write that leaves the answering model as it was raises nothing", async () => {
      await boot();
      await save(file([A, B], A.id));
      await save(file([A, { ...B, displayName: "Other" }], A.id));
      await save(file([A], A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(A));
    });
  });

  // ── R3.2: the start-up check ────────────────────────────────────────────────

  describe("a file changed underneath is announced once at the next start (R3.2)", () => {
    function expectTheStartupNotice(): void {
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect(getStartupNotices(), "one notice, whatever differs").toHaveLength(1);
      const [notice] = getStartupNotices();
      expect(notice).toMatchObject({
        severity: "warning",
        message: SETTINGS_CHANGED_NOTICE,
        dedupKey: SETTINGS_CHANGED_NOTICE_KEY,
      });
      expect(warnings().every((n) => n.dedupKey === SETTINGS_CHANGED_NOTICE_KEY)).toBe(true);
      expect(infos()).toEqual([]);
    }

    it("the copy is the decided wording", () => {
      expect(SETTINGS_CHANGED_NOTICE).toBe(
        "Your local-model settings changed since Tandem last recorded them. If you did not change them, check Settings → Models & chat: remove any model you do not recognise, switch commenting off, and set who answers your chat back to Connected assistant. This can also appear after an upgrade or after restoring Tandem's data.",
      );
    });

    it("models.json changed underneath: one notice; once an own window received it, the following start is silent", async () => {
      await boot();
      await save(file([A], A.id));
      await restart();
      expectSilent();

      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      await boot();
      expectTheStartupNotice();
      expect((await record())?.answering, "not recorded until a window is sent it").toBe(fp(A));

      // A restart with no window ever connecting says it again.
      await restart();
      expectTheStartupNotice();

      expect(openOwnWindowStream()).toContain(SETTINGS_CHANGED_NOTICE);
      expect((await record())?.answering).toBe(fp(B));
      await restart();
      expectSilent("an own window was sent it");
    });

    it("local-model-settings.json changed underneath: one notice; delivered; then silent", async () => {
      await boot();
      await restart();
      expectSilent();

      await shutdown();
      writeSettingsUnderneath(true);
      await boot();
      expect(isLocalModelEditingEnabled()).toBe(true);
      expectTheStartupNotice();
      expect((await record())?.editing ?? false).toBe(false);

      openOwnWindowStream();
      expect((await record())?.editing).toBe(true);
      await restart();
      expectSilent();
    });

    it("both changed underneath: still ONE notice, and delivery records both", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      writeSettingsUnderneath(true);
      await boot();

      expectTheStartupNotice();
      openOwnWindowStream();
      expect(await record()).toEqual({ editing: true, answering: fp(B) });
      await restart();
      expectSilent();
    });

    it("a stream that is not Tandem's own window receives it but does not count", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      await boot();

      const written: string[] = [];
      handleNotifyStream(
        {
          headers: { host: "127.0.0.1:3479", origin: "http://127.0.0.1:8080" },
          on: (event: string, cb: () => void) => {
            if (event === "close") streamClosers.push(cb);
          },
        } as unknown as Request,
        {
          writableEnded: false,
          writeHead: () => undefined,
          write: (chunk: string) => {
            written.push(chunk);
            return true;
          },
        } as unknown as Response,
      );
      expect(written.join("")).toContain(SETTINGS_CHANGED_NOTICE);
      expect((await record())?.answering).toBe(fp(A));
      await restart();
      expectTheStartupNotice();
    });

    it("Off (from the own window) withdraws the commenting part; with nothing else pending the notice goes", async () => {
      await boot();
      await shutdown();
      writeSettingsUnderneath(true);
      await boot();
      expectTheStartupNotice();
      await setEditing(false);
      expect(getStartupNotices()).toEqual([]);
      await restart();
      expectSilent();
    });

    it("the user's own change before their window's stream connects is what delivery records (round-1 H1)", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      await boot();
      expectTheStartupNotice();

      // The user's own window changes the model before its stream is open.
      const C: ModelsEntry = { ...A, id: "entry-c", displayName: "Model C" };
      await save(file([C], C.id));
      expect((await record())?.answering).toBe(fp(C));
      expect(warnings().every((n) => n.dedupKey === SETTINGS_CHANGED_NOTICE_KEY)).toBe(true);

      // Then the stream connects and is sent the start-up notice.
      const sent = openOwnWindowStream();
      expect(sent).toContain(SETTINGS_CHANGED_NOTICE);
      for (const m of [A, B, C]) expect(sent).not.toContain(m.displayName);
      expect((await record())?.answering, "never the value captured at boot").toBe(fp(C));

      await restart();
      expectSilent("the user's own change is not announced at the next start");
    });

    it("an untouched own-window write does not withdraw or satisfy the start-up notice", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      await boot();
      expectTheStartupNotice();

      await save(file([B, CLOUD], B.id));
      expectTheStartupNotice();
      expect((await record())?.answering).toBe(fp(A));
      await restart();
      expectTheStartupNotice();
    });

    it("is raised in Solo mode and while the licence refuses AI", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B], B.id));
      writeSettingsUnderneath(true);

      const ctrl = getOrCreateDocument(CTRL_ROOM);
      withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "solo"));
      refusing = true;
      await boot();
      expectTheStartupNotice();
    });

    it("carries no endpoint, model id, path, display name or credential", async () => {
      await boot();
      await save(file([A, CLOUD], A.id));
      await shutdown();
      await writeModelsUnderneath(file([B, CLOUD], B.id));
      writeSettingsUnderneath(true);
      await boot();

      const text = `${JSON.stringify(getStartupNotices())}${JSON.stringify(getBuffer())}`;
      for (const m of [A, B, CLOUD]) {
        if (m.endpoint) expect(text).not.toContain(m.endpoint);
        expect(text).not.toContain(m.modelId);
        expect(text).not.toContain(m.displayName);
        expect(text).not.toContain(m.id);
        if (m.apiKeyRef) expect(text).not.toContain(m.apiKeyRef);
      }
      expect(text).not.toContain(dir);
      expect(text).not.toMatch(/127\.0\.0\.1|localhost|https?:\/\//);
      expect(text).not.toContain(".json");
      expect(text).not.toContain(fp(B));
    });
  });

  // ── R3.2a: the first start with the flag on ─────────────────────────────────

  describe("the first start with the flag on takes what it finds as the baseline (R3.2a)", () => {
    it("a models.json written while dark, then the first lit start: no settings-changed and no answering-changed notice — exactly one adopted-model notice, neutral in wording and raised at warning severity", async () => {
      // Dark: the route answers (the reconcile posts through it) but nothing
      // is wired, so nothing records the write.
      await save(file([A]), OWN_WINDOW_ORIGIN, { reconcile: true });
      expect(fs.readdirSync(dir)).toEqual([MODELS_FILE_NAME]);

      await shutdown();
      await boot();
      // The upgrading cohort is not WARNED at the flip: nothing says their
      // settings changed…
      expect(otherThanAdopted(), "no warning about changed settings").toEqual([]);
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toEqual([]);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toEqual([]);
      // …they are told, once and neutrally, which model was adopted.
      expect(adoptedRaised()).toHaveLength(1);
      expect(adoptedRaised()[0]?.message).toBe(baselineAdoptedNotice(answeringOf(A)));
      // "Neutral" is the wording. The severity is warning on purpose: an info
      // notice goes to the activity tray only and expires by itself. So the
      // only warning-severity notice in the buffer is this one.
      expect(adoptedRaised()[0]?.severity).toBe("warning");
      expect(warnings().map((n) => n.dedupKey)).toEqual([BASELINE_ADOPTED_NOTICE_KEY]);
      expect(getStartupNotices().map((n) => n.dedupKey)).toEqual([BASELINE_ADOPTED_NOTICE_KEY]);
      expect(await record()).toEqual({ editing: false, answering: fp(A) });
      expect(fs.existsSync(markerFile)).toBe(true);
      expect(JSON.parse(fs.readFileSync(markerFile, "utf8"))).toEqual({ version: 1 });

      // Tandem's own window is sent it: from then on every start is silent.
      openOwnWindowStream();
      await restart();
      expectSilent();
    });

    it("a first lit start with nothing saved still writes the marker and an empty record", async () => {
      await boot();
      expectSilent();
      expect(await record()).toEqual({ editing: false, answering: null });
      expect(fs.existsSync(markerFile)).toBe(true);
    });

    it("the baseline is taken once: a model that appears underneath afterwards is announced", async () => {
      await boot();
      await shutdown();
      await writeModelsUnderneath(file([A]));
      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it("a missing record at a later start still announces", async () => {
      await save(file([A]));
      await shutdown();
      await boot(); // first lit start: baseline + marker
      await shutdown();
      fs.rmSync(recordFile);
      expect(fs.existsSync(markerFile)).toBe(true);

      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY), "a lost record is not a baseline").toHaveLength(
        1,
      );
    });

    it("a corrupt record at a later start still announces", async () => {
      await save(file([A]));
      await shutdown();
      await boot();
      await shutdown();
      fs.writeFileSync(recordFile, "{ not json");

      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it.each([
      [
        "a record of a later version",
        JSON.stringify({ version: 2, editing: true, answering: "x" }),
      ],
      ["an oversized record", JSON.stringify({ version: 1, pad: "x".repeat(8192) })],
      ["a record that is an array", "[]"],
    ])("%s reads as nothing recorded, and announces", async (_label, content) => {
      await save(file([A]));
      await shutdown();
      await boot();
      await shutdown();
      fs.writeFileSync(recordFile, content);
      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it("a lost marker with a record present still announces a mismatch (and the marker is written again)", async () => {
      await save(file([A]));
      await shutdown();
      await boot();
      expect((await record())?.answering).toBe(fp(A));
      await shutdown();
      fs.rmSync(markerFile);
      await writeModelsUnderneath(file([B]));

      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY), "the record exists: no baseline").toHaveLength(
        1,
      );
      expect((await record())?.answering).toBe(fp(A));
      expect(fs.existsSync(markerFile)).toBe(true);
    });

    it("a lost marker with a matching record is silent", async () => {
      await save(file([A]));
      await shutdown();
      await boot();
      openOwnWindowStream(); // the adopted notice is delivered: nothing is owed
      await shutdown();
      fs.rmSync(markerFile);
      await boot();
      expectSilent();
      await __flushLocalModelAnnouncedForTests();
      expect(fs.existsSync(markerFile)).toBe(true);
    });

    // Review of PR #2413, item 7(a): losing the marker must not turn a record
    // that cannot be read into "this is the first lit start".
    it("a lost marker together with an unreadable record is NOT a first lit start: the change is announced", async () => {
      await save(file([A]));
      await shutdown();
      await boot(); // the real first lit start: baseline, marker, record
      openOwnWindowStream();
      await shutdown();

      fs.rmSync(markerFile);
      fs.writeFileSync(recordFile, "\u0000 not json");
      await boot();

      expect(adoptedRaised(), "no second baseline").toEqual([]);
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect(warnings().map((n) => n.message)).toEqual([SETTINGS_CHANGED_NOTICE]);
    });

    // Item 7(b): only "there is nothing here" is absent. Any other failure to
    // look counts as present, so it fails toward announcing.
    it.each([
      ["the marker", () => markerFile],
      ["the record", () => recordFile],
    ])(
      "an lstat of %s that fails with something other than not-found counts as present: no baseline",
      async (_what, target) => {
        await writeModelsUnderneath(file([A]));
        await shutdown();
        expect(fs.existsSync(markerFile)).toBe(false);
        expect(fs.existsSync(recordFile)).toBe(false);

        const realLstat = fs.lstatSync;
        const denied = target();
        const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((
          p: fs.PathLike,
          ...rest: unknown[]
        ) => {
          if (String(p) === denied) {
            throw Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" });
          }
          return (realLstat as (...args: unknown[]) => unknown)(p, ...rest);
        }) as typeof fs.lstatSync);
        try {
          await boot();
        } finally {
          spy.mockRestore();
        }

        expect(adoptedRaised(), "not taken as the baseline").toEqual([]);
        expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
        expect((await record())?.answering ?? null).toBeNull();
      },
    );

    it("control for the two cases above: with both really absent the same start IS a baseline", async () => {
      await writeModelsUnderneath(file([A]));
      await shutdown();
      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toEqual([]);
      expect(adoptedRaised()).toHaveLength(1);
      expect((await record())?.answering).toBe(fp(A));
    });

    describe("anything found at the marker's path counts as present", () => {
      async function startWithMarker(make: () => void): Promise<void> {
        await writeModelsUnderneath(file([A]));
        make();
        expect(fs.existsSync(recordFile)).toBe(false);
        await shutdown();
        await boot();
        expect(
          pending(SETTINGS_CHANGED_NOTICE_KEY),
          "a marker with no record is not the upgrading cohort's state",
        ).toHaveLength(1);
      }

      it("corrupt content", async () => {
        await startWithMarker(() => fs.writeFileSync(markerFile, "\u0000 not json"));
        expect(fs.readFileSync(markerFile, "utf8")).toBe("\u0000 not json");
      });

      it("an empty file", async () => {
        await startWithMarker(() => fs.writeFileSync(markerFile, ""));
      });

      it("a directory", async () => {
        await startWithMarker(() => fs.mkdirSync(markerFile));
        expect(fs.statSync(markerFile).isDirectory()).toBe(true);
      });

      it.skipIf(process.platform === "win32")("a dangling link", async () => {
        await startWithMarker(() => fs.symlinkSync(path.join(dir, "nowhere"), markerFile));
        expect(fs.lstatSync(markerFile).isSymbolicLink()).toBe(true);
      });
    });

    it.skipIf(process.platform === "win32")(
      "a record path that is a dangling link counts as a record: no baseline",
      async () => {
        await writeModelsUnderneath(file([A]));
        fs.symlinkSync(path.join(dir, "nowhere"), recordFile);
        await shutdown();
        await boot();
        expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      },
    );

    it("commenting found switched on at a first lit start IS announced (no dark build can write that file)", async () => {
      await writeModelsUnderneath(file([A]));
      writeSettingsUnderneath(true);
      await shutdown();
      await boot();

      // The warning is about commenting only; the model is adopted, and named
      // by the neutral notice.
      expect(
        getStartupNotices()
          .map((n) => n.dedupKey)
          .sort(),
      ).toEqual([BASELINE_ADOPTED_NOTICE_KEY, SETTINGS_CHANGED_NOTICE_KEY].sort());
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      // The answering model is still taken as the baseline.
      expect(await record()).toEqual({ editing: false, answering: fp(A) });

      openOwnWindowStream();
      expect(await record()).toEqual({ editing: true, answering: fp(A) });
      expect(await adoptedOnDisk()).toBeNull();
      await restart();
      expectSilent();
    });

    it("a dark build creates no marker and no record: dark route calls, no prime, no wiring", async () => {
      const app = express();
      app.use(express.json());
      registerModelsRoutes(app, passthrough, passthrough, {
        keychain: createKeychain({
          service: KEYCHAIN_SERVICE_MODELS,
          backend: { get: () => null, set: () => {}, delete: () => false },
        }),
        ownWindow: createOwnWindowPolicy({
          getBound: () => null,
          allowance: ALLOWANCE_ORIGIN,
          // The "own window" in this file is the desktop WebView.
          desktop: true,
        }),
        // Forced dark for this case alone (the file's other cases are lit), so
        // it holds whatever the shipped literal says.
        localModelSettingsEnabled: false,
      });
      const dark = await new Promise<Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      try {
        const addr = dark.address();
        if (typeof addr !== "object" || addr === null) throw new Error("no address");
        const url = `http://127.0.0.1:${addr.port}`;
        for (const origin of [OWN_WINDOW_ORIGIN, ALLOWANCE_ORIGIN]) {
          const models = await fetch(`${url}${API_MODELS}`, {
            method: "POST",
            headers: { Origin: origin, "content-type": "application/json" },
            body: JSON.stringify({ file: file([A, B], A.id), ifMatch: getModelsEtag() }),
          });
          expect(models.status).toBe(200);
          const settings = await fetch(`${url}${API_MODELS_LOCAL_SETTINGS}`, {
            method: "POST",
            headers: { Origin: origin, "content-type": "application/json" },
            body: JSON.stringify({ editing: true }),
          });
          expect(settings.status).toBe(404);
        }
        await __flushLocalModelAnnouncedForTests();
        expect(fs.readdirSync(dir)).toEqual([MODELS_FILE_NAME]);
        expectSilent("a dark write is never announced");
      } finally {
        await new Promise<void>((resolve) => {
          dark.close(() => resolve());
          dark.closeAllConnections();
        });
      }
    });
  });

  // ── The first lit start says what it adopted (review of PR #2413, item 2) ───

  describe("the first lit start says which model it adopted, once, in Tandem's own window", () => {
    /** A dark build saved `models`; this is the first start with the flag on. */
    async function firstLitStart(models: ModelsFile): Promise<void> {
      await writeModelsUnderneath(models);
      await shutdown();
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(fs.existsSync(recordFile)).toBe(false);
      await boot();
    }

    it("raises exactly one notice, neutral, naming the model by its display name and nothing else about it", async () => {
      await firstLitStart(file([A, CLOUD], A.id));

      expect(adoptedRaised()).toHaveLength(1);
      const notice = adoptedRaised()[0];
      expect(notice?.message).toBe(baselineAdoptedNotice(answeringOf(A)));
      expect(notice?.message).toContain(`"${A.displayName}"`);
      // Registered for the first of Tandem's own windows to connect.
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);
      expect(otherThanAdopted()).toEqual([]);

      const text = notice?.message ?? "";
      for (const m of [A, B, CLOUD]) {
        if (m.endpoint) expect(text).not.toContain(m.endpoint);
        expect(text).not.toContain(m.modelId);
        expect(text).not.toContain(m.id);
        if (m.apiKeyRef) expect(text).not.toContain(m.apiKeyRef);
      }
      expect(text).not.toContain(dir);
      expect(text).not.toMatch(/127\.0\.0\.1|localhost|https?:\/\//);
      expect(text).not.toContain(".json");
      expect(text).not.toContain(fp(A));
      // Neutral: it does not say anything changed, and does not say "warning".
      expect(text).not.toMatch(/changed|warning|did not change/i);
    });

    it("the record remembers that nobody was told yet", async () => {
      await firstLitStart(file([A]));
      expect(await record()).toEqual({ editing: false, answering: fp(A) });
      expect(await adoptedOnDisk()).toBe(fp(A));
    });

    it("delivered to Tandem's own window: recorded as told, and every later start is silent", async () => {
      await firstLitStart(file([A]));
      expect(openOwnWindowStream()).toContain(
        JSON.stringify(baselineAdoptedNotice(answeringOf(A))),
      );
      expect(await adoptedOnDisk()).toBeNull();
      expect(await record()).toEqual({ editing: false, answering: fp(A) });

      await restart();
      expectSilent();
      await restart();
      expectSilent();
    });

    it("NOT delivered: the next start raises it again, and raises no warning about changed settings", async () => {
      await firstLitStart(file([A]));
      await restart(); // marker present, record names the model, nobody told

      expect(adoptedRaised()).toHaveLength(1);
      expect(adoptedRaised()[0]?.message).toBe(baselineAdoptedNotice(answeringOf(A)));
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);
      expect(otherThanAdopted()).toEqual([]);
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toEqual([]);
      expect(await adoptedOnDisk()).toBe(fp(A));

      // And it stops once a window was sent it.
      openOwnWindowStream();
      await restart();
      expectSilent();
    });

    it("a stream that is not Tandem's own window receives it but does not count", async () => {
      await firstLitStart(file([A]));
      // The desktop window's origin on an npm install's server, and a page on
      // another loopback port: neither is Tandem's own window.
      expect(openDesktopOriginStreamOnNpmServer()).toContain(
        JSON.stringify(baselineAdoptedNotice(answeringOf(A))),
      );
      expect(await adoptedOnDisk()).toBe(fp(A));
      await restart();
      expect(adoptedRaised()).toHaveLength(1);
    });

    it("a first lit start with nothing answering raises no such notice", async () => {
      await firstLitStart(file([{ ...A, enabled: false }], A.id));
      expectSilent();
      expect(await adoptedOnDisk()).toBeNull();
      expect(await record()).toEqual({ editing: false, answering: null });
    });

    it("the user's own change of the answering model before delivery withdraws it: they have chosen", async () => {
      await firstLitStart(file([A, B], A.id));
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);

      await save(file([A, B], B.id)); // own window: B is now the default
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toEqual([]);
      expect(await adoptedOnDisk()).toBeNull();
      expect(await record()).toEqual({ editing: false, answering: fp(B) });

      // A window that connects now is told nothing stale, and the next start is silent.
      expect(openOwnWindowStream()).not.toContain(A.displayName);
      await restart();
      expectSilent();
    });

    it("the user's own delete, leaving no model answering, withdraws it", async () => {
      await firstLitStart(file([A]));
      await save(file([])); // own window
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toEqual([]);
      expect(await adoptedOnDisk()).toBeNull();
      expect(await record()).toEqual({ editing: false, answering: null });
      await restart();
      expectSilent();
    });

    it("an own-window write that does not touch the adopted model leaves the notice pending", async () => {
      await firstLitStart(file([A, { ...B, enabled: false }], A.id));
      await save(file([A, { ...B, enabled: false, displayName: "Renamed B" }], A.id));
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);
      expect(await adoptedOnDisk()).toBe(fp(A));
    });

    it("a change that is NOT from Tandem's own window does not end the adoption: the adopted model coming back undelivered is still announced", async () => {
      // The review's sequence. The baseline adopted A and nobody was told yet.
      await firstLitStart(file([A, { ...B, enabled: false }], A.id));
      expect(await adoptedOnDisk()).toBe(fp(A));

      // 1. Another writer (the development allowance) makes B answer, with no
      //    window open: its warning is pending, and the adopted notice — which
      //    names a model that no longer answers — is withdrawn from the replay.
      await save(file([{ ...A, enabled: false }, B], B.id), ALLOWANCE_ORIGIN);
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toEqual([]);

      // 2. An unrelated own-window write persists the record. It must still say
      //    that A's adoption was never told.
      await setEditing(true);
      expect(await adoptedOnDisk()).toBe(fp(A));

      // 3. The same writer puts A back, still with no window, and the server
      //    restarts. The record names A as the answering model; without the
      //    "not yet told" marker this start would be silent.
      await save(file([A, { ...B, enabled: false }], A.id), ALLOWANCE_ORIGIN);
      await restart();

      const raised = adoptedRaised();
      expect(raised).toHaveLength(1);
      expect(raised[0].message).toBe(baselineAdoptedNotice(answeringOf(A)));
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);
    });

    it("the model file changed underneath before the next start: the warning, not the adopted notice", async () => {
      await firstLitStart(file([A]));
      await shutdown();
      await writeModelsUnderneath(file([B]));
      await boot();

      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect(warnings().map((n) => n.message)).toEqual([SETTINGS_CHANGED_NOTICE]);
      expect(adoptedRaised()).toEqual([]);
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toEqual([]);

      // Delivery records the model that answers now, and the adoption is over.
      openOwnWindowStream();
      expect(await record()).toEqual({ editing: false, answering: fp(B) });
      expect(await adoptedOnDisk()).toBeNull();
    });

    it("delivered, but the write that clears 'not yet told' FAILS: the notice is raised again at the next start", async () => {
      await firstLitStart(file([A]));
      expect(await adoptedOnDisk()).toBe(fp(A));

      // Tandem's own window is sent the notice. The record's clearing write is
      // started and held, then fails: the file still says "not yet told".
      writeControl.hold = true;
      openOwnWindowStream();
      await vi.waitFor(() => expect(writeControl.held).toHaveLength(1));
      writeControl.hold = false;
      writeControl.held[0].fail();
      writeControl.held = [];
      await __flushLocalModelAnnouncedForTests();
      expect(await adoptedOnDisk(), "the cleared marker never reached the disk").toBe(fp(A));

      // A new process knows only the file: one repeated notice, never silence,
      // and no claim that the settings changed.
      await restart();
      expect(adoptedRaised()).toHaveLength(1);
      expect(adoptedRaised()[0]?.message).toBe(baselineAdoptedNotice(answeringOf(A)));
      expect(pending(BASELINE_ADOPTED_NOTICE_KEY)).toHaveLength(1);
      expect(otherThanAdopted()).toEqual([]);

      // This time the write lands, and that is the end of it.
      openOwnWindowStream();
      await __flushLocalModelAnnouncedForTests();
      expect(await adoptedOnDisk()).toBeNull();
      await restart();
      expectSilent();
    });

    it("is raised in Solo mode and while the licence refuses AI", async () => {
      const ctrl = getOrCreateDocument(CTRL_ROOM);
      withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "solo"));
      refusing = true;
      await firstLitStart(file([A]));
      expect(adoptedRaised()).toHaveLength(1);
    });
  });

  // ── Item 7(c): an own-window On while commenting is already on ──────────────

  describe("the user's own On while commenting is already on withdraws the warning and records the choice", () => {
    it("after an allowance On nobody was sent: the live notice is withdrawn, and the record says they chose it", async () => {
      await boot();
      await setEditing(true, ALLOWANCE_ORIGIN);
      expect(pending(EDITING_ON_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.editing ?? false).toBe(false);

      await setEditing(true); // Tandem's own window; already on
      expect(pending(EDITING_ON_NOTICE_KEY)).toEqual([]);
      expect(isLocalModelEditingEnabled()).toBe(true);
      expect(await record()).toEqual({ editing: true, answering: null });

      // No window is told "if you did not switch this on", now or after a restart.
      expect(openOwnWindowStream()).not.toContain(JSON.stringify(EDITING_ON_NOTICE));
      await restart();
      expectSilent();
    });

    it("after a start-up mismatch for commenting only: the start-up notice is withdrawn", async () => {
      await boot();
      await shutdown();
      writeSettingsUnderneath(true);
      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);

      await setEditing(true); // own window; already on
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toEqual([]);
      expect(await record()).toEqual({ editing: true, answering: null });
      await restart();
      expectSilent();
    });

    it("after a start-up mismatch for commenting AND the model: only the commenting part goes; the notice stays for the model", async () => {
      await boot();
      await shutdown();
      writeSettingsUnderneath(true);
      await writeModelsUnderneath(file([A]));
      await boot();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);

      await setEditing(true); // own window; already on
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY), "the model part is still owed").toHaveLength(1);
      expect(await record()).toEqual({ editing: true, answering: null });

      // Delivery then records the model part.
      openOwnWindowStream();
      expect(await record()).toEqual({ editing: true, answering: fp(A) });
      await restart();
      expectSilent();
    });
  });

  // ── R3.3: the record's own failures ─────────────────────────────────────────

  describe("a failed record write is retried, including one still in flight (R3.3)", () => {
    it("a clearing write that fails after the next change arrived does not leave a stale 'told' on disk", async () => {
      await boot();
      ownWindowListening();
      await setEditing(true, ALLOWANCE_ORIGIN); // told: recorded
      expect((await record())?.editing).toBe(true);
      closeStreams();

      // Off: the clearing write is started and held — it has not failed YET.
      writeControl.hold = true;
      await setEditing(false, ALLOWANCE_ORIGIN);
      await vi.waitFor(() => expect(writeControl.held).toHaveLength(1));

      // On again with no window open, while that write is still in flight.
      // Nothing new is recorded; the stale file must not survive.
      writeControl.hold = false;
      await setEditing(true, ALLOWANCE_ORIGIN);
      expect(pending(EDITING_ON_NOTICE_KEY)).toHaveLength(1);

      // Now the held write fails.
      const landedBefore = writeControl.landed.length;
      writeControl.held[0].fail();
      writeControl.held = [];
      await __flushLocalModelAnnouncedForTests();

      expect(writeControl.landed.length, "a retry was queued and landed").toBeGreaterThan(
        landedBefore,
      );
      expect((await record())?.editing, "the file no longer says 'told'").toBe(false);

      // So the next start announces the switch nobody saw.
      await restart();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it("a record write that failed after the user's own change costs one start-up notice, never silence about a later change", async () => {
      await boot();
      await save(file([A], A.id));
      expect((await record())?.answering).toBe(fp(A));

      // The record of the user's own change to B never reaches the disk.
      writeControl.hold = true;
      await save(file([B], B.id));
      await vi.waitFor(() => expect(writeControl.held).toHaveLength(1));
      writeControl.hold = false;
      writeControl.held[0].fail();
      writeControl.held = [];
      await __flushLocalModelAnnouncedForTests();
      expect(JSON.parse(fs.readFileSync(recordFile, "utf8")).answering).toBe(fp(A));

      await restart();
      expect(pending(SETTINGS_CHANGED_NOTICE_KEY)).toHaveLength(1);
    });

    it("the next own-window write retries a failed record write even when it changes nothing recorded", async () => {
      await boot();
      await save(file([A], A.id));
      writeControl.hold = true;
      await save(file([B], B.id));
      await vi.waitFor(() => expect(writeControl.held).toHaveLength(1));
      writeControl.hold = false;
      writeControl.held[0].fail();
      writeControl.held = [];
      await __flushLocalModelAnnouncedForTests();

      // An unrelated edit in Tandem's own window: B still answers, untouched.
      await save(file([B, CLOUD], B.id));
      expect((await record())?.answering).toBe(fp(B));
      await restart();
      expectSilent();
    });

    it("wire() clears a stale record when nothing answers at start-up", async () => {
      await boot();
      await save(file([A], A.id));
      await shutdown();
      await writeModelsUnderneath(file([]));
      await boot();
      expectSilent();
      expect((await record())?.answering).toBeNull();
    });
  });

  // ── #1123: the automatic default (server half) ─────────────────────────────

  describe("a default the client's automatic-default rule set is not, by itself, the user choosing a model (#1123)", () => {
    function expectOneInfoNaming(m: ModelsEntry): void {
      expect(warnings()).toEqual([]);
      expect(infos()).toHaveLength(1);
      expect(infos()[0].message).toBe(answeringSwitchedNotice(answeringOf(m)));
    }
    const marker = (id: string) => ({ autoDefaultId: id });

    it("R6.1 delete the default, another answers: as master's file([B]) — one info notice, B recorded; nothing of the marker kept", async () => {
      await boot();
      await save(file([A, B], A.id));
      expectSilent();

      const res = await save(file([B], B.id), OWN_WINDOW_ORIGIN, marker(B.id));
      const body = await res.text();
      expect(body).not.toContain("autoDefaultId");
      expect(Object.keys(JSON.parse(body))).toEqual(["etag"]);

      expectOneInfoNaming(B);
      expect((await record())?.answering).toBe(fp(B));

      // The cache was not mutated by the listener: GET agrees with the disk.
      // From Tandem's own window: lit, the models read answers only that
      // (#1123 item 31).
      const got = await fetch(`${baseUrl}${API_MODELS}`, {
        headers: { Origin: OWN_WINDOW_ORIGIN },
      });
      expect(got.status).toBe(200);
      const view = (await got.json()) as { file: ModelsFile; etag: string };
      expect(view.file.defaultModelId).toBe(B.id);
      const disk = fs.readFileSync(path.join(dir, MODELS_FILE_NAME));
      expect(view.etag).toBe(createHash("sha256").update(disk).digest("hex"));
      expect(disk.toString("utf8")).not.toContain("autoDefaultId");
    });

    it("R6.2 two enabled, none marked, delete one: as master's file([B]) — one info notice, B recorded", async () => {
      await boot();
      await save(file([A, B]));
      await save(file([B], B.id), OWN_WINDOW_ORIGIN, marker(B.id));
      expectOneInfoNaming(B);
      expect((await record())?.answering).toBe(fp(B));
    });

    it("R6.3 rename a planted answering entry: as master's same body — A recorded, the waiting warning withdrawn", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.answering ?? null).toBeNull();

      await save(file([{ ...A, displayName: "Renamed" }], A.id), OWN_WINDOW_ORIGIN, marker(A.id));
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY), "the rename touched A").toEqual([]);
      expect((await record())?.answering).toBe(fp(A));
      expect(infos()).toEqual([]);
    });

    it("R6.4 rename another entry beside a planted A: as master's body without the default — nothing recorded, the warning still waiting", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);
      await save(file([A, CLOUD]));
      expect((await record())?.answering ?? null).toBeNull();
      const before = getBuffer().length;

      await save(
        file([A, { ...CLOUD, displayName: "Renamed" }], A.id),
        OWN_WINDOW_ORIGIN,
        marker(A.id),
      );
      expect(getBuffer()).toHaveLength(before);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY), "still waiting").toHaveLength(1);
      expect(
        (await record())?.answering ?? null,
        "the automatic default blessed nothing",
      ).toBeNull();
    });

    it("R6.5 first local into an empty registry: as master's file([A]) — recorded, no info notice", async () => {
      await boot();
      await save(file([A], A.id), OWN_WINDOW_ORIGIN, marker(A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(A));
    });

    it("R6.6 turn on a sole switched-off local: as master's file([A]) from that state — recorded, no info notice", async () => {
      await boot();
      await save(file([{ ...A, enabled: false }]));
      await save(file([A], A.id), OWN_WINDOW_ORIGIN, marker(A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(A));
    });

    // With marker A and file([B], B.id) the rule check already fails, so this
    // case does not isolate the marker-equals-default half; the predicate's
    // unit case does.
    it("R6.7 a marker the rule would not produce is ignored: as master's file([B], B.id) — B recorded, no info notice", async () => {
      await boot();
      await save(file([A, B], A.id));
      await save(file([B], B.id), OWN_WINDOW_ORIGIN, marker(A.id));
      expectSilent();
      expect((await record())?.answering).toBe(fp(B));
    });

    it("R6.8 a live default replaced: the marker is ignored — B recorded, no info notice", async () => {
      await boot();
      await save(file([CLOUD, B], CLOUD.id));
      await save(file([CLOUD, B], B.id), OWN_WINDOW_ORIGIN, marker(B.id));
      expect(infos()).toEqual([]);
      expect((await record())?.answering).toBe(fp(B));
    });

    it("R6.9 the rule rejects it (two enabled after): the marker is ignored — B recorded, no info notice", async () => {
      await boot();
      await save(file([A, B, C], A.id));
      await save(file([B, C], B.id), OWN_WINDOW_ORIGIN, marker(B.id));
      expect(infos()).toEqual([]);
      expect((await record())?.answering).toBe(fp(B));
    });

    it("R6.10 an allowance write with a marker: the warning exactly as master's allowance file([A], A.id)", async () => {
      await boot();
      await save(file([A], A.id), ALLOWANCE_ORIGIN, marker(A.id));
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0].dedupKey).toBe(ANSWERING_CHANGED_NOTICE_KEY);
      expect(warnings()[0].message).toBe(answeringChangedNotice(answeringOf(A)));
      expect(infos()).toEqual([]);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.answering ?? null).toBeNull();
    });

    it("R6.11 no marker, the answering entry chosen: as master — A recorded, the warning withdrawn", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      await save(file([A], A.id));
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toEqual([]);
      expect((await record())?.answering).toBe(fp(A));
      expect(infos()).toEqual([]);
    });

    it.each([
      ["a number", 123],
      ["an object", {}],
      ["null", null],
      ["an array", ["entry-a"]],
      ["an empty string", ""],
    ])(
      "a marker that is %s is ignored: as master's file([A], A.id) after a planted A",
      async (_n, value) => {
        await boot();
        await save(file([A]), ALLOWANCE_ORIGIN);
        await save(file([A, CLOUD]));
        await save(file([A, CLOUD], A.id), OWN_WINDOW_ORIGIN, { autoDefaultId: value });
        // Master: defaulting A touches it, so A is recorded and the warning goes.
        expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toEqual([]);
        expect((await record())?.answering).toBe(fp(A));
      },
    );

    it("a marker naming a default the store clears (no such entry) is ignored", async () => {
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN);
      await save(file([A], "ghost"), OWN_WINDOW_ORIGIN, marker("ghost"));
      // Master for file([A], "ghost"): stored as file([A]); A unchanged, so untouched.
      expect(pending(ANSWERING_CHANGED_NOTICE_KEY)).toHaveLength(1);
      expect((await record())?.answering ?? null).toBeNull();
    });

    it("a marker is never logged, raised, replayed or written anywhere (sentinel)", async () => {
      const SENTINEL = "zz-auto-default-sentinel-7f3a";
      const sinks = [
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "info").mockImplementation(() => {}),
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "debug").mockImplementation(() => {}),
        vi.mocked(console.error),
      ];
      await boot();
      await save(file([A]), ALLOWANCE_ORIGIN, { autoDefaultId: SENTINEL });
      await save(file([A, B], A.id), OWN_WINDOW_ORIGIN, { autoDefaultId: SENTINEL });
      const res = await save(file([B]), OWN_WINDOW_ORIGIN, { autoDefaultId: SENTINEL });
      expect(await res.text()).not.toContain(SENTINEL);
      await __flushLocalModelAnnouncedForTests();
      for (const spy of sinks) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
      expect(JSON.stringify(getBuffer())).not.toContain(SENTINEL);
      expect(JSON.stringify(getStartupNotices())).not.toContain(SENTINEL);
      expect(openOwnWindowStream()).not.toContain(SENTINEL);
      // Files only: a subdirectory of the temp dir would make readFileSync throw.
      let filesRead = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        filesRead++;
        expect(fs.readFileSync(path.join(dir, entry.name), "utf8"), entry.name).not.toContain(
          SENTINEL,
        );
      }
      // Not a pass on zero: the write above put the registry there.
      expect(filesRead).toBeGreaterThan(0);
    });
  });
});

// ── R3.2 / R3.4: by source ────────────────────────────────────────────────────

describe("the record modules consult neither the mode nor the licence (#2404 R3.2)", () => {
  const read = (rel: string) =>
    fs
      .readFileSync(path.join(__dirname, "../../../src/server", rel), "utf8")
      // comments out: the headers discuss both
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it.each([
    "models/local-model-announced.ts",
    "models/local-model-settings.ts",
    "models/own-window.ts",
  ])("%s imports no mode, licence or local-model engine module", (rel) => {
    const imports = [...read(rel).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    for (const spec of imports) {
      expect(spec, `${rel} imports ${spec}`).not.toMatch(/mode\.js$|\/license\/|local-model\//);
    }
  });

  it("the collaborator's wire() raises the start-up check before it subscribes, with no mode or licence read in it", () => {
    const src = read("local-model/collaborator.ts");
    const start = src.indexOf("function wire(): void {");
    const end = src.indexOf("function start(): void {");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const wire = src.slice(start, end);
    expect(wire).toContain("startupMismatch");
    expect(wire).toContain("finishStart");
    expect(wire).not.toMatch(/readLiveMode|decideRefusal|aiRefusal/);
    expect(wire.indexOf("startupMismatch")).toBeLessThan(wire.indexOf("deps.subscribe("));
  });

  it("the route handlers never touch the record: POST /api/models runs while dark", () => {
    const routes = read("models/api-routes.ts");
    expect(routes).not.toMatch(/local-model-announced/);
  });
});

// ── #1123: the automatic default — the honour predicate and its pins ─────────

describe("autoDefaultHonoured: each condition fails alone (#1123 R3.1)", () => {
  it("honoured: own window, the marker is the default left, no live default replaced, the rule picks it", () => {
    expect(autoDefaultHonoured(file([A, B]), file([B], B.id), "own-window", B.id)).toBe(true);
  });

  it("source 'allowance' → false", () => {
    expect(autoDefaultHonoured(file([A, B]), file([B], B.id), "allowance", B.id)).toBe(false);
  });

  it("the marker is not the default left → false", () => {
    expect(autoDefaultHonoured(file([]), file([A, CLOUD], CLOUD.id), "own-window", A.id)).toBe(
      false,
    );
  });

  it("a live default survived the write → false", () => {
    expect(
      autoDefaultHonoured(file([CLOUD, B], CLOUD.id), file([CLOUD, B], B.id), "own-window", B.id),
    ).toBe(false);
  });

  it("the rule does not pick the marked entry (two enabled locals) → false", () => {
    expect(autoDefaultHonoured(file([A, B, C]), file([B, C], B.id), "own-window", B.id)).toBe(
      false,
    );
  });

  it("no marker → false", () => {
    expect(autoDefaultHonoured(file([A, B]), file([B], B.id), "own-window", undefined)).toBe(false);
  });

  it("no default left → false", () => {
    expect(autoDefaultHonoured(file([A]), file([A]), "own-window", A.id)).toBe(false);
  });

  it("the prior default's entry was removed by this write → may be honoured", () => {
    expect(autoDefaultHonoured(file([A, B], A.id), file([B], B.id), "own-window", B.id)).toBe(true);
  });

  it("reads and never changes before or after", () => {
    const before = file([A, B], A.id);
    const after = file([B], B.id);
    const snap = JSON.stringify([before, after]);
    autoDefaultHonoured(before, after, "own-window", B.id);
    expect(JSON.stringify([before, after])).toBe(snap);
  });
});

describe("where the automatic-default marker may go (#1123 R2.2, R3.2, R4.1)", () => {
  const SRC = path.join(__dirname, "../../../src");
  const strip = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  // `\r\n` normalized after reading, so an opener holding a newline (R4.1's)
  // matches on a CRLF working tree too.
  const readSrc = (rel: string) =>
    strip(fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n"));
  const count = (hay: string, needle: string | RegExp) =>
    typeof needle === "string" ? hay.split(needle).length - 1 : [...hay.matchAll(needle)].length;

  /** The text inside the parentheses of each call starting at a match of `re`. */
  function callSpans(src: string, re: RegExp): string[] {
    const out: string[] = [];
    for (const m of src.matchAll(re)) {
      let i = (m.index as number) + m[0].length - 1;
      if (src[i] !== "(") continue;
      const open = i;
      let depth = 0;
      for (; i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")" && --depth === 0) break;
      }
      out.push(src.slice(open + 1, i));
    }
    return out;
  }

  /** The text between the `{` ending `opener` and its matching `}`. */
  function blockSpan(src: string, opener: string): { start: number; end: number } {
    const at = src.indexOf(opener);
    expect(at, `not found: ${opener}`).toBeGreaterThan(-1);
    expect(src.indexOf(opener, at + 1), `found twice: ${opener}`).toBe(-1);
    const open = at + opener.length - 1;
    expect(src[open]).toBe("{");
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) return { start: open + 1, end: i };
    }
    throw new Error(`unbalanced: ${opener}`);
  }

  function allTs(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return allTs(p);
      return /\.(ts|svelte)$/.test(d.name) ? [p] : [];
    });
  }

  it("R2.2: the marker is passed to no log, response or notice call in the handler, registry or listener", () => {
    const SINKS: Array<[string, RegExp]> = [
      ["console", /\bconsole\.\w+\s*\(/g],
      ["json", /\.json\s*\(/g],
      ["send", /\.send\s*\(/g],
      ["pushNotification", /\bpushNotification\s*\(/g],
      ["announce", /\bannounce\w*\s*\(/g],
      ["notice builder", /\b\w+Notice\s*\(/g],
      ["addStartupNotice", /\baddStartupNotice\s*\(/g],
    ];
    const files = {
      "server/models/api-routes.ts": readSrc("server/models/api-routes.ts"),
      "server/models/registry.ts": readSrc("server/models/registry.ts"),
      "server/local-model/collaborator.ts": readSrc("server/local-model/collaborator.ts"),
    };
    // Positive controls: the marker is really there, and the scan finds calls.
    expect(files["server/models/api-routes.ts"]).toContain("autoDefaultId");
    expect(files["server/local-model/collaborator.ts"]).toContain("autoDefaultId");
    expect(callSpans(files["server/models/api-routes.ts"], SINKS[0][1]).length).toBeGreaterThan(0);
    expect(callSpans(files["server/models/api-routes.ts"], SINKS[1][1]).length).toBeGreaterThan(0);
    expect(
      callSpans(files["server/local-model/collaborator.ts"], SINKS[3][1]).length,
    ).toBeGreaterThan(0);
    for (const [rel, src] of Object.entries(files)) {
      for (const [name, re] of SINKS) {
        for (const raw of callSpans(src, re)) {
          // Prose inside a quoted string is not an identifier.
          const span = raw.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
          // Neither the marker nor a whole write's meta/change/envelope.
          expect(span, `${rel}: ${name}(…) carries the marker`).not.toMatch(
            /autoDefaultId|\b(change|meta|envelope)\b(?!\s*\.\s*(source|reconcile|before|after)\b)/,
          );
        }
      }
    }
  });

  it("R3.2: persistModelsFile is named in no src file but the registry, and is called only inside persistModelsFileIfMatch", () => {
    const hits = allTs(SRC).filter((f) =>
      /\bpersistModelsFile\b/.test(strip(fs.readFileSync(f, "utf8"))),
    );
    expect(hits.map((f) => path.relative(SRC, f).replace(/\\/g, "/"))).toEqual([
      "server/models/registry.ts",
    ]);
    const reg = readSrc("server/models/registry.ts");
    expect(count(reg, /\bpersistModelsFile\b/g), "the definition and one call").toBe(2);
    expect(reg).toContain("export async function persistModelsFile(");
    const { start, end } = blockSpan(reg, "): Promise<IfMatchWriteResult> {");
    const body = reg.slice(start, end);
    expect(body.trim().length).toBeGreaterThan(0);
    expect(count(body, /\bpersistModelsFile\b/g)).toBe(1);

    // And `setCache`, which tells the listeners, is called only from the boot
    // prime (twice, with PRIME) and from persistModelsFile (once): a new direct
    // caller in the registry would hand a listener a `before` no etag named.
    expect(reg).toContain("function setCache(next: ModelsFile, meta: ModelsWriteMeta): void {");
    const setCacheCalls = [...reg.matchAll(/(?<!function )\bsetCache\s*\(/g)].map(
      (m) => m.index as number,
    );
    expect(setCacheCalls).toHaveLength(3);
    const prime = blockSpan(
      reg,
      'export async function primeModelStoreCache(readOnly = false, transport = "http"): Promise<void> {',
    );
    const persist = blockSpan(reg, "  meta: ModelsWriteMeta = UNSPECIFIED,\n): Promise<void> {");
    const inSpan = (i: number, sp: { start: number; end: number }) => i > sp.start && i < sp.end;
    expect(setCacheCalls.filter((i) => inSpan(i, prime))).toHaveLength(2);
    expect(setCacheCalls.filter((i) => inSpan(i, persist))).toHaveLength(1);
    for (const span of callSpans(reg.slice(prime.start, prime.end), /\bsetCache\s*\(/g)) {
      expect(span).toMatch(/,\s*PRIME$/);
    }
  });

  it("R4.1: entryTouchedByWrite's third argument is passed once, fed by autoDefaultHonoured's result", () => {
    const withThird: Array<[string, string]> = [];
    for (const f of allTs(SRC)) {
      const src = strip(fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n"));
      for (const span of callSpans(src, /(?<!function )\bentryTouchedByWrite\s*\(/g)) {
        // Top-level commas only.
        let depth = 0;
        let commas = 0;
        for (const ch of span) {
          if ("([{".includes(ch)) depth++;
          else if (")]}".includes(ch)) depth--;
          else if (ch === "," && depth === 0) commas++;
        }
        if (commas >= 2) withThird.push([path.relative(SRC, f).replace(/\\/g, "/"), span]);
      }
    }
    expect(withThird).toEqual([
      ["server/local-model/collaborator.ts", "change, now.entryId, !autoDefault"],
    ]);
    const src = readSrc("server/local-model/collaborator.ts");
    expect(count(src, /\bautoDefault\b/g), "declared once, read once").toBe(2);
    expect(src).toMatch(/const autoDefault = autoDefaultHonoured\(/);
  });

  it("R4.1: the honour check is called once, inside the own-window branch of noticeAnsweringChange, and the marker is read nowhere else", () => {
    const src = readSrc("server/local-model/collaborator.ts");
    const fn = blockSpan(src, "function noticeAnsweringChange(change?: ModelsFileChange): void {");
    const fnText = src.slice(fn.start, fn.end);
    const branch = blockSpan(fnText, 'if (change?.source === "own-window") {');
    const own = { start: fn.start + branch.start, end: fn.start + branch.end };

    expect(count(src, /\bautoDefaultHonoured\b/g), "the import and one call").toBe(2);
    const calls = [...src.matchAll(/\bautoDefaultHonoured\s*\(/g)].map((m) => m.index as number);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBeGreaterThan(own.start);
    expect(calls[0]).toBeLessThan(own.end);

    // Every read of the marker is in that branch, or in the predicate's own body.
    for (const m of src.matchAll(/\bautoDefaultId\b/g)) {
      const i = m.index as number;
      const inBranch = i > own.start && i < own.end;
      expect(inBranch, `autoDefaultId read at offset ${i}`).toBe(true);
    }
    const rules = readSrc("server/local-model/answering-change.ts");
    const def = rules.indexOf("export function autoDefaultHonoured(");
    expect(def).toBeGreaterThan(-1);
    expect(count(rules, /\bautoDefaultHonoured\b/g), "the definition, never called there").toBe(1);
    const pred = blockSpan(rules, "  autoDefaultId: string | undefined,\n): boolean {");
    for (const m of rules.matchAll(/\bautoDefaultId\b/g)) {
      const i = m.index as number;
      expect(i >= def && i < pred.end, `autoDefaultId read at offset ${i} of the rules`).toBe(true);
    }
  });
});
