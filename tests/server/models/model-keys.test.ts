import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answeringLocalModel,
  resolveLocalModelConfig,
} from "../../../src/server/local-model/config-source.js";
import {
  __resetModelKeysForTests,
  deleteModelKey,
  MODEL_KEYS_FILE_NAME,
  modelKeyFor,
  saveModelKey,
} from "../../../src/server/models/model-keys.js";
import {
  __resetModelRegistryForTests,
  persistModelsFile,
  primeModelStoreCache,
} from "../../../src/server/models/registry.js";
import type { ModelsEntry } from "../../../src/shared/models/contract.js";

/** A local model's API key: where it is kept and which address it goes to (#2778). */

const LAN = "http://192.168.1.50:11434";
let dir: string;
let file: string;
let log: ReturnType<typeof vi.spyOn>;

/** Read the file afresh, as the next start of Tandem would. */
const restart = () => __resetModelKeysForTests(dir);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-model-keys-"));
  file = path.join(dir, MODEL_KEYS_FILE_NAME);
  __resetModelRegistryForTests(dir);
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  __resetModelRegistryForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("model-keys.json", () => {
  it("keeps a key across a restart, in a file only the user can read", async () => {
    await saveModelKey("r1", "sk-1", LAN);
    restart();
    expect(modelKeyFor("r1", LAN)).toBe("sk-1");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([MODEL_KEYS_FILE_NAME]);
  });

  it.each([
    ["the same server, another path", `${LAN}/v1`, "sk-1"],
    ["another port", "http://192.168.1.50:1234", undefined],
    ["another machine", "http://192.168.1.51:11434", undefined],
    ["this computer", "http://127.0.0.1:11434", undefined],
    ["a refused address", "http://192.168.1.50.evil.example:11434", undefined],
  ])("is handed out for its own server only: %s", async (_name, endpoint, expected) => {
    await saveModelKey("r1", "sk-1", LAN);
    expect(modelKeyFor("r1", endpoint)).toBe(expected);
    expect(modelKeyFor("other", LAN)).toBeUndefined();
  });

  it("localhost and 127.0.0.1 are one server", async () => {
    await saveModelKey("r1", "sk-1", "http://localhost:1234");
    expect(modelKeyFor("r1", "http://127.0.0.1:1234")).toBe("sk-1");
  });

  it("saves made at once all land", async () => {
    await Promise.all(["a", "b", "__proto__"].map((ref) => saveModelKey(ref, `sk-${ref}`, LAN)));
    await deleteModelKey("a");
    restart();
    expect(modelKeyFor("a", LAN)).toBeUndefined();
    expect(modelKeyFor("b", LAN)).toBe("sk-b");
    expect(modelKeyFor("__proto__", LAN)).toBe("sk-__proto__");
  });

  it("sees and keeps a key another Tandem on the same app data saved", async () => {
    await saveModelKey("mine", "sk-1", LAN);
    const other = JSON.parse(fs.readFileSync(file, "utf8"));
    other.keys.theirs = { secret: "sk-2", origin: LAN };
    fs.writeFileSync(`${file}.new`, JSON.stringify(other));
    fs.renameSync(`${file}.new`, file);
    await saveModelKey("mine2", "sk-3", LAN);
    expect(["mine", "theirs", "mine2"].map((ref) => modelKeyFor(ref, LAN))).toEqual([
      "sk-1",
      "sk-2",
      "sk-3",
    ]);
  });

  it("a failed write keeps nothing and does not block the next one", async () => {
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, "not a folder");
    await expect(saveModelKey("r1", "sk-1", LAN)).rejects.toThrow();
    expect(modelKeyFor("r1", LAN)).toBeUndefined();
    fs.rmSync(dir);
    await saveModelKey("r2", "sk-2", LAN);
    expect(modelKeyFor("r2", LAN)).toBe("sk-2");
  });

  it.each([
    ["malformed", '{"version":1,"keys":{"r1":{"secret":"sk-LEAK"'],
    ["another version", '{"version":2,"keys":{"r1":"sk-LEAK"}}'],
    ["no keys", '{"version":1,"keys":null,"x":"sk-LEAK"}'],
  ])("a %s file is no key, one fixed log line and no copy", (_name, text) => {
    fs.writeFileSync(file, text);
    restart();
    expect(modelKeyFor("r1", LAN)).toBeUndefined();
    expect(modelKeyFor("r1", LAN)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("LEAK");
    expect(fs.readdirSync(dir)).toEqual([MODEL_KEYS_FILE_NAME]);
  });

  it("a file that cannot be read is never saved over, and is used once it can be", async () => {
    await saveModelKey("r1", "sk-1", LAN);
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "held by another program");
    restart();
    await expect(saveModelKey("r2", "sk-2", LAN)).rejects.toThrow();
    await expect(deleteModelKey("r1")).rejects.toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("held by another program");
    fs.writeFileSync(file, good);
    expect(modelKeyFor("r1", LAN)).toBe("sk-1");
  });

  it("a write that fails half-way leaves no part of the key behind", async () => {
    const open = fs.promises.open;
    const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const fh = await open(...args);
      vi.spyOn(fh, "sync").mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
      return fh;
    });
    await expect(saveModelKey("r1", "sk-1", LAN)).rejects.toThrow("full");
    spy.mockRestore();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a hand-edited key that cannot go in a header is not used", () => {
    const keys = { r1: { secret: "sk\r\nx: y", origin: LAN }, r2: { secret: "", origin: LAN } };
    fs.writeFileSync(file, JSON.stringify({ version: 1, keys }));
    restart();
    expect(modelKeyFor("r1", LAN)).toBeUndefined();
    expect(modelKeyFor("r2", LAN)).toBeUndefined();
  });
});

describe("the key in the answering model's config", () => {
  const entry: ModelsEntry = {
    id: "m",
    provider: "local-other",
    displayName: "M",
    modelId: "qwen",
    endpoint: LAN,
    apiKeyRef: "r1",
    enabled: true,
  };
  const persist = (models: ModelsEntry[]) =>
    persistModelsFile({ schemaVersion: 1, models, defaultModelId: models[0]?.id ?? null });

  it("is there for its own address, and gone once models.json points elsewhere", async () => {
    await saveModelKey("r1", "sk-1", LAN);
    await persist([entry]);
    expect(resolveLocalModelConfig()?.apiKey).toBe("sk-1");
    expect(JSON.stringify(answeringLocalModel())).not.toContain("sk-1");
    await persist([{ ...entry, endpoint: "http://192.168.1.66:11434" }]);
    expect(resolveLocalModelConfig()).toMatchObject({ modelId: "qwen" });
    expect(resolveLocalModelConfig()).not.toHaveProperty("apiKey");
  });

  it("a model whose key is missing still answers, without one", async () => {
    await persist([entry]);
    expect(resolveLocalModelConfig()).toMatchObject({ endpoint: LAN });
    expect(resolveLocalModelConfig()).not.toHaveProperty("apiKey");
  });

  it("start-up forgets keys no model names, and none when no model is saved", async () => {
    await saveModelKey("r1", "sk-1", LAN);
    await saveModelKey("orphan", "sk-2", LAN);
    await primeModelStoreCache(); // no models.json
    expect(modelKeyFor("orphan", LAN)).toBe("sk-2");
    await persist([entry]);
    await primeModelStoreCache(true); // beside another Tandem that may be saving
    await primeModelStoreCache(false, "stdio"); // so may the app that runs without the lock
    expect(modelKeyFor("orphan", LAN)).toBe("sk-2");
    const boot = fs.readFileSync(path.join(process.cwd(), "src/server/index.ts"), "utf8");
    expect(boot).toContain("primeModelStoreCache(isStoreReadOnly(), transportMode)");
    await primeModelStoreCache();
    restart();
    expect(modelKeyFor("orphan", LAN)).toBeUndefined();
    expect(modelKeyFor("r1", LAN)).toBe("sk-1");
  });
});
