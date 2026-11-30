Loaded when Claude reads or writes a file under `tests/`; it holds rules that apply only there.

Each rule here can only be broken through a file in this directory (ADR-058's placement rule).
Cross-cutting test rules (the reserved harness ports, `typecheck:tests`, Windows-gated specs, coverage
floors) stay in the root [CLAUDE.md](../CLAUDE.md); mechanism and evidence live in
[docs/gotchas.md](../docs/gotchas.md#testing--e2e).

## App-data isolation in specs

- **A spec cannot repoint the frozen app-data paths from a hook.** `src/server/platform.ts` freezes `SESSION_DIR` and `LAST_SEEN_VERSION_FILE` at module load, so a `beforeEach` env override (`tests/helpers/annotation-store-env.ts`) cannot reach them and would leave sessions pointed at the developer's real app data. The isolation that does reach them lives in `vitest.config.ts` (the root CLAUDE.md names its wiring test).
- **A file that repoints `TANDEM_APP_DATA_DIR` at its own directory tears it down with `teardownFileAppDataDir()` (`tests/helpers/app-data-teardown.ts`), never by deleting the variable:** the annotation store re-reads it on every debounced write, so a write still pending after `afterAll` lands in the developer's real app-data directory. `tests/scripts/app-data-isolation-wiring.test.ts` fails on the old hand-written teardown.

## Pull-surface tests

- **A test of what a tool hands Claude drives the registered handler**, a real `McpServer` over
  `InMemoryTransport` called with `client.callTool`, as `tests/server/annotation-promote-pull-surface.test.ts`
  does. Several suites named after a tool restate its filters instead of calling it, so they pass
  while the handler leaks.
