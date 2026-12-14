# Everything Editor, evaluated against Tandem (2026-12-10)

**Status:** a competitive evaluation, done on 2026-12-10 against Everything Editor 0.5.1. It
is a record of what was read and measured that day. It is not current guidance, and no guidance
doc was changed because of it (it is only indexed in the spikes README).

**Product:** Everything Editor (everythingeditor.ai), by GRID ehf. (Reykjavík, the makers of
the GRID spreadsheet engine). On that date the site called it an "early test build, not yet
signed", and its terms were dated 8 December 2026.

## How it was tested

- **Read:** the site's home, privacy and terms pages. The `/web/` page served only an empty
  shell.
- **Run:** the npm package (`everything-editor-mcp-0.5.1.tgz`, 36 MB, all dependencies
  bundled, no install scripts) was unpacked into a scratch folder and started directly. It had
  `EE_ERROR_REPORTS=0`, `EE_USAGE_STATS=0`, and home and state directories pointed into scratch.
  Its `setup` command was not run, so no Claude Desktop, ChatGPT or VS Code configuration was
  touched.
- **Editor:** the editor is an MCP App (`ui://cowco/editor`, `text/html;profile=mcp-app`), so
  it renders only inside a host that supports MCP Apps. Instead of installing it into Claude
  Desktop, a stand-in host was written: a Node process holding an MCP SDK client, and a page that
  iframes the view and relays `ui/initialize`, `tools/call` and `resources/read`. The view was
  driven in Chrome, and tool calls stood in for the AI's side. One handshake detail: the view
  refuses `ui/initialize` unless `hostContext.toolInfo.tool` is the full tool object, including
  `inputSchema`.
- **Not tested:** the real Claude Desktop, ChatGPT or Copilot hosts, a real model choosing the
  tools, the timing and feel of the product, `.xlsx`, images and other media, and the web or
  Dropbox version.

## What it is

- **An MCP server with an editor that runs inside the chat app**: Claude Desktop (`.mcpb`), the
  ChatGPT desktop app and VS Code Copilot Agent mode. It has no chat or model of its own.
- **Formats:** it claims "140+ formats". Word goes through SuperDoc, spreadsheets through GRID's
  engine, plus SQLite, images, audio, video, Mermaid, SVG, HTML and code. `.pptx` and `.pdf`
  open view-only.
- **Tools:** 52 in total. 23 are spreadsheet tools, and 16 `cowco*` tools are reachable
  only from the editor (`visibility: ["app"]`). The server instructions tell the model to call
  `openFile` "instead of an artifact, a hosted sheet or page", and to build every spreadsheet
  live in the editor.
- **Files:** they stay on local disk, in `~/Documents/Everything Editor` unless given a full
  path. It has no accounts and no file upload. By default it sends error reports to Sentry and
  anonymous usage counts to a Google Apps Script endpoint, and it checks for updates daily.
- **Terms:** free to use, provided as-is. `package.json` says `"license": "UNLICENSED"`. At
  start-up the server prints that the GRID Spreadsheet Engine is under an evaluation licence,
  "for internal evaluation and non-production use only".

## What was measured

| Area | Result |
|---|---|
| Markdown, with no editor open | Works. `openFile` with `content`, then `editFile` (exact-text find and replace) and `readFile`, with revision numbers. |
| Word, with no editor open | **Refused.** "a Word document can only be read and changed through the editor." An agent with no MCP Apps host (Claude Code in a terminal) cannot read or edit `.docx` at all. |
| AI tracked change (`editDocument`, `tracked: true`) | Works. Signed "Claude", diffed word by word (`late`→`behind`, `and over budget`→`schedule`), and saved as real `w:del`/`w:ins` with SuperDoc-namespaced attributes. |
| AI comment (`documentActions` `comment`) | Works. It is a real `comments.xml` entry by "Claude". |
| User reply to the AI's comment | Saved as a real Word thread (`w15:paraIdParent`), but signed "Default SuperDoc user" until a name is entered in a prompt that appears once per device. |
| What the AI reads of comments | A flat list (`- Claude on "ship in Q3": …`, `- Default SuperDoc user on "ship in Q3": …`), with no thread structure and no ids. |
| AI reply to or resolution of a comment | **Not possible.** `documentActions` can add a comment, and accept or reject only tracked changes. |
| User edits seen by the AI | Yes, on its next read: "brief.docx changed since your last look (revision 3 -> 4)". AI edits find their target by exact text, so concurrent typing survives. |
| Telling the AI about user activity | **No push and no wake.** The view sends only `ui/update-model-context` (cursor paragraph and selection), which the host attaches to the user's next chat message. No `ui/message` was sent for a comment or an edit. |

## Against Tandem

**Where it is ahead:**

- Format breadth on day one, `.docx` and `.xlsx` above all, while Tandem's `.docx` ships dark
  (ADR-053).
- Faithful Word revisions and comments, because SuperDoc runs as the editor itself.
- It runs inside the Claude Desktop and ChatGPT apps, where non-developers already are, with no
  separate app.
- It is free.

**Where Tandem holds:**

- Comment threads the AI reads with their structure, and can reply to and resolve.
- An AI woken while idle by the user's comments and chat (Tandem's four push paths, with
  `tandem_checkInbox`).
- Solo mode, and private notes the AI never reads (ADR-027).
- Annotations anchored to positions in the shared document (Yjs RelativePositions) that survive
  edits, rather than found again by exact text.
- Working from Claude Code and other terminal MCP clients, multi-session ownership (ADR-054),
  and local models.

**Bearing on Tandem's own `.docx` decision:** Everything Editor runs SuperDoc *as the editor in
the browser*, and cannot touch a Word file without that editor open. This agrees with the SuperDoc
spike's S1 NO-GO on running it headless in the sidecar ([verdicts](superdoc-engine-spike.md)),
one of the NO-GO verdicts (S1 and S3–S10) that shelved ADR-052. If `.docx` work resumes, Everything Editor is evidence that the
working shape is SuperDoc in the editor, not on the server.

**A pattern worth borrowing:** each read result says whether the user changed the file since the
AI last looked, with old and new revision numbers. It is a cheap guard against the AI acting on a
stale view.
