import { Extension, type Editor as TiptapEditor } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { linePosition } from "../../context-menu/menu-position";
import {
  filterSlashCommands,
  findSlashCommandMatch,
  type SlashCommandIcon,
  type SlashCommandItem,
} from "./commands";
import { isSlashMenuSuppressed } from "./suppression";

const SVG_NS = "http://www.w3.org/2000/svg";

interface ActiveSlashCommand {
  from: number;
  to: number;
  query: string;
  /** The rows the query leaves, in this document's format. */
  items: SlashCommandItem[];
  selectedIndex: number;
}

interface SlashCommandPluginState {
  active: ActiveSlashCommand | null;
  dismissedKey: string | null;
}

interface SlashCommandMeta {
  type: "select" | "close";
  selectedIndex?: number;
}

export interface SlashCommandOptions {
  onOpenChange?: (open: boolean) => void;
  /** Live, like the editor's other format getters: Save-As changes the format in place. */
  getFormat?: () => string | undefined;
}

export const slashCommandPluginKey = new PluginKey<SlashCommandPluginState>("tandemSlashCommand");

function activeKey(active: ActiveSlashCommand): string {
  return `${active.from}:${active.to}:${active.query}`;
}

/**
 * True when `tr` represents the user *typing* text that ends at the caret --
 * i.e. an insertion (not a caret move, paste/drop, or remote sync) whose
 * inserted run terminates exactly at the resulting selection head.
 *
 * Used to gate slash-menu *opening* (#998): a bare caret move/click that merely
 * lands after a pre-existing "/" must NOT re-open the menu -- only typing the
 * "/" (or query chars while already open) may. Mirrors the local-vs-remote
 * discrimination in `authorship.ts` — y-prosemirror tags remote/MCP syncs with
 * `ySyncPluginKey`, which is the same thing the literal `"y-sync$"` used to
 * name here (a `PluginKey` stringifies to `name + "$"`). The imported key is
 * the one both sites now use; the literal was only correct for as long as
 * y-prosemirror's remained the FIRST `PluginKey("y-sync")` constructed.
 */
function isTypedInsertionAtCaret(tr: Transaction): boolean {
  // Selection-only transactions (click, arrow keys) never open the menu.
  if (!tr.docChanged) return false;
  // Remote collaborative / MCP-driven syncs are not local typing.
  if (tr.getMeta(ySyncPluginKey)) return false;
  // Clipboard paste / drag-drop are explicit UI events, not typing.
  const uiEvent = tr.getMeta("uiEvent");
  if (uiEvent === "paste" || uiEvent === "drop" || tr.getMeta("paste")) return false;

  const caret = tr.selection.from;
  let typedAtCaret = false;
  // Iterate the mapping's own maps (NOT tr.steps -- different index spaces): the
  // map-index `i` is what tr.mapping.slice() is keyed on. Map each inserted-run
  // end forward through the remaining maps with LEFT bias (-1) so a later
  // same-position step (input rule / IME finalize) can't push it past the caret.
  tr.mapping.maps.forEach((map, i) => {
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      if (newEnd <= newStart) return; // nothing inserted by this map
      const finalEnd = tr.mapping.slice(i + 1).map(newEnd, -1);
      if (finalEnd === caret) typedAtCaret = true;
    });
  });
  return typedAtCaret;
}

function resolveActiveSlashCommand(
  state: EditorState,
  selectedIndex: number,
  format: string | undefined,
): ActiveSlashCommand | null {
  // D10 suppression: never activate while a competing UI surface is mounted.
  // Probing the DOM here keeps the rule centralized -- both initial activation
  // and every subsequent keystroke pass through this function.
  if (isSlashMenuSuppressed()) return null;

  const { selection } = state;
  if (!selection.empty) return null;

  const $from = selection.$from;
  // A "/" inside a code block is literal text (a path, a regex, a URL) and Enter
  // there means a newline, not a block conversion. Same exemption
  // `PlaintextBreaksExtension#splitInsteadOfBreak` uses, for the same reason.
  // It belongs HERE rather than in the plugin's Enter branch: this resolver is
  // the single entry point for both initial activation and every subsequent
  // keystroke, so `active` is never non-null in a code block and the menu cannot
  // even flash open (#1775). `spec.code` rather than a `codeBlock` name test, so
  // any future code-ish node inherits it.
  if ($from.parent.type.spec.code) return null;
  const textBeforeCursor = $from.parent.textBetween(0, $from.parentOffset, "\n", "\n");
  const match = findSlashCommandMatch(textBeforeCursor);
  if (!match) return null;

  const from = $from.start() + match.fromOffset;
  const to = $from.pos;
  const items = filterSlashCommands(match.query, format, state);
  if (items.length === 0) return null;

  return {
    from,
    to,
    query: match.query,
    items,
    selectedIndex: Math.min(selectedIndex, items.length - 1),
  };
}

function applySlashCommandMeta(
  tr: Transaction,
  previous: SlashCommandPluginState,
): SlashCommandPluginState | null {
  const meta = tr.getMeta(slashCommandPluginKey) as SlashCommandMeta | undefined;
  if (!meta) return null;

  if (meta.type === "close") {
    return {
      active: null,
      dismissedKey: previous.active ? activeKey(previous.active) : previous.dismissedKey,
    };
  }

  if (meta.type === "select" && previous.active) {
    return {
      ...previous,
      active: {
        ...previous.active,
        selectedIndex: meta.selectedIndex ?? previous.active.selectedIndex,
      },
    };
  }

  return previous;
}

function clearChildren(element: HTMLDivElement) {
  while (element.firstChild) element.removeChild(element.firstChild);
}

function buildHintRow(): HTMLDivElement {
  const hint = document.createElement("div");
  hint.className = "tandem-slash-menu__hint";
  const groups: Array<[string, string]> = [
    ["↑↓", "navigate"],
    ["↵", "insert"],
    ["esc", "close"],
  ];
  for (const [key, label] of groups) {
    const span = document.createElement("span");
    const kbd = document.createElement("kbd");
    kbd.textContent = key;
    span.appendChild(kbd);
    span.appendChild(document.createTextNode(` ${label}`));
    hint.appendChild(span);
  }
  return hint;
}

function buildIconBadge(icon: SlashCommandIcon): HTMLSpanElement {
  const badge = document.createElement("span");
  badge.className = "tandem-slash-menu__icon";
  badge.setAttribute("aria-hidden", "true");

  if (icon.kind === "glyph") {
    badge.textContent = icon.glyph;
    return badge;
  }

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const el of icon.els) {
    const node = document.createElementNS(SVG_NS, el.tag);
    for (const [name, value] of Object.entries(el.attrs)) {
      node.setAttribute(name, value);
    }
    svg.appendChild(node);
  }
  badge.appendChild(svg);
  return badge;
}

function renderSlashCommandMenu(
  element: HTMLDivElement,
  active: ActiveSlashCommand,
  editor: TiptapEditor,
  dispatchSelection: (selectedIndex: number) => void,
  executeCommand: (command: SlashCommandItem) => void,
) {
  const commands = active.items;
  const scrolled = element.scrollTop;
  clearChildren(element);
  element.className = "tandem-floating-pill tandem-slash-menu console-menu";

  // Listbox holds ONLY the option buttons so ARIA's "listbox children must
  // be options" rule isn't violated by the hint footer.
  const listbox = document.createElement("div");
  listbox.setAttribute("role", "listbox");
  listbox.setAttribute("aria-label", "Slash commands");

  // Empty results are filtered upstream by resolveActiveSlashCommand (the
  // menu closes), so commands.length is always > 0 by the time we render.
  commands.forEach((command, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.role = "option";
    button.id = `slash-command-${command.id}`;
    button.className = "tandem-slash-menu__item";
    button.setAttribute("aria-selected", String(index === active.selectedIndex));
    // The icon badge and shortcut alias are decorative (aria-hidden), so the
    // name computed from content is exactly the label span. No explicit
    // aria-label: axe's `label-content-name-mismatch` (on by default since
    // axe-core 4.14) compares an aria-label against ALL visible text, aria-hidden
    // included, and "Heading 2" does not contain the visible "H²" and "h2".
    button.dataset.commandId = command.id;

    button.appendChild(buildIconBadge(command.icon));

    const label = document.createElement("span");
    label.className = "tandem-slash-menu__label";
    label.textContent = command.label;
    button.appendChild(label);

    const shortcut = document.createElement("span");
    shortcut.className = "tandem-slash-menu__shortcut";
    shortcut.setAttribute("aria-hidden", "true");
    shortcut.textContent = command.hint;
    button.appendChild(shortcut);

    button.addEventListener("mousemove", (e) => {
      // Not `mouseenter`: rows are rebuilt and scrolled under a still pointer,
      // which would take the selection back from the arrow keys.
      // The place is compared too, for a webview that reports no movement.
      const at = `${e.clientX},${e.clientY}`;
      const moved =
        e.movementX !== 0 || e.movementY !== 0 || (element.dataset.pointer ?? at) !== at;
      element.dataset.pointer = at;
      if (moved && index !== active.selectedIndex) dispatchSelection(index);
    });
    button.addEventListener("mousedown", (e) => {
      e.preventDefault();
      executeCommand(command);
    });
    listbox.appendChild(button);
  });

  element.appendChild(listbox);
  element.appendChild(buildHintRow());

  element.style.display = "block";
  element.style.position = "fixed";
  element.style.maxHeight = "";
  const place = linePosition(
    editor.view.coordsAtPos(active.from),
    { width: element.offsetWidth, height: element.offsetHeight },
    {
      width: window.innerWidth,
      height: window.innerHeight,
      top: document.querySelector(".title-bar")?.getBoundingClientRect().bottom ?? 0,
    },
    element.dataset.side as "above" | "below" | undefined,
  );
  element.dataset.side = place.side;
  element.style.left = `${place.left}px`;
  element.style.top = `${place.top}px`;
  element.style.maxHeight = `${place.maxHeight}px`;
  // The rows are new, so the list is back at its top.
  element.scrollTop = scrolled;
  listbox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

function executeSlashCommand(editor: TiptapEditor, active: ActiveSlashCommand) {
  const command = active.items[active.selectedIndex];
  if (!command) return false;

  editor.chain().focus().deleteRange({ from: active.from, to: active.to }).run();
  command.run(editor);
  return true;
}

declare module "@tiptap/core" {
  interface Storage {
    slashCommand: { getFormat: () => string | undefined };
  }
}

export const SlashCommandExtension = Extension.create<SlashCommandOptions>({
  name: "slashCommand",

  addOptions() {
    return {
      onOpenChange: undefined,
      getFormat: undefined,
    };
  },

  addStorage() {
    // Read by the Insert menu, which sits outside the editor.
    return { getFormat: () => this.options.getFormat?.() };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const { onOpenChange, getFormat } = this.options;

    return [
      new Plugin<SlashCommandPluginState>({
        key: slashCommandPluginKey,
        state: {
          // Never active at construction: "just typed" can't be true at init,
          // and a doc that loads with the caret after a "/token" must not
          // auto-open the menu (#998).
          init: () => ({
            active: null,
            dismissedKey: null,
          }),
          apply(tr, value, _oldState, newState) {
            const metaState = applySlashCommandMeta(tr, value);
            if (metaState) return metaState;

            // #1824 item B: only a typed insertion ending at the caret may
            // *open* the menu (#998) — a caret move/click, a paste, or a
            // remote sync that merely lands after an existing "/" is plain
            // text. When the menu isn't already open and this isn't that
            // typed-insertion case, `resolveActiveSlashCommand`'s ~10 DOM
            // probes (including `isSlashMenuSuppressed`'s `querySelector`,
            // run on EVERY transaction) can only ever land on the same
            // `{active: null, dismissedKey: value.dismissedKey}` shape this
            // branch already holds — skip the probe. Placed AFTER the
            // meta-check above, not before it: a meta transaction can arrive
            // while `value.active` is null and must not be swallowed here.
            if (!value.active && !isTypedInsertionAtCaret(tr)) {
              return value;
            }

            const nextActive = resolveActiveSlashCommand(
              newState,
              value.active?.selectedIndex ?? 0,
              getFormat?.(),
            );

            if (nextActive && activeKey(nextActive) === value.dismissedKey) {
              return { active: null, dismissedKey: value.dismissedKey };
            }

            return {
              active: nextActive,
              dismissedKey: nextActive ? null : value.dismissedKey,
            };
          },
        },
        props: {
          handleKeyDown(view, event) {
            const pluginState = slashCommandPluginKey.getState(view.state);
            const active = pluginState?.active;
            if (!active) return false;

            const commands = active.items;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              const selectedIndex = (active.selectedIndex + 1) % commands.length;
              view.dispatch(
                view.state.tr.setMeta(slashCommandPluginKey, {
                  type: "select",
                  selectedIndex,
                }),
              );
              return true;
            }

            if (event.key === "ArrowUp") {
              event.preventDefault();
              const selectedIndex = (active.selectedIndex - 1 + commands.length) % commands.length;
              view.dispatch(
                view.state.tr.setMeta(slashCommandPluginKey, {
                  type: "select",
                  selectedIndex,
                }),
              );
              return true;
            }

            if (event.key === "Enter") {
              event.preventDefault();
              return executeSlashCommand(editor, active);
            }

            if (event.key === "Escape") {
              event.preventDefault();
              view.dispatch(view.state.tr.setMeta(slashCommandPluginKey, { type: "close" }));
              return true;
            }

            return false;
          },
        },
        view(view) {
          const menu = document.createElement("div");
          menu.dataset.testid = "slash-command-menu";
          menu.style.display = "none";
          document.body.appendChild(menu);
          let wasOpen = false;

          const setOpen = (open: boolean) => {
            if (open === wasOpen) return;
            wasOpen = open;
            onOpenChange?.(open);
          };

          const hide = () => {
            menu.style.display = "none";
            delete menu.dataset.side;
            delete menu.dataset.pointer;
            clearChildren(menu);
            setOpen(false);
          };

          const update = () => {
            const active = slashCommandPluginKey.getState(view.state)?.active;
            if (!active) {
              hide();
              return;
            }

            renderSlashCommandMenu(
              menu,
              active,
              editor,
              (selectedIndex) => {
                view.dispatch(
                  view.state.tr.setMeta(slashCommandPluginKey, {
                    type: "select",
                    selectedIndex,
                  }),
                );
              },
              (command) => {
                editor.chain().focus().deleteRange({ from: active.from, to: active.to }).run();
                command.run(editor);
                hide();
                view.dispatch(view.state.tr.setMeta(slashCommandPluginKey, { type: "close" }));
              },
            );
            setOpen(true);
          };

          update();
          return {
            update,
            destroy() {
              setOpen(false);
              menu.remove();
            },
          };
        },
      }),
    ];
  },
});
