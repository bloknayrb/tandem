# Repository Guidelines

The project's documentation is indexed from the [docs hub](docs/README.md).

## Project Structure & Module Organization

Tandem is a TypeScript/Vite document editor with a Node server, CLI, and optional Tauri desktop shell. Main code lives in `src/`: `src/client` for the Svelte 5 UI (`.svelte` components + `.svelte.ts` rune-based modules), `src/server` for MCP/API and document services, `src/cli` for the `tandem` command, `src/channel` for event streaming, `hooks` for the Claude Code plugin's wake (it runs inside Claude Code, not in Node), `src/stdio-bridge` for the stdio bridge Claude Code and Claude Desktop run to reach the server, and `src/shared` for common types and helpers. Desktop integration lives in `src-tauri`. Tests mirror product areas under `tests/client`, `tests/server`, `tests/cli`, `tests/shared`, and `tests/e2e`. Docs are in `docs`, samples in `sample`, and generated output in `dist`.

## Build, Test, and Development Commands

- `npm run dev:standalone`: starts Vite and the server watcher for local development. It deliberately starts no push consumer: an always-on one with no Claude behind it masks `subscribers === 0`, the only sound negative the server has. Run `curl -N http://127.0.0.1:3479/api/events` by hand when testing push delivery.
- `npm run dev`: starts only the Vite client.
- `npm run build`: typechecks, builds the client through `scripts/build-client.mjs` (not a bare `vite build`: it strips any ambient `VITE_TANDEM_*` so a harness port exported in your shell cannot bake into the shipped client), runs the font-asset check, bundles server/CLI code with tsup, then generates the third-party notices.
- `npm run typecheck`: runs the server `tsc`, the root `tsc` and `svelte-check --fail-on-warnings` against the client config, so a Svelte warning fails it.
- `npm test`: runs Vitest unit and integration tests.
- `npm run test:e2e`: runs Playwright end-to-end tests.
- `npm run lint` / `npm run format`: run ESLint and Biome formatting.
- `npm run dev:tauri` / `npm run build:tauri`: run or package the Tauri desktop app.
- Git hooks: `pre-commit` runs lint-staged (ESLint + Biome + a semantic-token scan); `pre-push` runs `biome check .`, `npm run typecheck:tests`, the **full** Vitest suite, and `cargo test`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the one-time setup `cargo test` needs — a fresh clone cannot push without it.

## Invariants That Fail Silently

These are not style preferences. Violating one produces code that type-checks, passes tests, and is wrong at runtime — read [`CLAUDE.md` → Critical Rules](CLAUDE.md) before touching the areas they cover.

- **Origin-tag every Y.Doc write.** Raw `doc.transact(...)` is forbidden in `src/`. Use one of the six helpers in `src/shared/origins.ts`; the helper you pick is a semantic contract that decides which observers and event consumers react. The editing-time hook and `npm run audit:origins` are warn-only; the gate is `tests/scripts/audit-origins.test.ts`, which fails CI's required `check` job on any untagged or unverified transaction in `src/` (a bare `map.set(...)` outside any transaction is invisible to all three). See [ADR-031](docs/decisions.md).
- **Y.Map key strings come from `src/shared/constants.ts`**, never string literals.
- **stdout is reserved** for the MCP wire in stdio mode. `console.log/warn/info` are redirected to stderr; a dependency that writes to stdout corrupts the protocol.
- **Three coordinate systems** — flat text offsets, ProseMirror positions, and Yjs RelativePositions — are not interchangeable. Use `validateRange()` / `anchoredRange()` rather than raw offsets.
- **`tandem_getTextContent` uses `extractText()`, never `extractMarkdown()`**; the latter shifts offsets out of the annotation coordinate system.
- **`tandem_edit` refuses ranges that overlap heading markup.** A range covering a `## ` prefix returns `INVALID_RANGE`; target the text content, not the marker.
- **`data-testid` values are a contract, not labels.** E2E selectors are kebab-case and may be added but never removed or renamed. The set is snapshotted out of `src/client/` by `tests/design-system-impl/testid-coverage.test.ts`; renaming one without regenerating that snapshot fails CI. The human-readable list in [docs/design-system-impl/testid-manifest.md](docs/design-system-impl/testid-manifest.md) is a convenience copy that no test reads.
- **CORS denies by absence, never by `null`.** Emit `Access-Control-Allow-Origin` only for an allowlisted origin. `null` looks like a refusal but is a *grant* — it is the origin serialization of opaque contexts, so a sandboxed iframe on any page matches it (#1291). See [docs/security.md](docs/security.md).
- **A new AI surface must join the licence refusal; an editor write never does (#1521).** Keyless Tandem is a fully editable editor with no AI, so the licence is one decision, `aiRefusal()` (`src/server/license/ai-refusal.ts`), checked where the AI gets in: the `/mcp` handshake, Claude's chat writes, push/wake, the launcher's spawn and the local-model loop — never per tool or per `/api` route. A new `subscribe(cb, "external")` consumer or `appendClaudeChatMessage` caller is a new AI surface; `tests/docs/ai-surface-inventory-claims.test.ts` and `tests/server/license-gate-api-coverage.test.ts` fail on one they do not know. See [`src/server/CLAUDE.md` → Licence](src/server/CLAUDE.md#licence).

**Most rules live in a `CLAUDE.md` inside the folder they are about.** Claude Code loads those on its own; other agents do not, so read every one above the file you are changing: [src/](src/CLAUDE.md), [src/server/](src/server/CLAUDE.md), [src/client/](src/client/CLAUDE.md), [src-tauri/](src-tauri/CLAUDE.md), [infra/](infra/CLAUDE.md), [.github/](.github/CLAUDE.md), [tests/](tests/CLAUDE.md).

## Coding Style & Naming Conventions

Follow `.editorconfig` and `biome.json`: UTF-8, LF endings, final newline, two-space indentation, 100-column formatting, double quotes, semicolons, and trailing commas. Svelte components use `PascalCase` (`.svelte` files); rune-based hooks use `camelCase` (`.svelte.ts` files); tests use `*.test.ts` or `*.spec.ts`; route/service files use descriptive kebab-case where the surrounding directory already does.

## Testing Guidelines

Vitest covers unit and integration behavior; Playwright covers browser workflows. Place tests under the owning `tests/<area>` directory and name them after the behavior or regression, for example `document-offset.test.ts` or `annotation-lifecycle.spec.ts`. Run focused Vitest suites with `npm test -- tests/server/document-service.test.ts`.

## Commit & Pull Request Guidelines

History uses Conventional Commits such as `feat(client): ...`, `refactor(annotations): ...`, `docs: ...`, and `chore: ...`; keep the scope specific when useful. PRs should include a concise problem/solution summary, linked issue or PR number when applicable, test commands run, and screenshots for visible UI changes. Note configuration, security, or migration impacts explicitly.

## Security & Configuration Tips

Do not commit secrets or local MCP credentials. Start from `.env.example` and `.mcp.json.example` when configuring local environments. Use `npm run doctor` to verify Node, ports, MCP configuration, and server health before reporting setup issues.
