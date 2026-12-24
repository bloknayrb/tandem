# Welcome to Tandem

Tandem lets you work on documents with an AI — by default Claude, but any MCP-capable client can connect over MCP. You can highlight text and your AI sees it directly, and its suggested rewrites wait beside your words until you decide. Because Tandem speaks MCP, your AI brings all its knowledge and tools to the document.

## Getting Started

> The checklist at the top of the window lists three things to try here: review a comment from Claude by accepting or dismissing it, ask Claude something, and make an edit. Each one ticks itself off when you do it, and you can dismiss it at any time. For a full walkthrough of all features, see the [User Guide](https://github.com/bloknayrb/tandem/blob/master/docs/user-guide.md) (opens in your browser).

Once Claude Code is connected (Settings → AI Assistant), the desktop app starts its own Claude for you. (It doesn't while you have a local model answering your chat.) A Claude Code session you start yourself, from any folder, works too — your Tandem tools are configured for you. Both you and your AI can see and edit this document at the same time. Your AI's cursor appears as a soft blue highlight on the paragraph being read, and a typing indicator shows when it's writing.

## Annotations

Tandem has three kinds of annotation, each with its own color in the margin and side panel:

- **Highlights** — your color-coded marks (yellow, green, blue, pink) that flag text for attention.
- **Notes** — private thoughts kept to yourself; your AI never reads them.
- **Comments** — questions or remarks on a passage, shared with your AI.

One variant is worth naming. A **suggestion** is a comment from your AI that also proposes replacement text you can accept in one click.

Open the side panel to review any pending annotation, or switch on the margin view to see them anchored beside the text.

## Working Together

You choose how closely your AI participates:

- **Tandem mode** — you and your AI work together live: it sees your comments and edits as you make them, and its annotations appear as it works.
- **Solo mode** — write undisturbed. The comments and replies you write are held back and reach your AI only when you switch to Tandem. It is a one-way hold: your AI is told you are in Solo and asked to hold off, but it can still read the document and answer chat.

## Try These

1. **Respond to a suggestion** — Look at the highlighted text in this document. Open the side panel to accept or dismiss annotations, or use Ctrl+Enter to accept and Ctrl+Shift+Enter to dismiss; Alt+] and Alt+[ step between them.
2. **Ask a question** — Select some text and use the popup's Annotate composer (or press Ctrl+Alt+M), or type in the Chat panel.
3. **Make an edit** — Click anywhere in the document and start typing. You can simplify sentences, fix typos, or add new content.

## Get Around Faster

Tandem is built for keyboard-first work:

- **Command palette** (Ctrl+Shift+P) — jump to any action or open document.
- **New tab / scratchpad** (Ctrl+N in the desktop app; in a browser, click **+** in the tab bar, then **New scratchpad**, because the browser keeps Ctrl+N for itself) — open a fresh scratchpad; Tandem keeps every open file in its own tab.
- **Find & replace** (Ctrl+F) — search the current document or across every open tab, with regex, case, and whole-word options.
- **Outline panel** — navigate by heading. To focus, collapse a whole section with the arrow beside its heading in the document.
- **Keyboard shortcuts** — press ? to see them all, or open Settings (Ctrl+,) and use the Shortcuts page to remap most of them (text formatting, undo/redo and tab jumps are fixed).

Want to connect your AI? Open Settings → AI Assistant and use the setup wizard — one click writes Claude Code's connection settings, no API key needed. Restart Claude Code to pick them up, then type `/mcp` to verify — or just ask Claude to open a document. You can also have a model running on your own computer answer your chat: add it in Settings → Models & chat.

## Sample Content

The project launched in early 2025 with three core goals: simplify onboarding, reduce support tickets by 40% in Q2, and ship a self-service dashboard by Q3. The team hit both Q2 goals a month early, but the dashboard slipped to Q4 after an unexpected API redesign in May.

> Once your AI connects, try asking it to help you improve this text — you'll see comments and suggestions appear in the side panel.
