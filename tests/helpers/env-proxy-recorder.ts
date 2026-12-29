import { type ChildProcess, spawn } from "node:child_process";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect } from "node:net";

/**
 * The shared pieces of the #2422 real-process proofs: a recording HTTP proxy,
 * the child environment that turns Node's environment proxy on, and
 * the control that proves the proxy does see a bare global `fetch`.
 *
 * Used by `tests/cli/loopback-no-proxy.test.ts` (the bridge, the shim,
 * the licence commands) and
 * `tests/server/local-model/loopback-no-proxy.test.ts` (the local-model client
 * and the start-up instance probe). The proxy variables must be set on the
 * CHILD: Node fixes its dispatcher at start-up, so setting them in the test
 * process proves nothing.
 */

/**
 * Run only on the release lines where Node's documentation lists both
 * `NODE_USE_ENV_PROXY` and `--use-env-proxy` (22.21 and later on 22, 24.5 and
 * later). Other lines may lack one of the two, so a control or the
 * `NODE_OPTIONS` case could fail there rather than prove anything; they skip.
 */
export function nodeHonoursEnvProxy(): boolean {
  const [maj = 0, min = 0] = process.versions.node.split(".").map(Number);
  return maj > 24 || (maj === 24 && min >= 5) || (maj === 22 && min >= 21);
}

/** Whether `err` is a listen on `::1` refused because this host has no IPv6. */
export function noIpv6(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL";
}

/**
 * Servers and children a file started; `cleanup()` (call it in `afterEach`)
 * closes and kills them. One registry per test file: it is a module-level
 * value in the file that creates it, which vitest isolates per file. Every
 * server the file starts (upstreams and tunnels alike) goes in the same one.
 */
export function createRegistry() {
  const servers: Server[] = [];
  const children: ChildProcess[] = [];
  return {
    servers,
    children,
    async cleanup() {
      for (const c of children.splice(0)) c.kill();
      for (const s of servers.splice(0)) {
        s.closeAllConnections?.();
        await new Promise<void>((r) => s.close(() => r()));
      }
    },
  };
}
export type Registry = ReturnType<typeof createRegistry>;

/**
 * A proxy that records every host it was asked to reach, then passes the
 * request on. Node carries a plain-HTTP request through a proxy in one of two
 * ways, and both land in `proxied`: a `CONNECT` tunnel (Node 22), or an
 * ordinary request whose target is the whole URL (measured on Node 26.15.1).
 * A recorder that heard only `CONNECT` would call a Node 26 leak clean.
 */
export async function makeTunnel(reg: Pick<Registry, "servers">) {
  const proxied: string[] = [];
  const proxy = createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(String(req.url));
    } catch {
      // Not a proxy request, but something still sent this port its traffic.
      proxied.push(`${req.headers.host} (not a proxy request)`);
      res.writeHead(400).end();
      return;
    }
    proxied.push(target.host);
    // The host is one of two literals and never the caller's, so this proxy can
    // reach nothing off this computer. Anything else (the private LAN control)
    // is recorded and refused: a control asserts only that the proxy saw it.
    const host = { "127.0.0.1": "127.0.0.1", localhost: "127.0.0.1", "[::1]": "::1" }[
      target.hostname
    ];
    if (host === undefined) {
      res.writeHead(502).end();
      return;
    }
    const upstream = httpRequest(
      {
        host,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on("connect", (req, client) => {
    const target = String(req.url);
    proxied.push(target);
    const cut = target.lastIndexOf(":");
    const host = target.slice(0, cut).replace(/^\[|\]$/g, "");
    const upstream = netConnect(Number(target.slice(cut + 1)), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  reg.servers.push(proxy);
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const addr = proxy.address();
  if (!addr || typeof addr === "string") throw new Error("address");
  return { proxied, url: `http://127.0.0.1:${addr.port}` };
}

/**
 * The test process's environment with every proxy, `NO_PROXY` and Tandem
 * variable removed, then `extra` laid over it.
 */
export function childEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [
    // An entry can behave differently under vitest; the child is the real program.
    "VITEST",
    "NODE_USE_ENV_PROXY",
    "NODE_OPTIONS",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "NO_PROXY",
    "no_proxy",
    "TANDEM_URL",
    "CLAUDE_PLUGIN_OPTION_SERVER_URL",
    "CLAUDE_PLUGIN_OPTION_AUTH_TOKEN",
    "TANDEM_AUTH_TOKEN",
    "TANDEM_OWNER_HANDLE",
    "TANDEM_OWNER_HANDLE_URL",
  ]) {
    delete env[k];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * The control: a child that makes a bare global `fetch` of `url` with Node's
 * environment proxy on and `HTTP_PROXY` naming `tunnelUrl`. Resolves once the
 * child exits; the caller asserts the proxy saw the request.
 */
export async function bareFetchThroughEnvProxy(
  reg: Registry,
  url: string,
  tunnelUrl: string,
): Promise<void> {
  const c = spawn(
    process.execPath,
    ["-e", `fetch(${JSON.stringify(url)}).then(()=>process.exit(0),()=>process.exit(0))`],
    {
      env: childEnv({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: tunnelUrl }),
      stdio: "ignore",
    },
  );
  reg.children.push(c);
  await new Promise<void>((r) => c.once("exit", () => r()));
}
