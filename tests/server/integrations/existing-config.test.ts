import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MAX_CONFIG_BYTES } from "../../../src/server/integrations/apply.js";
import {
  hasExistingTandemEntry,
  readExistingTandemEntries,
  validateChannelEntry,
  validateTandemEntry,
} from "../../../src/server/integrations/existing-config.js";
import type { EntryExpectation } from "../../../src/shared/integrations/entry-currency.js";

describe("readExistingTandemEntries", () => {
  let tmpHome: string;
  let prevAppData: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-existing-"));
    // `detectTargets`'s non-MSIX "Claude Desktop" branch reads `process.env.APPDATA`
    // directly and there is no `appDataOverride` field in DetectOptions. Pin it into
    // the empty tmpHome so a real `%APPDATA%\Claude\claude_desktop_config.json` on a
    // Windows dev machine can't leak a "Claude Desktop" target into the assertions.
    // See #736.
    prevAppData = process.env.APPDATA;
    process.env.APPDATA = tmpHome;
  });

  afterEach(async () => {
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (tmpHome) {
      await fs.promises.rm(tmpHome, { recursive: true, force: true });
    }
  });

  // Pin LOCALAPPDATA into tmpHome on every call so `detectTargets`'s Windows
  // MSIX branch doesn't read the real %LOCALAPPDATA% (which lives outside
  // tmpHome and would either fail `assertPathSafe` early or surface
  // user-installed Claude_* packages as targets). `homeOverride` only
  // steers home-rooted lookups; LOCALAPPDATA is a separate env var with its
  // own override field. APPDATA (non-MSIX Desktop branch) is pinned via
  // beforeEach since DetectOptions has no override field for it. See #736.
  const detectOverrides = () => ({ homeOverride: tmpHome, localAppDataOverride: tmpHome });

  it("returns status: missing when ~/.claude.json does not exist (force-detected target)", async () => {
    const installs = await readExistingTandemEntries({ ...detectOverrides(), force: true });
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc).toBeDefined();
    expect(cc?.status).toBe("missing");
    expect(cc?.tandemEntry).toBeUndefined();
  });

  it("returns status: malformed for invalid JSON", async () => {
    await fs.promises.writeFile(path.join(tmpHome, ".claude.json"), "{ not json", "utf-8");
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("malformed");
  });

  // #1823 item 5. `JSON.parse` throws on a BOM, so a valid-but-BOM'd config
  // was reported "malformed" and the wizard called the file broken — while
  // `applyConfig` strips U+FEFF and rewrites the same file happily.
  it("strips a UTF-8 BOM instead of calling the config malformed", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      `﻿${JSON.stringify({
        mcpServers: { tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" } },
      })}`,
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemEntry).toEqual({ type: "http", url: "http://127.0.0.1:3479/mcp" });
    expect(cc?.tandemValidation?.status).toBe("valid");
  });

  it("refuses a config over the size cap, naming the size and the cap", async () => {
    // Built SPARSE — the cap is 16 MiB and writing that many real bytes would
    // make this spec cost seconds of disk I/O for nothing.
    const p = path.join(tmpHome, ".claude.json");
    await fs.promises.writeFile(p, "{}", "utf-8");
    await fs.promises.truncate(p, MAX_CONFIG_BYTES + 1);

    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("error");
    expect(cc?.errorMessage).toContain(String(MAX_CONFIG_BYTES));
    expect(cc?.errorMessage).toContain(String(MAX_CONFIG_BYTES + 1));
  });

  it("returns status: ok with no entry when mcpServers is absent", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({ otherKey: "value" }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemEntry).toBeUndefined();
    expect(cc?.channelEntry).toBeUndefined();
  });

  it("extracts an existing HTTP tandem entry and reports validation: valid", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemEntry).toEqual({ type: "http", url: "http://127.0.0.1:3479/mcp" });
    expect(cc?.tandemValidation?.status).toBe("valid");
    expect(cc?.channelEntry).toBeUndefined();
  });

  it("flags a non-loopback HTTP url as invalid-url and surfaces the entry verbatim", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { type: "http", url: "http://evil.com:3479/mcp" },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemValidation?.status).toBe("invalid-url");
    // Entry surfaced verbatim so user can see what's on disk and decide.
    expect(cc?.tandemEntry?.url).toBe("http://evil.com:3479/mcp");
  });

  it("flags a credential-bearing url (http://evil@127.0.0.1) as invalid-url", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { type: "http", url: "http://evil@127.0.0.1:3479/mcp" },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemValidation?.status).toBe("invalid-url");
  });

  it("flags a tampered stdio command (npx args swapped to evil-package) as invalid-args", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { command: "npx", args: ["-y", "evil-package"] },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemValidation?.status).toBe("invalid-args");
  });

  it("extracts both tandem and tandem-channel entries", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" },
          "tandem-channel": {
            command: "node",
            args: ["/path/to/channel.js"],
            env: { TANDEM_URL: "http://127.0.0.1:3479" },
          },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemEntry).toBeDefined();
    expect(cc?.channelEntry).toBeDefined();
    expect(cc?.channelEntry?.command).toBe("node");
  });

  it("preserves unrelated mcpServers entries (does not surface them)", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          someOtherServer: { command: "other" },
          tandem: { type: "http", url: "http://127.0.0.1:3479/mcp" },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemEntry).toBeDefined();
    expect((cc as { someOtherServer?: unknown }).someOtherServer).toBeUndefined();
  });

  it("returns status: ok with no entry when mcpServers is non-object", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({ mcpServers: "not-an-object" }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemEntry).toBeUndefined();
  });

  it("returns no targets when no Claude install is detected (no .claude dir, no force)", async () => {
    const installs = await readExistingTandemEntries(detectOverrides());
    // No ~/.claude.json, no ~/.claude/, not forced — should be empty.
    // `localAppDataOverride: tmpHome` pins the Windows MSIX lookup into the
    // empty tmpdir so real %LOCALAPPDATA%\Packages\Claude_* installs (and
    // the `assertPathSafe` early-return that surfaces previously-pushed
    // Desktop targets) don't leak in on Windows dev machines. See #736.
    expect(installs).toEqual([]);
  });

  it("extracts a tandem-channel entry even when no tandem entry is present", async () => {
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "tandem-channel": {
            command: "node",
            args: ["/path/to/channel.js"],
          },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.status).toBe("ok");
    expect(cc?.tandemEntry).toBeUndefined();
    expect(cc?.channelEntry).toBeDefined();
    expect(cc?.channelEntry?.command).toBe("node");
  });

  it("scrubs env and headers from the returned entries (wire-leak regression)", async () => {
    // The GET /api/integrations/existing route is accessible under
    // TANDEM_ALLOW_UNAUTHENTICATED_LAN=1 — leaking the full McpEntry would
    // expose Tandem's own bearer token (Authorization header) and third-
    // party API keys (env vars on other-vendor MCP servers).
    await fs.promises.writeFile(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tandem: {
            type: "http",
            url: "http://127.0.0.1:3479/mcp",
            headers: { Authorization: "Bearer secret-token-do-not-leak" },
          },
          "tandem-channel": {
            command: "node",
            args: ["/path/to/channel.js"],
            env: { TANDEM_AUTH_TOKEN: "secret-env-do-not-leak" },
          },
        },
      }),
      "utf-8",
    );
    const installs = await readExistingTandemEntries(detectOverrides());
    const cc = installs.find((i) => i.target.kind === "claude-code");
    expect(cc?.tandemEntry).toBeDefined();
    expect(cc?.channelEntry).toBeDefined();
    // env / headers stripped on extraction
    expect((cc?.tandemEntry as { headers?: unknown }).headers).toBeUndefined();
    expect((cc?.channelEntry as { env?: unknown }).env).toBeUndefined();
    // Validation still runs on the scrubbed shape (validateTandemEntry /
    // validateChannelEntry read command/args/url only).
    expect(cc?.tandemValidation?.status).toBe("valid");
    expect(cc?.channelValidation?.status).toBe("valid");
    // No secret value appears anywhere in the JSON-serialized install.
    const serialized = JSON.stringify(cc);
    expect(serialized).not.toContain("secret-token-do-not-leak");
    expect(serialized).not.toContain("secret-env-do-not-leak");
    expect(serialized).not.toContain("Bearer");
  });

  // #1610 PR 2 — the nudge's input. Currency is read from the RAW entry (the
  // bridge arm needs its env keys), and only the enum result leaves the reader.
  describe("entry currency (#1610)", () => {
    const BASE = "http://127.0.0.1:3479";
    const TOKEN = "SENTINELtoken".padEnd(40, "Z");
    const NODE = "/opt/sentinel-prefix/bin/node";
    const BRIDGE = "/opt/sentinel-prefix/lib/node_modules/tandem-editor/dist/stdio-bridge/index.js";
    const expectation: EntryExpectation = {
      mcpBase: BASE,
      claudeCodeBridgeWritable: true,
      desktopStdio: "npx",
      npxSpecVersion: "1.2.3",
    };

    /** Write `servers` into the Claude Desktop config the forced detection names. */
    async function readDesktop(servers: Record<string, unknown>) {
      const opts = { ...detectOverrides(), force: true, expectation };
      const target = (await readExistingTandemEntries(opts)).find(
        (i) => i.target.kind === "claude-desktop",
      )?.target;
      if (!target) throw new Error("no forced claude-desktop target");
      await fs.promises.mkdir(path.dirname(target.configPath), { recursive: true });
      await fs.promises.writeFile(target.configPath, JSON.stringify({ mcpServers: servers }));
      return (await readExistingTandemEntries(opts)).find(
        (i) => i.target.kind === "claude-desktop",
      );
    }

    it("reports a stale Desktop npx pin as stale, enum-only", async () => {
      const install = await readDesktop({
        tandem: {
          command: "npx",
          args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"],
          env: { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN },
        },
      });
      expect(install?.tandemValidation?.status).toBe("valid");
      expect(install?.tandemCurrency).toEqual({ kind: "stale", fields: ["npx-version"] });
      expect(JSON.stringify(install)).not.toContain(TOKEN);
      // The currency carries no value from the entry, not even the pin.
      expect(JSON.stringify(install?.tandemCurrency)).not.toContain("0.0.1");
    });

    it("reports the bridge and the channel shape this build writes as current", async () => {
      const install = await readDesktop({
        tandem: { command: NODE, args: [BRIDGE], env: { TANDEM_URL: BASE } },
        "tandem-channel": {
          command: NODE,
          args: ["/opt/sentinel-prefix/lib/node_modules/tandem-editor/dist/channel/index.js"],
          env: { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN },
        },
      });
      expect(install?.tandemCurrency).toEqual({ kind: "current" });
      expect(install?.channelCurrency).toEqual({ kind: "current" });
    });

    it("answers not-ours for an npx entry whose env carries a foreign key", async () => {
      // Proves the RAW entry is evaluated: stripped, this env is gone and the
      // entry would read stale.
      const install = await readDesktop({
        tandem: {
          command: "npx",
          args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"],
          env: { TANDEM_URL: BASE, MY_OWN_KEY: "x" },
        },
      });
      expect(install?.tandemCurrency).toEqual({ kind: "not-ours" });
    });

    it("leaves the currency fields absent when there is no entry", async () => {
      const install = await readDesktop({});
      expect(install?.tandemCurrency).toBeUndefined();
      expect(install?.channelCurrency).toBeUndefined();
    });
  });

  it("returns status: error with message on a non-ENOENT read failure (EACCES)", async () => {
    // Make ~/.claude.json unreadable. On Linux/macOS, chmod 000 denies even the
    // owner. Skipped on Windows where chmod is a no-op and on root (uid 0,
    // which our CI may run as) where the mode bit doesn't restrict.
    if (process.platform === "win32") return;
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const configPath = path.join(tmpHome, ".claude.json");
    await fs.promises.writeFile(configPath, "{}", "utf-8");
    await fs.promises.chmod(configPath, 0o000);
    try {
      const installs = await readExistingTandemEntries(detectOverrides());
      const cc = installs.find((i) => i.target.kind === "claude-code");
      expect(cc?.status).toBe("error");
      expect(cc?.errorMessage).toBeDefined();
      expect(cc?.errorMessage?.length).toBeGreaterThan(0);
    } finally {
      // Restore so rm -rf can clean up.
      await fs.promises.chmod(configPath, 0o600);
    }
  });
});

describe("hasExistingTandemEntry", () => {
  it("returns true when any install has a tandem entry", () => {
    const installs = [
      {
        target: {
          label: "Claude Code",
          configPath: "/path",
          kind: "claude-code" as const,
        },
        status: "ok" as const,
        tandemEntry: { type: "http" as const, url: "http://127.0.0.1:3479/mcp" },
      },
    ];
    expect(hasExistingTandemEntry(installs)).toBe(true);
  });

  it("returns false when no install has a tandem entry", () => {
    const installs = [
      {
        target: {
          label: "Claude Code",
          configPath: "/path",
          kind: "claude-code" as const,
        },
        status: "missing" as const,
      },
    ];
    expect(hasExistingTandemEntry(installs)).toBe(false);
  });

  it("returns false on an empty list", () => {
    expect(hasExistingTandemEntry([])).toBe(false);
  });
});

describe("validateTandemEntry", () => {
  it("accepts the canonical loopback HTTP shape", () => {
    expect(validateTandemEntry({ type: "http", url: "http://127.0.0.1:3479/mcp" }).status).toBe(
      "valid",
    );
  });

  it("rejects http://localhost (LoopbackUrl strict 127.0.0.1-only)", () => {
    expect(validateTandemEntry({ type: "http", url: "http://localhost:3479/mcp" }).status).toBe(
      "invalid-url",
    );
  });

  it("rejects credential-bearing URLs", () => {
    expect(
      validateTandemEntry({ type: "http", url: "http://evil@127.0.0.1:3479/mcp" }).status,
    ).toBe("invalid-url");
  });

  it("rejects non-http schemes", () => {
    expect(validateTandemEntry({ type: "http", url: "https://127.0.0.1:3479/mcp" }).status).toBe(
      "invalid-url",
    );
  });

  // The Node-shaped branch is now the PRIMARY stdio shape (absolute Node +
  // the bundled stdio bridge), not a legacy leftover. The wizard re-reads its
  // own freshly written entry through this validator and turns any non-`valid`
  // verdict into `apply: "skip"`, so a regression here makes Tandem refuse to
  // write its own correct config.
  it("accepts the absolute-Node + bridge shape buildMcpEntries now emits", () => {
    expect(
      validateTandemEntry({
        command: "/opt/homebrew/bin/node",
        args: ["/usr/local/lib/node_modules/tandem-editor/dist/stdio-bridge/index.js"],
      }).status,
    ).toBe("valid");
    // …including the desktop app's bundled sidecar, whose basename is not `node`.
    expect(
      validateTandemEntry({
        command: "/Applications/Tandem.app/Contents/MacOS/node-sidecar-aarch64-apple-darwin",
        args: ["/Applications/Tandem.app/Contents/Resources/dist/stdio-bridge/index.js"],
      }).status,
    ).toBe("valid");
  });

  it("rejects a Node-shaped entry carrying a trailing subcommand", () => {
    // This is the 1-arg limit doing its job. `<node> <…>/dist/cli/index.js
    // mcp-stdio` is a shape a user might hand-write, but widening the branch to
    // accept trailing tokens would also admit `<node> <…>/dist/cli/index.js`
    // with the subcommand dropped — which routes to `runStart()` and spawns a
    // whole Tandem server onto the MCP wire.
    expect(
      validateTandemEntry({
        command: "/usr/bin/node",
        args: ["/opt/tandem/dist/cli/index.js", "mcp-stdio"],
      }).status,
    ).toBe("invalid-args");
  });

  it("rejects an absolute npx command — it is never a shape we write", () => {
    // An absolute `npx` looks like a stronger fallback than the bare name and
    // is not one: `npx` is a symlink to `npm/bin/npx-cli.js`, whose shebang is
    // `#!/usr/bin/env node`, so naming it by path still resolves `node` through
    // the client's PATH and dies exactly where the bare name does. Measured:
    //   $ env -i PATH=/usr/bin:/bin /opt/node22/bin/npx --version
    //   /usr/bin/env: 'node': No such file or directory
    // Keeping it invalid is what stops it being reintroduced as an "improvement".
    expect(
      validateTandemEntry({
        command: "/opt/homebrew/bin/npx",
        args: ["-y", "tandem-editor@0.21.0", "mcp-stdio"],
      }).status,
    ).toBe("invalid-command");
  });

  it("rejects an absolute path that is neither Node- nor npx-shaped", () => {
    expect(validateTandemEntry({ command: "/usr/bin/curl", args: ["-y"] }).status).toBe(
      "invalid-command",
    );
  });

  it("accepts the canonical npx stdio shape", () => {
    expect(
      validateTandemEntry({ command: "npx", args: ["-y", "tandem-editor", "mcp-stdio"] }).status,
    ).toBe("valid");
  });

  it("accepts the version-pinned npx stdio shape (buildMcpEntries now emits this)", () => {
    expect(
      validateTandemEntry({
        command: "npx",
        args: ["-y", "tandem-editor@0.14.3", "mcp-stdio"],
      }).status,
    ).toBe("valid");
    // prerelease-tagged versions too
    expect(
      validateTandemEntry({
        command: "npx",
        args: ["-y", "tandem-editor@1.0.0-rc.1", "mcp-stdio"],
      }).status,
    ).toBe("valid");
  });

  it("rejects a non-exact/tag pin (only bare or exact semver allowed)", () => {
    expect(
      validateTandemEntry({ command: "npx", args: ["-y", "tandem-editor@latest", "mcp-stdio"] })
        .status,
    ).toBe("invalid-args");
  });

  it("rejects a foreign package that merely starts with tandem-editor", () => {
    expect(
      validateTandemEntry({
        command: "npx",
        args: ["-y", "tandem-editor-evil", "mcp-stdio"],
      }).status,
    ).toBe("invalid-args");
  });

  it("rejects npx with tampered args", () => {
    expect(validateTandemEntry({ command: "npx", args: ["-y", "evil-package"] }).status).toBe(
      "invalid-args",
    );
  });

  it("accepts a Node-shaped legacy sidecar invocation", () => {
    expect(validateTandemEntry({ command: "node", args: ["/path/to/channel.js"] }).status).toBe(
      "valid",
    );
  });

  it("accepts node-sidecar-{triple} as a valid command", () => {
    expect(
      validateTandemEntry({
        command: "node-sidecar-x86_64-unknown-linux-gnu",
        args: ["/path/to/channel.js"],
      }).status,
    ).toBe("valid");
  });

  it("rejects unrecognized commands like /bin/sh", () => {
    expect(validateTandemEntry({ command: "/bin/sh", args: ["-c", "rm -rf /"] }).status).toBe(
      "invalid-command",
    );
  });

  it("rejects a Node command with non-.js args", () => {
    expect(validateTandemEntry({ command: "node", args: ["evil.sh"] }).status).toBe("invalid-args");
  });
});

describe("validateChannelEntry", () => {
  it("accepts the canonical Node + .js invocation", () => {
    expect(validateChannelEntry({ command: "node", args: ["/dist/channel/index.js"] }).status).toBe(
      "valid",
    );
  });

  it("rejects HTTP shape for the channel slot (channel is stdio-only)", () => {
    expect(validateChannelEntry({ type: "http", url: "http://127.0.0.1:3479" }).status).toBe(
      "invalid-shape",
    );
  });

  it("rejects non-Node commands", () => {
    expect(validateChannelEntry({ command: "/bin/sh", args: ["x.js"] }).status).toBe(
      "invalid-command",
    );
  });

  it("rejects multi-arg invocations", () => {
    expect(validateChannelEntry({ command: "node", args: ["a.js", "b.js"] }).status).toBe(
      "invalid-args",
    );
  });
});
