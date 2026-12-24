<script lang="ts">
import PropertyIcon from "./PropertyIcon.svelte";
import PropertyList from "./PropertyList.svelte";
import { isComposing } from "./properties-commands";
import type { EditResult, Property, PropertyEdit, PropertyKind, Quotes } from "./properties-source";

interface Props {
  property: Property;
  /** What it is edited as: its own kind, or the one an empty value is meant to have. */
  kind: PropertyKind;
  readOnly: boolean;
  commit: (edit: PropertyEdit) => EditResult;
  /** Removes this property and moves the focus on. */
  remove: () => EditResult;
}
const { property, kind, readOnly, commit, remove }: Props = $props();

const uid = $props.id();

const REFUSED: Record<Extract<EditResult, { ok: false }>["reason"], string> = {
  "invalid-value": "Not saved: this value doesn’t fit the property.",
  "invalid-name": "Not renamed: this can't be a property name.",
  "name-taken": "Not renamed: another property has this name.",
  unsupported: "Not saved: use “Edit as text” for this change.",
};

/** What is in the field being typed in, while it differs from what the note holds. */
let draft = $state<string | null>(null);
let nameDraft = $state<string | null>(null);
let problem = $state<string | null>(null);
let nameProblem = $state<string | null>(null);
/** The quotes the value had when the user started on it; typing passes through values that need some. */
let quotes: Quotes = "";
/** Whether the time is written with seconds, kept while the field is empty. */
let seconds = false;
/** Whether the date was changed since the field was entered: one the browser can't show is empty too. */
let dateTouched = false;

// A draft that differs from the note only by the spaces around it stays as typed.
const shown = $derived(
  draft !== null && (problem !== null || draft.trim() === property.value) ? draft : property.value,
);

/** What a value of the kind has to be, for the kinds with a field that can hold another. */
const NEEDS: Partial<Record<PropertyKind, string>> = {
  number: "a number",
  date: "a date",
  datetime: "a date and time",
};

/** Says so when an edit was refused. */
function tell(result: EditResult): EditResult {
  const needs = NEEDS[kind];
  if (result.ok) problem = null;
  else if (result.reason === "invalid-value" && needs)
    problem = `Not saved: this has to be ${needs}.`;
  else problem = REFUSED[result.reason];
  return result;
}

function set(value: string): void {
  tell(commit({ type: "set", name: property.name, value, kind, quotes }));
}

function type(value: string): void {
  draft = value;
  set(value.trim());
}

/** A date field is empty while only some of it is filled in, and passes through the year 0002. */
function setDate(field: HTMLInputElement): void {
  if (field.validity.badInput || (field.value !== "" && field.value < "1000")) return;
  if (property.value) seconds = /T\d\d:\d\d:/.test(property.value);
  // The browser leaves out seconds that are 00.
  const cut = seconds && /T\d\d:\d\d$/.test(field.value);
  set(cut ? `${field.value}:00` : field.value);
}

/**
 * Saves a date whose last part was just deleted. The browser says a date changed
 * at the first part to go, and nothing when the rest follow.
 */
function clearDate(field: HTMLInputElement): void {
  if (dateTouched && field.value === "" && property.value !== "") setDate(field);
}

function done(): void {
  draft = null;
  problem = null;
}

function renameProperty(): void {
  const to = nameDraft?.trim();
  if (to === undefined) return;
  if (to === property.name) {
    nameDraft = null;
    nameProblem = null;
    return;
  }
  const result = commit({ type: "rename", name: property.name, to });
  nameProblem = result.ok ? null : REFUSED[result.reason];
  if (result.ok) nameDraft = null;
}

function onNameKey(e: KeyboardEvent): void {
  if (isComposing(e)) return;
  if (e.key === "Escape") {
    nameDraft = null;
    nameProblem = null;
  } else if (e.key === "Enter") {
    e.preventDefault();
    renameProperty();
  } else if ((e.ctrlKey || e.metaKey) && e.code === "KeyS") renameProperty();
}

/** Long text wraps, as it does in the note; the field is one line of YAML all the same. */
function fitHeight(field: HTMLTextAreaElement, _text: string) {
  const fit = () => {
    field.style.height = "0";
    field.style.height = `${field.scrollHeight}px`;
  };
  fit();
  const resized = new ResizeObserver(fit);
  resized.observe(field.parentElement as Element);
  return { update: fit, destroy: () => resized.disconnect() };
}
</script>

<div class="row" data-testid="property-row" data-property={property.name}>
  <span class="icon"><PropertyIcon {kind} /></span>
  <input
    class="name"
    id={`${uid}-name`}
    data-testid="property-name"
    type="text"
    spellcheck="false"
    autocomplete="off"
    aria-label="Property name"
    readonly={readOnly}
    value={nameDraft ?? property.name}
    aria-invalid={nameProblem !== null}
    aria-describedby={nameProblem ? `${uid}-name-problem` : undefined}
    onfocus={() => (nameProblem = null)}
    oninput={(e) => {
      nameDraft = e.currentTarget.value;
      nameProblem = null;
    }}
    onkeydown={onNameKey}
    onblur={() => {
      renameProperty();
      nameDraft = null; // a refused name goes; why it was refused stays
    }}
  />
  <span class="label" id={`${uid}-label`}>{property.name}</span>
  <div class="value">
    {#if kind === "list" || kind === "tags"}
      <PropertyList {property} {kind} {readOnly} commit={(edit) => tell(commit(edit))} labelledby={`${uid}-label`} />
    {:else if kind === "checkbox"}
      <input
        class="check"
        type="checkbox"
        data-property-field
        data-testid="property-value"
        aria-labelledby={`${uid}-label`}
        disabled={readOnly}
        checked={property.value === "true"}
        onchange={(e) => set(String(e.currentTarget.checked))}
      />
    {:else if kind === "date" || kind === "datetime"}
      <input
        class="field"
        type={kind === "date" ? "date" : "datetime-local"}
        step={kind === "datetime" ? "any" : undefined}
        max={kind === "date" ? "9999-12-31" : "9999-12-31T23:59"}
        data-property-field
        data-testid="property-value"
        aria-labelledby={`${uid}-label`}
        readonly={readOnly}
        value={property.value}
        oninput={(e) => {
          dateTouched = true;
          setDate(e.currentTarget);
        }}
        onkeyup={(e) => clearDate(e.currentTarget)}
        onblur={(e) => {
          clearDate(e.currentTarget);
          dateTouched = false;
          // Left half filled in: back to the date the note holds.
          if (e.currentTarget.value !== property.value) e.currentTarget.value = property.value;
        }}
      />
    {:else if kind === "fixed"}
      <span class="fixed" data-testid="property-value" title="Use “Edit as text” to change this">
        {property.value}
      </span>
    {:else}
      <textarea
        class="field"
        rows="1"
        use:fitHeight={shown}
        data-property-field
        data-testid="property-value"
        inputmode={kind === "number" ? "decimal" : undefined}
        spellcheck={kind === "text"}
        placeholder="Empty"
        aria-labelledby={`${uid}-label`}
        aria-invalid={problem !== null}
        aria-describedby={problem ? `${uid}-problem` : undefined}
        readonly={readOnly}
        value={shown}
        onfocus={() => (quotes = property.quotes)}
        oninput={(e) => type(e.currentTarget.value.replace(/\s*[\r\n]+\s*/g, " "))}
        onkeydown={(e) => {
          if (e.key === "Enter" && !isComposing(e)) e.preventDefault();
        }}
        onblur={done}
      ></textarea>
    {/if}
    {#if problem}
      <p class="problem" id={`${uid}-problem`} role="alert" data-testid="property-problem">
        {problem}
      </p>
    {/if}
    {#if nameProblem}
      <p class="problem" id={`${uid}-name-problem`} role="alert" data-testid="property-problem">
        {nameProblem}
      </p>
    {/if}
  </div>
  {#if !readOnly}
    <button
      type="button"
      class="remove"
      data-testid="property-remove"
      data-remove-property
      aria-label={`Remove ${property.name}`}
      title="Remove property"
      onclick={() => tell(remove())}>×</button
    >
  {/if}
</div>

<style>
  .row {
    display: grid;
    grid-template-columns: 22px minmax(90px, 128px) minmax(0, 1fr) 26px;
    align-items: start;
    min-height: 32px;
  }
  .icon {
    display: flex;
    align-items: center;
    height: 32px;
    color: var(--tandem-fg-subtle);
  }
  .name,
  .field {
    width: 100%;
    box-sizing: border-box;
    margin: 2px 0;
    padding: 2px var(--tandem-space-2);
    border: 1px solid transparent;
    border-radius: var(--tandem-r-2);
    background: none;
    color: inherit;
    font: inherit;
    line-height: 22px;
  }
  .name {
    margin-left: calc(-1 * var(--tandem-space-2) - 1px);
    color: var(--tandem-fg-muted);
    text-overflow: ellipsis;
  }
  .label {
    display: none;
  }
  textarea.field {
    display: block;
    resize: none;
    overflow: hidden;
  }
  .field:hover:not(:read-only),
  .name:hover:not(:read-only) {
    background: var(--tandem-surface-sunk);
  }
  .field:focus,
  .name:focus,
  .value:focus-within :global(.chips) {
    border-color: var(--tandem-accent);
    background: var(--tandem-surface);
    outline: none;
  }
  .value :global(.chips) {
    margin: 2px 0;
    border: 1px solid transparent;
    border-radius: var(--tandem-r-2);
  }
  .field[aria-invalid="true"] {
    border-color: var(--tandem-error-border);
  }
  input[type="date"].field,
  input[type="datetime-local"].field {
    width: auto;
    max-width: 100%;
  }
  /* The browser draws the calendar button and its picker, black on white unless told. */
  :global(:is([data-theme="dark"], [data-theme="console"])) input.field {
    color-scheme: dark;
  }
  .field::placeholder {
    color: var(--tandem-fg-subtle);
  }
  .check {
    width: 16px;
    height: 16px;
    margin: 8px var(--tandem-space-2);
    accent-color: var(--tandem-accent);
  }
  .fixed {
    display: block;
    overflow: hidden;
    padding: 5px var(--tandem-space-2);
    color: var(--tandem-fg-muted);
    font-family: var(--tandem-font-mono);
    font-size: 0.92em;
    line-height: 22px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .problem {
    margin: 0 0 var(--tandem-space-1);
    padding: 0 var(--tandem-space-2);
    color: var(--tandem-error-fg-strong);
    font-size: var(--tandem-text-xs);
  }
  .remove {
    width: 24px;
    height: 24px;
    margin: 4px 0 0 2px;
    padding: 0;
    border: 0;
    border-radius: var(--tandem-r-2);
    background: none;
    color: var(--tandem-fg-muted);
    font: inherit;
    cursor: pointer;
    opacity: 0;
  }
  .row:hover .remove,
  .row:focus-within .remove {
    opacity: 1;
  }
  .remove:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
  }
  .remove:focus-visible {
    outline: 2px solid var(--tandem-accent);
  }
  @media (hover: none) {
    .remove {
      opacity: 1;
    }
  }
</style>
