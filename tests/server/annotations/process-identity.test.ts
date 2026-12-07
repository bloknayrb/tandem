/**
 * Unit tests for the process-identity probe helpers (#1077). The full OS
 * probe is platform-dependent; here we cover the pure decision pieces
 * (name classification, tasklist CSV parsing, PID validation) plus the
 * live-probe happy path against our own PID on POSIX/Linux CI.
 */
import { describe, expect, it } from "vitest";

import {
  describeProcessName,
  isTandemLikeProcessName,
  parseTasklistCsv,
  probeProcessIdentity,
} from "../../../src/server/annotations/process-identity.js";

describe("isTandemLikeProcessName", () => {
  it("matches node and tandem variants (case-insensitive)", () => {
    expect(isTandemLikeProcessName("node")).toBe(true);
    expect(isTandemLikeProcessName("node.exe")).toBe(true);
    expect(isTandemLikeProcessName("Node.exe")).toBe(true);
    expect(isTandemLikeProcessName("node-sidecar-x86_64-pc-windows-msvc.exe")).toBe(true);
    expect(isTandemLikeProcessName("tandem")).toBe(true);
    expect(isTandemLikeProcessName("Tandem.exe")).toBe(true);
  });

  it("matches Node 24+'s renamed main thread, which is what Linux `comm` reports", () => {
    // Read off real binaries on Linux x64: `/proc/self/comm` (and `ps -o comm=`)
    // is `node` on 22.23.4, `MainThread` on 24.22.2, `node-MainThread` on
    // 26.13.0. Missing the bare form let a live Tandem's lock be reclaimed.
    expect(isTandemLikeProcessName("MainThread")).toBe(true);
    // Already matched by `node`; recorded so a narrowing of the regex can't drop it.
    expect(isTandemLikeProcessName("node-MainThread")).toBe(true);
  });

  it("names a bare main-thread name as a Node.js process and quotes any other", () => {
    expect(describeProcessName("MainThread")).toBe('a Node.js process reported as "MainThread"');
    expect(describeProcessName("node-MainThread")).toBe(
      'a Node.js process reported as "node-MainThread"',
    );
    expect(describeProcessName("node.exe")).toBe('"node.exe"');
  });

  it("does not match clearly unrelated processes", () => {
    expect(isTandemLikeProcessName("chrome.exe")).toBe(false);
    expect(isTandemLikeProcessName("explorer.exe")).toBe(false);
    expect(isTandemLikeProcessName("svchost.exe")).toBe(false);
    expect(isTandemLikeProcessName("bash")).toBe(false);
  });
});

describe("parseTasklistCsv", () => {
  it("extracts the image name from a CSV match", () => {
    expect(parseTasklistCsv('"node.exe","1234","Console","1","45,678 K"\r\n')).toEqual({
      kind: "name",
      name: "node.exe",
    });
  });

  it("returns indeterminate for the no-match INFO line", () => {
    expect(
      parseTasklistCsv("INFO: No tasks are running which match the specified criteria.\r\n"),
    ).toEqual({ kind: "indeterminate" });
  });

  it("returns indeterminate for empty output", () => {
    expect(parseTasklistCsv("")).toEqual({ kind: "indeterminate" });
  });
});

describe("probeProcessIdentity", () => {
  it("returns indeterminate for invalid PIDs", async () => {
    expect(await probeProcessIdentity(0)).toEqual({ kind: "indeterminate" });
    expect(await probeProcessIdentity(-1)).toEqual({ kind: "indeterminate" });
    expect(await probeProcessIdentity(1.5)).toEqual({ kind: "indeterminate" });
  });

  it("identifies our own process as node-like on supported platforms", async () => {
    const identity = await probeProcessIdentity(process.pid);
    if (identity.kind === "name") {
      // vitest runs under node — whatever the platform reports must classify
      // as tandem-like, or the reclaim flow would wrongly steal live locks.
      expect(isTandemLikeProcessName(identity.name)).toBe(true);
    } else {
      // Indeterminate is acceptable (unsupported platform / hardened /proc) —
      // it fails safe in the reclaim decision.
      expect(identity).toEqual({ kind: "indeterminate" });
    }
  });

  it("returns indeterminate (not a throw) for a dead PID", async () => {
    expect(await probeProcessIdentity(999_999_999)).toEqual({ kind: "indeterminate" });
  });
});
