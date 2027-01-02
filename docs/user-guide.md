# User Guide

[Home](README.md) › [Using Tandem](maps/using-tandem.md)

A complete guide to using Tandem — from first launch to advanced workflows.

> **Scope:** Examples use Claude Code as the default AI, per [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration). The editor itself is AI-client-agnostic — any MCP-capable client connecting to `http://127.0.0.1:3479/mcp` gets the same MCP tools. The desktop app can also run Codex or OpenCode in Claude's place, and wake one you opened yourself. Other clients act only when you ask them.

> **Setting up an AI integration rather than learning the editor?** Skip to [Working with Claude Code](#working-with-claude-code) for the Claude default, or see [Integrations → The MCP integration policy](integrations.md#the-mcp-integration-policy) for the generic MCP path.

**Contents:** [Overview](#overview) · [First launch](#first-launch) · [The editor](#the-editor) · [Working with documents](#working-with-documents) · [Annotations](#annotations) · [Reviewing annotations](#reviewing-annotations) · [Chat](#chat) · [Settings](#settings) · [Keyboard shortcuts](#keyboard-shortcuts) · [Working with Claude Code](#working-with-claude-code) · [Troubleshooting](#troubleshooting)

## Overview

Tandem is where you talk your documents over with an AI, on the file itself. You open a document — an essay, a report, a proposal, a contract you're reviewing, or any prose — highlight the text you want to discuss, and the AI sees it directly. The AI can suggest rewrites, leave comments, and edit text alongside you in real time. Because the AI connects through [MCP](glossary.md#mcp), it brings all its knowledge, tools, and conversation context to the document — it's not working in isolation. Each [annotation](glossary.md#annotation) is a first-class object you can accept, dismiss, edit, or discuss. Edits to a Markdown or plain-text file — yours or the AI's — are written back to that file when you save, and automatically about once a minute while it has unsaved changes (see [Saving](#saving)). Opening a file just to read or annotate it never rewrites it.

Tandem runs as a local server with two surfaces: an **editor** where you read and edit documents, and an **MCP client** (Claude Code by default) where the AI connects via MCP tools. Changes sync instantly between them through [Yjs CRDT](glossary.md#ydoc-and-crdt) collaboration.

Tandem is available as a [desktop app](https://github.com/bloknayrb/tandem/releases/latest) (macOS, Linux, Windows) or as an [npm package](https://www.npmjs.com/package/tandem-editor) (`npm install -g tandem-editor`), which opens the same editor in your browser. The desktop app manages the server automatically; the npm install requires starting it from the terminal. Editing, annotations, chat and the integration wizard work the same in both. The desktop app adds what only a native shell can do: a system tray, native right-click menus and file dialogs, start-at-login, in-app log access, and automatic updates. Instructions below that apply to only one of the two say so.

## First Launch

On first run, Tandem opens `sample/welcome.md` automatically. Four tutorial annotations appear in the document — a highlight, a comment, a comment with replacement text, and a private note — so you have something to interact with immediately.

A **Getting started** checklist sits at the top of the window, above the document, with three things to try. Each one ticks itself off when you do it, in any order — there is no Next button:

1. **Accept or dismiss a comment from Claude** — one of the two tutorial comments, from the side panel or the margin view (`Ctrl+Enter` accepts the selected comment, `Ctrl+Shift+Enter` dismisses it). The highlight and the note are yours, so they have no Accept or Dismiss.
2. **Ask Claude something** (or whichever AI you use: the item names it) — select text, click Annotate and send it, or type in the Chat panel. A private note doesn't count: Claude never sees it.
3. **Make an edit** — click in the document and type. Edits Claude makes, and suggestions you accept, don't count.

When all three are ticked the strip says "You're ready!" and closes itself a few seconds later (or click **Done**). The **×** dismisses it at any time. Either way it won't appear again (saved to localStorage); **Settings → Help & about → Replay tutorial** brings it back. Items you've ticked stay ticked if you reload or restart before finishing.

**Tip:** Start the Tandem server before Claude Code. Having the AI connected before the tutorial means you'll see real responses when you ask a question with item 2.

![The getting-started checklist above the welcome document](screenshots/08-onboarding-tutorial.png)

**On first run:** the integration wizard walks you through connecting your AI app (Claude Code, Claude Desktop, OpenCode, or Codex), in both the desktop app and the browser — there's no need to run `tandem setup` from a terminal. In the desktop app the server is already running; with the npm install, start it with `tandem` first. You can reopen the wizard any time from **Settings → AI Assistant**, or (desktop app only) the tray's "Setup AI Assistant" item. The wizard's **More integrations** section also has an **AI models** row ("Set up a local AI model, such as Ollama, LM Studio or llama.cpp") whose **Set up** button opens Settings → Models & chat. If the wizard opened by itself on a new install and you connected Claude Code or Claude Desktop, Tandem offers once, afterwards, an optional window to add a [local model](#local-models).

![The integration wizard listing each AI app it found, with the settings file it will write to](screenshots/13-setup-wizard.png)

## The Editor

![Four documents open in tabs, one marked with an unsaved-changes dot, above the formatting toolbar, and a text selection with the popup offering formatting, highlight colours and an Annotate button](screenshots/04-toolbar-actions.png)

### Document Area

The main editing area is a rich text editor powered by Tiptap. You can type, select, format, and edit just like any document editor. When your AI is connected, its focus paragraph gets a subtle blue highlight so you can see where it is reading.

### Tab Bar

Open documents appear as tabs along the top. Each tab shows the file name, and a dot while there are unsaved changes. A read-only document shows **Review Only** in the status bar, and its tab's tooltip ends in "(read-only)".

- Switch tabs with `Ctrl+Tab` / `Ctrl+Shift+Tab` (in the desktop app; a browser keeps those keys for its own tabs), or jump straight to one with `Ctrl+1`–`Ctrl+9`
- Drag tabs to reorder them, or use `Alt+Left` / `Alt+Right`
- Double-click a tab title (or press `F2`) to rename the file inline
- Click the **+** button at the end of the tab bar to open a new file

### Formatting Toolbar

Select text to reveal formatting buttons: **Bold**, **Italic**, **Strikethrough**, **Code**, **Link** (see [Links](#links)), **Headings** (H1/H2/H3), **Bullet List**, **Ordered List**, **Blockquote**, and **Code Block**. Standard keyboard shortcuts also work (`Ctrl+B`, `Ctrl+I`, etc.). The toolbar wraps to a second row on narrow windows.

The persistent formatting bar (Settings → Editor → **Show formatting bar**, or `Ctrl+Alt+F`) carries two extra controls the selection popup deliberately leaves out: **Undo** / **Redo**, and **Horizontal Rule** — inserting a rule while text is selected makes little sense.

The bar's **Display** menu (the `Aa` button) sets the text size and line width for the formatted editor without opening Settings: **Larger** and **Smaller** move one step between 12 and 28 px, as `Ctrl+Shift+.` and `Ctrl+Shift+,` do, and Small, Medium and Large jump to 14, 16 and 18 px. It changes the same settings as Settings → Editor, so the two always agree. The Markdown source view keeps its own fixed size and width.

In the desktop app the menu also zooms the whole window: **Zoom in**, **Zoom out** and **Reset zoom to 100%**. `Ctrl+=`, `Ctrl+-` and `Ctrl` with the scroll wheel do the same. Whenever the zoom isn't 100%, the status bar at the bottom left shows it, and clicking it there resets it, as does `Ctrl+0`. Tandem keeps your zoom for the next start.

### Selection Popup

When text is selected, a floating popup appears with two parts:

- **Highlight swatches** — One-click highlighting in 4 colors (yellow, green, blue, pink), plus a "no highlight" swatch that clears an existing highlight.
- **Annotate** — Opens a small composer anchored to the selection. Type your text, then choose the audience:
  - **Note to self** (`Alt+Enter`) — A private note. Never sent to the AI. `Alt+Enter` always files a note, whichever button is primary.
  - **Send to your AI** (`Ctrl+Enter`) — An outbound comment. The AI sees the selected passage and your text, and can respond with annotations, chat messages, or both. The outbound choice names your AI, normally **Claude** (the commit button reads **Add**). `Ctrl+Enter` sends the *primary* action, which is the outbound comment by default.

The popup also includes a toggle to show or hide the formatting bar, and mirrors the bar's **Decorations** and **Display** menus so both stay reachable while the bar is hidden.

**With the right-click menu.** In the desktop app on Windows, right-clicking text shows the popup above the menu, so formatting and colors are one press away. With nothing selected, it shows the formatting part only. On macOS and Linux, and in the browser, the popup moves above the words you right-click if they are selected and there is room.

**By touch.** Hold a finger on a word to select it and get both: the popup above the word and the menu below, with larger buttons and rows. Double-tap a word for the popup alone. It stands above the words you select, or below them near the top of the window.

If you'd rather not see the popup at all, turn off **Settings → Editor → Show toolbar when I select text**. The formatting bar still works; `Ctrl+Alt+M` (comment on selection) needs the popup, so it stops working while the popup is off.

### Slash Menu

Type `/` at the start of a line (or after a space) to open a block menu: Paragraph, Heading 1, Heading 2, Heading 3, Bullet list, Numbered list, Task list, Quote, Callout, Code block, Math block, Diagram, Horizontal rule, a 3×3 Table with a header row, Property, Page break, Box, Figure, Text field, Check box, and Choice. Keep typing to filter by name. The menu also shows each command's short alias (`p`, `h1`, `h2`, `h3`, `ul`, `ol`, `todo`, `q`, `note`, `code`, `$$`, `mermaid`, `hr`, `3x3`, `prop`, `page`, `box`, `fig`, `field`, `tick`, `pick`) beside it. Most aliases filter too, but `$$` and `3x3` do not: type "math" or "table". Callout, Math block, Diagram, and Property are offered in Markdown files only, and the last six in `.pmd` files only (see [Add boxes, page breaks, and form fields](#add-boxes-page-breaks-and-form-fields)).

**Paragraph** is a reset rather than an insert: it turns the current block back into plain body text, lifting it out of a list or a quote. It is first in the list, so `/p` reaches it directly and pressing `Enter` on the unfiltered menu does nothing rather than inserting a heading you didn't ask for.

Use `↑` / `↓` to move, `Enter` to insert, `Esc` to close. The `/` and whatever you typed after it are removed when the command runs. The menu only opens on text you actually type, so clicking after an existing `/` won't summon it, and it stays out of the way while the find bar, command palette, or an annotation popup is open, or when the caret is inside a code block.

### Math

In a Markdown file, Tandem draws LaTeX formulas in place. Write one inside a sentence between dollar signs, `$e^{i\pi} + 1 = 0$`, or on lines of its own between two `$$`:

```
$$
\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}
$$
```

Click a formula, or move the caret into it, to edit its source; it is drawn again when you leave. A block also shows its drawing under the source while you type. To start a block, type `$$` and press `Enter`, or pick **Math block** from the slash menu. To leave one, type `$$` on its last line and press `Enter`.

- Prices are left alone: `$5 to $10` is not a formula. Write `\$` for a dollar sign that must never open one.
- A formula Tandem can't draw stays as its source with a wavy underline; hover it to see why. Formulas that define their own macros (`\newcommand`, `\def`) are not drawn.
- The file keeps your LaTeX exactly as you wrote it, so it reads the same on GitHub, in Obsidian and elsewhere. Claude sees and edits the source.
- `\( … \)` and `\[ … \]` are not read as math, and `.pmd`, `.txt` and `.html` files have none.

### Diagrams

In a Markdown file, Tandem draws [Mermaid](https://mermaid.js.org/) diagrams in place: flowcharts, sequence diagrams, timelines, and the other kinds Mermaid has. Write one in a code block whose language is `mermaid`:

    ```mermaid
    flowchart LR
        A[Start] --> B{Ready?}
        B -->|Yes| C[Go]
    ```

Or pick **Diagram** from the slash menu, which puts in a small one to change. Click a diagram, or move the caret into it, to edit its source, with the drawing under it; it is drawn again when you leave. Diagrams follow the light or dark theme, and one whose source picks a Mermaid theme of its own keeps that theme, on its own background.

- When the source has a mistake, Tandem shows what is wrong and on which line. While you type, the last drawing that worked stays there, faded.
- A wide diagram is made smaller to fit, down to half its size. Past that, scroll it sideways.
- A comment on any part of the source marks the whole drawing.
- Links and pictures inside a diagram are left out, and a diagram that takes longer than 4 seconds to draw stays as its source.
- Diagrams are drawn on your computer, and nothing is sent anywhere. The file keeps the source as you wrote it, so it reads the same on GitHub and in Obsidian. Your AI sees and edits the source.
- `.pmd`, `.txt`, and `.html` files have no diagrams.

### Pictures

In a Markdown file, Tandem shows the pictures the file names, as Obsidian and GitHub do: `![A map](img/map.png)`, and Obsidian's `![[map.png]]`, which finds the picture by its name. Add a width in pixels after a bar to change its size: `![A map|300](img/map.png)` or `![[map.png|300]]`; `300x200` sets the height too. To edit a picture's source, click the picture, or move the cursor into it with the arrow keys. A picture written as `![A map](img/map.png)` alone on its line is selected as a whole instead.

- PNG, JPEG, GIF, and WebP pictures are shown, up to 30 MB and 16,384 pixels on a side. SVG pictures are not.
- A picture can come from the document's own folder and the folders inside it. When the document is in an Obsidian folder, it can come from anywhere in that, and a path such as `../img/map.png` from anywhere in the document's Git repository. In your home folder, only pictures right beside the document are shown. Hidden files and folders are left out.
- Tandem loads pictures as you scroll to them. When very large ones fill the screen, some can stay empty and say so.
- Where a picture can't be shown, Tandem says which one and why. If you put a missing picture in its place, it appears when you come back to Tandem's window.
- Pictures on the web are not loaded, so opening a file tells no website about it.
- The file keeps the picture's name as you wrote it. A scratchpad shows its pictures once you have saved it as a Markdown file.

### Callouts

In a Markdown file, a quote whose first line starts with a kind in brackets is drawn as a colored box with an icon, as in Obsidian and on GitHub:

```
> [!warning] Passport
> Check the date before you go.
```

To start one, pick **Callout** from the slash menu. To change its kind or its title, click at the start of the title, or move the cursor there: the `[!warning]` shows while the cursor is at it. With no title, the box shows the name of its kind.

- The kinds are `note`, `abstract`, `info`, `todo`, `tip`, `important`, `success`, `question`, `warning`, `failure`, `danger`, `bug`, `example`, and `quote`, and the other names Obsidian has for them, such as `caution` and `faq`. Any other word gets the look of a note, under its own name.
- Put nothing but a space between the bracket and the title. `[!note]Title` is an ordinary quote.
- A `+` or `-` after the bracket, which folds a callout in Obsidian, is kept in the file. In Tandem the box stays open.
- GitHub knows five kinds (`note`, `tip`, `important`, `warning`, and `caution`), and only without a title. It shows others as plain quotes.

### Highlighted words

In a Markdown file, `==these words==` are drawn as highlighted, as in Obsidian. Type the signs, or select the words and press `Ctrl+Shift+H`. For another color than yellow, put one of 🔴 🟠 🟡 🟢 🔵 🟣 right after the first two signs: `==🔵these words==`. The signs show while the cursor is in the words.

These are part of the file, so everyone who opens it sees them, and so does your AI. The **Highlight** in the toolbar is another thing: a [private mark](#highlight) that stays out of the file. GitHub shows the `==` as text.

### Properties

A Markdown file can start with *front matter*: lines between two `---` that hold tags, aliases, dates and so on. Obsidian calls them properties. Tandem shows them as a list above the text.

- Click a value to change it. Each valid change goes into the document as you type. A value that can't be used, such as a letter in a number, is marked and not saved.
- Tags, aliases and other lists show as chips. Type and press `Enter` to add one, and select its × to remove it.
- Click a property's name to rename it, and point at its row for the × that removes it.
- **Add property** adds one. In a note that has none, type `/property`, or run **Add a property to this note** from the command palette.
- **Properties**, the heading, folds the list. Tandem remembers that for every note.

Only the lines you change are changed: comments, quotes and the order of the rest stay as they were. **Edit as text** (**Show as text** in a read-only file) shows the source between its `---` lines, and **Show as a list** goes back. To change what kind of value a property holds, or to edit a value that itself holds properties, a time with a time zone, or an unquoted `yes` or `no`, use the text.

The source is shown on its own when the list can't show it: TOML front matter (`+++`), YAML that isn't valid, YAML with anchors, aliases or tags of its own, or more than the list has room for. Tandem edits the properties of the open file. It doesn't read your other notes, so it doesn't suggest tags or property names from other notes.

### Links

Select some text and click **Link** on the selection popup or the formatting bar to open a small link editor: type or paste the address in the `https://` field and click **Apply** (or press `Enter`), or **Cancel** to back out. With the caret in an existing link, the same button opens the editor on that link; clear the field and apply to remove the link. In the desktop app, right-clicking a link also offers **Edit Link…** and **Remove Link**.

Clicking a link to a web page opens it in your default browser. A relative link to another Markdown, plain-text or HTML file opens that file in a new Tandem tab, resolved from the current document's folder. A link that climbs above the top of the drive is refused, and so is a relative link in a document that hasn't been saved to disk yet. With the caret in a link, `Alt+Enter` follows it.

#### Links to notes by name

In a Markdown file, `[[Note]]` is a link to the note called `Note.md`, as in Obsidian. `[[Note|other words]]` shows the other words, and `[[Folder/Note]]` says which folder. Click one to open the note in a tab. Move the caret into it with the arrow keys to edit its source; then `Ctrl+click` or `Alt+Enter` follows it.

- Tandem looks in the folder that holds an `.obsidian` folder, if this document is somewhere inside one, and otherwise in the document's own folder and the folders inside it. It reads only the names of files, not what is in them, and only when you follow a link. It doesn't look in hidden folders, or through shortcuts and links to other folders.
- If several notes have that name, Tandem asks which one, unless one is exactly where the link says, counted from the top of the folder: with a `Note.md` at the top, `[[Note]]` means that one, as in Obsidian. If none does, it says where it looked.
- In your home folder, or at the top of a drive, it looks only at the files directly there. A drive with an `.obsidian` folder at its top is searched.
- `[[Note#Heading]]` opens the note at its top. `[[#Heading]]` and `![[embeds]]` are shown as text, and so are links in a note's properties.

### Copy and Paste

**Into a Markdown document.** Text copied from Word, Google Docs, Outlook, Gmail, Excel or a web page keeps its headings, bold and italic, links, lists, checklists, tables and code blocks. Colors, fonts and the blank paragraphs used as spacing are left out, because a Markdown file has no place for them. Text that is written in Markdown becomes formatting. In other text that has blank lines, a blank line starts a paragraph and a single line end is kept as a line break. Text with no blank line in it, such as a list of names, gets a paragraph for each line. Spaces before a bullet or at the start of a paragraph are left out; the indents of code and outlines are kept. Text that was wrapped at a fixed width, as in an old e-mail, becomes one paragraph.

**Into a plain-text document.** The text goes in line for line, exactly as copied.

**Paste as plain text** (`Ctrl+Shift+V`, or **Paste as Raw Text** in the right-click menu) leaves all formatting out, and shows Markdown as the characters it is.

**Out of Tandem.** Programs that take formatting get it, including table lines and checkboxes. A plain-text program gets one line for each paragraph, with `-` or a number in front of list items and tabs between table cells. Between two Markdown documents in the same window nothing is lost, footnotes and HTML included.

### Collapsing Sections

Hover over a heading and a small chevron appears to its left. Click it to collapse everything under that heading, down to the next heading of the same or a higher level; click it again to expand. By finger, the chevrons show all the time. A collapsed heading keeps its chevron visible so you can find your way back. Collapsing is a personal view: it only hides the section on your screen, doesn't change the file, and isn't shared with the AI. Tandem remembers which sections you collapsed in each file (not in scratchpads or uploaded files).

### Right-Click Menus

**Desktop app only.** The menus on tabs and annotation cards, and on Windows the one in the document, wear Tandem's theme; with Windows High Contrast on, and in the document on macOS and Linux, they are the system's own. The first time you use **Paste** in the menu on Windows, it may ask whether Tandem can read the clipboard. If you choose **Block**, **Paste** in the menu stays off, and `Ctrl+V` still works. The browser build shows its browser's own menu in the document and nothing in the app chrome.

- **In the document:** Undo/Redo, Cut/Copy/Paste, **Paste as Raw Text** (`Ctrl+Shift+V`), and Select All. Right-clicking a link gives Open / Copy / Edit / Remove Link; right-clicking inside a table gives row and column submenus plus Merge Cells, Split Cell, and Delete Table. With text selected, four more items appear: **Ask AI about selection…**, **Comment to AI…**, **Private Note…**, and a **Highlight** submenu with the four colors and **Remove Highlight**. (On macOS, plain text keeps the native menu so Look Up and Services still work.)
- **On a tab:** Close, Close Tabs to the Left / Others / to the Right, Rename, Save or Save As…, **Save a Copy as Portable Markdown…** (Markdown documents), View Markdown Source, Copy File Name, Copy Path, and Reveal in Finder / Show in File Explorer / Show in File Manager (macOS / Windows / Linux).
- **On an annotation card** (side panel or margin): Accept, Dismiss, **Resolve** (your own comments), Reply…, Edit…, **Send to Claude**, Copy text, and Remove (or Archive, for notes). Each item appears only where it applies: Accept is left out while a suggestion [can't be applied](#one-at-a-time), and Remove is left out for a comment of yours that has replies, so the card's **Delete thread?** two-step is the only way to delete a conversation (see [Your own comments](#your-own-comments)). The card's own button and this menu item read **Send to Claude**; the annotate popup's outbound choice reads **Claude**. While Tandem runs OpenCode or Codex, all three name that instead. They also follow what you connect yourself: with only Codex connected they say **Codex**, and with an app Tandem doesn't know, **Assistant**. If Claude is connected too, or Tandem's own Claude is on, they say **Claude**.

Holding a finger on text opens the same menu. In the document, the [selection popup](#selection-popup) stands above the menu on Windows; press `Tab` to go from the menu to it.

Right-clicking empty app chrome — rails, panel padding, the status bar — deliberately does nothing.

### Scroll Pill

The editor replaces the usual scrollbar with a slim pill in the right gutter. It fades in as your pointer approaches and flashes briefly whenever you scroll, so it stays out of the way while reading. Drag it to scrub through the document; it isn't a click-to-jump target, and it hides entirely when the document fits on screen. Turn it off in **Settings → Editor → Use the slim scrollbar** to get the system scrollbar back. A `.pmd`'s Pages view has one too, and when its pages are beside the text each side has its own.

In the Console theme the pill is part of a scale that stands for the whole document: the light part is what is on screen, the small blocks are open comments, the numbers are your sections, and the bar across it is your cursor.

### Outline Panel (left)

The left panel is the document outline: every heading in the active document, click to jump. A thin strip of tick marks beside it previews the document's shape even while the panel is collapsed. In a long document each tick stands for several headings, and the section you are reading is marked. The right panel's strip has a dot for each open comment, in document order, and a count when there are more than 12. Toggle it with `Alt+Shift+Left`. For a `.pmd` file the panel has a second tab, **Pages**: see [Pages of a `.pmd`](#pages-of-a-pmd).

![The outline rail listing every heading in the open document, with a search box above it](screenshots/12-outline-rail.png)

### Side Panel (right)

The right panel toggles between two views. Toggle the panel itself with `Alt+Shift+Right`.

Either rail can be resized by dragging the thin strip between it and the document, with the mouse or a finger. On a touch screen you can also start a little to the document's side of the strip. The strip is also keyboard-operable: tab to it and use the arrow keys.

**Annotations** — Lists all annotations with filtering by type, author, and status. The author chips are **Anyone**, **AI** (Claude's annotations and a local model's), **You** and **Imported**; the status chips are **Any status**, **Pending**, **Accepted** and **Dismissed/resolved**. Each card shows a preview of the annotated text, the annotation content, author badge, and timestamp. Bulk **Accept All** / **Dismiss All** buttons, and **Select…** to pick just some, appear when multiple annotations are pending. When filters are active, bulk actions only affect the filtered subset.

**Chat** — Freeform messaging with your AI. See the [Chat](#chat) section for details.

### Status Bar

![Status bar showing connection state, word count, and the AI's activity](screenshots/06-claude-presence.png)

The floating pill at the bottom-left shows the following — it stays faint until you hover or focus it:

- **Connection state** — Green when connected, with reconnect attempt count and elapsed time during disconnects. A prominent banner appears once the connection has been down for 30 seconds (adjustable; see [Connection lost](#server-unavailable-or-weve-lost-the-connection-to-the-tandem-server)).
- **Word count** — Click to cycle through words, characters, sentences, and paragraphs.
- **Save state** — "Saving…" while a write is in flight, then "Saved HH:MM".
- **Review Only badge** — Appears when the active document is read-only (an uploaded file, any HTML file, or the changelog opened from Help & about). Beside it, **Edit a copy** opens the text of a Markdown file you uploaded, or one that came with Tandem, in a new scratchpad, and leaves the original, with its comments, as it is. For a file of your own that is open read-only, the button is **Make editable**, which lets you and your AI change the file itself. Only you can press either. HTML files, and uploads that aren't Markdown, have no button.
- **Held count** — In Solo mode, how many of your comments and replies are being withheld.
- **AI connection** — Who is attached. **Tandem's Claude** means the Claude session Tandem started for you is running; Tandem wakes it when you send a message, and it shows "Tandem's Claude is working…" while it is mid-turn. **AI attached** means something else is connected — a Claude Code session you started, Claude Desktop, or another MCP client — which sees your messages only when it checks in, unless it set up notifications. **AI not connected** means nothing is. Beside **Tandem's Claude**, a **green dot** means Tandem has matched a live connection to its own Claude, and a **hollow ring** means it can't confirm which connection that is (with the plain config entry `tandem setup` writes, the ring is the normal look). Beside **AI attached**, a green dot means a live session is connected, and a hollow ring usually means a session that closed without disconnecting. **· 2 sessions** after the label counts the connections Tandem can see. It's an estimate: a session that just closed still counts for about a minute, one Claude connected two ways counts twice, and clients on the newest MCP protocol revision aren't counted. [Troubleshooting](troubleshooting.md#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened) has the details. If Tandem's own Claude has stopped while something else is attached, a separate **Tandem's Claude** button says why (not running, needs sign-in, or can't start) and offers the fix (it leaves any Claude you started yourself alone).
- **Tandem's Claude standby** — When Tandem's Claude isn't running by your choice, the pill says so instead of reporting a fault: **Tandem's Claude is off** (you turned it off, or chose **Off** in Settings), **Tandem's Claude hasn't started** (it is set to wait until you click Start), or **Tandem's Claude stopped (idle)** (it stopped after the idle time you chose; its conversation resumes when it starts again). In these states — unless you are in Solo or another AI is connected — the pill is a **Start Tandem's Claude** button: click it and the pill shows **Starting Claude…** until it is running. Sending a chat message also starts it — see [Tandem's Claude in chat](#tandems-claude-in-chat).
- **Local model answering chat** — While chat is set to a [local model](#local-models), the AI label reads **Chat: your local model**, or **Your local model can't answer** when no local model can be used (see Settings → Models & chat). In Solo mode they read **Solo · chat: your local model** and **Solo · your local model can't answer**.
- **Working-folder pill** — Appears when the AI's working directory has drifted from the document you have open.

Your display name is set in **Settings → General**. The Solo / Tandem toggle (`Ctrl+Shift+M`) lives in the title bar at the top of the window, not the status bar. See [Solo / Tandem Mode](#solo--tandem-mode).

### Toast Notifications

![Toast notification with dismiss button](screenshots/07-toast-notification.png)

Annotation failures and save errors surface as dismissible toast notifications at the bottom of the screen. Toasts auto-dismiss by severity (errors linger longest) and show a count badge when the same message repeats.

### Activity Tray

![The Activity tray open above its pill, listing a file reloaded from disk and a file that changed on disk while it had unsaved edits, with Clear all](screenshots/21-activity-tray.png)

Toasts disappear; the **Activity** tray keeps them. Its pill sits at the bottom-right of the window and reads **No activity** or **Activity** with a count. Click it to open the list of recent saves, errors and integration events, newest first, each with how long ago it happened and a ×2, ×3… badge when the same event repeats. A failed save carries a **Retry** button. Dismiss a row with its ×, or empty the list with **Clear all**; click outside the tray or press `Esc` to close it. The list survives a reload of the window, holds the most recent 50 events, and drops informational events after five minutes.

### Brand Menu

The Tandem logo at the top-left of the title bar opens the brand menu:

- **Color scheme** — swatches for **Match system**, **Light**, **Dark** and **Warm**. This is the same setting as Settings → Appearance → Theme, so the two always agree. Warm is a paper-toned light theme.
- **Settings…** (`Ctrl+,`)
- **Keyboard Shortcuts** (`?`)

In the desktop app, a dot on the logo means an update is ready; opening Settings clears it.

![The editor in the Dark theme: the document on the left and AI annotation cards on the right, on dark surfaces](screenshots/15-dark-theme.png)

![The same editor in the Warm theme, with paper-toned surfaces](screenshots/16-warm-theme.png)

### Help Modal

Press `?` (or `Ctrl+/`) at any time, or choose **Keyboard Shortcuts** from the brand menu, to open the keyboard shortcuts reference. Press `?` or `Esc` to close it. It lists most shortcuts with your current bindings, but not all of them: the command palette (`Ctrl+Shift+P`), **Comment on selection** (`Ctrl+Alt+M`) and the **New tab menu** (`Ctrl+T`) appear only in **Settings → Shortcuts**, and a few fixed keys (such as `Ctrl+Shift+V`, `Alt+Left` / `Alt+Right`, `F2` and zooming in and out) appear only in [Keyboard Shortcuts](#keyboard-shortcuts) below.

![The Keyboard Shortcuts reference, with shortcuts grouped under Editor, View, Annotations, Navigation, Document and Other; the list scrolls for more](screenshots/20-help-modal.png)

### Banners

A few messages appear as a banner across the top of the window rather than as a toast, because they need an answer or stay true until something changes:

- **Connection lost** — "We've lost the connection to the Tandem server…", with **Retry now**. See [Connection lost](#server-unavailable-or-weve-lost-the-connection-to-the-tandem-server).
- **Server restarted — refreshing documents** — shown briefly while open tabs reconnect after the Tandem server restarts.
- **A file changed on disk** — offers **Keep my edits** or **Reload from file**. See [When a file changes on disk](#when-a-file-changes-on-disk).
- **Your trial** — during the 14-day free trial of the AI features, how many days are left, with a link to buy a license. **Remind me in 3 days** (**tomorrow** near the end) puts it away for now, and **Don't show this again** turns it off for good in that browser or desktop app. The days left stay in **Settings → License**.
- **Your comments in a `.pmd`** — asks once per file whether to put them in it. See [Portable Markdown](#portable-markdown).
- **Update available** (desktop app) — "Tandem v… is available." with **Restart to install**. The app checks when it starts and every eight hours after that; the tray's **Check for Updates** checks on demand. Dismiss the banner with its × (opening Settings also clears it) to install later. On Linux, if a package manager looks after Tandem, the banner gives the command to run instead. Once the package manager has updated it, the banner says so and offers **Restart now**.
- **Update didn't finish** (desktop app) — "Tandem may not have finished updating — it restarted on the previous version." with **Check for updates**, which looks for the update again.

### System Tray (desktop app)

The desktop app puts a Tandem icon in the system tray (the menu bar on macOS). Closing the window hides it to the tray rather than quitting, so the server — and any Claude Tandem started for you — keeps running; click the tray icon to bring the window back. Its menu has:

- **Open Editor** — show the window.
- **Setup AI Assistant** — show the window and open the integration wizard.
- **Check for Updates** — check now and tell you the result.
- **About Tandem** — the version number.
- **Quit** — close Tandem completely, including the server. If some of your changes are only in the window, because Tandem lost its server or your raw Markdown edits aren't applied yet, it asks first. **Restart server** brings the server back and keeps your text and new comments; an edit to an older comment made meanwhile is not kept.

On Linux without tray support, there is no icon and closing the window quits Tandem.

## Working with Documents

### Opening Files

You can open a file a few ways:

**Drag-and-drop** — Drag a file from your file manager onto the editor. A dashed border appears as a drop indicator.

**Recent files** — Click **+** in the tab bar to see recently opened files; type to filter, then click one to open it.

**Browse or upload** — Click **+** in the tab bar, then **Browse files…** (or press `Ctrl+O`). On desktop this opens a native file picker for real (write-capable) editing. In the browser build it opens an **Open File** dialog instead. Its **Browse…** button uploads a copy of a file: [uploaded files](glossary.md#upload) get a synthetic `upload://` path and are always read-only — `Save` preserves the session (annotations) but cannot write back to disk. To work on the file itself, use the dialog's path field (below). The same dialog also lists your **Recent** files and your **Saved sessions** (below), which open the real file on disk.

**Open by path (browser build)** — In the **Open File** dialog, type or paste the full path of a file on this computer (for example `/Users/you/notes.md` or `C:\Users\you\notes.md`) and click **Open** or press Enter. This opens the real file on disk, not a read-only upload: Markdown and text files are editable, and HTML files open read-only as they do everywhere. If the path is wrong or the file is not a supported format, the dialog stays open and says why.

**New scratchpad** — Click **+**, then **New scratchpad** (or press `Ctrl+N` in the desktop app; a browser keeps that key for itself). See [Scratchpads](#scratchpads).

### Saved Sessions (browser)

Tandem keeps a saved session for each file you have had open: its editing state and its annotations, so they come back the next time the file opens. In the browser build, the **Open File** dialog's **Saved sessions** section (click it to expand) lists them, each with its folder, when you last had it open and how many annotations it holds. Click a row to reopen that file. Click a row's **×** and then **Delete** to discard that file's saved session, or **Clear all…** and confirm to discard every one. Deleting can't be undone: the annotations stored with it are gone, though the file itself is untouched.

### Scratchpads

A [scratchpad](glossary.md#scratchpad) is a Markdown document that isn't tied to a file — somewhere to draft, paste or think before you decide where the text belongs. To keep one, use **Save As** (`Ctrl+Shift+S`): it becomes an ordinary file, in the same tab.

Until then, there is no file to go back to, so Tandem guards it in three ways:

- **Reopening** — the scratchpads that were open when Tandem stopped come back when it next starts, with their text and annotations, whether it was closed normally or crashed. After a crash, the last few seconds of typing can be missing; see Recovery.
- **Close warning** — closing a scratchpad tab that has text in it asks "This scratchpad has unsaved content that will be lost. Close it anyway?". In the browser, closing or reloading the Tandem tab while a scratchpad has text in it triggers the browser's own leave-page warning.
- **Recovery** — as you type, Tandem also keeps a copy of a scratchpad's text in this browser's (or the desktop app's) local storage. If it holds changes Tandem's server never received, for example ones made while it was restarting, that version opens in a separate scratchpad and a message says so. If a scratchpad could not be reopened at all, the next new scratchpad you open starts with its text. This copy holds only the text, not annotations. Closing a scratchpad and confirming the warning discards it everywhere.

### Supported Formats

- **Markdown** (`.md`) — Full read-write support. Your content round-trips exactly; some *formatting style* is canonicalized on the first save. See [Markdown formatting](#markdown-formatting) below.
- **Plain text** (`.txt`) — Full read-write support. One behaviour differs from Markdown:
  see [Line breaks in plain text](#line-breaks-in-plain-text) below.
- **Portable Markdown** (`.pmd`) — Read-write, saved only when you press Save or ask Claude to. See [Portable Markdown](#portable-markdown) below.
- **HTML** (`.html`, `.htm`) — Read-only. It opens for reading and annotating, and the file is never written back: HTML is the one supported format with no save path at all, so it opens read-only rather than accepting edits it would silently drop on tab close.

**Word (`.docx`) isn't supported**, and [there are no plans to add it](glossary.md#docx-support). A `.docx` is refused with a message saying so. To work on a Word document, save a copy from Word as Plain Text (`.txt`) to edit it, or as Web Page (`.html`) to review it read-only, and open that.

### Portable Markdown

[Portable Markdown](https://portablemarkdown.com/) (`.pmd`, draft version 0.1) keeps a Markdown
document together with its styles, images, layout, form fields, comments and signatures in one
file. Tandem opens the document's text for editing; everything else stays in the file as it was.

- **Saving.** A `.pmd` is written only when you press Save (Ctrl+S, or Save in the menu) or ask
  Claude to save it. It is never auto-saved. Save merges your text into the file as it is on disk at that moment and keeps
  its other sections. If another program changes the file while it is open, Tandem asks which
  version to keep, as for any document.
- **What Save tells you.** After a save, Tandem lists anything it changed besides your text. A
  file with a recorded page layout gets it made again to fit the new text; if Tandem can't, the
  file is saved without it and the notice says why. A signature is kept but no longer matches the edited text. The file's comments
  follow the text they are on; a comment whose passage you deleted is kept on the whole document,
  and a highlight whose passage you deleted is removed.
- **How it looks.** Notes, figures, tables, page breaks, form fields and images show drawn, not as
  source. Click a table or a figure to edit its source. An image Tandem can't check, such as an SVG, shows its
  description instead.
- **Editing the source.** Press `Ctrl+Shift+E`, or the `</>` button in the formatting bar, to see and edit the
  text as Markdown, with the format's own lines such as `::: note` and `:: page-break`. You see the text only:
  not the file's styles, pictures, form answers or comments. Press it again, or **← Formatted editor**, to put your
  changes in the document. Like any edit to a `.pmd`, they are not in the file until you press Save, and
  `Ctrl+S` in the source does both. When something in the text would leave the file with no pages, a
  line below it says what and takes you there; you can go back and save all the same. It also says when Tandem
  will correct something itself, such as a box with no closing `:::`. **Discard changes**
  drops what you typed there. Undo in the editor doesn't reach back past a change you made in the
  source. If you had unsaved edits from the formatted editor before it, Tandem keeps a copy of the document as it was in
  Version history, which holds the last three such copies. In a paragraph or box you change, Tandem may write the same thing another way, such as `*word*` for
  `_word_`, or a blank line beside a `:::`.
- **Adding a box, a page break, or a form field.** Use the **+** button in the formatting bar, or `/`. See
  [Add boxes, page breaks, and form fields](#add-boxes-page-breaks-and-form-fields).
- **Formatting.** Strikethrough and checklists work in a `.pmd` as in any Markdown document
  (saved as `~~text~~` and `- [ ]` / `- [x]`). Portable Markdown 0.1 has no way to write
  underline, superscript, subscript or a colored highlight, so a `.pmd` doesn't offer them: their shortcuts
  do nothing, and pasted text loses those marks. **Page highlight** in the **+** menu is the format's own.
- **Closing with unsaved edits.** Tandem asks first. If you close anyway, your edits are kept in
  Version history, where you can bring them back after reopening the file. If Tandem was still
  asking whether to keep them or reload the file, or the file is read-only, they come back by
  themselves when you open the file again. The message after closing says which.
- **Your comments in the file.** Tandem asks once for each `.pmd` whether the comments you and your AI make
  should go into the file, and what name to put on yours. Say yes and they are written in, with their replies, each
  time you save, for anyone who opens the file to read; one you resolve or delete comes out at the next
  save. Notes and highlights never go in, and neither does anything Solo mode is holding. **Comments in this file**
  in the command palette changes the answer.
- **Comments that came with the file.** A `.pmd` can hold comments from the people who worked on it. Each one shows
  in the right margin as a private note with its writer's name, on the passage it is about (or marked
  "On the whole document"). Claude sees one only after you select it and send it. Tandem never rewrites these
  comments: **Hide** only takes one out of your margin. An answer you write under one stays in Tandem
  until you save with your comments put in (Tandem asks once per file): then it goes into the file
  under that comment, where everyone who opens the file, Claude included, can read it, and the
  comment it answers may be given an id (`{#…}`) so the answer can name it. When the file changes,
  the notes follow it.
- **Save As.** Writes your text to a new Markdown (`.md`) file beside the `.pmd` and opens it in a
  new tab; the `.pmd` is not changed. Use it when a file can't be saved into: Tandem refuses to
  save into a `.pmd` it can't write back exactly (one with Windows line endings, a byte-order mark,
  or no end marker), and says so when you open it.
- **Restoring a version.** Restoring a `.pmd` from Version history puts that version's text in the
  editor and leaves the file alone until you press Save. Form answers the file no longer has come back
  with their fields. Where the file has an answer to a field of that version, the file's answer stays.
- **Characters that can't be seen.** Text can be hidden in a file with characters no page shows, for
  an AI or another program to read. Portable Markdown doesn't allow it. Tandem tells you when a `.pmd`
  you open holds some, and when a save puts some in (they can come with pasted text). It leaves your
  text as it is, and shows no pages for the file until they are gone. Emoji, flags, and the joiners
  some languages need are fine.
- **Opening.** Use the file dialog or ask Claude to open it. Double-clicking a `.pmd` doesn't open
  Tandem: Adobe PageMaker uses the same extension, so Tandem doesn't register it.

#### Add boxes, page breaks, and form fields

The **+** button in the formatting bar of a `.pmd` puts in what only this format holds. All but the page
highlight are in the slash menu too. An entry that can't be used where the cursor is says why.

- **Page break** starts a new page at the cursor. In the middle of a heading, or in a list, a quote, a table, code, or a form field, it goes after the whole block.
- **Box** puts a box around the paragraph the cursor is in, or around everything you select. The file's own
  style decides how it looks; in some files that is no outline at all, and the menu says so.
- **Figure** is a box for a picture and its caption. It doesn't add the picture.
- **Text field**, **Check box**, and **Choice** are for a form. Each gets a name no other field has. A choice comes as two
  options; add it again beside them for a third. You can change the names and the options' text in the source
  (`Ctrl+Shift+E`). Tandem shows a form's answers but doesn't fill them in.
- **Page highlight** marks the selected words on the page, for everyone who opens the file. It needs whole words in one paragraph,
  with no other formatting and no comment on them. It is in the **+** menu only, so show the formatting bar if you have hidden it.

A box begins with a line such as `::: note` and ends with `:::`. Delete either one and the other goes too; what was in
the box stays. To take a box out with what is in it, select all of it. A copy you paste gets field names and link
targets of its own, because a file with two fields of one name has no pages.

#### Pages of a `.pmd`

The **Text** / **Pages** switch at the foot of a `.pmd` shows the file laid out into its real pages, with
its own fonts, page size, margins, headers and page numbers.

![A Portable Markdown file open with its text on the left and its laid-out pages on the right, the Text and Pages switch at the foot, and page thumbnails in the left panel](screenshots/28-pmd-pages.png)

- In a wide window the pages sit beside the text. In a narrower one they cover it; press `Esc` or **Text** to go back.
- The pages follow your edits before you save. A line at the top says whether they show unsaved edits.
- Click a page to put the caret at the start of that paragraph or block in the text. The pages themselves can't be edited.
- The **Pages** tab in the left panel shows every page as a thumbnail; click one to go to it. A file of more
  than 300 pages shows a list of page numbers instead.
- **Export as PDF**, above the pages, saves them as you see them, unsaved edits included and the file's
  comments left out. The desktop app asks where to put it; a browser downloads it. It is there only for a
  file opened from your disk. Tandem refuses to export a file with a link to anything but a web page or an email
  address, and names the link.

A file that carries no fonts has no pages to show. When the text can't be laid out (a character the file's
fonts don't have, for example), the view says why, keeps the last good pages dimmed, and **Show me** takes
you to the place.

#### Make a .pmd from a Markdown file

Open the Markdown document and run **Save a copy as Portable Markdown…** from the command palette
(`Ctrl+Shift+P`). In the desktop app it is also in the tab's right-click menu. Choose the page size
and whether pictures go in, read what will change, and press **Save copy**. The `.pmd` is saved
beside the original, with a number after its name if that name is taken, and opens in a new tab.

- **The original is never changed.** The copy is separate: later changes to one don't reach the
  other. Your comments, notes, and highlights stay with the original, and a suggestion you haven't
  accepted isn't in the copy.
- **Pictures** go in from the document's own folder and the folders inside it, if they are PNG or
  JPEG. The window lists each file by its real name. Hidden details such as where a photo was taken
  are taken out; its color profile stays, so the colors look right. A PNG that moves stays still in
  the copy. A picture on the web becomes a
  link, because Tandem doesn't download it. A document in your home folder gets no pictures.
- **What a `.pmd` can't hold is changed to the nearest thing it can**, and the window lists each kind
  with a count. Footnotes become a numbered list at the end, formulas are shown as you typed them,
  callouts become quotes, merged table cells become single ones, and links to other files become
  plain text.
- **Fonts** for Latin, Greek, and Cyrillic text go into the file, so it looks the same on every
  computer. Chinese, Japanese, and Korean characters show as boxes on the pages. Tandem can't lay
  out Arabic, Hebrew, Hindi, Thai, or Burmese text yet, so a copy with any has no pages to show. In
  both cases the words are in the file.
- **If you change the original while the window is open**, Tandem makes the copy again before saving,
  so what you save is what the window described.
- **A scratchpad, an uploaded file, or a file that came with Tandem** has no folder for the copy. In the
  desktop app you choose where to save it, under a name no file there has, and it opens in a new tab. In
  the browser it is downloaded: to edit it and see its pages, open it by its full path, because
  **Browse…** opens a read-only copy without pages. A picture that is a file on your computer is left out
  of a scratchpad's or an upload's copy. The scratchpad itself stays open, and still isn't saved.
- **If Tandem isn't allowed to write in the original's folder**, it says so and lets you choose another
  place for the copy (in the browser, download it). The same goes for a folder that is gone, or a name
  too long for a copy beside it.
- **If the place you choose had a `.pmd` you deleted**, its comments come back with the name, as they
  would for that file. Edits you never saved in it are kept as a backup in Version history.

### Line breaks in plain text

In a Markdown document a line break inside a paragraph and a break *between* paragraphs are
different things, and the file records which is which. **A plain-text file has only one
kind of line break.** So in a `.txt` document — or any file Tandem treats as plain text,
which is everything that is not `.md` — pressing **Shift+Enter** starts a new
paragraph rather than adding a break inside the current one, and a pasted line break does
the same.

This is not a limitation working around itself; it is what keeps the document stable.
The bytes Tandem writes are identical either way, so a break inside a paragraph would come
back as two paragraphs the next time the file was opened — the document quietly changing
shape between sessions. Tandem makes the choice up front instead, so what you see now is
what you get back.

For the same reason, a heading in a plain-text document joins its lines with a space
rather than splitting, and the AI's `tandem_edit` refuses a line break in a plain-text
document and is asked to append a block instead.

### Markdown Formatting

Tandem stores your document as structure, not as source text, so saving re-writes the
file from that structure. **What you wrote is preserved. How you wrote it may be
normalized** — once, on the first save. After that the file holds still.

Nothing in this list changes how the document renders in any viewer. These are the
things that do change:

- **Marker style.** Setext headings (`Title` over `=====`) become `# Title`; `*` bullets
  become `-`; `_em_` becomes `*em*`; `1)` becomes `1.`; `~~~` fences become backtick
  fences; indented code becomes fenced; `***` becomes `---`; runs of blank lines collapse
  to one.
- **Tables.** The line under the header row (`|:---|:---:|`) stays as you wrote it, as long
  as it has a pipe at each end. While the table has other columns or alignments than that
  line says, a save writes a new one. Hand-aligned cell
  padding is not kept: cells are written compactly rather than padded to the widest
  value in the column. That is deliberate: with padded cells, editing one word reflows
  every row of the table.
- **Code spans.** Padding spaces inside a fence, and fences longer than they need to be,
  are trimmed to the shortest form that still works. A code span wrapped across two
  source lines comes back on one.
- **Escapes.** A literal backtick, a bracketed word matching a link definition, and an
  `@` before something host-shaped all keep their backslash. Tandem keeps an escape
  wherever removing it could change what the line means.
- **Emphasis nesting.** Where two styles cover exactly the same words — `~~**both**~~` —
  the order can come back swapped (`**~~both~~**`). Markdown records no trace of which
  was opened first. Where the two cover different spans, the nesting is preserved.

Everything else is written back as you left it: YAML and TOML frontmatter (fences and
all; text typed right before or after it goes to a paragraph below, so it stays frontmatter), loose vs tight list spacing, ordered-list start numbers, footnote and reference
definitions, raw HTML blocks, and your file's line endings — a CRLF file stays CRLF, and a
classic-Mac file with bare carriage returns stays that way too.

If a save ever looks wrong, the original is recoverable. Tandem copies the file's bytes
verbatim before its first write to it in a session; see
[troubleshooting → Recovering a previous version](troubleshooting.md#recovering-a-previous-version-of-a-document).

### Multi-Document Tabs

Each open file gets its own tab and its own collaboration room. Tabs scroll horizontally when they overflow. Reorder tabs by dragging or with `Alt+Left` / `Alt+Right`. By finger, swipe to scroll them; hold a tab until it lifts, then drag it. In the Windows app, keep holding a moment longer and let go for its menu.

### Saving

Press `Ctrl+S` to save the active document to disk. Your AI can also save via `tandem_save`. A dot on the tab title indicates unsaved changes — edits, yours or the AI's, that haven't been written to the file yet. Saves are atomic (write to temp file, then rename) to prevent partial writes.

**Autosave.** You don't have to remember `Ctrl+S`. Every 60 seconds Tandem writes each open Markdown (`.md`) or plain-text (`.txt`) file that has unsaved changes back to disk, and it does the same once more when Tandem shuts down normally. A file you only opened to read or annotate is never rewritten. Some documents are never autosaved:

- read-only documents, including every HTML file and the changelog opened from Settings;
- files uploaded in the browser build, which have no file on disk to write to;
- scratchpads, which have no file until you use **Save As** — see [Scratchpads](#scratchpads);
- a file whose [disk-change banner](#when-a-file-changes-on-disk) is waiting for your answer;
- a file that is [read-only on disk](#read-only-files), until you choose to overwrite it.

Separately from the file itself, Tandem saves each open document's editing state and annotations every 60 seconds (a scratchpad's within a few seconds of a change), so a restart (or a crash) brings your tabs back where you left them. If that state held edits that never reached the file, the document reopens with a banner asking whether to keep them; see [When a file changes on disk](#when-a-file-changes-on-disk). Before Tandem first writes to a file in a session, it keeps a copy of the file as it was — see the note under [Markdown Formatting](#markdown-formatting).

### When a File Changes on Disk

If another program changes a file you have open — a git checkout, a sync service, another editor — Tandem notices. If you have no unsaved edits in that document, it simply reloads the new version from disk, and your annotations stay attached to their text where that text still exists. When the new version changed or removed the text an annotation was on, a notice says how many there are, and each of those cards says that its text has changed or been removed. The card keeps the old text. Clicking it leaves the document where it is, because there is no longer a place to go to. If the file changes again and the same text comes back in that place, the card is attached to it again, unless the passage is long (over 200 characters), the change around it is (over 2,000), the text now stands there more than once or inside a longer word, or the comment was already accepted, dismissed or resolved.

If you *do* have unsaved edits, Tandem won't choose for you. A banner at the top of the document says the file changed on disk while you have unsaved edits, and offers:

- **Keep my edits** — keep what's in the editor. Your next save overwrites the changes on disk, so Tandem first keeps the version on disk as a backup, which you can bring back from Version history (command palette: "Version history: restore a backup…").
- **Reload from file** — load the version on disk. For a `.md`, `.txt` or `.pmd` file you can edit, your unsaved edits are kept as a backup first, in Version history; if they can't be kept (the backup folder is full or can't be written), nothing is reloaded and the banner offers **Reload anyway**, which discards them. For other files, reloading discards your unsaved edits, and the banner says so.
- **Compare** — for a `.md`, `.txt` or `.pmd` file, see the file on disk and your document side by side, with the changed lines level and the changed words marked, and choose **Keep my edits** or **Reload from file** right there. In a narrow window the two are shown in one column. If the file changes again while you are looking, Tandem asks you to press **Refresh** before you choose. For a `.pmd` only the text is compared, written as Markdown; its pictures, title, styles, comments, form answers and settings may have changed too, and **Keep my edits** and **Reload from file** both leave you with the ones in the file now.

![A banner across the top of the document saying the file changed on disk while you have unsaved edits, with Keep my edits, Reload from file and Compare buttons](screenshots/18-external-conflict-banner.png)

Until you answer, autosave leaves that document alone, and while the disk holds changes you haven't chosen to discard, `Ctrl+S` won't write over them either — so neither version is lost by accident. The same banner appears when Tandem restores unsaved edits from your last session ("Unsaved edits for … were restored from your last session"), asking whether to keep them or reload fresh from the file. For a format Tandem can't write back to disk, keeping your edits keeps them in this session only, and the banner says so.

### Read-only Files

If a file is marked read-only on disk (`chmod 444` on macOS and Linux, or **Read-only** ticked in the file's Properties on Windows), Tandem still opens it for editing, but it asks before it writes over the file. The first time a save is due, by autosave or `Ctrl+S`, Tandem leaves the file alone and shows a banner saying it is read-only and your edits haven't been saved:

- **Overwrite** (macOS and Linux) — save your edits into the file anyway. The file stays read-only afterwards, and Tandem doesn't ask again while the document stays open, unless another program changes the file in the meantime.
- **Not now** — keep editing without saving. Autosave stops asking; pressing `Ctrl+S` asks again.

A read-only file you haven't changed is never touched, and pressing `Ctrl+S` on it does nothing. On Windows there is no **Overwrite**: clear **Read-only** in the file's Properties, then save. Your AI cannot answer the banner for you; `tandem_save` reports that the file is read-only and leaves the choice to you. Closing the tab asks first, and if you close it anyway Tandem keeps the unsaved edits and reopens the file the next time it starts.

## Annotations

Annotations are how feedback — yours and your AI's — shows up in the document. There are three types, each with distinct visual styling:

![Comment cards in the right margin, each anchored beside the underlined passage it refers to](screenshots/11-margin-annotations.png)

The shot above shows the optional **margin view** (Settings → Panels & annotations), where cards sit beside the text they reference rather than in the side panel.

### Highlight

Colored background on the annotated text. User-only — the AI never creates highlights. Choose from 4 colors (yellow, green, blue, pink) via the selection popup's swatches. Use highlights to mark notable passages — green for good, yellow for problems, pink for style/tone.

### Comment

An underline on the annotated text: dashed for your comments, solid for the AI's, wavy when a comment carries a suggestion. Comments are the shared channel: you create them to send observations or questions to your AI, and it creates them to give feedback on your text. The comment text appears in the side panel card.

The AI's comments may carry a **replacement suggestion** (`suggestedText`) — a proposed text change. The side panel card shows a diff view: the words it removes in red with strikethrough, and the words it adds in green. When a reason is provided, it appears below the diff. Accepting the comment applies the text change automatically. Suggestions are AI-only — your own comments are plain text; if you want a rewrite, ask for one in the comment and the AI responds with a suggestion you can accept.

If you reply to one of the AI's comments asking for different wording, the AI's answer in that thread can carry a refined replacement. That reply shows its own **Accept replacement** button, on the side panel card and on margin cards alike; it replaces the comment's original passage with the reply's text. **Show changes** under the wording marks what differs from the original, word by word, and **Show proposed text** goes back.

### Note

A private note to yourself. Notes are never sent to the AI — it cannot read them through any MCP tool or event ([ADR-027](decisions.md#adr-027-annotation-system-redesign--audience-based-model)). Use them for personal reminders while you work. A note can later be **promoted** to a comment if you decide the AI should see it.

![The annotation list: an AI comment with its reply thread open, showing your reply and the AI's answer, and below it a private note marked Private](screenshots/17-reply-thread-and-note.png)

### Creating Annotations

Select text in the editor to reveal the selection popup. Click a highlight swatch for a highlight, or click **Annotate**, type your text, and choose **Note to self** (private) or the **Claude** choice (an outbound comment).

### Editing Annotations

Click the **✎ Edit** button on any pending annotation card to edit its text. For a comment with replacement text, a second textarea appears for the proposed replacement.

Click **Save** to apply or **Cancel** to discard. Edited cards show "(edited)" with a timestamp. Only pending annotations can be edited — accepted or dismissed annotations are immutable.

## Reviewing Annotations

### One at a Time

Each of the AI's annotation cards in the side panel has **Accept** and **Dismiss** buttons. Accepting a comment with replacement text applies the text change. Accepting other annotations simply marks them as resolved.

If the passage a suggestion was written against has since changed, its **Accept** (and a reply's **Accept replacement**) is shown disabled with "The text this suggestion was written against has changed, so it can't be applied." `Ctrl+Enter` and **Accept All** refuse it too. Dismiss it, or reply and ask for a fresh suggestion.

### Your own comments

A comment you wrote has no Accept or Dismiss, because there is nothing to apply. Instead it offers:

- **Resolve** — closes the comment and keeps its replies. It moves to the resolved list (the **Dismissed/resolved** status filter), where **Undo** reopens it. In the margin view the bubble leaves and a brief "Comment resolved." toast carries the Undo. Undo works only until the page reloads; after that a resolved comment can still be removed, but not reopened. Resolving tells your AI nothing, so a comment you resolve before your AI has read it never reaches it.
- **Remove** — deletes the comment and its whole thread, the AI's replies included, with no undo. On a comment that has replies, the first click turns the button into **Delete thread?** and a second click within a few seconds deletes it; Escape, or moving focus away, cancels. A comment with no replies is removed with one click. Your resolved comments keep **Remove** in the resolved list.

### Undo

After accepting or dismissing, the resolved card briefly offers an **Undo** action. For accepted comments with replacement text, undo atomically reverts both the text change and the annotation status.

### The AI's Direct Edits

A suggestion waits for your answer. An edit the AI makes in the text by itself, because you asked it to
change something, appears at once in the AI's color. If you want to go over those too, turn on
**Settings → Panels & annotations → Review the AI's direct edits**. It is off by default, and edits
made while it is off are not listed.

Each edit is then marked in the text, and a bar at the bottom of the document shows what was there
before:

- The arrows go to the previous and the next edit.
- **Keep** leaves the text as it is and takes the edit off the list. **Keep all** does that for every edit.
- **Put back** restores the earlier text. **Put all back** restores all of them. Either one is a single
  step for `Ctrl+Z`, which also brings the edits back on the list.

If you rewrite the AI's words, the edit can no longer be put back automatically, because that would
delete your text. The bar still shows the earlier text, so you can copy it. An edit of more than about
256 KB is listed without its earlier text.

The same goes when the document holds another passage that reads exactly the same and Tandem can no longer
tell which one is the AI's.

You can close the document halfway through and go on later, for up to 30 days. If another program
changes the text of an edit meanwhile, that edit leaves the list. Not listed: a whole document the AI
creates, a version it restores (see [Version history](#saving)), changes made to the file outside
Tandem, and new edits once 500 are waiting.

### Keyboard Review

Annotations can be reviewed without leaving the keyboard:

| Key | Action |
|-----|--------|
| `Alt+]` | Jump to next annotation |
| `Alt+[` | Jump to previous annotation |
| `Ctrl+Enter` | Accept the selected annotation (or the first pending one if none is selected) |
| `Ctrl+Shift+Enter` | Dismiss the selected annotation (or the first pending one) |
| `Escape` | Deselect the current annotation |

You can also enable the **margin view** (Settings → Panels & annotations → **Show annotations in the margins**) to see annotation cards beside the text they reference. By default the margins step aside while the side panel is pinned open, so the cards show in one place at a time: close the panel to bring them back, or untick **Hide margin cards when the side panel is pinned open** to see both. A panel that slides out over the editor without being pinned (on hover, or when Tandem opens the chat for you) leaves the margins in place, and opening the outline on the left never hides them.

A line leads from each card to the end of the row of text it is about. Point at a card, or at the words it is about, and the line runs on under the text to those words; selecting a card does the same. Where many comments stand close together, cards end up far below their text; the line then stops beside the text until you point at it. To have every line start at its words, set **Full line from a card to its words** to **All the time**, in the same place in Settings.

The margin adapts on two independent axes, and it helps to know which one you are seeing. **When the window is narrow**, the whole margin steps down — from full-width cards, to a narrow track showing a one-line teaser without the action row, to a small dot, to nothing at all. A dot opens its comment in the side panel when you click it (or press `Enter` on it); `Esc` closes the panel again. **When cards are crowded** — too many anchored too close together — individual cards shrink to a one-line summary but **keep** their Accept/Dismiss buttons, so a shrunken card in a full-width margin is still actionable.

Either way, click a card to expand it while it's selected, or click its chevron to keep it expanded even after you select something else. Cards also widen to use empty margin space when you collapse or narrow a side rail.

### Bulk Actions

**Accept All** and **Dismiss All** buttons appear in the side panel header when multiple annotations are pending. A confirmation step is required before executing. When filters are active, bulk actions only affect the filtered annotations (e.g., "Accept 3 of 12 pending?").

To act on only some of them, click **Select…** beside those buttons. Each pending annotation gets a checkbox; tick the ones you want (the box at the top ticks them all), then click **Accept** or **Dismiss** and confirm. A suggestion that can't be applied because its text has changed stays in the list, still ticked. **Done** leaves select mode.

### Exporting Comments

**Export** at the top of the annotations panel turns the document's comments into Markdown for someone who doesn't use Tandem. It is also **Export comments…** in the command palette (`Ctrl+Shift+P`), which is the way in when your cards are in the margin and the panel is hidden. It works without a license, and nothing goes to the AI.

The window shows exactly what will leave: each item in document order, with the text it is about, who wrote it, its replies and any suggested wording. It covers the whole document, whatever the panel's filter shows. **Copy** puts it on the clipboard. **Save as Markdown…** asks where to put the file, or downloads it in a browser.

- **Private notes** and private replies stay out until you tick them. They start ticked when the document has only notes, or when the AI features are off, because then notes are all you can write.
- **Highlights** stay out until you tick them. Items already accepted, declined or resolved are included until you untick them.
- Your items are signed with your display name (**Settings → General**), or "Reviewer" if you haven't set one.
- The saved file is an ordinary file. An AI that works in that folder can read it, private notes included.

### Solo / Tandem Mode

![The Solo / Tandem toggle, with Tandem selected](screenshots/10-solo-tandem-toggle.png)

The title bar includes a **Solo / Tandem** toggle (`Ctrl+Shift+M`).

- **Tandem** (default) — everything flows both ways: the AI's annotations appear as they arrive, and the comments and replies you write are visible to it.
- **Solo** — the comments and replies **you** author are withheld from the AI until you switch back. **Chat and document edits are not affected in either direction**: your chat messages still reach the AI, and it can still read the document, answer, and edit. Solo holds annotations and replies, not the conversation.

**Solo is a one-way hold, and it is worth knowing which way.** The half the server enforces is outbound: since v0.19.0 nothing you write reaches the AI while you are in Solo. Each held item shows an amber **Held** pill, and the status bar shows a running count of what is being withheld. Switching back to Tandem releases the whole set at once — the AI picks them up on its next check, and a one-time nudge wakes a push-connected session to look.

**Solo and Tandem are one setting for the whole app, so every open window shows the same mode.** If you have Tandem open in more than one window (the desktop app and a browser tab, say) and you switch modes in one, the others switch too. A window that opens or reconnects takes the mode the app is already in, as long as any window has set it since Tandem last started, even one you have since closed; it keeps the mode it last showed only if you switch modes in it before it finishes connecting. After Tandem restarts, the first window to reconnect keeps its mode and the rest follow it. When another window takes this one out of Solo, its held comments and replies are released for the AI to pick up on its next check, and their **Held** pills clear, but no nudge is sent and Tandem's own Claude is not started for them: only switching to Tandem yourself does that.

The inbound half is **cooperation, not enforcement**. Both `tandem_checkInbox` and `tandem_status` report the current mode, and Tandem's bundled skill asks the AI to hold off on new annotations while you are in Solo — but nothing hides an annotation it creates anyway, and the document text and your current selection stay readable to it throughout. Solo means "the AI won't hear from me", not "the AI can't see me". (#1779 is the issue that corrected this section; it is closed. The absence of an inbound mechanism is a design fact, not an open bug.)

If you would rather not see the annotation list at all while you write, **Settings → Panels & annotations → Hide side panel in Solo mode** (on by default) collapses the right rail whenever you enter Solo and restores it when you return to Tandem.

**Exactly what the Solo hold covers.** Held comments and replies are withheld from every surface that sends them to the AI:

| Surface | Held in Solo? |
|---|---|
| `tandem_checkInbox` (what Claude is told) | Yes |
| `tandem_getAnnotations` (Claude reading the annotation list) | Yes |
| Real-time push — the built-in Monitor watch, the plugin wake, the channel shim, and the wake-up Tandem sends its own Claude | Yes — annotation events only; chat messages always deliver |
| `tandem_exportAnnotations` (generating a review report) | Yes — the export reports how many items it withheld, so the report never reads as complete when it isn't. (This was previously exempt, on the reasoning that an export is an explicit "give everything" action. It isn't: only the AI can invoke this tool, so the "explicit action" was always the AI's, not yours. Your own export is [Exporting Comments](#exporting-comments), and it withholds nothing you tick.) |
| `tandem_getTextContent`, `tandem_getContext`, `tandem_search` | Not applicable — these return document text only, never annotation records |

Personal **notes** are private in both modes and are never surfaced to the AI through any tool ([ADR-027](decisions.md)).

Use **Solo** during focused writing to avoid interruption, or when you want to mark up a draft without the AI reacting to each comment. Switch to **Tandem** when you're ready — everything held is released at once.

## Chat

![Chat sidebar with messages](screenshots/02-chat-sidebar.png)

Toggle between the **Annotations** and **Chat** views using the tabs at the top of the side panel.

### Sending Messages

Type in the input box and press `Enter` to send. Messages go to your AI via the server.

A line under your latest message shows where it is: **waiting for your AI to pick it up** (after a few seconds, with how long it has waited; after two minutes it says **still waiting**), then **your AI has your message**, then **your AI is working on it** once it has said it is starting. The line goes away when the answer arrives, or after ten minutes either way.

While chat is set to a [local model](#local-models), the line reads **Sent to your local model**, then **Your local model is working on this…**. If no answer comes it says **Your local model stopped without answering.**, or **Tandem restarted while your local model was working on this.** if Tandem restarted mid-answer.

### Tandem's Claude in Chat

**Tandem's Claude** is a Claude Code session that Tandem runs in the background so it can answer your chat and comments. When Tandem is set up to run one, the chat panel's header has a button for it:

- **Turn off Tandem's Claude** while it is running. It stays off — including the next time Tandem starts — until you start it again.
- **Start Tandem's Claude** while it is off, waiting for its first Start, or stopped after being idle. Its conversation resumes where it left off.

![The chat panel twice: on the left with Start Tandem's Claude in its header and "→ Tandem's Claude (will start)" above the message box, on the right with Turn off Tandem's Claude while it runs](screenshots/27-chat-start-turn-off.png)

You don't have to press Start before writing, though. Sending a chat message — or replying to one of Claude's comments — while Tandem's Claude is stopped starts it to answer you (unless another AI is connected, which answers instead, or chat is set to a [local model](#local-models), which answers instead and never starts Tandem's Claude). While it starts, the line under your message reads "Starting Tandem's Claude… it will answer when it's ready", or "Claude is resuming… it will answer when it's back" if it had stopped for being idle. If it can't start, the line says "Tandem's Claude couldn't start, so your message hasn't been answered yet." and offers the fix, such as starting it again or checking your Claude sign-in.

When to start it, and whether it stops after a stretch of idle time, are set in [Settings → AI Assistant](#ai-assistant-settings).

#### Using OpenCode instead

The Tandem desktop app can run [OpenCode](https://opencode.ai) in the background in place of Claude. Install OpenCode 1.x or 2.x (on Windows with npm, 1.15.1 or newer; if npm left the install unfinished, Tandem [gives you the command that finishes it](troubleshooting.md#opencodes-npm-install-did-not-finish)), sign in to a model provider in it, then pick **OpenCode** under **Settings → AI Assistant → Assistant Tandem runs**. Tandem runs one assistant at a time, and picking Claude Code switches back.

- It answers comments, replies and chat by itself, as Tandem's Claude does. Solo holds back your comments and replies, not chat.
- It works only on documents that are open in Tandem. It can't run commands, browse the web or read other files.
- It reads, comments, replies and resolves comments without asking. Before it changes text, opens, saves, renames or closes a file, restores a backup, or removes a comment, a card in the chat panel shows what it wants to do, with **Allow once** and **Deny**. **Allow once** turns on when you have seen the whole request, so scroll to the end of a long one. A card nobody answers is denied after two minutes.
- A change you allowed is in the document, and [autosave](#saving) writes it to a Markdown (`.md`) or plain-text file within about a minute, like your own changes. Denying a later request to save doesn't stop that. To keep the change out of the file, take it out of the document again, or ask for it to be changed back. A `.pmd` file is different: it is written only when it is saved on purpose.
- What it reads goes to the model provider you set up in OpenCode, and OpenCode keeps its own history of it.
- Its **Start mode** is in the same place: automatic, on click, or off. It stops after 15 idle minutes and starts again when you write. Each start is a new conversation: it can read the chat and the comments again, but it doesn't remember its earlier thinking.
- OpenCode 1 downloads helper files the first time it starts, so that start can take several minutes. Leave it running until then.

An OpenCode you open yourself is separate from this one: the setup wizard connects it, and it keeps its own tools and permissions. By default it runs commands without asking. With the npm version of Tandem, this is the way to use OpenCode.

#### Using Codex instead

The desktop app can also run [OpenAI Codex](https://developers.openai.com/codex) in Claude's place. Install Codex and sign in to it, then pick **Codex** under **Settings → AI Assistant → Assistant Tandem runs**. It uses your Codex sign-in, so its work counts against that account's plan. It works as OpenCode does above: only on documents open in Tandem, with no commands and no other files, a card before it changes text or files, and the same start modes and idle stop. It needs Codex 0.165 or later.

A Codex you open yourself is separate from this one. Connect it with the setup wizard, and Tandem can wake it when you comment, reply or chat; the switch is under **Settings → AI Assistant → Codex**. If it stays quiet, see [Codex doesn't react to my comments](troubleshooting.md#codex-doesnt-react-to-my-comments).

#### The first hello

The first time Tandem's Claude starts on a new install, it says hello in the chat: a few sentences on what it can do here, and that it waits to be asked. If no hello arrives within about a minute, the chat shows "Tandem's Claude hasn't said hello", with the two usual causes: Claude Code isn't signed in (run `claude` in a terminal to sign in), or Claude isn't allowed to use Tandem's tools. A button offers to restart Tandem's Claude, or the relevant fix, once you've sorted that out. [Troubleshooting → Tandem's Claude didn't say hello](troubleshooting.md#tandems-claude-didnt-say-hello) has the details.

**No Claude Code yet?** If nothing Tandem can wake is answering your chat — for example, you have only Claude Desktop connected — the chat panel offers: "Answers here can come from Tandem's own Claude, as you send them. It isn't set up yet." It appears on an empty chat, or once a message has been left waiting. **Set up…** opens the setup wizard to install and connect Claude Code; **Not now** hides the offer until Tandem next starts. It never installs anything by itself, and it stays hidden while you are in Solo or while chat is set to a local model.

### Text Anchors

If you have text selected in the editor when you send a message, the selection is attached as a clickable anchor, whether the chat was already open or not. It shows above the message box while you write, and the × beside it takes it off the message. (Your AI can still look up what is selected in the document, until you click somewhere else in it.) A quote goes with one message: select again to attach it to another. Up to 10,000 characters go along as they are, 4,000 for a local model; your AI can read the rest of a longer one in the document. In the chat, the anchor quote shows a preview that expands on hover to reveal the full text. Clicking the anchor scrolls the editor back to that passage.

### Responses

Replies are rendered as Markdown in the chat panel. Your AI can respond to chat messages with text, annotations on the document, or both.

### Unread Badge

An unread badge appears on the Chat tab when a reply arrives while you're viewing the Annotations panel. Switch to Chat to clear it.

A reply counts as read only once you've seen it in the Tandem window you're using, so a reply that arrives while you're in another app still shows as unread when you come back. If you keep Tandem open beside other apps, the **I keep Tandem visible beside other apps** setting changes this: see [Reply Notifications](#reply-notifications).

### Reply Notifications

When your AI replies in chat (or in the thread of a comment you wrote) and Tandem isn't the window you're using, Tandem shows a notification, plays a sound and draws attention to itself. In the desktop app the taskbar icon flashes (Windows) or the dock icon bounces (macOS) until you switch back. In the browser, the tab title shows the number of unread replies. While you're using Tandem, each reply plays the sound and nothing else, at most once every 2 seconds. Several replies in quick succession count as one.

While you're away, you get at most one notification and one sound every 30 seconds. Replies that arrive during those 30 seconds are held back and announced together when the 30 seconds end, unless you've come back to Tandem or read them in another Tandem window by then.

Clicking a notification brings Tandem forward and opens chat on the document of the newest reply a notification announced. That holds when you click it in the first few seconds after switching back to Tandem, too. An old notification clicked from your notification centre long after you came back just opens chat.

On macOS, clicking opens chat for the first notification each time you step away; later notifications from the same time away may only bring Tandem forward. When you come back to Tandem, it clears its notifications from Notification Centre.

The "working on it" message your AI sends before starting longer work doesn't notify. The answer that follows does. A local model's reply notifies when it is complete, not when its first words appear.

![Settings open on the Notifications page: the browser's permission status, Show a notification, the notification content, the tab-title count, the sound and volume, and Send a test notification](screenshots/22-settings-notifications.png)

Change any of this under **Settings → Notifications**:

- **Show a notification** — on by default. In the browser, notifications also need your browser's permission. Tandem asks only when you click **Allow notifications** on this page, or turn the setting on. With it off, you still hear the sound, at the same limit of once every 30 seconds while you're away.
- **Notification content** — what the notification says: *Generic* (who replied, such as "Claude replied"), *Document name* (the default, "Claude replied in report.md"), or *Message preview* (adds the start of the reply). Notifications can appear on your lock screen, so the reply text is off unless you choose it. A reply from a [local model](#local-models) reads "Your local model replied" (or "Your local model sent N replies"), never the model's name, and a batch mixing both reads "N new replies".
- **Flash the taskbar icon until you switch to Tandem** (desktop) / **Show the unread count in the tab title** (browser).
- **I keep Tandem visible beside other apps** — off by default. When it's on, replies count as read whenever Tandem is open on screen with chat showing, even behind other windows, and Tandem treats that window as the one you're using: you hear the sound but get no notification, flash or title count while it's on screen.
- **Sound** — one of nine short phrases played on recorded instruments (Marimba and glockenspiel; Harp and glockenspiel; Piano and vibraphone; Vibes over low marimba, the default; Glockenspiel hands off to vibes; Balafon and hand chimes; Xylophone tap into chimes; Harp, vibes and glockenspiel; Hand chimes over low harp) or None, with a **Preview** button and a volume slider. If you had picked one of the older sounds (Chime, Bell, Pop or Ping), you now hear the default until you choose another. If a sound can't be loaded, Settings says so under the list. One hidden color scheme has sounds of its own, which replace this one while they are on; None, or this volume at 0, keeps replies silent there too.
- **Send a test notification** — check that notifications reach you. Clicking the test notification only brings Tandem forward.

In the browser, a reply that arrives before your first click or keypress in the Tandem tab plays no sound, because browsers block audio until you interact with the page; the notification and the title count still appear. In the desktop app, whether notifications appear at all is up to your operating system's notification settings, such as Focus Assist or Do Not Disturb. A desktop app hidden to the tray has no taskbar icon to flash, so you get the notification and sound only. If several Tandem windows are open, the one you're using plays the sound; with **I keep Tandem visible beside other apps** on, every window that counts as in use plays it, so two visible windows both chime. A window you're not using stays quiet once the reply has been read in another window.

## Local models

Tandem can use a model running on your own computer or on another machine on your local network (LAN) to answer chat instead of the assistant you connect. It is optional: chat stays set to **Connected assistant** until you choose otherwise.

**What you need.** A model server on this computer or your local network that offers the OpenAI-compatible chat API and supports tool calling, such as Ollama, LM Studio or llama.cpp, with a model loaded. Tandem does not download models. Tandem recommends no model: use any local model; results depend on the model, and smaller models answer less reliably.

**Adding one.** In Settings → **Models & chat**, choose **+ Add model** (**Add your first model** while the list is empty). Ollama and LM Studio come with their usual address filled in; for llama.cpp, another server, or a server on another machine on your LAN, enter its address and port. In **Model ID**, enter the model's name exactly as your server lists it. The address must be a plain `http://` URL on this computer (`127.0.0.1`, `localhost` or `[::1]`) or a numeric private LAN IP address (`10.x.x.x`, `172.16–31.x.x`, `192.168.x.x`, or IPv6 ULA `[fc00::]`/`[fd00::]`) — hostnames and `.local` names are not accepted. Note that Ollama binds to `127.0.0.1` by default, so a LAN server needs `OLLAMA_HOST=0.0.0.0` (and its firewall port open), on macOS 15+ the desktop app needs **Local Network** permission (**System Settings → Privacy & Security → Local Network**; for the npm install, see [Troubleshooting](troubleshooting.md)), and LAN requests travel over unencrypted HTTP. A model is used only when it is switched **On**: the one marked **Default** is used, and if it is switched Off no model is used, even when another is On; with none marked, a sole model that is On is used. In the browser version, open Tandem at its 127.0.0.1 address to change models: a `localhost` page cannot. A cloud model (Anthropic, OpenAI or Gemini) saved by an earlier version stays in the list marked "This provider can't be used in Tandem."; you can view or delete it.

![Settings open on the Models & chat page, listing one local model switched On and marked Default, with the Who answers your chat choice above it](screenshots/23-settings-models.png)

*Settings → Models & chat: your local models, which one is the Default, and who answers your chat.*

**Choosing it for chat.** **Who answers your chat** has two choices. **Connected assistant** is an app you connect, or the assistant Tandem runs for you: which one that is, Claude Code, OpenCode or Codex, is set under [AI Assistant](#ai-assistant-settings). It says where chat goes, not that anything is connected. To use your own model, choose **Local model**; after you add your first local model, Tandem also offers **Use it for chat**. If no local model can be used (none On, several On and none marked Default, your Default switched Off or an older cloud model, or its Endpoint missing or not accepted), Settings says so under that choice and your messages get a note saying what to fix: turn a local model On and mark it Default, or set chat back to **Connected assistant**. A local model needs an open document to answer.

While chat is set to a local model, the title bar shows a chip with the model's name ("Local model" if it has none); click it to open Settings → Models & chat. The status bar's AI label reads **Chat: your local model** (see [Status Bar](#status-bar)).

![The title bar showing a chip that names the local model answering chat](screenshots/24-titlebar-model-chip.png)

*The title-bar chip shows which local model is answering your chat.*

**What Claude still sees.** While a local model answers chat, Tandem stops handing Claude your chat messages and the changes you make. Tandem only stops handing them over: a Claude session that is already connected can still read your document and its comments (the local model's included) if it asks, and finish the step it is on. Tandem also stops the OpenCode or Codex it runs, and starts no assistant, until you switch back. Choose **Connected assistant** to switch back. A comment you sent to Claude meanwhile (and a note only if you sent it to Claude) waits for Claude, or for OpenCode or Codex if that is what Tandem runs, and its card shows **Waiting** until you switch back: it is delivered when Claude next looks, once chat is back on **Connected assistant**, Solo mode is off, the document is open and a Claude session is running; Tandem does not start a Claude for it in every case. Chat messages from that time are not handed to Claude afterwards, though a Claude session with file access on this computer can still read Tandem's own files.

**Comments and suggestions (experimental).** By default a local model only chats. Turn on **Let local models comment and suggest changes** to let it add comments (its card shows the model's name), reply in comment threads that Claude or a local model started (and in your shared comments, never in a private note or private comment), and suggest replacements, which change your text only when you accept them. It does this in Tandem mode only. Review every suggestion.

**What is sent.** For a local model, Tandem sends your document's text only to the Endpoint address you enter. The model server at that address may pass it on.

**Notices about your settings.** Tandem tells you when a request from outside its own window switches local-model commenting on or changes the model that answers chat, and when it finds at start-up that those settings changed while it wasn't running. Some changes are not detected ([security.md](security.md#open-findings), #2410). If an earlier version saved a local model, Tandem names it once, the first time this version starts.

**A server that asks for an API key.** LM Studio, for one, can be set to require one. Enter it under **API key (optional)** when you add or edit the model, and Tandem sends it with each request to that address and nowhere else. The key is kept on this computer in a file only your account can read, without encryption ([Data locations](data-locations.md#app-data-directory)). To a server on your network it travels unencrypted, like the rest of the request.

**When a reply fails,** Tandem says why it thinks it did: the server is not running, the model name is wrong, or the model may not support tools. You can also set chat back to **Connected assistant** and send the message again: a message the local model failed to answer is never handed to Claude.

**Reasoning.** Some models write out their reasoning before the answer. Tandem hides reasoning marked with `<think>` tags. If the server drops the opening tag, you see the reasoning while it is written, and the answer replaces it.

**Licence.** A local model counts as an AI feature under Tandem's licence, so after the free trial it needs a licence key, as Claude does; without one, Tandem stays a full editor with no AI.

## Settings

Everything lives in one window, opened with `Ctrl+,` or from the brand menu. Its pages are listed down the side in three groups. In a narrow window the list folds away behind the button at the top left.

**Find a setting**, at the top, searches every page. Type what you'd call it ("bigger text", "stop sounds", "log in") and the matches appear underneath, each with the page it's on; press `Enter` for the first one, or `Tab` past **Clear** to move through them. You land on the section, and nothing changes until you change it. A match that needs something first says so, such as "Requires Claude Code". The search covers the names of settings, not what you've put in them.

![The Settings window open on the AI Assistant page](screenshots/09-settings-modal.png)

**Preferences**

| Page | What's there |
|------|--------------|
| **General** | Your display name, the default folder for Open and Save As, and starting Tandem at login (desktop app only) |
| **Appearance** | Theme, accent color, spacing, and whether document tabs are all the same width |
| **Editor** | Document text (size, font, line width, and a font for each file type), the two toolbars, typing help, Markdown display and the scrollbar: see [Editor settings](#editor-settings) |
| **Panels & annotations** | Which tab the side panel starts on, how closed panels open, hiding the side panel in Solo mode, cards in the margins, and which marks show in the text |
| **Accessibility** | High contrast, reduced motion, and pattern fills for annotations |
| **Notifications** | Reply notifications, what they say, what happens while you're away, and the reply sound: see [Reply Notifications](#reply-notifications) |
| **Shortcuts** | **Customize shortcuts**, with click-to-record remapping (22 app-level shortcuts), per-row reset and a reset-all, then **Fixed shortcuts**, which can't be changed: text formatting, undo/redo, heading levels, tab jumps and the help key |

**AI**

| Page | What's there |
|------|--------------|
| **AI Assistant** | Connecting an AI app, how long before AI notices selected text, and the assistant Tandem runs for you: see [AI Assistant settings](#ai-assistant-settings) |
| **Models & chat** | Who answers your chat, your local models, and whether local models may comment and suggest changes: see [Local models](#local-models) |

**System & help**

| Page | What's there |
|------|--------------|
| **Server** | Whether this window is connected to the Tandem server, **Restart server** (desktop app only), the connection details, and an **Advanced settings** section with how long the connection can be down before the [connection warning](#server-unavailable-or-weve-lost-the-connection-to-the-tandem-server) appears, the reconnect strategy and token rotation |
| **License** | License status, **Buy a license** (the main button while you have no license), a field to activate a key you've been sent, the license terms and, once a license is installed, **Remove license**, which asks first and deletes it from this device only |
| **Help & about** | The version and changelog, documentation, the tutorial, diagnostics, and app details: see [Help & about](#help--about) |

Many sections end with a link to a related one on another page. The bottom of the list shows whether this window is in sync with the Tandem server: **Sync connected**, **Sync reconnecting…** or **Sync offline**. It doesn't tell you whether an AI is connected; the status bar does.

### Editor settings

- **Text size** and **Editor font** — Small, Medium or Large, or one step at a time with **Smaller** and **Larger** (12 to 28 px), in Sans-serif, Serif or Monospace. They change how the formatted editor reads, not the file.
- **Line width** — Narrow, Comfortable, Wide, or Full (fills the editor; while annotation cards show in the margins it stops short of that, so that the cards stand next to the text). A fixed width keeps lines readable no matter which panels are open, and grows with text larger than Medium where there is room (a `.pmd` file keeps its page width). The formatting bar's **Display** menu sets the text size and line width too.
- **Font by file type** — Overrides the editor font per format (`.md`, `.html`, `.txt`). Anything you don't set falls back to the editor font; **Reset to defaults** clears every override at once.
- **Show formatting bar** — The bar that stays above the document. `Ctrl+Alt+F` turns it on and off.
- **Show toolbar when I select text** — The [selection popup](#selection-popup). On by default. With it off, `Ctrl+Alt+M` (comment on selection) also stops working, and Tandem tells you so when you press it.
- **Spellcheck** — Shows spelling underlines. On by default.
- **Smart typography** — Converts straight quotes, dashes, and `...` to typographic characters as you type. Opt-in.
- **Show raw Markdown in the formatted editor** — Reveals footnotes, reference-style links, and inline HTML that Tandem keeps as raw source. When hidden they stay in the file and always save; only the on-screen markers are hidden.
- **Show line breaks inside paragraphs** — Some Markdown files break their paragraphs into short lines. Off (the default), Tandem joins those lines to fill the page, as GitHub does; on, each line shows as it is in the file. The file itself is unchanged either way, and a real line break (Shift+Enter) always shows.
- **Wrap long lines in Markdown source** — In the Markdown source view (`Ctrl+Shift+E`), long paragraphs wrap to the width of the view instead of scrolling sideways. Off by default; the file itself is unchanged either way.
- **Use the slim scrollbar** — The slim thumb at the document's right edge. Turn it off for your system's standard scrollbar.

### The default folder

**Settings → General → Default folder for Open and Save As** is where both windows start in the desktop app. Leave it blank to start in Claude's working folder, then your home folder. **Choose…** opens a folder picker; in the browser you type the path, and browser Save As is a download that ignores this setting.

### Margin cards

**Settings → Panels & annotations → Show annotations in the margins** puts annotation cards beside the text they refer to; see [Keyboard Review](#keyboard-review). Off by default. Under it, **Hide margin cards when the side panel is pinned open** (on by default) hides both margins while the Annotations or Chat panel is pinned open; a panel that slides out over the editor without being pinned doesn't count. It is greyed out while the margin cards are off.

### AI Assistant settings

- **Connect an app** — Sets up Claude Code, Claude Desktop, OpenCode or Codex with the integration wizard (**Open integration wizard…** / **Reopen integration wizard…**). Links there jump to the sections below.
- **Assistant Tandem runs** — Which assistant Tandem runs in the background: Claude Code (the default), OpenCode or Codex. See [Using OpenCode instead](#using-opencode-instead) and [Using Codex instead](#using-codex-instead). When OpenCode or Codex is chosen, **OpenCode startup** or **Codex startup** below it sets when it starts and stops.
- **Tandem's Claude** — the Claude Code session Tandem runs in the background to answer your chat and comments (see [Tandem's Claude in chat](#tandems-claude-in-chat)):
  - *When should it start?* **Start automatically** (the default — when Tandem starts), **Wait until I click Start** (from the status bar or the chat panel), or **Off** (Tandem doesn't run its own Claude; choosing Off stops it now).
  - *How long should it run?* **Keep it running in the background** (the default), or **Stop it when it has been idle** for a number of minutes you choose (30 by default, 1 to 1440). The idle time counts from the end of its last turn, so it never stops in the middle of one, and an idle stop keeps its conversation for the next start.
  - *What may it do without a safety check?* This appears only when Claude Code's own safety check isn't available, or while the choice is on. Without the check, Tandem's Claude can comment but not edit. **Let it edit and save without the check** lifts that for documents that are open in Tandem; read [the risk](troubleshooting.md#claude-can-comment-but-not-edit) first.
  - If Claude Code has moved to a different account, this section asks whether to carry on or start fresh ([why](troubleshooting.md#tandems-claude-stopped-because-of-a-different-account)).

  ![Settings → AI Assistant scrolled to the Tandem's Claude section, set to Wait until I click Start and Keep it running in the background](screenshots/25-settings-tandems-claude.png)
- **Claude working folder** — The folder Tandem's Claude starts in, from its next start. Empty means your home folder. Type a path and click **Save**, use **Choose folder…** in the desktop app, or **Reset to default**. **Relaunch Claude in this folder**, in the command palette, moves Tandem's Claude to the open document's folder at once. If you go to another page with a path you haven't saved, Tandem asks whether to keep editing or discard it. Closing Settings discards it.
- **How long before AI notices selected text** — How long you must hold a selection still, from 0.5 to 3 seconds (1 second by default).
- **Real-time updates** — How a Claude Code session you started yourself hears about your comments as they happen, including the Tandem plugin's install commands with a Copy button. See [Real-Time Push](#real-time-push-recommended).
- **Codex** — **Wake Codex when I comment, reply or chat**: whether Tandem wakes a Codex session you opened yourself. On by default; each wake starts a Codex turn, which counts against the plan of the account Codex is signed in with.

The Tandem's Claude, Claude working folder and Real-time updates sections appear once Claude Code has been set up through the wizard; until then the page shows **Set up an AI app** with a **Connect AI…** button, and a link to one of those sections says what it needs.

### Help & about

- **Changelog** — Opens the release notes, read-only.
- **View documentation** — Opens this guide.
- **Replay tutorial** — Puts `welcome.md` back to the text Tandem shipped, opens it, and runs the first-launch tutorial again, with Claude's tutorial comments waiting for review once more. Your edited copy is kept first in Version history (command palette: "Version history: restore a backup…"); if it can't be kept, the text is left as it is. Your own tutorial note and highlight are left as you made them; one you deleted comes back.
- **Copy diagnostics** — Puts a plain-text report about this install on the clipboard. The desktop app also has **Open log folder**.
- **Report a bug** — Opens a new GitHub issue in your browser, with diagnostics filled in where Tandem can gather them. The issue is public, so read it before you submit.

The editor is free, for personal use and individual self-hosting. The AI features (an AI working in your documents, chat, and local models) are free for the first 14 days, then need a one-time license key, which you buy and activate on the **License** page; without one, the editor keeps working and your documents are unaffected. The license terms are on the same page: **Read license terms** opens them in the desktop app, and other installs show where the file is.

If your settings were saved by a newer version of Tandem, a banner at the top of Settings says "Some preferences were saved by a newer Tandem. Those controls are read-only here." You can still see those preferences, but this version can't change them.

## Keyboard Shortcuts

Press `?` to open the in-app shortcuts reference at any time. It shows your current bindings, though it leaves a few shortcuts out (see [Help Modal](#help-modal)); **Settings → Shortcuts** lists every remappable one. Twenty-two app-level shortcuts are remappable in **Settings → Shortcuts** (click-to-record); the rest — including text formatting, undo/redo, heading levels, find, tab switching and `?` itself — are fixed. The defaults are listed below.

### Editor

| Shortcut | Action |
|----------|--------|
| `Ctrl+B` | Bold |
| `Ctrl+I` | Italic |
| `Ctrl+U` | Underline |
| `Ctrl+Shift+X` | Strikethrough |
| `Ctrl+.` | Superscript |
| `Ctrl+Shift+H` | Put `==` around the selected words in a Markdown file, or take it off (see [Highlighted words](#highlighted-words)) |
| `Ctrl+E` | Inline code |
| `Ctrl+Alt+C` | Code block |
| `Ctrl+K` | Add a link |
| `Alt+Enter` | Follow the link at the caret |
| `Ctrl+Shift+B` | Blockquote |
| `Ctrl+Z` | Undo |
| `Ctrl+Y` or `Ctrl+Shift+Z` | Redo |
| `Ctrl+S` | Save document |
| `Ctrl+Shift+S` | Save As (e.g. promote a scratchpad to a file) |
| `Ctrl+Alt+1`–`Ctrl+Alt+6` | Heading 1–6 |
| `Ctrl+Alt+0` | Back to ordinary text |
| `Ctrl+Shift+7` / `Ctrl+Shift+8` | Numbered list / bulleted list |
| `Ctrl+Shift+V` | Paste as plain text |
| `Ctrl+F` | Find / replace |
| `Ctrl+Shift+F` | Find in open tabs |
| `Ctrl+G` | Find next match |
| `Ctrl+Shift+G` | Find previous match |
| `Alt+L` | Select containing block |
| `Ctrl+Shift+E` | View / exit Markdown source |

> **Note:** Undo and redo run off the CRDT's own undo history rather than the editor's, so they work while you and your AI are both in the document. The persistent formatting bar has buttons for both, and the desktop app's document right-click menu offers them too.

### Annotations & Review

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` | Accept selected (or first pending) annotation |
| `Ctrl+Shift+Enter` | Dismiss selected (or first pending) annotation |
| `Alt+]` | Next annotation |
| `Alt+[` | Previous annotation |
| `Ctrl+Alt+M` | Comment on current selection |
| `Ctrl+Alt+A` | Toggle authorship colors |
| `Escape` | Deselect annotation / close overlays |

### Navigation & General

![The command palette with "annotation" typed, listing the matching annotation commands and their shortcuts](screenshots/19-command-palette.png)

| Shortcut | Action |
|----------|--------|
| `Ctrl+Shift+P` | Command palette |
| `Ctrl+N` | New scratchpad |
| `Ctrl+O` | Open file |
| `Ctrl+T` | New-tab menu (recent files / browse) |
| `Ctrl+W` | Close tab |
| `Ctrl+Alt+T` | Reopen closed tab |
| `Ctrl+1`–`Ctrl+9` | Jump to tab 1–9 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `F2` | Rename the active tab's file |
| `Alt+Left` / `Alt+Right` | Reorder the focused tab |
| `Alt+Shift+Left` / `Alt+Shift+Right` | Toggle the outline panel / the Annotations + Chat panel |
| `Ctrl+Alt+F` | Show / hide the formatting bar |
| `Ctrl+Shift+.` / `Ctrl+Shift+,` | Larger / smaller text in the editor. Markdown source and a `.pmd` file's laid-out pages keep their own size. On a French keyboard, these take the keys of superscript and `Ctrl+/` until you change them |
| `Ctrl+Shift+M` | Toggle Solo / Tandem mode |
| `Ctrl+Shift+J` | Focus chat |
| `Ctrl+,` | Settings |
| `Enter` | Send message (chat panel) |
| `?` or `Ctrl+/` | Show/hide keyboard shortcuts |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0`, or `Ctrl` + scroll | Zoom in / out / reset (desktop app; in a browser, its own zoom keys do the same). On a keyboard where `-` is on a number key, such as French, use the number pad's `-`, the scroll wheel or the **Display** menu to zoom out |

> **On Hungarian, Czech, Slovak, Croatian, Slovenian, Bosnian and Serbian (Latin) keyboards, `AltGr+F` types `[`.** Windows (and some Linux setups) report AltGr as `Ctrl+Alt`, so Tandem ignores `Ctrl+Alt+F` when the browser flags the press as AltGr. If `[` still toggles the formatting bar instead of typing, remap **Toggle formatting bar** in **Settings → Shortcuts**.

> **In the browser build, `Ctrl+N`, `Ctrl+T` and `Ctrl+W` belong to the browser** — it opens a window, opens a tab, or closes your Tandem tab before the page ever sees the key. Use the **+** button in the tab bar and the command palette (`Ctrl+Shift+P`) instead, or remap New Scratchpad, New tab menu and Close active tab in **Settings → Shortcuts**. The desktop app owns its own window, so all three work there.

## Working with Claude Code

Tandem connects to Claude Code through MCP (Model Context Protocol). Claude gets Tandem's full MCP tool surface for reading documents, creating annotations, searching text, managing files, and communicating with you.

### Connection

Start the Tandem server first (`tandem` for global install, or `npm run dev:standalone` for development). Then start Claude Code. Claude's tools become available via the MCP configuration written by the integration wizard (or `tandem setup --apply` for a scripted setup), or `.mcp.json` (development).

**Desktop app:** The server is already running. On first run the integration wizard configures Claude Code; once connected, your `tandem_*` tools are available immediately. You can re-open the wizard any time from the tray "Setup AI Assistant" item or Settings. Skip to [Real-Time Push](#real-time-push-recommended) if you want Claude to react to your comments and chat messages on its own, without waiting to be asked.

Claude can check the connection with `tandem_status`, which reports open documents, connection state, and your current mode (Solo or Tandem).

### Real-Time Push (Recommended)

Your chat messages, the comments and replies you write, and your accepts, dismisses and edits of annotations can push to Claude in real time rather than waiting for it to poll (in Solo, only chat messages are pushed — see [Solo / Tandem Mode](#solo--tandem-mode)). A text selection isn't pushed on its own; it travels with your next chat message. Sessions Tandem launches for you already get this and need no setup. In a session you start yourself, first Tandem use runs the bundled skill; on the first Tandem response that returns a wake-stream address — `tandem_open`, `tandem_scratchpad` or a read-mode `tandem_status` — the skill automatically arms one [built-in Monitor watch](glossary.md#wake-watch) using it. Claude Code ends each watch after at most 30 minutes, and the skill re-arms it when that happens, which costs one short turn every 30 minutes while the session is idle.

The **built-in Monitor watch** needs no installation or flag and lasts only for that session. It requires a Claude Code account where Monitor is enabled and, on Windows, Git Bash. It also follows your own permission rules: a Claude Code permission rule that denies every Bash command (`Bash` or `Bash(*)`) removes the tool, and one that asks about every Bash command makes Claude Code prompt you each time the watch starts, which can be every 30 minutes (the plugin below isn't affected). Asking Claude to watch is recovery if the automatic attempt was skipped or the watch ended (for example after Tandem restarted), not a required setup step.

The **Tandem plugin** also needs no flag, no Monitor tool and no Git Bash. Install it once and every `claude` you start afterwards picks it up, though it begins listening only after Claude's first successful use of a Tandem tool in that session. Ask for Tandem by name and it starts; a session that has never heard of Tandem is not listening yet. Its [wake](glossary.md#plugin-wake) needs Claude Code 2.1.333 or newer, wakes Claude at most 60 times an hour, and stops 12 hours after you last wrote in that session. The plugin's tools need Node.js, so start `claude` from a terminal, where it can find it.

The **channel flag** is the third route. It drives the [channel shim](glossary.md#channel-shim), which is not registered by default: register it once with `tandem setup --apply --with-channel-shim` (the desktop app does not install the `tandem` command, so a desktop-only user needs the npm install for this; see [Troubleshooting](troubleshooting.md#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened)). The flag itself must be present on every session:

```bash
claude --dangerously-load-development-channels server:tandem-channel
```

Choose one setup route where possible. A session with the plugin and built-in Monitor available may start both automatically on first Tandem use. Wakes carry no message content and the inbox de-duplicates what Claude reads, but the overlap can waste a turn; if doubled wakes make it visible, ask Claude to stop the built-in watch with `TaskStop`. The channel flag is Claude Code's marker for unstable APIs; it stays necessary for this transport regardless of how the Channels API matures, because the allowlist that would make it optional covers plugins only and `tandem-channel` is a plain MCP server. It also has no effect outside an interactive session.

### Polling Remains Authoritative

[Push](glossary.md#push-and-pull) wakes an idle Claude, but it can be dropped or rate-limited and never carries the message itself. Claude should keep calling `tandem_checkInbox` during active work. If no push route is available and you want periodic checks while otherwise idle, use the `/loop` skill in Claude Code:

```
/loop 30s check tandem inbox and respond to any new messages
```

This polls every 30 seconds. Token cost is minimal when there are no new messages.

### The Communication Loop

Two tools form the core of how Claude and the user communicate:

- **`tandem_checkInbox`** — Claude calls this to see user actions: chat messages, annotation accepts/dismisses, text selections, and document switches. Returns everything since the last check.
- **`tandem_reply`** — Claude sends a chat message back to the user. Appears in the Chat panel.

Real-time push is a best-effort wake signal, not the authority on what Claude sees. Wakes can be dropped or rate-limited and carry no message content, so Claude still polls `tandem_checkInbox`; that inbox remains authoritative and de-duplicates items already pushed.

### Session Handoff

**What persists** across server restarts:
- Document content (Y.Doc state)
- All annotations (stored alongside Y.Doc in session files)
- File paths, formats, and metadata

**What doesn't persist:**
- Claude's awareness state (status text, focus paragraph)
- User awareness state (selection, typing indicator)

**How a new Claude session picks up:**
1. Call `tandem_status()` to see open documents
2. Call `tandem_listDocuments()` for details
3. Call `tandem_getOutline()` on the active document to orient
4. Call `tandem_getAnnotations()` to see existing annotation state
5. Continue where the previous session left off

Previously-open documents are auto-restored when the server starts — no manual `tandem_open` needed.

### Further Reading

- [MCP Tool Reference](mcp-tools.md) — Full documentation for all MCP tools
- [Workflows](workflows.md) — Advanced Claude Code patterns: cross-referencing documents, multi-model collaboration, RFP drafting, session handoff details
- [Architecture](architecture.md) — System design, coordinate systems, data flows

## Troubleshooting

### "Server unavailable" or "We've lost the connection to the Tandem server"

The editor can't reach the Tandem server. Two messages say so:

- **With no document open**, after 3 seconds the empty editor shows **Server unavailable**: "Tandem can't reach its sync server. Make sure it's running locally.", with **Retry** and **Open settings**.
- **Whether or not a document is open**, a banner across the top says "We've lost the connection to the Tandem server. Please check that it's still running.", with **Retry now**. It appears once the connection has been down for 30 seconds; change that under **Settings → Server → Advanced settings → Show a connection warning after** (5 to 120 seconds). Dismiss it with its ×; it comes back the next time the connection drops. Meanwhile the status bar shows the reconnect attempts, and Tandem keeps retrying on its own.

![The connection-lost banner across the top of the editor, with Retry now and its dismiss ×, and the status bar reading "Disconnected — check that the server is running"](screenshots/26-connection-lost.png)

Make sure the server is running:
- **Desktop app:** check the system tray — see [Desktop app: server won't start](#desktop-app-server-wont-start)
- **Global install:** Run `tandem` in a terminal
- **Development:** Run `npm run dev:standalone`

If the server was restarted, refresh the page.

### Annotations not appearing

Check the connection indicator in the status bar. If it shows "Reconnecting...", the WebSocket connection dropped — it will auto-reconnect. Comments you add or change until then are marked **Not saved yet**. Keep the window open: they are sent once it reconnects, and reloading the window, closing its browser tab or quitting the desktop app before that loses them. Tandem asks you first, except when you quit the desktop app.

If connected but annotations still aren't showing, check your **mode** in the title bar. **Solo** does not hide anything Claude creates, but it does hide the right rail by default, and Claude is asked to hold off on new annotations while you are in it — so the usual symptom is "nothing new is arriving". Switch to **Tandem** and the comments you wrote in Solo are released to Claude at the same time.

If the annotations are there but anchored to the wrong text, that is a re-anchoring problem rather than a sync one — **Settings → Help & about → Copy diagnostics** and [file an issue](https://github.com/bloknayrb/tandem/issues) with the report attached.

### Document won't load

Verify the file path exists and is readable. The server logs (terminal where you started Tandem) will show errors for missing files or permission issues.

### Claude isn't responding

If you sent a chat message or left a comment and Claude did nothing, start with [I sent a chat message (or left a comment) and nothing happened](troubleshooting.md#i-sent-a-chat-message-or-left-a-comment-and-nothing-happened): it explains what the status bar's AI label means and walks through the real-time routes.

Make sure Claude Code is running and connected. Check `tandem_status` from Claude Code — if it returns an error, Claude can't reach the server. Start Tandem if it is closed, then ask again: Claude Code normally reconnects on its next Tandem call, which can take up to half a minute. If it still fails, or you just updated the desktop app on Windows, run `/mcp` in Claude Code. If Claude was watching for your comments and chat before Tandem restarted, ask it to watch again.

If using channels, the server must be running before Claude Code starts. If you restarted the server, restart Claude Code or run `/mcp`. Channel timeout messages such as `/api/events timed out after 10000ms`, `SSE inactivity timeout`, or `/api/channel-reply timed out after 5000ms` mean the server accepted a connection but stopped responding; restart Tandem and reconnect Claude.

For server-side and MCP troubleshooting, see [troubleshooting.md](troubleshooting.md).

### Desktop app: server won't start

The desktop app runs the server as a background sidecar process. Check the system tray — if Tandem's icon is there, the server is running. If the icon is missing or the app shows an error dialog, the sidecar failed to start (port conflict, missing resources, or crash). The error dialog offers **Retry Server Start**; Settings → Server → **Restart server** does the same thing later. For persistent issues, open **Settings → Help & about → Open log folder** and read `tandem.log` — see [troubleshooting → Reading server logs](troubleshooting.md#reading-server-logs).

## Related

- [Using Tandem map](maps/using-tandem.md): everything else about writing and reviewing in Tandem.
- [Workflows](workflows.md): worked examples of a review, a multi-document check and a draft, with the MCP calls Claude makes.
- [Troubleshooting](troubleshooting.md): the full list of problems and fixes, beyond the short one above.
- [Configuration](configuration.md): environment variables, the app-data folders and start at login.
- [Integrations](integrations.md): connecting an AI client other than Claude Code.
- [MCP tool reference](mcp-tools.md): every tool Claude can call on your documents.
- [Glossary](glossary.md): Solo mode, notes, suggestions and the other terms this guide uses.
- [ADR-027](decisions.md#adr-027-annotation-system-redesign--audience-based-model): why notes stay private from the AI.
