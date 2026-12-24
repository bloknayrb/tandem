<script lang="ts">
import { isComposing } from "./properties-commands";
import type { EditResult, PropertyKind } from "./properties-source";

interface Props {
  add: (name: string, kind: PropertyKind) => Promise<EditResult>;
  close: () => void;
}
const { add, close }: Props = $props();

const uid = $props.id();

const KINDS: { kind: PropertyKind; label: string }[] = [
  { kind: "text", label: "Text" },
  { kind: "list", label: "List" },
  { kind: "tags", label: "Tags" },
  { kind: "number", label: "Number" },
  { kind: "checkbox", label: "Checkbox" },
  { kind: "date", label: "Date" },
  { kind: "datetime", label: "Date & time" },
];

let name = $state("");
let picked = $state<PropertyKind>("text");
let problem = $state<string | null>(null);

// The names Obsidian gives a meaning, which it reads as lists.
const NAMED: Record<string, PropertyKind> = { tags: "tags", aliases: "list", cssclasses: "list" };
const named = $derived(Object.hasOwn(NAMED, name.trim()) ? NAMED[name.trim()] : null);
// "Tags" is the property called `tags`, and no other.
const kinds = $derived(KINDS.filter(({ kind }) => (kind === "tags") === (named === "tags")));

async function submit(e: SubmitEvent): Promise<void> {
  e.preventDefault();
  const result = await add(name.trim(), named ?? picked);
  if (!result.ok) {
    problem =
      result.reason === "name-taken"
        ? "This note already has a property with this name."
        : "This can't be a property name.";
  }
}

const focus = (field: HTMLInputElement) => field.focus();
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form
  onsubmit={submit}
  onkeydown={(e) => {
    if (e.key !== "Escape" || isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }}
  data-testid="property-add-form"
>
  <input
    use:focus
    type="text"
    autocomplete="off"
    spellcheck="false"
    placeholder="Name, such as tags"
    aria-label="Name of the new property"
    aria-invalid={problem !== null}
    aria-describedby={problem ? `${uid}-problem` : undefined}
    data-testid="property-add-name"
    bind:value={name}
    oninput={() => (problem = null)}
  />
  <select
    aria-label="Kind of property"
    data-testid="property-add-kind"
    disabled={named !== null}
    bind:value={() => named ?? picked, (kind) => (picked = kind)}
  >
    {#each kinds as { kind, label } (kind)}<option value={kind}>{label}</option>{/each}
  </select>
  <button type="submit" disabled={name.trim() === ""} data-testid="property-add-submit">Add</button>
  <button type="button" onclick={close} data-testid="property-add-cancel">Cancel</button>
  {#if problem}
    <p id={`${uid}-problem`} role="alert" data-testid="property-add-problem">{problem}</p>
  {/if}
</form>

<style>
  form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-1);
  }
  input,
  select,
  button {
    height: 28px;
    box-sizing: border-box;
    padding: 0 var(--tandem-space-2);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: inherit;
    font: inherit;
  }
  input {
    flex: 0 1 180px;
    min-width: 0;
  }
  input:focus,
  select:focus,
  button:focus-visible {
    border-color: var(--tandem-accent);
    outline: none;
  }
  button:enabled {
    cursor: pointer;
  }
  button:disabled {
    color: var(--tandem-fg-subtle);
  }
  p {
    flex-basis: 100%;
    margin: 0;
    color: var(--tandem-error-fg-strong);
    font-size: var(--tandem-text-xs);
  }
</style>
