import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctorCli } from "../../src/cli/doctor.js";
import { formatDiagnostics } from "../../src/client/utils/diagnostics.js";
import { registerDiagnosticsTools } from "../../src/server/mcp/diagnostics.js";
import { makeDiagnosticsHandler } from "../../src/server/mcp/routes/diagnostics.js";
import { allocPort } from "../helpers/alloc-port.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";

/**
 * #1980: the set-aside annotation files may hold private notes (ADR-027), so
 * their names go to `tandem doctor` in the user's terminal and nowhere else.
 * Every surface here drives the REAL `runDoctor` over a store seeded with all
 * four archive shapes; a stubbed collector would pass whatever the gate does.
 * The gate is fail-closed (`listArchivePaths` defaults off and only
 * `runDoctorCli` sets it), so these pin that the two embedders never set it.
 */

const H = "c".repeat(64);
const ARCHIVE_NAMES = [
  `${H}.json.future`,
  `${H}.json.future.1758300000000-deadbeef`,
  `${H}.json.corrupt.1758300000000`,
  `${H}.json.partial.0123abcd`,
];

let dataDir: string;
let annDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "tandem-diag-archives-"));
  process.env.TANDEM_APP_DATA_DIR = dataDir;
  annDir = join(dataDir, "annotations");
  mkdirSync(annDir, { recursive: true });
  for (const name of ARCHIVE_NAMES) writeFileSync(join(annDir, name), "{}");
});

afterEach(async () => {
  // Quiesces the store, removes the per-test dir and restores the worker's
  // isolated dir — never deletes the variable (CLAUDE.md, Testing & E2E).
  await teardownFileAppDataDir();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** No archive name, no `details`, and no `archives` anywhere in `payload`. */
function expectNoArchiveNames(payload: unknown): void {
  const wire = JSON.stringify(payload);
  for (const name of ARCHIVE_NAMES) expect(wire).not.toContain(name);
  expect(wire).not.toContain('"details"');
  expect(wire).not.toContain('"archives"');
  // Anti-vacuity: the archive warns did run, so the counts are there.
  expect(wire).toContain("parked as .future");
  expect(wire).toContain("quarantined annotation file");
}

async function freePorts(): Promise<{ wsPort: number; mcpPort: number }> {
  return { wsPort: await allocPort(), mcpPort: await allocPort() };
}

describe("set-aside annotation file names stay in the terminal (#1980)", () => {
  it("tandem_diagnostics returns counts but no archive names", async () => {
    const ports = await freePorts();
    const { client, close } = await setupMcpServer(
      [(s) => registerDiagnosticsTools(s, { version: "0.0.0-test", ...ports })],
      { dispatch: ownershipTestDispatch },
    );
    try {
      const res = await client.callTool({ name: "tandem_diagnostics", arguments: {} });
      expect(res.isError).toBeFalsy();
      expectNoArchiveNames(res.structuredContent);
      expectNoArchiveNames(res.content);
    } finally {
      await close();
    }
  });

  it("/api/diagnostics and the Copy Diagnostics text carry no archive names", async () => {
    const handler = makeDiagnosticsHandler({
      version: "0.0.0-test",
      transport: "http",
      ...(await freePorts()),
    });
    let body: Record<string, unknown> | null = null;
    const res = {
      status: () => res,
      json: (b: Record<string, unknown>) => {
        body = b;
      },
    };
    await handler(
      { socket: { remoteAddress: "127.0.0.1" } } as never,
      res as never,
      (() => {}) as never,
    );
    expect(body).not.toBeNull();
    expectNoArchiveNames(body);

    // The text that prefills a public bug report, from that real payload.
    const text = formatDiagnostics(body as never);
    for (const name of ARCHIVE_NAMES) expect(text).not.toContain(name);
    expect(text).toContain("parked as .future");
  });

  it("tandem doctor in a terminal does print each one", async () => {
    const { wsPort, mcpPort } = await freePorts();
    vi.stubEnv("TANDEM_PORT", String(wsPort));
    vi.stubEnv("TANDEM_MCP_PORT", String(mcpPort));
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await runDoctorCli({ json: true });
    const out = chunks.join("");
    for (const name of ARCHIVE_NAMES) expect(out).toContain(name);
  });
});
