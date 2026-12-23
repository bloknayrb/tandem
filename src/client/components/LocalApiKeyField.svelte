<script lang="ts">
import { API_KEY_HINT, API_KEY_OTHER_SERVER } from "../utils/local-model-copy.js";

/**
 * The optional API key of a local model (#2778), in the add-model window. The
 * saved key is never shown: no request reads one back. Buttons sit outside any
 * `<label>`, so a click on the label's text cannot press one.
 */
interface Props {
  /** A key is saved for this model and still goes with the address typed. */
  hasSavedKey: boolean;
  /** A key is saved, but for the address this model had before. */
  otherServer: boolean;
  /** What is typed. */
  value: string;
  /** Remove the saved key on Save. */
  removing: boolean;
}

let { hasSavedKey, otherServer, value = $bindable(), removing = $bindable() }: Props = $props();

let replacing = $state(false);
const showInput = $derived(!hasSavedKey || replacing || value !== "");

let root: HTMLDivElement | undefined = $state();

/** Move focus to what replaced the pressed button, once it is drawn. */
function focusNext(testId: string) {
  requestAnimationFrame(() =>
    root?.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus(),
  );
}
</script>

<div class="lak-field" bind:this={root} role="group" aria-label="API key">
  {#if showInput}
    <label class="lak-field">
      <span class="lak-label">API key (optional)</span>
      <input
        data-testid="model-edit-apikey"
        class="lak-input"
        type="password"
        autocomplete="off"
        spellcheck="false"
        bind:value
        placeholder={hasSavedKey ? "Leave blank to keep the saved key" : ""}
        aria-describedby="model-edit-apikey-hint"
      />
    </label>
  {:else}
    <span class="lak-label">API key (optional)</span>
    <div class="lak-row">
      <span class="lak-saved">{removing ? "Removed when you save" : "•••••••• saved"}</span>
      {#if removing}
        <button
          type="button"
          class="lak-btn"
          data-testid="model-edit-apikey-remove-btn"
          onclick={() => {
            removing = false;
            focusNext("model-edit-apikey-remove-btn");
          }}>Keep key</button
        >
      {:else}
        <button
          type="button"
          class="lak-btn"
          data-testid="model-edit-apikey-replace-btn"
          onclick={() => {
            replacing = true;
            focusNext("model-edit-apikey");
          }}>Replace key</button
        >
        <button
          type="button"
          class="lak-btn"
          data-testid="model-edit-apikey-remove-btn"
          onclick={() => {
            removing = true;
            focusNext("model-edit-apikey-remove-btn");
          }}>Remove key</button
        >
      {/if}
    </div>
  {/if}
  <p id="model-edit-apikey-hint" class="lak-hint" data-testid="model-edit-apikey-hint">
    {otherServer ? API_KEY_OTHER_SERVER : API_KEY_HINT}
  </p>
</div>

<style>
  .lak-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .lak-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--tandem-fg);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .lak-input {
    padding: 6px 8px;
    font-size: 13px;
    font-family: var(--tandem-font-mono);
    color: var(--tandem-fg);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
  }
  .lak-input:focus-visible,
  .lak-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
    border-color: var(--tandem-accent-border);
  }
  .lak-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--tandem-space-2);
  }
  .lak-saved {
    flex: 1;
    font-size: 13px;
    color: var(--tandem-fg-muted);
  }
  .lak-btn {
    padding: 4px var(--tandem-space-2);
    font-size: 11px;
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    cursor: pointer;
  }
  .lak-btn:hover {
    background: var(--tandem-surface-sunk);
  }
  .lak-hint {
    margin: 0;
    font-size: 11px;
    color: var(--tandem-fg-muted);
  }
</style>
