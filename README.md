<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logotype-dark.png">
    <img src="docs/assets/logotype-light.png" alt="Tandem" width="280">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tandem-editor"><img src="https://img.shields.io/npm/v/tandem-editor?label=npm" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-blue" alt="License: BUSL-1.1"></a>
  <a href="https://github.com/bloknayrb/tandem/releases/latest"><img src="https://img.shields.io/github/v/release/bloknayrb/tandem?label=release" alt="Latest release"></a>
</p>

**A Markdown editor for the files on your disk, with Claude, Codex, or OpenCode working on them in place.**

Select text in your document and your AI can see it, with nothing to copy and paste. Ask about it in the chat, or comment on it the way you would in a shared doc. Suggested rewrites wait beside your text until you accept or dismiss them. Claude Code can already edit your files; Tandem is where you talk them over.

## Why I built this

Sometimes I would start with a draft that Claude Code wrote. Sometimes I would start with my own draft. Either way, I was getting tired of the back and forth between Claude Code and my Markdown editor. I needed a way to just work seamlessly with Markdown files and Claude. The main thing was selecting some text and having Claude see what I'd selected, without having to copy and paste it.

So I built Tandem. I tell Claude to pull something up in Tandem, and then I just keep talking to it there: in the chat beside the document, or by commenting on a specific paragraph, or by highlighting a sentence and asking about *that* (it knows what I'm pointing at). Its changes usually come back as suggestions I accept or dismiss, and what I accept is saved back to the file. It works the other way too. I can open any file in Tandem and Claude is already attached to it, with no session to start and nothing to paste in.

If you'd rather discuss your writing with Claude on the file itself than in a terminal or a separate copy, that's what this is for.

You bring the AI, on your own computer. [Claude Code](https://claude.com/claude-code) is the default, and a Claude Pro or Max subscription includes it; Claude Desktop, [Codex](https://developers.openai.com/codex), [OpenCode](https://opencode.ai), and [local models](docs/user-guide.md#local-models) work too. Claude Desktop only acts when you ask it in Claude Desktop. For Claude to answer your comments as you leave them, use Claude Code: a session Tandem starts for you does this on its own, and one you start yourself needs a real-time route ([Real-time updates](#real-time-updates)). The desktop app can also run [Codex](docs/user-guide.md#using-codex-instead) or [OpenCode](docs/user-guide.md#using-opencode-instead) for you in Claude's place. The setup wizard under [Install](#install) connects any of those four apps for you, and other clients can connect by hand over [MCP](https://modelcontextprotocol.io), an open standard. A local model needs no other app connected: add it in **Settings → Models & chat**, and it can read your document and answer your chat. Without any AI, Tandem is still a local editor. The editor is free; the AI features, local models included, work during a 14-day free trial or with a license key.

<p align="center">
  <img src="docs/screenshots/demo-walkthrough.gif" alt="A short animation of Tandem: with a paragraph selected, the user asks Claude whether it can lead with the request, Claude replies in the chat, two suggested rewrites appear as cards beside the document, and the user accepts both" width="800">
</p>

*Select a passage and ask about it. Claude answers in the chat and suggests rewrites as cards beside your text; accept the ones you want.*

## Who Tandem is for

Tandem is for people who keep their writing in Markdown or text files and use Claude Code, Claude Desktop, Codex, or OpenCode. You don't need to know Markdown: the editor shows formatted text with a toolbar.

- You're drafting something long (an essay, a report, a proposal, a design doc) and you want a second reader for tone and structure.
- You're reviewing what someone else wrote (a spec, a teammate's draft, a report) and you want a faster pass.
- The AI wrote a draft and you have to decide what to keep.

I built Tandem for one person working on their own documents. Those three are examples rather than a boundary, and the kind of document doesn't change how any of it works: a spec behaves the same as an essay. The interface is English-only for now.

## Install

**[Download the installer for your platform →](https://github.com/bloknayrb/tandem/releases/latest)** Windows, macOS, and Linux. The desktop app bundles the editor, its server, and its own updates. Double-click a `.md`, `.markdown`, `.txt`, or `.html` file and it opens in Tandem.

![The Tandem desktop app on Windows: its own title bar with the document tab and the Solo/Tandem toggle, the welcome document, and annotation cards in the side panel](docs/screenshots/14-desktop-window.png)

Then connect your AI. Tandem opens a setup wizard the first time you run it. If [Claude Code](https://claude.com/claude-code) isn't installed it can install it for you in one click on all three platforms, and it writes the connection settings itself. You can reopen the wizard any time from **Settings → AI Assistant**. Two things before you start. **A Claude Pro or Max subscription includes Claude Code** (pay-as-you-go API billing works too). And **the Claude you use at claude.ai in a browser can't connect**, because a web page has no way to reach a file on your disk. The subscription alone doesn't do it: you need Claude Code, or Claude Desktop, installed locally as well. If Claude Code isn't signed in yet (for example, because the wizard just installed it), Tandem asks you to sign in once by running `claude` in a terminal.

Prefer a different AI? The same wizard connects Codex and OpenCode, once you've installed and signed in to them, and any other MCP-capable client can connect to the same endpoint by hand. [docs/integrations.md](docs/integrations.md) covers what's supported and what's untested. Claude Desktop is set up by the wizard too, on all three platforms; there is no separate setup for [Cowork](#cowork).

<details>
<summary><b>System requirements</b></summary>

Windows 10 version 22H2 or Windows 11; macOS 13.5 (Ventura) or later ([on an older Mac](docs/troubleshooting.md#tandem-needs-a-newer-macos), Tandem 1.2.1 is the last version that runs); Linux with glibc 2.34 or later and WebKitGTK 4.1, such as Ubuntu 22.04 or later or Debian 12 or later (releases are built on Ubuntu 22.04; each release's `.deb` is install-checked on Ubuntu 22.04 and 24.04 and Debian 12 and 13, and its `.rpm` on a current Fedora). On Windows the first launch may show a "Windows protected your PC" warning, which lasts until the installer's signing certificate accumulates SmartScreen reputation. [The troubleshooting entry](docs/troubleshooting.md#windows-smartscreen-warning) has how to dismiss it.

</details>

<details>
<summary><b>Install from npm instead</b></summary>

`npm install -g tandem-editor` (you'll need Node.js 22.12.0 or newer), then run `tandem`. It starts the server and prints a `http://127.0.0.1:3479` URL that opens the editor in your browser, where the first-run wizard connects your AI. For a scripted setup with no prompts, run `tandem setup --apply` once first. This is mostly useful if you already have Node.js; otherwise I'd just use the desktop app.

</details>

**Starting Claude yourself?** A Claude Code session you start by typing `claude` can read and edit your document straight away, but whether it reacts on its own to your comments and chat messages depends on a real-time route, and the simplest one usually starts by itself. Sessions Tandem launches for you don't need one. [Real-time updates](#real-time-updates) below explains the three routes and which to pick.

## How you work with Tandem

Tandem has to be running, and once you've been through [Install](#install) it and your AI client find each other on their own, so you don't reconnect them each time. From there it works in both directions, and which one you pick changes how you start rather than what you do next.

**Starting in Tandem.** Open a document and the AI can already see it. There's nothing to attach and no session to paste into. If Claude isn't running yet, the desktop app can start it for you.

**Starting in Claude.** Ask it to open the file in Tandem ("pull up the draft in Tandem") and the document appears in a tab with the AI already on it. This is the direction I use most.

Either way, the rest is the same:

1. Type a question in the chat panel, or select text in the document to point the AI at a passage. It can see what you've selected.
2. The AI's suggestions show up as cards beside the document. You decide what to accept.
3. Save when you're finished. Edited `.md` and `.txt` files are also saved back to disk automatically every 60 seconds and when Tandem quits; a file you only opened to read is never rewritten, and a Portable Markdown (`.pmd`) file is written only when you press Save or ask Claude to save it.

<p align="center">
  <img src="docs/screenshots/demo-comment-thread.gif" alt="A short animation of a comment thread: the user selects the introduction of a history essay and comments &quot;Is my thesis clear enough?&quot;, then Claude replies inside that thread and leaves its own comment on the sentence that hedges" width="800">
</p>

*Comments work in both directions. Leave one on a passage and Claude replies in that thread.*

[docs/workflows.md](docs/workflows.md) has examples of what this looks like day to day.

## What you get

- Multiple documents open in tabs, with `.md`, `.markdown`, `.txt`, `.html` and [Portable Markdown](https://portablemarkdown.com/) `.pmd` support (HTML opens read-only, for reading and annotating; a `.pmd` saves only when you press Save or ask Claude to, keeping the file's styles, images, comments and signatures). Markdown means CommonMark plus GitHub Flavored Markdown; `[[wikilinks]]` and `![[embeds]]` are plain text to Tandem, not links, and a save may put a backslash before one, so Obsidian, Logseq and Foam vaults are not a supported input for this release.
- A `.pmd` can show its real pages beside the text, and save them as a PDF.
- Tandem snapshots a file before its first write, so you can restore the original from inside the app.
- When another program changes a file you're editing, you can compare the two versions side by side and choose which to keep.
- Word (`.docx`) files are not supported, and there are no plans to add them. To bring a Word document in, save a copy from Word as Plain Text (`.txt`) to edit it, or as Web Page (`.html`) to review it read-only.
- From Google Docs, choose **File → Download → Markdown (.md)** and open that file. Tandem edits the copy, not the Google Doc.
- A scratchpad (`Ctrl+N` on desktop; the **+** button in the tab bar in the browser build, where the browser itself owns `Ctrl+N`) for drafts you don't want to save to disk.
- A command palette (`Ctrl+Shift+P`) with fuzzy search, ranked by how well each result matches.
- Find and replace, including across all open tabs.
- An outline panel for navigating long documents.
- Paste that keeps its structure: Markdown tables and images arrive as real tables and images, and a URL pasted over selected text becomes a link.
- LaTeX math drawn in place, and a note's front matter shown as properties you can edit.
- Suggestions shown as word-level diffs, so you can see exactly which words change.
- An optional review of the edits the AI makes in the text by itself: keep each one, or put the earlier words back.
- Export a document's comments as Markdown, for someone who doesn't use Tandem.
- Optional smart typography (curly quotes, em dashes) and a spellcheck toggle, in Settings (`Ctrl+,`).
- Light, dark and warm themes.
- Local models (Settings → Models & chat): any model served on your computer or your local network by Ollama, LM Studio, llama.cpp or another OpenAI-compatible server with tool calling can read your document and answer your chat, and it can comment and suggest changes once you turn that on in Settings. [The user guide](docs/user-guide.md#local-models) covers setup.
- Keyboard navigation through pending suggestions: `Alt+]` and `Alt+[` to move between them, `Ctrl+Enter` to accept, `Ctrl+Shift+Enter` to dismiss.

<details>
<summary><b>More screenshots</b></summary>

<p align="center">
  <img src="docs/screenshots/01-editor-overview.png" alt="The Tandem editor with a document open on the left and a panel of AI annotation cards on the right" width="820">
</p>

*Your document on the left, the AI's comments and suggested rewrites as cards on the right. Accept, dismiss, or reply to ask for something different.*

<p align="center">
  <img src="docs/screenshots/03-side-panel.png" alt="A close-up of annotation cards beside the document, including a replacement card showing the original text in red strikethrough and the proposed text in green, with Accept and Dismiss buttons" width="500">
</p>

*Annotations from the AI. Comments and suggestions appear as cards. For a replacement you see your current text and the proposed wording together, so you can accept the change, dismiss it, or reply to ask for something different.*

<p align="center">
  <img src="docs/screenshots/02-chat-sidebar.png" alt="The chat panel showing a question from the user and a reply from Claude about the document" width="460">
</p>

*The chat panel. Ask a question about the document and the AI answers in place. It reads the file directly and can see the text you've selected.*

<p align="center">
  <img src="docs/screenshots/04-toolbar-actions.png" alt="The top of the editor showing several documents open in tabs, the formatting toolbar, a text selection, and the Solo and Tandem mode toggle" width="800">
</p>

*Several documents open in tabs, with the formatting toolbar above the text. Select a passage and the AI can see it. The Solo / Tandem toggle on the right decides whether you're working alongside the AI or on your own; [Privacy and trust](#privacy-and-trust) covers what Solo holds back.*

<p align="center">
  <img src="docs/screenshots/11-margin-annotations.png" alt="Comment cards laid out down the right margin, each one level with the underlined sentence it refers to" width="800">
</p>

*The optional margin view. Instead of stacking in a side panel, each card sits level with the passage it's about, so you can see what's being discussed without clicking anything.*

<p align="center">
  <img src="docs/screenshots/15-dark-theme.png" alt="The Tandem editor in the dark theme, with the document on the left and AI annotation cards on the right" width="820">
</p>

*The dark theme. Pick Light, Dark, Warm or Match system from the Tandem logo menu at the top-left.*

</details>

## Privacy and trust

- Tandem runs on your computer and keeps your documents on your disk. I don't run any server that holds your files.
- When you ask the AI to do something, the text you share with it goes to whichever AI service you're using. Connect Claude and that text goes to Anthropic under their terms; with Codex it goes to OpenAI, or the provider set in Codex's settings, and with OpenCode to the provider you chose there. Tandem doesn't relay or copy your document anywhere else.
- Tandem has personal notes, and every note is private: notes are stripped out of everything the AI sees, and it can't read, edit or reply to them ([ADR-027](docs/decisions.md)).
- **Solo mode holds your work back from the AI.** The Solo / Tandem toggle in the title bar (`Ctrl+Shift+M`) isn't just a notification setting. While you're in Solo, the comments and replies *you* write are withheld from what the AI is told and from what it can look up: its inbox, its reads of the annotation list, and the live updates pushed to it. Each held item shows an amber **Held** pill, the status bar keeps a running count, and switching back to Tandem releases the set together. The hold is enforced where the AI *reads*, not just where things are *displayed*, and that includes the annotation export, which reports how many items it withheld rather than quietly including them. What Solo doesn't cover: it holds comments and replies, not the document text itself, which the AI can still read. [The user guide](docs/user-guide.md#solo--tandem-mode) has the full boundary.
- Tandem collects no telemetry and no analytics by default. No usage data, and **crash reporting is off unless you turn it on**. It activates only if you set `TANDEM_SENTRY_DSN` to a [Sentry](https://sentry.io) or self-hosted [GlitchTip](https://glitchtip.com) endpoint of your own. Leave it unset, which is the default, and no crash data ever leaves your machine. The text of a report is scrubbed of home-directory paths, API keys, and document payloads. A desktop crash report can also carry a crash dump, scrubbed only in part: its environment, command line and open-file paths are removed, but raw thread stack memory and full module paths (which can name your user account) are not. [docs/security.md](docs/security.md#telemetry-none-by-default-crash-reporting-strictly-opt-in) lists what a dump holds.
- When you have a license, Tandem validates its signed file on your own machine, with no network call. Update checks stay network-only, carry no analytics, and the update service logs only what it needs to authorize the download. Once you activate a paid license it runs indefinitely, because the run check only verifies the signature. Which updates you're offered is separate from whether the app keeps working: every key includes all future updates, though no future update is guaranteed.

[docs/security.md](docs/security.md) has the full security model.

## Where Tandem is headed

Tandem is past v1.0, and I keep shipping. [CHANGELOG.md](CHANGELOG.md) records what landed in each release and [docs/roadmap.md](docs/roadmap.md) has the full plan. The default integration is Claude (Claude Code or Claude Desktop) over MCP, set up by the in-app wizard, which also connects Codex and OpenCode. Claude Code is what I test most; I've used Codex on Windows with a real account, and so far I've only run OpenCode with a scripted test model. You can also use a local model: any model served on your computer or your local network by Ollama, LM Studio, llama.cpp or another OpenAI-compatible server that supports tool calling, set up in Settings → Models & chat. Chat stays with Claude until you choose otherwise ([#1123](https://github.com/bloknayrb/tandem/issues/1123)). Local models fall under the same one-time license as Claude, and every pre-1.0 release stays free for personal use and individual self-hosting. Using a cloud provider's API key directly (OpenAI, Gemini, or Anthropic) isn't available, and work on it is on hold. [License](#license) below explains what is free, the trial of the AI features, and the price.

## Documentation and help

**Something not working?** Run the built-in diagnostics first, since they check the setup problems behind most first-launch failures. In the desktop app: **Settings → Help & about → Copy diagnostics**. On an npm install: `tandem doctor`. (The desktop app doesn't install the `tandem` command, so use the button rather than the CLI.) Then see [docs/troubleshooting.md](docs/troubleshooting.md).

| | |
| - | - |
| [User guide](docs/user-guide.md) | a longer walkthrough of the editor |
| [Workflows](docs/workflows.md) | daily usage patterns |
| [Troubleshooting](docs/troubleshooting.md) | when something goes wrong |
| [Data locations](docs/data-locations.md) | where Tandem stores data, and clean uninstall |
| [Integrations](docs/integrations.md) | which AI clients connect, and how |
| [Security](docs/security.md) | the full security model |
| [Licensing](docs/licensing-explained.md) | how licensing works, plain English first |
| [Configuration](docs/configuration.md) · [CLI](docs/cli.md) | advanced setup and command reference |
| [Positioning](docs/positioning.md) · [Decisions](docs/decisions.md) · [Roadmap](docs/roadmap.md) · [Architecture](docs/architecture.md) · [MCP tools](docs/mcp-tools.md) | why Tandem exists, ADRs, what's next, diagrams, the MCP tool reference |
| [CHANGELOG](CHANGELOG.md) | release notes |

**[Browse all documentation](docs/README.md)**, grouped by what you're trying to do, with a [glossary](docs/glossary.md) of the terms the pages share.

Tandem's MCP server is listed on Glama:

<p align="center">
  <a href="https://glama.ai/mcp/servers/bloknayrb/tandem"><img width="380" height="200" src="https://glama.ai/mcp/servers/bloknayrb/tandem/badge" alt="Tandem MCP server"></a>
</p>

## License

**The editor is free, and stays free,** for personal use and individual self-hosting. **The AI features come with a 14-day free trial,** then need a **one-time paid license**. Not everything needs to be a subscription. Pay $45 once and keep it, with every future update included. Students can get $25 off, so $20, with a discount code: email <support@tandem.ink> from a school address to ask for one. The key licenses whichever version you run, never expires, though no future update is guaranteed. The AI features are any AI working in your documents through Tandem: the MCP server, the chat panel and local-model support. Without a key, everything else keeps working. There is no renewal and no paid upgrade. The run gate checks a license's signature and nothing else (`src/server/license/verifier.ts`), so the copy you have keeps running indefinitely. Every pre-1.0 release (the public beta) stays free for personal use and individual self-hosting, with no time limit and nothing to activate. Beta testers who sent feedback get a free license and skip the trial once they activate it.

The code is under the Business Source License 1.1 (BUSL-1.1); [LICENSE](LICENSE) has the terms, and [docs/licensing-explained.md](docs/licensing-explained.md) explains the mechanism in plain English. It is enforced from v1.0; every earlier release carries the gate dark and enforces nothing. The use terms described here are those in the repository's current `LICENSE`, and they first shipped in v0.29.0; v0.26.0 to v0.28.0 carry an earlier wording in their own `LICENSE` file. Releases before v0.11.0 were published under the MIT License, which allows any use and requires its notice to be kept in copies; so were the v0.11.0 to v0.14.3 desktop builds, whose package metadata said MIT. Every other pre-1.0 release, including those whose own `LICENSE` offered only a thirty-day evaluation, is covered by the current beta grant.

**The beta tester license:** Tandem has no telemetry, no analytics, and no signup, so there's no list of beta users to work from. The free license goes to the beta testers who sent feedback during the beta, and I'm contacting them directly from <support@tandem.ink>. If you sent feedback and haven't heard from me, email <support@tandem.ink> and say where you sent it. Activate the license as soon as it arrives (Settings → License) rather than filing it away, because an unactivated key is easy to lose. If you're still on a pre-1.0 build, it tells you licensing isn't enforced yet, which is true of that build.

**It turns into open source:** every version released after 1.5.1 converts to the MIT License two years after its release. Versions 0.29.0 to 1.5.1 convert after four years. Earlier versions that aren't already MIT convert on the date in their own `LICENSE`.

## Feedback

Tandem is still early, and I'd rather hear what's wrong with it than not hear. If something breaks, or the setup doesn't make sense, or the feature you expected isn't there, [open an issue](https://github.com/bloknayrb/tandem/issues) or email <support@tandem.ink>. For questions, ideas and showing what you use it for, there's [Discussions](https://github.com/bloknayrb/tandem/discussions). I read all of it.

---

## Plugin install

For Claude Code on the host, you can add the published plugin from the marketplace instead of using the wizard:

```bash
claude plugin marketplace add https://raw.githubusercontent.com/bloknayrb/tandem/master/.claude-plugin/marketplace.json
claude plugin install tandem@tandem-editor
```

**The plugin needs Node.js 22.12.0 or newer on the PATH Claude Code starts with**, because its MCP tools and its channel entry run with that Node. That includes desktop-app users: the app's own Node is not on a PATH Claude Code can reach, so with only the desktop app installed the plugin's tools never appear. Install Node first, or connect through the desktop app's **Settings → AI Assistant** instead, which needs no separate Node. See [Plugin tools missing: Node.js not found](docs/troubleshooting.md#plugin-tools-missing-nodejs-not-found).

Nothing else is needed: Claude Code 2.1.250 or later downloads the plugin as one file, and it starts without npm or git. If you added the marketplace before as `bloknayrb/tandem`, keep it and run only the second command.

This activates the MCP tools, the bundled skill, and, on Claude Code 2.1.333 or newer, a [wake](docs/glossary.md#plugin-wake) that tells Claude when you comment or write, with no extra flag. The wake starts once Claude first uses one of Tandem's tools in a session. On an older Claude Code the tools and the skill work and the wake stays off. The plugin also adds a `tandem-channel` entry for the [channel shim](docs/glossary.md#channel-shim), which stays inert unless you start the session with the channel flag. Inert or not, it still subscribes to Tandem's event stream, so Tandem's diagnostics count it as a listener. [Real-time updates](#real-time-updates) covers how the routes compare.

## Real-time updates

**How Claude starts matters.** Tandem talks to Claude over two independent connections: one lets Claude read and edit your document, the other tells it the moment you comment or send a chat message. Sessions Tandem launches for you (including restarts from the status bar or the command palette's **Relaunch Claude in this folder**) get both and need no setup from you: Tandem wakes them directly. A session you start yourself by typing `claude` begins with only the first. On the first Tandem response that carries a wake-stream address — opening a document (`tandem_open`), creating a scratchpad (`tandem_scratchpad`), or a read-mode `tandem_status` — Tandem's bundled skill tells it to attempt the second with the [built-in Monitor](docs/glossary.md#wake-watch), where that tool is available.

The simplest route needs no installation at all: **the built-in Monitor watch starts automatically on first Tandem use.** The bundled skill reads the live wake-stream address from the first Tandem response that carries one — `tandem_open`, `tandem_scratchpad` or a read-mode `tandem_status` — and arms one watch for the session. Claude Code ends each watch after at most 30 minutes, and the skill re-arms it when that happens. If the attempt got skipped, or the watch ended (for example after Tandem restarted), asking Claude to watch is a recovery step rather than normal setup. It does need a Claude Code that offers a built-in Monitor tool. That's enabled per account, and on Bedrock, Vertex or Foundry, or with telemetry or nonessential traffic turned off, it also needs Claude Code 2.1.310 or later; on Windows it also needs Git Bash. Your own permission rules count too: a Claude Code permission rule that denies every Bash command (`Bash` or `Bash(*)`) removes the tool, and one that asks about every Bash command makes Claude Code prompt you each time the watch starts, which can be every 30 minutes. The wake stream answers only on this computer, so it can't reach a Claude session running on another machine. The other two options below, the plugin and the [channel shim](docs/glossary.md#channel-shim), need neither the Monitor tool nor Git Bash, and those rules don't affect them.

The second route is to install the Tandem plugin (see [Plugin install](#plugin-install)), which also needs no flag. Its [wake](docs/glossary.md#plugin-wake) needs **Claude Code 2.1.333 or newer** and the Tandem app at its usual address, `http://127.0.0.1:3479`. It starts listening after Claude's first successful use of a Tandem tool in a session, so ask for Tandem by name ("let's work on this in Tandem") rather than expecting it to be listening before you've mentioned it. It wakes Claude at most 60 times an hour, and stops listening 12 hours after you last wrote in that session. If your computer sends web traffic through a proxy (`HTTP_PROXY`), start Claude Code with `NO_PROXY=127.0.0.1`. A plugin installed before Tandem 1.3 used a monitor instead; `claude plugin update tandem@tandem-editor` replaces it.

The third is the channel shim, the route Tandem has tested against longest. It is **not registered by default**, and registering it isn't enough on its own: every session has to be started with Claude Code's channel flag as well. The desktop app does not install the `tandem` command used below, so a desktop-only user needs the npm install first (`npm install -g tandem-editor`, Node.js 22.12.0 or newer); a one-off `npx` run would register a shim path inside npm's cache, which can be cleared.

```bash
tandem setup --apply --with-channel-shim                              # once
claude --dangerously-load-development-channels server:tandem-channel  # every session
```

The flag is Claude Code's marker for unstable features. It works only in an interactive session, so it does nothing in `claude -p`, and nothing can make it unnecessary: Claude Code's channel allowlist covers only plugins, and `tandem-channel` is a plain MCP server. If you set the shim up in an earlier version, your configuration is untouched and keeps working. To remove it, run `tandem setup --apply --without-channel-shim`.

Choose one setup route where possible. A plugin-backed session whose Claude Code also offers the built-in Monitor may start both automatically when it first uses Tandem. The skill tells Claude to stop its own watch at the plugin's first message, and the inbox de-duplicates what Claude reads. If wakes keep doubling, ask Claude to stop its built-in watch with `TaskStop`.

In Solo mode all three routes deliver only chat messages, by design ([Privacy and trust](#privacy-and-trust) covers what Solo holds back). If you're testing real-time delivery and only chat arrives, check the mode toggle before you debug the route.

Without any of them nothing breaks and nothing is lost: your messages and comments are saved, and Claude sees them the next time it checks its inbox (`tandem_checkInbox`). But it won't react on its own, which reads as Claude ignoring you. You can ask Claude to check periodically, for example with `/loop 30s check tandem inbox and respond to any new messages`. If Claude seems to be ignoring you, [this troubleshooting entry](docs/troubleshooting.md#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened) walks through it, and **Settings → Help & about → Copy diagnostics** (or `tandem doctor`, on npm installs) reports whether anything is listening.

## Cowork

Cowork has been Claude Desktop's separate agent mode, and Anthropic [is merging it with chat](https://support.claude.com/en/articles/16761823-claude-cowork-and-chat-are-one-claude). **Tandem has no Cowork setup of its own, and Cowork is not a supported surface.** Earlier versions had an "Enable Cowork" control in the Windows desktop app; that code has been removed.

If you turned Cowork on in an earlier version, the update leaves what it wrote in place (the Tandem entries in your Cowork workspaces, and the firewall rule if one was added) and no longer maintains it. Uninstalling the desktop app removes the entries. [docs/data-locations.md](docs/data-locations.md#if-you-enabled-cowork-in-an-earlier-version) says exactly what is left and how to remove it.

Claude Desktop itself is still set up by the wizard, as before.

<details>
<summary><h2>For developers and contributors</h2></summary>

Building Tandem, running it from source, the git hooks, and the checks to run before a pull request are all in **[CONTRIBUTING.md](CONTRIBUTING.md)**. The MCP integration policy (ADR-038), the client compatibility table, and the MCP tools by capability area are in **[docs/integrations.md](docs/integrations.md)**.

Three layers: the editor (Tiptap inside a Tauri desktop app or a browser), the Tandem server (Hocuspocus on port 3478 for collaborative edits and an MCP HTTP server on port 3479 for AI tool calls), and the AI client (Claude Code, or any other MCP-capable client). The full file map and data flows are in [docs/architecture.md](docs/architecture.md). Tandem is built on [Tiptap](https://tiptap.dev) and [ProseMirror](https://prosemirror.net) for the editor, [Yjs](https://yjs.dev) and [Hocuspocus](https://github.com/ueberdosis/hocuspocus) for CRDT sync, [Tauri 2](https://v2.tauri.app) for the desktop shell, and [Svelte 5](https://svelte.dev) for the UI.

How hand-started Claude Code sessions get real-time updates is covered for everyone in [Real-time updates](#real-time-updates) above; [ADR-047](docs/decisions.md#adr-047-claude-code-push-transport-activation) and [ADR-049](docs/decisions.md#adr-049-the-self-armed-wake--ws-transport-no-arbitration-payload-free-frames) have the design history.

</details>
