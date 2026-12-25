/** A `NO_PROXY` that also covers Tandem's own address. */
function withLoopback(noProxy: string | undefined): string {
  const hosts = (noProxy ?? "").split(",").map((h) => h.trim());
  return [...new Set([...hosts, "127.0.0.1", "::1"])].filter(Boolean).join(",");
}

/** What every managed agent's environment starts from: the user's, without the
 *  variables `drop` names. */
export function agentEnv(
  base: NodeJS.ProcessEnv,
  drop: (name: string) => boolean,
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !drop(name)));
  return {
    ...env,
    NO_COLOR: "1",
    NO_PROXY: withLoopback(env.NO_PROXY),
    no_proxy: withLoopback(env.no_proxy),
    // Tells the wake plugin that setup installs in OpenCode, and anything like
    // it, to stay out: this agent has its own wake.
    TANDEM_MANAGED_AGENT: "1",
  };
}
