# Integrations

[Home](README.md) › [Connecting an AI](maps/connecting-ai.md)

Which AI clients connect to Tandem, how, and what the MCP surface exposes. For setting one up, see
[Install](../README.md#install) in the README — the in-app wizard does the configuration.

## The MCP integration policy

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is an open standard for AI clients to talk to tools and data sources ([glossary](glossary.md#mcp)). Tandem exposes its document and annotation surface over MCP, which is how AI clients like Claude read and modify the file you are editing.

The integration policy is set by [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration):

> Tandem's integration contract is **MCP**. The default integration is **Claude** (Claude Code + Claude Desktop) — it's what we recommend, what we test against, and it ships with the channel push, plugin wake, and auto-launcher features. Any MCP-capable client can connect to the same MCP HTTP endpoint and use the same MCP tools, but the Claude-specific transports don't apply. Other clients are **best-effort, MCP-contract-compatible, not validated** today.
>
> **Integration setup** runs through the integration setup wizard (#477 PR 3). The earlier transitional behavior — Tandem auto-writing its MCP entry to Claude's config files on Tauri startup — was **removed in #477 PR 3c-ii-c**. Every integration (Claude included) is now configured via the wizard, never silently; `tandem setup --apply` is the scriptable non-interactive equivalent.

In plain terms: Claude is the AI Tandem is built with and tested with most. The wizard also connects Codex and OpenCode, which have been tested less (see the table). Other MCP clients can connect, but nobody has verified them. Tandem never changes an AI client's settings behind your back. You connect a client from the in-app setup wizard, or with `tandem setup --apply` from a terminal.

Client compatibility:

| AI surface | Status |
|---|---|
| **Claude Code** (local CLI) | Default. Validated. Real-time push through the self-armed watch, the plugin wake or the opt-in channel shim (see [Real-time push](#real-time-push)); Tandem can also start and supervise its own Claude Code session. |
| **Claude Desktop** (local app) | Supported on all three platforms — the wizard and `tandem setup --apply` write `claude_desktop_config.json` wherever Claude Desktop puts it (`%APPDATA%\Claude\`, `~/Library/Application Support/Claude/`, `~/.config/claude/`, plus the Microsoft Store's MSIX location). Request/response only — none of the push transports apply, so it acts only when you ask it. **Cowork**, its separate agent mode, which Anthropic [is merging with chat](https://support.claude.com/en/articles/16761823-claude-cowork-and-chat-are-one-claude), is not a supported surface, and Tandem's own setup for it has been removed ([ADR-062](decisions.md#adr-062-tandems-cowork-setup-is-removed)). |
| **Codex** (local CLI) | Connected by the wizard. The desktop app can run it in Claude's place, and Tandem can wake one you open yourself: see [User guide → Using Codex instead](user-guide.md#using-codex-instead). Used on Windows with a real account; not tried on a Mac. |
| **OpenCode** (local CLI) | Connected by the wizard. The desktop app can run it in Claude's place, and a small plugin that setup adds to OpenCode wakes one you open yourself: see [User guide → Using OpenCode instead](user-guide.md#using-opencode-instead). Tested only with a scripted model so far. |
| **claude.ai web chat** | Not supported. Would require exposing the local server publicly via a tunnel, which is outside scope. |
| **Other MCP-capable clients** (Cursor, Continue.dev, LM Studio as an MCP host, …) | Best-effort, MCP-contract-compatible, not validated. |
| **Non-MCP AIs** | **Local models** (Ollama, LM Studio, llama.cpp or another OpenAI-compatible server on this computer or your local network) work from v0.32.0 through Tandem's own loop, not MCP: see [User guide → Local models](user-guide.md#local-models) ([ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11), #1123). Other non-MCP AIs are not supported today; using a cloud provider's API key directly (OpenAI, Gemini, Anthropic) is on hold ([roadmap](roadmap.md#on-hold-cloud-model-keys)). |

## MCP tools at a glance

Tandem's MCP tools span six capability areas. Full reference: [docs/mcp-tools.md](mcp-tools.md).

- **Document.** Open, switch, list, close and rename documents; create scratchpads; read text content and outlines; edit text ranges; append content; save back to disk.
- **Annotation.** Create, resolve, remove, and edit annotations and replies; query the annotation list; export a review report.
- **Restore.** Restore a document from a pre-write snapshot.
- **Navigation.** Search the document, resolve a match to a range, and pull surrounding context.
- **Awareness.** Read user presence and [Solo](glossary.md#solo-mode)/[Tandem](glossary.md#tandem-mode) mode; check the [inbox](glossary.md#inbox) for chat messages, annotation actions and the user's current selection; reply in the chat sidebar.
- **Diagnostics.** Report connection and boot health over MCP itself, so a client that can't reach loopback can still self-diagnose.

## Real-time push

The Claude-specific push transports — the [self-armed watch](glossary.md#wake-watch), the [plugin wake](glossary.md#plugin-wake), and the [channel
shim](glossary.md#channel-shim) — are described in [Real-time updates](../README.md#real-time-updates) in the README. Tandem can also
wake an OpenCode or Codex you opened yourself: OpenCode through the plugin that setup adds to it, and
Codex directly, unless you switch that off in **Settings → AI Assistant → Codex**. Every other MCP
client pulls with `tandem_checkInbox`, which is authoritative for every client regardless of which
push route is active.

## Related

- [Connecting an AI map](maps/connecting-ai.md): every setup route, how Claude hears about your comments, and what to do when it doesn't connect.
- [MCP tool reference](mcp-tools.md): each tool's parameters and responses.
- [User guide → Working with Claude Code](user-guide.md#working-with-claude-code): the connection from the editor's side.
- [CLI → `tandem setup`](cli.md#tandem-setup): the scriptable alternative to the setup wizard.
- [Troubleshooting](troubleshooting.md): when a client connects but the tools fail.
- [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration): the decision that made MCP the integration contract.
- [Glossary](glossary.md#push-and-pull): push and pull, and why the inbox is the authority.
