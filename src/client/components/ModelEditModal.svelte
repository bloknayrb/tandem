<script lang="ts">
import { onMount, untrack } from "svelte";
import { isLocalProvider } from "../../shared/models/contract.js";
import { endpointOrigin } from "../../shared/models/local-endpoint.js";
import {
  endpointAfterProviderChange,
  endpointPrefill,
  nameFallback,
  PROVIDER_LABEL,
  PROVIDER_OPTION_ORDER,
  providerHeading,
} from "../../shared/models/provider-ui.js";
import type { ModelProvider, ModelRegistryEntry } from "../hooks/useTandemSettings.svelte.js";
import { trapTab } from "../utils/focus-trap.js";
import {
  endpointHint,
  LOCAL_REQUEST_LINE,
  LOCAL_SENT_TO_LINE,
  LOCAL_SERVERS_LINE,
  lanEndpointNotice,
  modelRowName,
  modelSaveReason,
} from "../utils/local-model-copy.js";
import LocalApiKeyField from "./LocalApiKeyField.svelte";

interface Props {
  /** Existing entry when editing; `undefined` when adding. */
  entry?: ModelRegistryEntry;
  /**
   * Save-failure message to surface inside the dialog (pre-write keychain error,
   * or a write that rolled back). Null when there's no error. Shown here rather
   * than the tab banner because the modal is the active surface during a save.
   */
  error?: string | null;
  /**
   * The server will not take a save from this page (#2404: only Tandem's own
   * window can change these settings). Save stays in the dialog and focusable
   * (`aria-disabled`, not `disabled`, which would drop keyboard focus) but does
   * nothing, by click or by Enter; `error` carries the reason. The dialog is
   * kept open so nothing the user typed is thrown away.
   */
  saveUnavailable?: boolean;
  onCancel: () => void;
  /**
   * Save handler.
   *
   * **Secrets contract (#659, #2778).** The server keeps the API key; the
   * entry on disk carries only the opaque `apiKeyRef`. `plaintextApiKey` is a
   * key the user typed, `null` to remove the saved one, or absent when they
   * left it alone, and then the parent keeps the existing `apiKeyRef`.
   *
   * The parent routes it through `useModels.addModel` / `useModels.updateModel`,
   * which post it to the secrets endpoint and persist only the ref.
   */
  onSave: (data: {
    provider: ModelProvider;
    displayName: string;
    modelId: string;
    plaintextApiKey?: string | null;
    endpoint?: string;
    enabled: boolean;
  }) => void | Promise<unknown>;
}

const { entry, error, saveUnavailable = false, onCancel, onSave }: Props = $props();

// Only LOCAL providers are offered (#1123, ADR-039 P4 "Hide until they work"):
// a cloud provider is neither listed nor selectable, so no option can promise a
// cloud key. The split is the contract's `isLocalProvider`, the same predicate
// the collaborator loop resolves by; the order is the contract-derived
// `PROVIDER_OPTION_ORDER`, so no local provider can be left out.
//
// An OLD cloud entry (saved by an earlier version, or by a non-UI caller) never
// reaches the form below: it opens the unavailable view instead (ADR-039's
// "Shown as unavailable" pick).
const PROVIDER_OPTIONS: Array<{ value: ModelProvider; label: string }> =
  PROVIDER_OPTION_ORDER.filter((p) => isLocalProvider(p)).map((value) => ({
    value,
    label: PROVIDER_LABEL[value],
  }));

// Discrete $state per field, hydrated ONCE from the `entry` prop snapshot.
// We deliberately don't track `entry` reactively: the parent unmounts and
// remounts this component when the editing target changes ({#if editorOpen}),
// so a stable prop snapshot is the contract — `untrack` quiets the
// svelte-check warning while pinning the intent. Reactive form state lives
// in the per-field $state below.
const initialEntry = untrack(() => entry);

// A NEW entry defaults to the first local provider. An existing entry keeps its
// stored provider; a cloud one is shown by the unavailable view, never the form.
const initialProvider: ModelProvider = initialEntry?.provider ?? "local-ollama";
let provider = $state<ModelProvider>(initialProvider);
// On Add the name starts empty: a blank name saves as the provider's fallback
// (`nameFallback`, V18). On Edit it holds the stored name, and a provider change
// never touches it.
let displayName = $state(initialEntry?.displayName ?? "");
let modelId = $state(initialEntry?.modelId ?? "");
// #1123 V2: Add starts at the provider's usual address (Ollama's, or "" for a
// provider with none); an existing entry keeps its saved address, or "".
let endpoint = $state(
  initialEntry ? (initialEntry.endpoint ?? "") : endpointPrefill(initialProvider),
);
let enabled = $state(initialEntry?.enabled ?? true);

// The API key (#2778): what is typed, and whether Save removes the saved one.
// The saved key itself never reaches this page.
let apiKey = $state("");
let removingKey = $state(false);

const isEditing = initialEntry !== undefined;
// An old cloud entry: the window shows it as unavailable — its name, its
// provider and why — with Close as the only action, and no form. Plain, from
// the snapshot: the parent remounts this component per entry.
const providerUnavailable = initialEntry !== undefined && !isLocalProvider(initialEntry.provider);
const UNAVAILABLE_TITLE = "Model unavailable";
const UNAVAILABLE_TEXT = "This provider can't be used in Tandem.";
// The entry as the user named it, or its model ID when it has no name (and its
// id when a hand-edited file left both empty), so the user can tell which it is.
const unavailableName = initialEntry ? modelRowName(initialEntry) : "";
// The selected provider's documented address (or nothing): the Endpoint's
// placeholder and the hint's example. A new entry also starts with it filled in
// (V2, which replaced Ruling L-f's edit-modal half).
const prefill = $derived(endpointPrefill(provider));

// A saved key goes only to the server it was saved for, so it does not follow
// the model to another address (the server holds to the same rule).
const savedKeyOrigin = initialEntry?.apiKeyRef ? endpointOrigin(initialEntry.endpoint ?? "") : null;
const typedOrigin = $derived(endpointOrigin(endpoint));
// An address half typed is not yet another server (and cannot be saved).
const keepsSavedKey = $derived(
  savedKeyOrigin !== null && (typedOrigin === null || typedOrigin === savedKeyOrigin),
);

// Why Save cannot save, or null (#1123 P10(5), V9): one
// reason at a time, Model ID first. The address check is the server's own
// `validateEndpoint`, called for this line only; the server checks again at
// resolve and at fetch.
const saveReason = $derived(modelSaveReason({ modelId, endpoint, apiKey }));
const lanNotice = $derived(lanEndpointNotice(endpoint));
// Save is focusable but does nothing (`aria-disabled`, never `disabled`): while
// the page is refused (#2404), or while the form cannot save.
const saveInert = $derived(saveUnavailable || saveReason !== null);

// One save per press (#1123, carried item 6): set from the press until the
// parent's save settles, so a second press (or a held Enter) sends nothing.
// Save stays focusable and `aria-disabled` meanwhile, never natively disabled,
// and reads "Saving…" (Ruling R-b). Each opened window has its own latch.
let saving = $state(false);

async function handleSubmit(e: SubmitEvent) {
  e.preventDefault();
  if (saving) return;
  if (saveInert) return;

  // A blank name on Add saves as the selected provider's fallback (V18), the
  // one shown as the placeholder; on Edit the field's text is saved, "" too.
  const payload: Parameters<typeof onSave>[0] = {
    provider,
    displayName: isEditing ? displayName.trim() : displayName.trim() || nameFallback(provider),
    modelId: modelId.trim(),
    enabled,
  };
  if (endpoint.trim()) payload.endpoint = endpoint.trim();
  if (apiKey.trim()) payload.plaintextApiKey = apiKey.trim();
  else if (removingKey && keepsSavedKey) payload.plaintextApiKey = null;
  saving = true;
  try {
    await onSave(payload);
  } catch (err) {
    // `onSave` is a prop: the Models tab's never rejects, but a caller's might.
    console.warn("[models] save failed", err);
  } finally {
    // Harmless after unmount (a committed save closes this window).
    saving = false;
  }
}

let dialogEl: HTMLDivElement | undefined = $state();

// Focus moves in once, on open (#1123, ADR-039 item 27): the unavailable view
// to Close, so its name and the sentence describing the dialog are read; Add and
// Edit to the Provider select, the first field, so the dialog's name is read
// and Escape works at once (the dialog's Escape is its own `onkeydown`). A
// provider change never moves focus. `onMount`, never an `$effect`: it must run
// once, not again on a later state change.
onMount(() => {
  // Found through the dialog's existing binding: a `bind:this` of its own would
  // need a new `$state` for nothing reactive.
  const target = providerUnavailable
    ? '[data-testid="model-edit-unavailable-close"]'
    : '[data-testid="model-edit-provider"]';
  dialogEl?.querySelector<HTMLElement>(target)?.focus();
});

// Tab focus trap (#1778). `aria-modal="true"` promises assistive tech that
// everything outside is inert, and without this real focus walked the app
// behind the scrim on the first Tab.
//
// Window-level rather than an element `onkeydown`, because `trapTab`'s
// recover-focus branch is the half that matters: once focus is outside the
// dialog (on `<body>`, say), an element handler never fires again. Whether a
// click on the dialog's own padding puts it there is unmeasured: the scrim is
// focusable (`tabindex="-1"`), so the click may focus the scrim instead.
//
// The owner bail is required, not decorative. `trapTab`'s recover branch fires
// whenever focus is outside ITS container — including inside another open
// dialog — with no `defaultPrevented` check, so two live traps ping-pong within
// one keydown. A bare `if (e.defaultPrevented) return;` is NOT a substitute:
// `trapTab` preventDefaults only on the wrap and recover branches, so ordinary
// mid-dialog Tabs would still reach both handlers.
//
// Escape with focus stranded on the page (#1123, ADR-039 item 27, carried item
// 4): the dialog's own `onkeydown` cannot see it, and Settings' Escape stands
// down while this dialog is open, so without this branch Escape did nothing.
// Only when no other modal is open above this one (the first-run window, say),
// which owns that Escape instead. With focus inside the dialog the scrim's
// handler stops the event first, so this never runs twice.
$effect(() => {
  const handler = (e: KeyboardEvent) => {
    const owner = (document.activeElement as Element | null)?.closest('[aria-modal="true"]');
    if (owner && owner !== dialogEl && !dialogEl?.contains(owner)) return;
    if (e.key === "Escape") {
      if (e.defaultPrevented || e.isComposing) return;
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      const above = Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
        (d) => d !== dialogEl && !d.contains(dialogEl ?? null) && !d.closest("[inert]"),
      );
      if (above) return;
      e.preventDefault();
      onCancel();
      return;
    }
    trapTab(e, dialogEl ?? null);
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
});

// The only writer of `provider` and, on Add, of `endpoint` besides the field's
// binding (#1123 R1.2). The address follows the provider only on Add and only
// while it still holds the previous provider's usual address; on Edit it is
// never replaced. Nothing is announced (P10(4)).
function selectProvider(next: ModelProvider) {
  if (!isEditing) endpoint = endpointAfterProviderChange(endpoint, provider, next);
  provider = next;
}
</script>

<div
  bind:this={dialogEl}
  role="dialog"
  aria-modal="true"
  aria-label={providerUnavailable ? UNAVAILABLE_TITLE : isEditing ? "Edit model" : "Add model"}
  aria-describedby={providerUnavailable ? "model-edit-unavailable-text" : undefined}
  tabindex={-1}
  data-testid="model-edit-modal"
  class="mem-scrim"
  onclick={(e) => {
    if (e.target === e.currentTarget) onCancel();
  }}
  onkeydown={(e) => {
    if (e.key === "Escape") {
      // Stop it here: this dialog renders inside SettingsModal, whose
      // document-level Escape listener stands down only while another
      // aria-modal dialog is still in the DOM — and with a real key press
      // Svelte's flush removes this one in the microtask gap before that
      // listener runs, so one press would close Settings as well.
      e.stopPropagation();
      onCancel();
    }
  }}
>
  {#if providerUnavailable}
  <div class="mem-dialog console-window">
    <div class="mem-header">
      <h3 class="mem-title">{UNAVAILABLE_TITLE}</h3>
      <button
        type="button"
        class="mem-close"
        data-testid="model-edit-cancel"
        onclick={onCancel}
        aria-label="Close"
      >
        ×
      </button>
    </div>

    <div class="mem-unavailable-name">{unavailableName}</div>

    <!-- Not a <label>: there is no control to label (svelte-check refuses one). -->
    <div class="mem-field">
      <span class="mem-label">Provider</span>
      <span class="mem-unavailable-provider" data-testid="model-edit-unavailable-provider">
        {providerHeading(provider)}
      </span>
    </div>

    <p id="model-edit-unavailable-text" data-testid="model-edit-provider-note" class="mem-unavailable">
      {UNAVAILABLE_TEXT}
    </p>

    <div class="mem-actions">
      <button
        type="button"
        class="mem-btn mem-btn--ghost"
        data-testid="model-edit-unavailable-close"
        onclick={onCancel}
      >
        Close
      </button>
    </div>
  </div>
  {:else}
  <form class="mem-dialog console-window" onsubmit={handleSubmit}>
    <div class="mem-header">
      <h3 class="mem-title">
        {isEditing ? "Edit model" : "Add model"}
      </h3>
      <button
        type="button"
        class="mem-close"
        data-testid="model-edit-cancel"
        onclick={onCancel}
        aria-label="Close"
      >
        ×
      </button>
    </div>

    <label class="mem-field">
      <span class="mem-label">Provider</span>
      <select
        data-testid="model-edit-provider"
        class="mem-input"
        value={provider}
        onchange={(e) => selectProvider(e.currentTarget.value as ModelProvider)}
      >
        {#each PROVIDER_OPTIONS as opt (opt.value)}
          <option value={opt.value}>{opt.label}</option>
        {/each}
      </select>
    </label>

    <div class="mem-local-intro" data-testid="model-edit-local-intro">
      <p>{LOCAL_SERVERS_LINE}</p>
      <p>{LOCAL_REQUEST_LINE}</p>
      <p>{LOCAL_SENT_TO_LINE}</p>
    </div>

    <label class="mem-field">
      <span class="mem-label">Display name (optional)</span>
      <input
        data-testid="model-edit-displayname"
        class="mem-input"
        type="text"
        autocomplete="off"
        bind:value={displayName}
        placeholder={isEditing ? "" : nameFallback(provider)}
      />
    </label>

    <label class="mem-field">
      <span class="mem-label">Model ID</span>
      <input
        data-testid="model-edit-modelid"
        class="mem-input mem-input--mono"
        type="text"
        autocomplete="off"
        bind:value={modelId}
      />
    </label>

    <!-- The hint sits OUTSIDE the label and is linked by aria-describedby, so
         the field's accessible name stays "Endpoint". -->
    <div class="mem-field">
      <label class="mem-field">
        <span class="mem-label">Endpoint</span>
        <input
          data-testid="model-edit-endpoint"
          class="mem-input mem-input--mono"
          type="text"
          autocomplete="off"
          bind:value={endpoint}
          placeholder={prefill}
          aria-describedby={lanNotice
            ? "model-edit-endpoint-hint model-edit-endpoint-lan-notice"
            : "model-edit-endpoint-hint"}
        />
      </label>
      <p id="model-edit-endpoint-hint" class="mem-hint" data-testid="model-edit-endpoint-hint">
        {endpointHint(prefill)}
      </p>
      {#if lanNotice}
        <p
          id="model-edit-endpoint-lan-notice"
          class="mem-hint"
          data-testid="model-edit-endpoint-lan-notice"
        >
          {lanNotice}
        </p>
      {/if}
    </div>

    <LocalApiKeyField
      hasSavedKey={keepsSavedKey}
      otherServer={savedKeyOrigin !== null && !keepsSavedKey}
      bind:value={apiKey}
      bind:removing={removingKey}
    />

    <label class="mem-enabled-row">
      <input type="checkbox" class="mem-enabled-cbx" bind:checked={enabled} />
      <span>Enabled</span>
    </label>

    <div class="mem-footer">
      {#if error}
        <div role="alert" id="model-edit-error-text" data-testid="model-edit-error" class="mem-error">
          {error}
        </div>
      {/if}

      <div class="mem-actions">
        <button type="button" class="mem-btn mem-btn--ghost" onclick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          class="mem-btn mem-btn--primary"
          data-testid="model-edit-save"
          aria-disabled={saveInert || saving}
          aria-describedby={saveUnavailable
            ? "model-edit-error-text"
            : saveReason !== null
              ? "model-edit-save-reason"
              : undefined}
        >
          {saving ? "Saving…" : isEditing ? "Save changes" : "Add model"}
        </button>
      </div>
      <!-- Why Save is greyed out (P10(5)). Not a live region: nothing is
           announced as the fields change (P10(4)); Save's description reads it. -->
      {#if saveReason !== null && !saveUnavailable}
        <p id="model-edit-save-reason" class="mem-save-reason" data-testid="model-edit-save-reason">
          {saveReason}
        </p>
      {/if}
    </div>
  </form>
  {/if}
</div>

<style>
  /* Model edit modal — mirrors the FirstRunModelPickerModal family so the
     two modals read as one surface. Aligned to cluster-3.2 modal recipe
     (r-5 dialog, color-mix backdrop). */
  .mem-scrim {
    position: fixed;
    inset: 0;
    z-index: var(--tandem-z-above-titlebar);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    /* This box is Settings, not the window: `.settings-modal` has a transform,
       which makes it the containing block of a fixed descendant, and it clips.
       So the dialog is bounded by this box and scrolls inside it (#2778). */
    padding: var(--tandem-space-5);
    background: color-mix(in srgb, var(--tandem-bg) 70%, transparent);
  }
  .mem-dialog {
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
    width: 480px;
    max-width: 100%;
    max-height: 100%;
    overflow-y: auto;
    /* A field focused by Tab stops above the footer, not behind it. */
    scroll-padding-bottom: 96px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
  }
  .mem-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .mem-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    color: var(--tandem-fg);
  }
  /* Close button shape mirrors `.settings-modal-close` so the modal family
     reads as one. Inline styles can't express :hover / :focus-visible. */
  .mem-close {
    background: none;
    border: 1px solid transparent;
    cursor: pointer;
    color: var(--tandem-fg-subtle);
    font-size: 18px;
    line-height: 1;
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    padding: 0;
    border-radius: var(--tandem-r-2);
  }
  .mem-close:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
  }
  /* A ring, not a colour alone: forced colours erase a colour change
     (#1123, ADR-039 item 27). */
  .mem-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .mem-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .mem-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--tandem-fg);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .mem-input {
    padding: 6px 8px;
    font-size: 13px;
    color: var(--tandem-fg);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
  }
  .mem-input:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
    border-color: var(--tandem-accent-border);
  }
  select.mem-input {
    cursor: pointer;
  }
  .mem-input--mono {
    font-family: var(--tandem-font-mono);
  }

  .mem-enabled-row {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    font-size: 12px;
    color: var(--tandem-fg);
  }
  .mem-enabled-cbx {
    accent-color: var(--tandem-accent);
  }

  /* An old cloud entry's window (#1123): the entry's name, its provider and why
     it can't be used. Muted, never `--tandem-fg-subtle`, which forced colours
     turn into GrayText. */
  .mem-unavailable-name {
    font-size: 13px;
    font-weight: 500;
    color: var(--tandem-fg);
    overflow-wrap: anywhere;
  }
  .mem-unavailable-provider {
    font-size: 13px;
    color: var(--tandem-fg);
  }
  .mem-unavailable {
    margin: 0;
    font-size: 12px;
    color: var(--tandem-fg-muted);
  }

  .mem-local-intro {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 11px;
    color: var(--tandem-fg-muted);
  }
  .mem-local-intro p {
    margin: 0;
  }
  .mem-hint {
    margin: 0;
    font-size: 11px;
    color: var(--tandem-fg-muted);
  }

  .mem-error {
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-error-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
    font-size: 12px;
  }

  /* The error, the buttons and Save's reason stay in view while the fields
     scroll. Pulled out over the dialog's padding so nothing shows beneath. */
  .mem-footer {
    position: sticky;
    bottom: -20px;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
    margin: 0 -20px -20px;
    padding: var(--tandem-space-2) 20px 20px;
    background: var(--tandem-surface);
  }
  /* Too short for a pinned footer (or zoomed in): the whole dialog scrolls. */
  @media (max-height: 480px) {
    .mem-dialog {
      scroll-padding-bottom: 0;
    }
    .mem-footer {
      position: static;
    }
  }

  .mem-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--tandem-space-2);
  }
  .mem-btn {
    padding: 6px var(--tandem-space-3);
    font-size: 13px;
    border-radius: var(--tandem-r-2);
    cursor: pointer;
  }
  .mem-btn--ghost {
    border: 1px solid var(--tandem-border-strong);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
  }
  .mem-btn--ghost:hover {
    background: var(--tandem-surface-sunk);
  }
  .mem-btn--primary {
    border: none;
    font-weight: 500;
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  /* Focusable but inert (`aria-disabled`, never `disabled`): dimmed by colour,
     not opacity, so the focus ring keeps its full strength (as the first-run
     window's Save). */
  .mem-btn--primary[aria-disabled="true"] {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg-muted);
    cursor: not-allowed;
  }
  @media (forced-colors: active) {
    .mem-btn--primary[aria-disabled="true"] {
      color: GrayText;
      border: 1px solid GrayText;
    }
  }
  /* Save's reason, under the buttons and aligned with Save. Muted, never
     `--tandem-fg-subtle` (GrayText in forced colours). */
  .mem-save-reason {
    margin: 0;
    font-size: 12px;
    color: var(--tandem-fg-muted);
    text-align: right;
  }
</style>
