import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CODEX_WAKE_FILE_NAME,
  createCodexWakeSetting,
} from "../../../src/server/codex-wake/setting.js";

let base: string;
let file: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-codex-wake-"));
  file = join(base, CODEX_WAKE_FILE_NAME);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const onDisk = () => JSON.parse(readFileSync(file, "utf-8"));

describe("the wake setting", () => {
  it("is on when nothing was ever saved", () => {
    expect(createCodexWakeSetting(base).enabled()).toBe(true);
  });

  it.each([
    ["not JSON", "{"],
    ["empty", ""],
    ["an array", "[]"],
    ["null", "null"],
    ["no version", '{"enabled":true}'],
    ["a later version", '{"version":2,"enabled":true}'],
    ["enabled is not a boolean", '{"version":1,"enabled":"true"}'],
    ["too big", JSON.stringify({ version: 1, enabled: true, pad: "x".repeat(5000) })],
  ])("is off when the file is %s", (_name, text) => {
    writeFileSync(file, text);
    expect(createCodexWakeSetting(base).enabled()).toBe(false);
  });

  it("a later version's file keeps its version and fields; an on is not saved into it", async () => {
    const later = { version: 2, enabled: true, told: true, extra: [1] };
    writeFileSync(file, JSON.stringify(later));
    const setting = createCodexWakeSetting(base);
    expect(await setting.set(true)).toBe(false);
    expect(setting.enabled()).toBe(false);
    expect(onDisk()).toEqual(later);
    expect(await setting.set(false)).toBe(true);
    expect(onDisk()).toEqual({ ...later, enabled: false });
  });

  it("survives a restart, both ways", async () => {
    expect(await createCodexWakeSetting(base).set(false)).toBe(true);
    expect(createCodexWakeSetting(base).enabled()).toBe(false);
    expect(await createCodexWakeSetting(base).set(true)).toBe(true);
    expect(createCodexWakeSetting(base).enabled()).toBe(true);
  });

  it("off holds at once; on holds only once saved", async () => {
    const setting = createCodexWakeSetting(base);
    const off = setting.set(false);
    expect(setting.enabled()).toBe(false);
    await off;
    const on = setting.set(true);
    expect(setting.enabled()).toBe(false);
    await on;
    expect(setting.enabled()).toBe(true);
  });

  it("when it cannot be saved, off still holds and on does not", async () => {
    const setting = createCodexWakeSetting(base);
    // A directory where the file goes: no rename can replace it.
    mkdirSync(join(file, "x"), { recursive: true });
    expect(await setting.set(false)).toBe(false);
    expect(setting.enabled()).toBe(false);
    expect(await setting.set(true)).toBe(false);
    expect(setting.enabled()).toBe(false);
  });

  it("the last of two quick switches wins, in memory and on disk", async () => {
    const setting = createCodexWakeSetting(base);
    await Promise.all([setting.set(true), setting.set(false)]);
    expect(setting.enabled()).toBe(false);
    expect(onDisk().enabled).toBe(false);
    await Promise.all([setting.set(false), setting.set(true)]);
    expect(setting.enabled()).toBe(true);
    expect(onDisk().enabled).toBe(true);
  });

  it("an on that was saved holds, though a second one could not be", async () => {
    const setting = createCodexWakeSetting(base);
    await setting.set(false);
    const first = setting.set(true);
    const second = setting.set(true);
    await first;
    rmSync(file);
    mkdirSync(join(file, "x"), { recursive: true });
    expect(await second).toBe(false);
    expect(setting.enabled()).toBe(true);
  });

  it("gives the first notice once, across restarts, and keeps the choice", async () => {
    const setting = createCodexWakeSetting(base);
    expect(setting.claimFirstNotice()).toBe(true);
    expect(setting.claimFirstNotice()).toBe(false);
    await setting.set(false);
    expect(onDisk()).toEqual({ version: 1, enabled: false, told: true });
    expect(createCodexWakeSetting(base).claimFirstNotice()).toBe(false);
  });
});
