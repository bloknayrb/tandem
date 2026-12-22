import { TANDEM_ACP_HANDLE_HEADER } from "../../../shared/acp/contract.js";
import { resolveOpencodeLaunch } from "../../../shared/integrations/detect-opencode-cli.js";
import type { AcpMcpServerSpec } from "../protocol.js";
import type { AcpAgentAdapter, AcpLaunchResolution, AcpMcpConnectContext } from "./types.js";

/**
 * OpenCode ACP v1 adapter (ADR-060; empirically verified against OpenCode v2.6.6
 * in Phase 0).
 *
 * Key verified protocol details:
 * - Spawns `opencode acp` with `NO_COLOR=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`,
 *   and `NO_PROXY=127.0.0.1,::1` so stdout stays clean NDJSON and loopback MCP
 *   never traverses an HTTP proxy.
 * - `session/new` `mcpServers`: prefers stdio-bridge **OMITTING `"type"`**
 *   (OpenCode v2.6.6 `sessions.rs:532` routes ANY server with a `"type"` key
 *   to HTTP remote!), falling back to HTTP `{ type: "http", url, headers }`
 *   carrying `X-Tandem-Acp-Handle` and **never** `Authorization: Bearer`.
 */

const AUTH_ERROR_RE = /auth|api.?key|login|unauthenticated|credential|unauthorized/i;

export interface OpenCodeAdapterOptions {
  /** Test / E2E harness override for the spawned command & args (never weakens production `.cmd` refusal). */
  launchOverride?: () => AcpLaunchResolution;
}

export function createOpenCodeAdapter(opts: OpenCodeAdapterOptions = {}): AcpAgentAdapter {
  return {
    kind: "opencode",
    displayName: "OpenCode",
    agentRecordId: "acp:opencode",

    resolveLaunch(): AcpLaunchResolution {
      if (opts.launchOverride) return opts.launchOverride();
      const resolved = resolveOpencodeLaunch({
        opencodeCmdOverride: process.env.TANDEM_OPENCODE_CMD,
      });
      if (resolved.command !== null) {
        const mergeNoProxy = (existing: string | undefined): string => {
          const parts = (existing ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const host of ["127.0.0.1", "::1"]) {
            if (!parts.includes(host)) parts.push(host);
          }
          return parts.join(",");
        };
        return {
          ok: true,
          spec: {
            command: resolved.command,
            args: ["acp"],
            envOverrides: {
              NO_COLOR: "1",
              OPENCODE_DISABLE_AUTOUPDATE: "1",
              NO_PROXY: mergeNoProxy(process.env.NO_PROXY),
              no_proxy: mergeNoProxy(process.env.no_proxy),
            },
          },
        };
      }
      if (resolved.knownUnstartable) {
        return {
          ok: false,
          code: "cli-unusable",
          detail:
            "OpenCode was found only as a Windows script shim (.cmd/.bat/.ps1); install the native .exe binary.",
        };
      }
      return {
        ok: false,
        code: "cli-missing",
        detail: "OpenCode CLI was not found on PATH or in ~/.opencode/bin.",
      };
    },

    buildMcpServers(ctx: AcpMcpConnectContext): AcpMcpServerSpec[] {
      const mcpUrl = ctx.mcpBaseUrl.endsWith("/mcp") ? ctx.mcpBaseUrl : `${ctx.mcpBaseUrl}/mcp`;
      const baseOrigin = mcpUrl.endsWith("/mcp") ? mcpUrl.slice(0, -4) : mcpUrl;
      if (ctx.stdioBridge) {
        // OMIT `"type"` deliberately — verified in Phase 0 against OpenCode v2.6.6 `sessions.rs:532`.
        return [
          {
            name: "tandem",
            command: ctx.stdioBridge.command,
            args: [ctx.stdioBridge.script],
            env: [
              { name: "TANDEM_URL", value: baseOrigin },
              { name: "TANDEM_ACP_HANDLE", value: ctx.acpHandle },
            ],
          },
        ];
      }
      // HTTP fallback: loopback auth-exempt, carries dedicated ACP owner handle ONLY (no Bearer token).
      return [
        {
          type: "http",
          name: "tandem",
          url: mcpUrl,
          headers: [{ name: TANDEM_ACP_HANDLE_HEADER, value: ctx.acpHandle }],
        },
      ];
    },

    classifyError(stderrTail: string, exitCode: number | null) {
      if (AUTH_ERROR_RE.test(stderrTail)) return "auth-required";
      if (exitCode !== null && exitCode !== 0) return "crashed";
      return "crashed";
    },
  };
}
