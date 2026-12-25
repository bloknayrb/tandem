<script lang="ts" module>
import { SvelteSet } from "svelte/reactivity";

/** The documents this window has its reply for: "Not now", or an answer. */
const asked = new SvelteSet<string>();
</script>

<script lang="ts">
import { tick, untrack } from "svelte";
import type * as Y from "yjs";
import { API_PMD_COMMENTS } from "../../shared/api-paths";
import { USER_NAME_DEFAULT, Y_MAP_DOCUMENT_META, Y_MAP_PMD_COMMENTS } from "../../shared/constants";
import { MAX_COMMENT_NAME, type PmdCommentsState } from "../../shared/pmd/comments-state";
import { saveSkippedMessage } from "../actions/builtin.svelte.js";
import {
  type Action,
  getActionsMap,
  registerAction,
  unregisterAction,
} from "../actions/registry.svelte.js";
import { notifyPmdSave, reportSaveError } from "../actions/pmd-actions.js";
import { readStoredName, subscribeToUserName } from "../hooks/useUserName";
import { API_BASE } from "../utils/fileUpload";
import LiveRegion from "./LiveRegion.svelte";
import "./tandem-banner.css";

/**
 * Asks, once for each `.pmd`, whether the comments you and Claude write go into
 * the file itself. It comes up after the first save that left some out. After
 * "Not now" this window asks about that file no more, and the next one does;
 * the command palette opens it any time, also to change the answer.
 *
 * The server holds the answer (`PmdCommentsState` is its mirror), and takes one
 * from Tandem's own window only.
 */

interface Props {
  ydoc: Y.Doc;
  documentId: string;
  fileName: string;
}

const { ydoc, documentId, fileName }: Props = $props();

const ACTION_ID = "pmd-comments";
let shown = $state<PmdCommentsState | null>(null);
let open = $state(false);
/** What the user typed here; until then it is `knownName`. */
let typed = $state<string | null>(null);
let settingsName = $state(storedName());
let nameInput = $state<HTMLInputElement>();
let pending = $state<"in" | "out" | null>(null);
let error = $state<string | null>(null);

function storedName(): string {
  const stored = readStoredName();
  return stored === USER_NAME_DEFAULT ? "" : stored.slice(0, MAX_COMMENT_NAME);
}

$effect(() => {
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
  const read = () => {
    shown = (meta.get(Y_MAP_PMD_COMMENTS) as PmdCommentsState | undefined) ?? null;
  };
  const observer = (event: Y.YMapEvent<unknown>) => {
    if (!event.keysChanged.has(Y_MAP_PMD_COMMENTS)) return;
    read();
  };
  read();
  meta.observe(observer);
  return () => meta.unobserve(observer);
});

$effect(() => subscribeToUserName(() => (settingsName = storedName())));
/** What this file's were signed with last, or the name in Settings. */
const knownName = $derived(shown?.name ?? settingsName);

/** Only a `.pmd` has the state, so only there does the palette list this. */
const isPmd = $derived(shown !== null);
$effect(() => {
  if (!isPmd) return;
  const action: Action = {
    id: ACTION_ID,
    label: "Comments in this file: put yours in or keep them out…",
    group: "document",
    run: () => {
      error = null;
      typed = null;
      open = true;
      void tick().then(() => nameInput?.focus());
    },
  };
  // The registry is reactive too: only `isPmd` may run this again.
  untrack(() => registerAction(action, { replace: true }));
  return () => {
    // On a tab switch the next banner may have registered its own already.
    if (getActionsMap().get(ACTION_ID) === action) unregisterAction(ACTION_ID);
  };
});

const visible = $derived(
  shown !== null &&
    (open || pending !== null || error !== null || (shown.waiting > 0 && !asked.has(documentId))),
);

const message = $derived.by(() => {
  if (!shown) return "";
  const now =
    shown.answer === "in"
      ? `Your comments and Claude's go into ${fileName} when you save it.`
      : shown.answer === "out"
        ? `Your comments and Claude's stay out of ${fileName}.`
        : `Your comments and Claude's aren't in ${fileName}. Put them in, now and when you save it?`;
  return `${now} That includes your answers to comments that came with the file. Anyone who has the file can read what is in it, and so can Claude. Notes never go in.`;
});

const announcement = $derived(visible ? [message, error].filter(Boolean).join(" ") : "");

async function answer(choice: "in" | "out") {
  if (pending) return;
  pending = choice;
  error = null;
  try {
    const res = await fetch(`${API_BASE}${API_PMD_COMMENTS}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, answer: choice, name: (typed ?? knownName).trim() }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      error = body?.message ?? `Request failed (HTTP ${res.status}).`;
      return;
    }
    const save = body?.data?.save as
      | {
          status?: string;
          skipCode?: string;
          reason?: string;
          pmdNotices?: string[];
          errorCode?: string;
          noticeId?: string;
          spot?: { from: number; to: number };
        }
      | undefined;
    // The answer is kept either way; what may not have worked is this save.
    if (save?.status === "skipped")
      error =
        save.skipCode === "NO_CHANGES"
          ? `Your answer is kept, but ${fileName} was not changed: it is read-only on disk.`
          : saveSkippedMessage(save.skipCode, save.reason);
    else if (save?.status === "error") {
      // The one save-error notice, under the server's id, and the scroll to
      // what failed, as a toolbar save does. The banner only points at it.
      reportSaveError(documentId, save);
      error = "Your answer is kept, but the save failed: see the notice.";
    }
    else notifyPmdSave({ data: save });
    asked.add(documentId);
    open = false;
  } catch {
    error = "Could not reach the server.";
  } finally {
    pending = null;
  }
}

function later() {
  asked.add(documentId);
  open = false;
  error = null;
}
</script>

<LiveRegion srOnly message={announcement} data-testid="pmd-comments-live" />

{#if visible}
  <div
    class="tandem-banner tandem-banner--info pmd-comments"
    data-testid="pmd-comments-banner"
  >
    <span class="tandem-banner__message" aria-hidden="true">{message}</span>
    {#if error}
      <span class="error" aria-hidden="true">{error}</span>
    {/if}
    <label class="name">
      Your name on them
      <input
        type="text"
        data-testid="pmd-comments-name"
        maxlength={MAX_COMMENT_NAME}
        placeholder="Reviewer"
        value={typed ?? knownName}
        oninput={(e) => (typed = e.currentTarget.value)}
        bind:this={nameInput}
      />
    </label>
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="pmd-comments-in-btn"
      onclick={() => answer("in")}
      disabled={pending !== null}
    >
      {pending === "in" ? "Saving…" : "Put them in and save"}
    </button>
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="pmd-comments-out-btn"
      onclick={() => answer("out")}
      disabled={pending !== null}
    >
      Keep them out
    </button>
    <button
      type="button"
      class="tandem-banner__cta"
      data-testid="pmd-comments-later-btn"
      onclick={later}
      disabled={pending !== null}
    >
      Not now
    </button>
  </div>
{/if}

<style>
.pmd-comments {
  flex-wrap: wrap;
}
.error {
  color: var(--tandem-error-fg-strong);
}
.name {
  display: inline-flex;
  align-items: center;
  gap: var(--tandem-space-2);
}
.name input {
  width: 11em;
  padding: 2px var(--tandem-space-2);
  font: inherit;
  color: var(--tandem-fg);
  background: var(--tandem-surface);
  border: 1px solid var(--tandem-border-strong);
  border-radius: var(--tandem-r-1);
}
</style>
