# Tandem — Positioning & Market Context

[Home](README.md) › [Using Tandem](maps/using-tandem.md)

_Last updated: 2026-12-18_

> **Markdown-first; Word support shelved ([ADR-053](decisions.md#adr-053-docx-ships-dark), 2026-09-24).** `.docx` support is out of the live build for now because it wasn't reliable enough for serious work, and the SuperDoc engine evaluation ([ADR-052](decisions.md)) was shelved after its spike came back NO-GO. The positioning below still names the `.docx` review loop as part of the moat; read that as the direction Word support would return to, not as something a current release offers. Tandem today is a Markdown, plain-text and HTML editor.

> **Audience & monetization direction ([ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license)):** Tandem targets **individuals** working on their own documents — not institutions. The moat is the **same-canvas review on your own files** (the conversation with the AI happens on the file itself, not on a copy) backed by **persistent, queryable annotations + the .docx review-record loop**. Monetization is **free during public beta (for personal use and individual self-hosting) → a one-time paid license at v1.0** (offline signed-license activation; beta users grandfathered). Without a key, v1.0 and later stay a usable editor for personal use and individual self-hosting, without the AI features; the key buys the AI features once the 14-day trial ends. That reframe is complete: the institutional roles below survive only as example *contexts* for the work, never as the target buyer.

## What Tandem Is

Tandem is where you talk your documents over with an AI, on the file itself. You open a document — an essay, a thesis chapter, a report, a contract you're reviewing, or anything else you write — highlight the text you want to discuss, and the AI sees it directly. The AI can suggest rewrites, leave comments, and edit text alongside you. Because the AI connects through MCP, it brings all its knowledge, tools, and conversation context to the document — it's not working in isolation. Edits to a Markdown or plain-text file — yours or the AI's — are written back to that file when you save, and automatically about once a minute while it has unsaved changes. Opening a file just to read or annotate it never rewrites it, and before Tandem first writes to a file in a session it keeps a copy of the file as it was.

The core value: **you point at text, the AI sees it, and you iterate together without leaving the document.**

> **Integration policy ([ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration)):**
>
> Tandem's integration contract is **MCP**. The default integration is **Claude** (Claude Code + Claude Desktop) — it's what we recommend, what we test against, and it ships with the channel push, plugin monitor, and auto-launcher features. Any MCP-capable client can connect to the same MCP HTTP endpoint and use the same MCP tools, but the Claude-specific transports don't apply. Other clients are **best-effort, MCP-contract-compatible, not validated** today.

## What Makes It Different

Most AI document tools are either writing assistants (generate content for you) or chat interfaces. An AI that edits files directly, such as Claude Code, changes the file and leaves the review to a diff of the source. Tandem is an **iteration surface**: you and the AI both see the formatted document, you comment on it as you would in a shared doc, and its suggested rewrites wait beside the text for you to accept or dismiss. The AI can review what's there, help you rewrite it, or draft new content, all without either of you leaving your surface.

### The annotation model

Tandem's core differentiator is that AI suggestions are **first-class data objects**, not ephemeral UI. Each [annotation](glossary.md#annotation) (highlight, comment — including replacement suggestions — or note) is:

- **Addressable** — stored in a Y.Map with a unique ID
- **Typed** — highlight, comment, or note; comments carry an optional replacement suggestion. Notes are user-private and are never surfaced to the AI (ADR-027).
- **Attributable** — the author field tracks who created it (the user or Claude; Word-comment imports, which ship dark, carry their own), and from v0.32.0 a local model's comments also record which model wrote them, shown by the name you gave it
- **Resolvable** — user accepts or dismisses each one individually
- **Queryable** — user can ask the AI about a specific annotation by replying to it
- **Persistent** — survives server restarts via session persistence
- **Exportable** — `tandem_exportAnnotations` outputs a structured review report

Claude Docs now does much of this too: Claude comments, suggests and makes attributed edits in place, and the comments persist (see [Competitive Landscape](#competitive-landscape)). What it doesn't do is keep them with a file on your own disk; they live in your Claude account. Among tools that work on your own files, [Prose](https://github.com/solo-ist/prose) comes closest: a macOS Markdown editor whose MCP tools let an AI suggest tracked changes that you accept or reject in the text (checked 2026-12-22). So "no other product does this" is no longer true, and Tandem should not say it. What Tandem combines is suggestions and threaded comments you can go back and forth on, private notes and Solo, a choice of AI, and Windows, macOS and Linux. Word Copilot generates rewrite suggestions, but they're ephemeral sidebar content. Google Docs' "Help me write" is prompt-response. Grammarly's suggestions are confidence scores, not objects you can converse about. The other product with a comparable model is GitHub Copilot's PR review comments — but that's code-only.

### The presence model

The AI has a cursor, a status indicator, and awareness of what the user is doing (Claude, in the default integration; the cursor label is settable by any MCP client that wires it up). It's not a button in a toolbar that you invoke — it's a collaborator in the session. The user can see when the AI is reading, what paragraph it's focused on, and what its current status is. This is built on [Yjs/Hocuspocus CRDT collaboration](glossary.md#ydoc-and-crdt), the same infrastructure that powers real-time multi-user editing in tools like Notion and Figma.

### The .docx review workflow

> **Shelved (ADR-053).** Not available in current releases; kept as the design this loop would return to.

*(Shelved, ADR-053: everything in this paragraph describes the build before `.docx` was taken out.)* Tandem opens .docx files via mammoth.js. Claude annotates the content; the user accepts or dismisses annotations; session persistence preserves them across restarts, and `tandem_exportAnnotations` outputs a Markdown review report. Since #576 the round-trip is complete: a `.docx` opens editable, and an explicit save writes the body back as a real Word file with shared comments written back as native Word comments. The original is never overwritten implicitly — auto-save skips `.docx`, Tandem snapshots the file's bytes before its first write so a save is reversible, and conversion losses are reported rather than swallowed.

This maps directly to how a huge amount of real document work actually happens: someone hands you a Word document, you review it, you send back comments. A grad student marking up an advisor's draft, a freelancer reviewing a client's brief, an analyst checking a colleague's report — the loop is the same. No one is building AI tooling for this round-trip today.

## The Market

Tandem is for **individuals** who write and review prose-heavy documents and want to do that work alongside an AI — not for institutions buying seats. The near-term reachable audience is who already runs an [MCP](glossary.md#mcp)-capable LLM **or, from v0.32.0, a local model** (the 2026-06-11 [ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11) decision brings Ollama/LM Studio into v1.0 via Tandem's own loop — see [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license) §1 note); we grow that audience by lowering setup friction, not by adding a hosted backend. That local half is on from v0.32.0 ([local-model collaborator](glossary.md#local-model-collaborator)).

### Who this is

The same person shows up in many contexts. Tandem doesn't care which:

- **Writers and researchers** — drafting and self-editing essays, theses, articles, technical memos, proposals; wanting a second reader for tone and structure without pasting paragraphs into a chat window.
- **Knowledge workers reviewing prose** — someone hands you a report, a brief, or a deliverable and you mark it up. This is the same Word-comment round-trip whether the reviewer is a grad student, a freelancer, an analyst, or someone in a legal, compliance, or consulting role. Those roles are *example contexts* for the work, not the buyer — Tandem is bought by the individual doing it.
- **People working with AI-drafted text** — the AI wrote a draft and you need to read it critically and decide what to keep, in place, as addressable suggestions rather than a wall of regenerated text.

The underserved gap is **narrative document review** — proposals, reports, technical memos, theses — as opposed to contract review, which is well-served (Ironclad, Harvey, LegalOn). Thomson Reuters found 51% of legal professionals use AI for contract review but only 14% for general document review; that 14% gap generalizes well beyond legal.

### What they use today

Copy-paste into a chat window, or Word + Track Changes + email. A 2024 AIIM survey found 67% of organizations still route documents for review via email and 43% report "version confusion" as a regular problem — and the individual feeling that pain is the one Tandem helps. For AI, chat users still often paste text into ChatGPT or Claude and paste the answer back. Claude Code users don't: it edits files directly, and in VS Code it sees the text you select (code.claude.com/docs/en/vs-code, checked 2026-12-18). So copy-paste is not a lead for this audience; a LinkedIn reader called it "Claude from 2024" (2026-12-18). What they lack is a place to discuss the text on the file itself: today they talk it over in the terminal or a Claude Doc, then have Claude write the final file.

Bluebeam Revu built a $300M+ business solving document review for PDFs in the architecture/engineering/construction market. For the everyday .docx/Markdown review loop an individual runs, there is nothing of that size.

### AI adoption in document review

Very little outside legal contracts and e-discovery. The Gartner 2024 Hype Cycle places "AI document review beyond contracts" at "Innovation Trigger" — early, unproven, wide open.

## Competitive Landscape

**Claude Docs is the main competitor** (Bryan, 2026-12-03: "claude docs is the main competitor"). It launched on 2026-09-16 and is on every Claude plan, Free included. Claude already comments, suggests and makes attributed edits there, in place, so "Claude comments in your document" no longer sets Tandem apart. These facts come from Anthropic's public help page (support.claude.com/en/articles/16923645), as checked for tandem-website #74; check that page again before writing a new claim about Docs.

What Tandem leads with, next to Docs. The first two are contrasts with Docs: where a Doc lives is stated on the help page, and that a Doc is a separate copy of a local file is inferred from it. The rest set Tandem apart from hosted editors generally:

- **The file stays on your disk and is edited in place.** A Docs document lives in your Claude account. Tandem works on the Markdown already in your notes folder or repo, so there is nothing to export, and git or any other editor sees the same file.
- **The discussion happens on the file, not on a copy.** The help page says a Doc is saved in your Claude account and exports to .md, .docx and other formats, and that from the terminal "Claude gives you a link to open the doc on the web" (checked 2026-12-18). So a Doc made from a local file is a separate copy, and the file on disk catches up only when Claude writes it back or you export it (an inference from those two facts; the page does not describe a sync). In Tandem the file is the finished version when you're done.
- **Claude Code or Claude Desktop on your local files**, with your existing Claude subscription.
- **A local model as an alternative** (it answers chat; local-model commenting is experimental and off).
- **Private notes and highlights, plus Solo**, which holds annotations until you're ready. Whether Docs has an equivalent has not been checked.
- **No Tandem account.**

Docs is the better fit for writing with other people, because you can share a document and, on paid plans, invite people to edit it with you. The website's Download FAQ ("How is this different from Claude Docs?") puts the two side by side: Docs for writing with people, Tandem for the files you keep yourself. Free does not decide this buyer; the file on their own disk does. So for that buyer the price comparison is against free local editors, not against Docs, and the $45 price stands (Bryan, 2026-12-03: "ok, we'll keep $45").

| Tool | Model | Annotations? | Persistent? | .docx? | Review-focused? |
|------|-------|-------------|------------|--------|----------------|
| Claude Code | Edits files directly; review is a diff of the source (Manual mode asks per edit) | No | No | No | No (code-first) |
| Claude Docs | Living doc in your Claude account; Claude edits in place | Yes: comments and suggestions | Yes, in the Claude account (not a file on disk) | Not checked (see the help page) | Partial (writing with people) |
| Prose | macOS Markdown editor; an AI suggests edits over MCP | Yes: tracked changes to accept or reject (comments not checked) | Not checked | No (Markdown) | Yes (prose) |
| Word Copilot | Sidebar chat + batch rewrite | Ephemeral suggestions | No | Native | Partial |
| Google Docs Gemini | Sidebar chat + "Help me write" | No | No | Import only | No (writing) |
| Notion AI | Block-level actions | No | No | No | No (writing) |
| Grammarly | Overlay suggestions | Inline, not addressable | No | Via overlay | Style only |
| GitHub Copilot | PR review comments | Yes — first-class | Yes | No (code) | Yes (code) |
| LegalOn / Harvey | Batch contract review | Structured findings | Export only | Yes | Yes (contracts) |
| **Tandem** | **Live CRDT collaboration** | **Yes — first-class** | **Yes** | **Read/write round-trip (shelved, ADR-053)** | **Yes (prose)** |

## Risks

### Distribution (medium — narrowed by ADR-038)

**Resolved at the architectural level by [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration) (2026-05-17).** Tandem's integration contract is MCP, not Claude Code specifically. Claude remains the default integration because that's the deepest-supported path (channel push, plugin monitor, auto-launcher), but the architecture is no longer Claude-locked.

The remaining distribution-friction risk is **downstream**, and was resolved in two same-day amendments (2026-06-11, canonical record in [ADR-039](decisions.md#adr-039-non-mcp-model-providers-local-slice-v10-cloud-slice-v11)): **local models (Ollama / LM Studio) ship in v1.0** (#1123 — a tool-use loop driving OpenAI-compatible local endpoints; the M0 capability spike closed 2026-06-17 with a GO as an **opt-in, experimental** tier. Tandem recommends no model or size: any model served on this computer by Ollama, llama.cpp or another OpenAI-compatible local server that supports tool calling can be chosen; results depend on the model, and smaller models answer less reliably. The measurements are a record, not advice: June's are in [the capability spike](spikes/local-llm-capability-spike.md), and the 2026-11 desktop measurement's are in [its results section](spikes/local-llm-capability-spike.md#results-of-the-new-measurement). The loop is on from v0.32.0), while cloud BYO keys (OpenAI/Gemini API) are planned for v1.6 ([roadmap](roadmap.md#16-cloud-model-keys)). v1.0's reachable audience is therefore Claude users **plus anyone who can run a local model** — the zero-subscription stack (free local LLM + one-time license) recorded in ADR-040 §3's 2026-06-11 note and in ADR-039. Local models are an AI feature, so after the trial they need a license key exactly as Claude does; only the keyless editor, which has no AI features, is free (no free AI tier implied). The desktop app's integration setup wizard (#477 PR 3, shipped) keeps the install path tractable for non-developers. *Note (2026-12-17):* that last claim overstates it. Three steps still assume a technical user: a Claude Code that isn't signed in sends the user to a terminal, Claude Desktop acts only when asked, and a Word or Google Docs document must be exported first (`.docx` ships dark). So the README (and the site, bloknayrb/tandem-website#131) now name the primary reader as Claude Code or Claude Desktop users who write in Markdown or text files; local models stay supported as described above. Widening to all writers is gated in #2752.

### Platform risk (medium)

Microsoft could add equivalent annotation features to Word Copilot within 12-18 months, and in-place AI editing with accept/reject is **already shipped** by ChatGPT Canvas, Claude artifacts (now MCP-connected), Claude Docs (with comments and suggestions in place, on every Claude plan) and `docx-mcp`. So in-place editing itself is no longer the differentiator. What survives is this: a **persistent, addressable, queryable, exportable review record** that lives in your own files, runs **local-first with no cloud account**, and works with **whatever AI you bring** — an MCP-capable client like Claude, or (from v0.32.0, #1123) a local model via Tandem's built-in loop — rather than one vendor's cloud. Canvas, artifacts, and docx-mcp do the editing without that record; Claude Docs keeps comments, but in your Claude account rather than in your own files. Invest there, not in raw editing (see [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license) §2).

### MCP adoption (medium)

Tandem's architecture bets on MCP becoming a standard interface for AI tool use. Under ADR-038, MCP is **the contract** — not a Claude-specific transport. The mitigation has two layers:

- **If MCP adoption broadens** (Microsoft, OpenAI, others speaking MCP natively), Tandem benefits without changes — the same `:3479/mcp` endpoint serves any client.
- **If MCP adoption stalls**, Claude remains usable via Anthropic's continued MCP commitment, and non-MCP providers reach Tandem via the Agent SDK adapter (ADR-038 §3 — owned by a future ADR). Tandem isn't Claude-locked even in the bear case.

### Revenue model (decided — ADR-040)

The revenue question is now settled in [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license). Tandem is **free during the public beta** for personal use and individual self-hosting, and moves to a **one-time paid license at v1.0**, activated by an **offline Ed25519-signed license file** — no hosted offering, no subscription, no support-contract dependency, consistent with the local-first promise. Paddle, as Merchant of Record, handles checkout, global tax, receipts and refunds (chosen 2026-10-17, replacing Polar; the issuance Worker verifies Paddle's webhook signature scheme specifically); auto-updates are served by a small license-checked endpoint, and every key includes all future updates (amended 2026-10-09: no update window, no renewal). Beta testers who sent feedback get a free license (narrowed 2026-11-02 from every beta user); new users pay for the AI features after the trial, while the keyless editor stays free for personal use and individual self-hosting. The price is $45, and students get $25 off (so $20) by emailing support@tandem.ink from a school address for a discount code (decided 2026-10-17). It is set low so that buying is the easy path. You may build Tandem from source, modified or not, but that copy is under the same `LICENSE`: after the 14-day trial its AI features still need a license key, and you would also be building and maintaining the copy yourself. Revenue is expected to be modest, and that is an accepted risk (full commitment, no kill-criterion) — see ADR-040 §3 and the licensing-change prerequisite in §5.

## Positioning Summary

**Don't say:** "Collaborative AI editor" (invites comparison with Google Docs)
**Don't say:** "AI writing assistant" (crowded, undifferentiated)
**Don't say:** "No more copy-paste", or that Claude can't open your files (Claude Code edits files directly; see What they use today)
**Don't say:** "Nothing changes until you accept" (Claude can also edit directly; those edits are marked in its colour)
**Don't say:** that you must "upload" a file to Claude Docs (the help page says Claude in the terminal can make a Doc and hand you its link; the honest word is "copy")

**Lead with:** "Your own files, on your disk — your Claude works on them in place." Since Claude Docs (2026-09-16), seeing and editing the document is no longer enough to set Tandem apart, so the lines below follow this one rather than lead.

**Do say:** "Claude Code can already edit your files. Tandem is where you talk it over: comment on your own file like a shared doc, and its suggested rewrites wait beside the text until you accept or dismiss them."
**Do say:** "Your full Claude — or any MCP-capable AI you bring, or (from v0.32.0) a local model — just now it can see and edit your document too"
**Do say:** "Point at text, the AI sees it, iterate together"

The narrower and more specific the positioning, the stronger it is. The broadest defensible claim: **Tandem connects your full AI, via MCP, to the document file on your own disk, so you discuss and revise the text on the file itself — and the AI's suggestions are first-class, addressable, persistent objects you can accept, dismiss, and converse about.**

## Related

- [Using Tandem map](maps/using-tandem.md): the user docs this positioning describes.
- [README → How you work with Tandem](../README.md#how-you-work-with-tandem): the same pitch, told to a new user.
- [Integrations](integrations.md): which AI clients connect today, and how well.
- [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration): MCP as the integration contract.
- [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license): the audience and the one-time licence.
- [How licensing works](licensing-explained.md): the licence and trial in plain English.
- [Roadmap](roadmap.md): what the next releases hold.
- [Glossary](glossary.md#ships-dark): what "ships dark" means for the features named here.
