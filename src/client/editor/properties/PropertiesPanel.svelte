<script lang="ts">
import type { Editor } from "@tiptap/core";
import { onDestroy, tick, untrack } from "svelte";
import { registerActions } from "../../actions/registry.svelte";
import { createCoalescingTick } from "../../utils/coalescing-tick";
import { frontmatterViewKey } from "../extensions/frontmatter-view";
import PropertyAdd from "./PropertyAdd.svelte";
import PropertyRow from "./PropertyRow.svelte";
import {
  EMPTY_FRONTMATTER,
  readFrontmatter,
  requestNewProperty,
  showFrontmatterAsText,
  startUndoStep,
  writeFrontmatter,
} from "./properties-commands";
import type {
  EditResult,
  Property,
  PropertyEdit,
  PropertyKind,
  Unreadable,
} from "./properties-source";

/**
 * A Markdown note's front matter as a list of properties, above the text.
 *
 * It is beside the editor rather than a widget in it: fields inside a
 * ProseMirror view lose their focus and their own Undo. The document is the only
 * copy: every row is read from the source in it, and every keystroke that makes a
 * valid value is written straight back, so saving, switching tabs and closing
 * have nothing to wait for.
 */
interface Props {
  editor: Editor;
  readOnly: boolean;
}
const { editor, readOnly }: Props = $props();

const COLLAPSED_KEY = "tandem:properties-collapsed";

const WHY_TEXT: Record<Unreadable, string> = {
  toml: "These properties are TOML, so they are shown as text.",
  invalid: "These properties aren't valid YAML, so they are shown as text.",
  unsupported: "These properties use YAML that the list can't show, so they are shown as text.",
  large: "There are too many properties for the list, so they are shown as text.",
};

let source = $state<string | null>(null);
let asText = $state(false);
let addRequests = 0;
let adding = $state(false);
let parser = $state.raw<typeof import("./properties-source") | null>(null);
/** The kind an empty value is meant to have. YAML has no way to say it. */
let emptyKinds = $state.raw<ReadonlyMap<string, PropertyKind>>(new Map());
let panel = $state<HTMLElement | null>(null);

/** A row keeps its id when it is renamed, so that the field gone to next is still there. */
const rowIds = new Map<string, number>();
let lastRowId = 0;
function rowId(name: string): number {
  const id = rowIds.get(name) ?? ++lastRowId;
  rowIds.set(name, id);
  return id;
}

function readStored(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false; // storage is off
  }
}
let collapsed = $state(readStored());

function setCollapsed(next: boolean): void {
  collapsed = next;
  try {
    localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
  } catch {
    // Storage is off: it holds until the note is closed.
  }
}

function refresh(ed: Editor): void {
  if (ed.isDestroyed) return;
  source = readFrontmatter(ed);
  const view = frontmatterViewKey.getState(ed.state);
  asText = view?.asText ?? false;
  if (view && view.addRequests !== addRequests) {
    addRequests = view.addRequests;
    if (!readOnly) openAdd();
  }
}

$effect(() => {
  const ed = editor;
  // By now the editor may be on its way out: the tick runs after this effect's cleanup.
  let live = true;
  const onTransaction = createCoalescingTick(() => {
    if (live) refresh(ed);
  });
  ed.on("transaction", onTransaction);
  addRequests = frontmatterViewKey.getState(ed.state)?.addRequests ?? 0;
  untrack(() => refresh(ed));
  return () => {
    live = false;
    if (!ed.isDestroyed) ed.off("transaction", onTransaction);
  };
});

const wanted = $derived(source !== null || adding);
$effect(() => {
  if (!wanted || parser) return;
  import("./properties-source").then(
    (loaded) => (parser = loaded),
    (err) => {
      console.warn("[properties] could not load the YAML parser", err);
      if (!editor.isDestroyed) showFrontmatterAsText(editor, true);
    },
  );
});

const reading = $derived(parser && source !== null ? parser.readProperties(source) : null);
const properties = $derived(reading?.ok ? reading.properties : []);
const unreadable = $derived(reading && !reading.ok ? reading.reason : null);

// It stays text once it can't be a list, or it would jump back into the list under
// the caret of someone who is fixing it.
$effect(() => {
  if (!unreadable) return;
  adding = false;
  if (!asText) untrack(() => showFrontmatterAsText(editor, true));
});

const LIST_NAMES = new Set(["aliases", "cssclasses"]);

function kindOf(p: Property): PropertyKind {
  if (p.kind !== "text" || p.value !== "") return p.kind;
  if (p.name === "tags") return "tags";
  return emptyKinds.get(p.name) ?? (LIST_NAMES.has(p.name) ? "list" : "text");
}

/** What the last edit was about; typing on in one field is one undo step. */
let lastEdited: string | null = null;

function commit(edit: PropertyEdit): EditResult {
  if (!parser || readOnly || !editor || editor.isDestroyed)
    return { ok: false, reason: "unsupported" };
  const result = parser.applyPropertyEdit(readFrontmatter(editor) ?? EMPTY_FRONTMATTER, edit);
  if (!result.ok) return result;
  const about = edit.type === "set" ? edit.name : null;
  if (about === null || about !== lastEdited) startUndoStep(editor);
  lastEdited = about;
  if (edit.type === "rename") {
    rowIds.set(edit.to, rowId(edit.name));
    rowIds.delete(edit.name);
  }
  rememberKind(edit);
  writeFrontmatter(editor, result.source);
  // Now, not at the next tick: the field would show the old value in between.
  refresh(editor);
  return result;
}

function rememberKind(edit: PropertyEdit): void {
  if (edit.type === "remove-item" || edit.type === "add-item") return;
  const kinds = new Map(emptyKinds);
  if (edit.type === "rename") {
    const kind = kinds.get(edit.name);
    if (kind) kinds.set(edit.to, kind);
    else kinds.delete(edit.to);
    kinds.delete(edit.name);
  } else if (edit.type === "remove") kinds.delete(edit.name);
  else kinds.set(edit.name, edit.kind);
  emptyKinds = kinds;
}

/** Leaving a field ends its undo step, for what is typed in the note next too. */
function onfocusout(): void {
  lastEdited = null;
  if (editor && !editor.isDestroyed) startUndoStep(editor);
}

/** A field with typed text in it, whose own Undo the browser runs. */
function hasOwnUndo(field: EventTarget | null): boolean {
  if (field instanceof HTMLTextAreaElement) return true;
  return field instanceof HTMLInputElement && field.type === "text" && field.value !== "";
}

/** Undo and Redo anywhere else in the list are the note's. */
function onkeydown(e: KeyboardEvent): void {
  if (readOnly || !(e.ctrlKey || e.metaKey) || e.altKey || hasOwnUndo(e.target)) return;
  // By the letter, as the editor's own Undo, or by the key where that types no Latin one.
  const letter = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : e.code.slice(-1).toLowerCase();
  const redo = letter === "y" || (letter === "z" && e.shiftKey);
  if (!redo && letter !== "z") return;
  e.preventDefault();
  if (redo) editor.commands.redo();
  else editor.commands.undo();
}

/** Removes a property, and moves the focus from its button to the next one's. */
function remove(name: string): EditResult {
  const at = properties.findIndex((p) => p.name === name);
  const result = commit({ type: "remove", name });
  if (!result.ok) return result;
  void tick().then(() => {
    const next = panel?.querySelectorAll<HTMLElement>("[data-remove-property]")[at];
    const target = next ?? panel?.querySelector<HTMLElement>("[data-add-property]");
    if (target) target.focus();
    else if (!editor.isDestroyed) editor.view.focus();
  });
  return result;
}

function openAdd(): void {
  adding = true;
  if (collapsed) setCollapsed(false);
}

async function add(name: string, kind: PropertyKind): Promise<EditResult> {
  const result = commit({ type: "add", name, kind });
  if (!result.ok) return result;
  adding = false;
  await tick();
  panel
    ?.querySelector<HTMLElement>(`[data-property="${CSS.escape(name)}"] [data-property-field]`)
    ?.focus();
  return result;
}

function closeAdd(): void {
  adding = false;
  if (source === null) editor.view.focus();
  else void tick().then(() => panel?.querySelector<HTMLElement>("[data-add-property]")?.focus());
}

// Offered in the command palette while a note that can have properties is open.
$effect(() => {
  if (readOnly) return;
  const ed = editor;
  const actions = untrack(() =>
    registerActions(
      [
        {
          id: "add-property",
          label: "Add a property to this note",
          group: "editor",
          run: () => {
            if (!ed.isDestroyed) requestNewProperty(ed);
          },
        },
      ],
      { replace: true },
    ),
  );
  return () => untrack(() => actions.dispose());
});

onDestroy(() => {
  parser = null;
});
</script>

{#if wanted}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section
    class="properties"
    class:as-text={asText}
    aria-label="Properties"
    data-testid="properties-panel"
    bind:this={panel}
    {onfocusout}
    {onkeydown}
  >
    <div class="head">
      <button
        type="button"
        class="title"
        class:closed={collapsed && !asText}
        aria-expanded={!(collapsed && !asText)}
        disabled={asText}
        data-testid="properties-toggle"
        onclick={() => setCollapsed(!collapsed)}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        Properties
      </button>
      {#if source !== null}
        <button
          type="button"
          class="mode"
          data-testid="properties-as-text"
          disabled={asText && unreadable !== null}
          onclick={() => showFrontmatterAsText(editor, !asText)}
        >
          {asText ? "Show as a list" : readOnly ? "Show as text" : "Edit as text"}
        </button>
      {/if}
    </div>
    {#if asText}
      {#if unreadable}<p class="why" data-testid="properties-why-text">{WHY_TEXT[unreadable]}</p>{/if}
    {:else if !collapsed && parser}
      {#each properties as property (rowId(property.name))}
        <PropertyRow {property} kind={kindOf(property)} {readOnly} {commit} remove={() => remove(property.name)} />
      {/each}
      {#if adding}
        <PropertyAdd {add} close={closeAdd} />
      {:else if !readOnly}
        <button
          type="button"
          class="add"
          data-add-property
          data-testid="property-add"
          onclick={openAdd}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          Add property
        </button>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .properties {
    margin: 0 0 var(--tandem-space-5);
    padding-bottom: var(--tandem-space-3);
    border-bottom: 1px solid var(--tandem-border);
    color: var(--tandem-fg);
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-sm);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 2px;
  }
  .head button,
  .add {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 28px;
    padding: 0 var(--tandem-space-1);
    border: 0;
    border-radius: var(--tandem-r-2);
    background: none;
    color: var(--tandem-fg-muted);
    font: inherit;
    cursor: pointer;
  }
  .head .title {
    margin-left: calc(-1 * var(--tandem-space-1));
    font-weight: 600;
  }
  .head button:disabled {
    cursor: default;
  }
  .head .mode:disabled {
    visibility: hidden;
  }
  .head button:enabled:hover,
  .add:hover {
    color: var(--tandem-fg);
  }
  .head button:focus-visible,
  .add:focus-visible {
    outline: 2px solid var(--tandem-accent);
  }
  /* The source below has its own box. */
  .as-text {
    margin-bottom: 0;
    padding-bottom: 0;
    border-bottom: 0;
  }
  .as-text .title svg {
    display: none;
  }
  .title.closed svg {
    transform: rotate(-90deg);
  }
  .add {
    margin-left: calc(-1 * var(--tandem-space-1));
  }
  .why {
    margin: 0 0 var(--tandem-space-1);
    color: var(--tandem-fg-muted);
  }
</style>
