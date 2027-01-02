<script lang="ts">
/**
 * Covers the window while an update installs. A native modal dialog, because it
 * makes everything else inert and takes the focus out of the editor. Mounted
 * outside the error boundary, so a crashed editor does not lose it.
 */
import { isRestartOnly, isUpdateInstalling } from "./update-lock.svelte.js";

let dialog = $state<HTMLDialogElement | null>(null);

$effect(() => {
  if (!dialog) return;
  // Removing a dialog does not give the focus back, as closing one does. After
  // a failed install the user goes on typing where they were.
  const before = document.activeElement;
  dialog.showModal();
  return () => {
    if (before instanceof HTMLElement && before.isConnected) before.focus();
  };
});

/** The browser may close a dialog on a second Escape whatever `cancel` says. */
function reopen(): void {
  if (isUpdateInstalling()) dialog?.showModal();
}
</script>

{#if isUpdateInstalling()}
  <dialog
    bind:this={dialog}
    class="update-lock console-window"
    data-testid="update-lock"
    aria-labelledby="update-lock-title"
    aria-describedby="update-lock-text"
    oncancel={(e) => e.preventDefault()}
    onclose={reopen}
  >
    <!-- svelte-ignore a11y_autofocus -->
    <h2 id="update-lock-title" tabindex="-1" autofocus>
      {isRestartOnly() ? "Restarting Tandem" : "Installing the update"}
    </h2>
    <p id="update-lock-text">
      {isRestartOnly()
        ? "Tandem opens again by itself."
        : "Tandem restarts by itself when it is done. Your computer may ask for your password."}
    </p>
  </dialog>
{/if}

<style>
  .update-lock {
    /* index.html's reset takes the browser's own centering away. */
    margin: auto;
    max-width: min(420px, 92vw);
    padding: var(--tandem-space-6);
    color: var(--tandem-fg);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
  }

  .update-lock::backdrop {
    background: color-mix(in srgb, var(--tandem-bg) 70%, transparent);
  }

  h2 {
    margin: 0 0 var(--tandem-space-2);
    font-size: 16px;
    font-weight: 600;
    outline: none;
  }

  p {
    margin: 0;
    font-size: 14px;
    line-height: 1.5;
  }
</style>
