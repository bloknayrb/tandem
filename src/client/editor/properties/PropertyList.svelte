<script lang="ts">
import { isComposing } from "./properties-commands";
import type { EditResult, Property, PropertyEdit } from "./properties-source";

/** A list's items as chips, and a field that adds one. */
interface Props {
  property: Property;
  kind: "list" | "tags";
  readOnly: boolean;
  labelledby: string;
  commit: (edit: PropertyEdit) => EditResult;
}
const { property, kind, readOnly, labelledby, commit }: Props = $props();

let draft = $state("");
let field = $state<HTMLInputElement | null>(null);

/** Obsidian writes a tag in the properties without the `#` it has in the text. */
const cleaned = () => (kind === "tags" ? draft.trim().replace(/^#+/, "") : draft.trim());

function add(): void {
  const value = cleaned();
  if (value && !property.items.includes(value)) {
    const result = commit({ type: "add-item", name: property.name, value, kind });
    if (!result.ok) return;
  }
  draft = "";
}

function remove(index: number): void {
  commit({ type: "remove-item", name: property.name, index });
  field?.focus();
}

function onkeydown(e: KeyboardEvent): void {
  if (isComposing(e)) return;
  // Tags have no spaces or commas in them, so either ends one.
  const ends = e.key === "Enter" || (kind === "tags" && (e.key === "," || e.key === " "));
  if (ends) {
    e.preventDefault();
    add();
  } else if (e.key === "Backspace" && draft === "" && property.items.length > 0) {
    e.preventDefault();
    remove(property.items.length - 1);
  } else if ((e.ctrlKey || e.metaKey) && e.code === "KeyS") add();
}
</script>

<div class="chips" role="group" aria-labelledby={labelledby}>
  {#each property.items as item, i (i)}
    <span class="chip" data-testid="property-item">
      {item}
      {#if !readOnly}
        <button
          type="button"
          aria-label={`Remove ${item}`}
          data-testid="property-item-remove"
          onclick={() => remove(i)}>×</button
        >
      {/if}
    </span>
  {/each}
  {#if !readOnly}
    <input
      bind:this={field}
      bind:value={draft}
      data-property-field
      data-testid="property-item-add"
      type="text"
      autocomplete="off"
      spellcheck={kind === "list"}
      placeholder={kind === "tags" ? "Add a tag" : "Add an item"}
      class:quiet={property.items.length > 0}
      aria-label={kind === "tags" ? "Add a tag" : `Add an item to ${property.name}`}
      {onkeydown}
      onblur={add}
    />
  {/if}
</div>

<style>
  .chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-1);
    padding: 3px var(--tandem-space-2);
    min-width: 0;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: 0 9px;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-surface-sunk);
    line-height: 22px;
  }
  .chip button {
    width: 20px;
    height: 20px;
    margin-right: -6px;
    padding: 0;
    border: 0;
    border-radius: var(--tandem-r-circle);
    background: none;
    color: var(--tandem-fg-muted);
    font: inherit;
    line-height: 1;
    cursor: pointer;
  }
  .chip button:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface);
  }
  input {
    flex: 1 1 90px;
    min-width: 60px;
    padding: 1px 0;
    border: 0;
    outline: none;
    background: none;
    color: inherit;
    font: inherit;
  }
  input::placeholder {
    color: var(--tandem-fg-subtle);
  }
  .chips:not(:hover) input.quiet:not(:focus)::placeholder {
    color: transparent;
  }
</style>
