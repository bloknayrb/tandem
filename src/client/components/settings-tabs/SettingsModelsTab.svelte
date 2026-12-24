<script lang="ts">
import { onMount, tick } from "svelte";
import { isLocalProvider } from "../../../shared/models/contract";
import { MODELS_TAB_ORDER, providerHeading } from "../../../shared/models/provider-ui";
import { createChatAnswerer } from "../../hooks/useChatAnswerer.svelte";
import { createLocalModelSettings } from "../../hooks/useLocalModelSettings.svelte";
import { createModels } from "../../hooks/useModels.svelte";
import { createModelsWriteAccess } from "../../hooks/useModelsWriteAccess.svelte";
import type { ModelProvider, ModelRegistryEntry } from "../../hooks/useTandemSettings.svelte";
import { disabledControlStyle } from "../../utils/colors";
import {
  LOCAL_REQUEST_LINE,
  LOCAL_SERVERS_LINE,
  modelRowName,
  rowControlName,
} from "../../utils/local-model-copy";
import LiveRegion from "../LiveRegion.svelte";
import ModelEditModal from "../ModelEditModal.svelte";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsChatAnswerer from "./SettingsChatAnswerer.svelte";
import SettingsSection from "./SettingsSection.svelte";

// `SettingsTabContext` is the registry's uniform Props contract; besides
// `readOnly` this tab reads none of its fields directly (the Models
// registry is the server-authoritative store singleton, mutated via
// `models` below). Direct destructure off `$props()` keeps `readOnly` a
// live getter (never capture-then-destructure — see the SettingsTabContext
// doc-comment).
const { readOnly }: SettingsTabContext = $props();

// `createModels()` is a facade over the module-level store singleton —
// every caller shares the same server-loaded `$state`, so mutations
// propagate across consumers via shared reactivity.
const models = createModels();

// Only Tandem's own window can change these settings (#2404). When this page
// is not that — by its own origin, or because the server has refused a write —
// the tab says so ONCE, at the top, and shows every control that would write
// as unavailable instead of failing on each click. A page at
// `http://localhost:<port>` cannot read any `/api` answer at all, so the
// decision is the client's own (`models/own-window.ts`).
//
// Unavailable means `aria-disabled`, never native `disabled`: the controls stay
// in the tab order (a `disabled` control that had focus drops it to the page),
// and each one's handler does nothing.
const access = createModelsWriteAccess();

// Heard, not only seen. A live region announces a CHANGE to a region that is
// already in the accessibility tree; this tab is rebuilt on every tab switch,
// so a region that mounted with its text would be read out by nothing
// (`LiveRegion.svelte`). The region below is mounted empty and its text
// arrives after a real delay — or, when the server's refusal lands while the
// tab is open, with that state change itself.
//
// KNOWN LIMIT, accepted — do not "fix" it by filling the region at once. For
// these 300 ms the element the unavailable controls are described by is empty,
// so a control focused inside that window is announced as unavailable with no
// reason. Filling it at mount removes the delay and, with it, the announcement.
const ANNOUNCE_DELAY_MS = 300;
let announceReady = $state(false);
onMount(() => {
  const timer = setTimeout(() => {
    announceReady = true;
  }, ANNOUNCE_DELAY_MS);
  return () => clearTimeout(timer);
});
const ownWindowAnnouncement = $derived(announceReady && access.blocked ? access.notice : "");

/** For a radio or checkbox: when `refused`, cancel the activation, so the DOM
 *  never toggles and no `change` fires (covers the label, Space and the
 *  pointer). `refused` is "not Tandem's own window", or, on an old cloud
 *  entry's row, that its provider can't be used (#1123). */
function refuseWhen(event: Event, refused: boolean) {
  if (refused) event.preventDefault();
}

/** The Default radios. A cancelled activation should put the previously
 *  checked radio back by itself; this does not rely on it, and re-states the
 *  whole group from the store once the event has finished. */
function refuseDefaultWhen(event: Event, refused: boolean) {
  if (!refused) return;
  event.preventDefault();
  const group = (event.currentTarget as HTMLInputElement).name;
  queueMicrotask(() => {
    for (const el of document.getElementsByName(group)) {
      const radio = el as HTMLInputElement;
      radio.checked = radio.value === models.defaultModelId;
    }
  });
}

// The server-owned "let local models comment and suggest changes" setting
// (#1123, ADR-039's opt-in tier). Loaded on every mount of this tab: the tab
// body is rebuilt on each tab switch and modal open, so this is also how a
// change made in another window is picked up (there is no live refresh). The
// call returns at once while dark. Lit, it sets the store's `loading` flag
// during this component's initialisation, which is outside any reaction, and
// everything else lands in promise continuations.
//
// Deliberately NOT gated on `readOnly`. That flag means the localStorage
// settings were written by a newer Tandem; this setting is a server file with
// no such schema, and switching it off must always be possible.
const localModel = createLocalModelSettings();
void localModel.load();

// The value is "settled" when a read or a save has told us what the server
// holds and no read is in flight. Otherwise the box is shown indeterminate and
// inert: it stays MOUNTED and focusable (`aria-disabled`, not `disabled`, which
// would drop keyboard focus to the page), but it claims nothing and a click on
// it does nothing — Retry and Switch off are the controls for that state.
const editingSettled = $derived(localModel.known && !localModel.loading);
/** A control that writes is unavailable: read-only settings, or not Tandem's
 *  own window. Styling only — the two states disable differently. */
const unavailable = $derived(readOnly || access.blocked);

// Retry and Switch off are replaced or removed by the state change they cause.
// A focused button that unmounts drops keyboard focus to the page, so each
// hands focus to the checkbox first — the one control here that never unmounts.
let editingBox = $state<HTMLInputElement | undefined>(undefined);

function retryEditingRead() {
  editingBox?.focus();
  void localModel.load();
}

function forceEditingOff() {
  if (access.blocked) return;
  editingBox?.focus();
  void localModel.setEditing(false);
}

function syncEditingBox(input: HTMLInputElement) {
  input.checked = editingSettled && localModel.editing;
  input.indeterminate = !editingSettled;
}

async function onEditingChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  if (!editingSettled || access.blocked) {
    syncEditingBox(input); // undo the browser's own toggle
    return;
  }
  await localModel.setEditing(input.checked);
  // Svelte skips a `checked` update whose value did not change, so after a
  // save that the server did not take, the DOM would keep the user's click.
  syncEditingBox(input);
}

/** The same store `SettingsChatAnswerer` below reads the switch into. */
const chatAnswerer = createChatAnswerer();

/**
 * Default decision DD1 of 2026-11-18 (#1123): Tandem never changes a default
 * the user set, so a cloud or switched-off default keeps every local model
 * from answering chat. Say so above the list whenever such a default is saved
 * beside at least one enabled local model, whatever chat is set to. Static
 * text: no role, no live region. Switched off wins over cloud (the resolver
 * checks `enabled` first). The instruction is left out when the Default radio
 * is disabled (`readOnly`) or unavailable (`access.blocked`). Derived from the
 * store facade, never captured at mount.
 */
const defaultBlocksLocalLine = $derived.by<string | null>(() => {
  const def = models.models.find((m) => m.id === models.defaultModelId);
  if (!def || (def.enabled && isLocalProvider(def.provider))) return null;
  if (!models.models.some((m) => m.enabled && isLocalProvider(m.provider))) return null;
  // The name as the row shows it; an empty one is left out with its commas.
  const name = def.displayName.trim() === "" ? "" : `, ${def.displayName},`;
  const why = def.enabled ? "is a cloud model" : "is switched off";
  const line = `Your Default model${name} ${why}, so your local models won't answer chat.`;
  if (readOnly || access.blocked) return line;
  const chatKnownLocal = chatAnswerer.known && chatAnswerer.answerer === "local";
  return chatKnownLocal
    ? `${line} To use one, mark it as Default.`
    : `${line} To use one, mark it as Default and set chat to your local model.`;
});

// Anthropic first per the D4 ordering anchor; remaining providers in
// declaration order. Derived from the contract (#1123): `grouped` makes a
// bucket only for a provider in this list, so a hand-written list silently
// stopped listing an entry of any provider it missed.
const PROVIDER_ORDER = MODELS_TAB_ORDER;

const grouped = $derived.by(() => {
  const out = new Map<ModelProvider, ModelRegistryEntry[]>();
  for (const p of PROVIDER_ORDER) out.set(p, []);
  for (const m of models.models) {
    const bucket = out.get(m.provider);
    if (bucket) bucket.push(m);
  }
  return out;
});

let editingEntry = $state<ModelRegistryEntry | undefined>(undefined);
// Where focus goes when the window closes (#1123, ADR-039 item 27): the id of
// the entry whose Edit or View opened it, or null for an Add. An id, never the
// opener element: a provider change can move the row to another bucket (new
// DOM), and a rollback can swap the list for the empty state. Plain, never
// rendered.
let returnToId: string | null = null;
// Bumped by every open and every close. A save captures it before its await
// and acts afterwards only if it still matches, so a save that settles after
// its window was closed (and perhaps another opened) can neither close nor
// fill the new one. Plain, never rendered.
let openGen = 0;
// The return target of the window that closed last, for a save that settles
// after its window closed: its rollback can detach the button focus went to.
let lastReturnId: string | null = null;
// The element holding the list and both Add buttons, for the focus lookups.
let listEl = $state<HTMLElement | undefined>(undefined);
let editorOpen = $state(false);
let pendingDeleteId = $state<string | null>(null);
// Modal-scoped error: a save failure (pre-write keychain throw OR a write that
// rolled back) shown INSIDE the open ModelEditModal — the active surface during
// a save. The list-level banner below binds the store's reactive `saveError`,
// which surfaces failures from the fire-and-forget mutators (default/toggle/
// delete) that have no modal.
let modalError = $state<string | null>(null);

/** The element in the list whose `data-testid` is exactly `testId`. Compared as
 *  a string: an entry id comes from a hand-editable file and may hold quotes or
 *  backslashes, so it is never built into a CSS selector. */
function byTestId(testId: string): HTMLElement | null {
  if (!listEl) return null;
  for (const el of listEl.querySelectorAll<HTMLElement>("[data-testid]")) {
    if (el.getAttribute("data-testid") === testId) return el;
  }
  return null;
}

/** Focus back in the list after the window closes: the Edit or View button of
 *  the entry it was opened for, looked up again, else whichever "Add" button
 *  is there. */
function focusListAfterWindow(returnId: string | null) {
  const target =
    (returnId !== null ? byTestId(`model-edit-btn-${returnId}`) : null) ??
    byTestId("model-add-btn");
  target?.focus();
}

/** Focus was dropped: on the page, nowhere, or on an element no longer in it. */
function focusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

function openAdd() {
  if (access.blocked) return;
  openGen++;
  returnToId = null;
  editingEntry = undefined;
  modalError = null;
  models.clearError(); // drop a stale list banner so it can't co-show with a modal error
  editorOpen = true;
}

function openEdit(entry: ModelRegistryEntry) {
  if (access.blocked) return;
  openGen++;
  returnToId = entry.id;
  editingEntry = entry;
  modalError = null;
  models.clearError();
  editorOpen = true;
}

async function handleSave(data: {
  provider: ModelProvider;
  displayName: string;
  modelId: string;
  plaintextApiKey?: string | null;
  endpoint?: string;
  enabled: boolean;
}) {
  const { plaintextApiKey, ...patch } = data;
  // Captured before the await: what follows acts only for this window.
  const gen = openGen;
  const returnId = returnToId;
  const editingId = editingEntry?.id;
  modalError = null;
  try {
    // The store rolls back WITHOUT throwing, so branch on the return, not the
    // try/catch: a non-commit keeps the modal open with the error visible.
    const committed =
      editingId !== undefined
        ? await models.updateModel(editingId, patch, plaintextApiKey)
        : (await models.addModel(patch, plaintextApiKey ?? undefined)) !== null;
    if (gen !== openGen) return await afterStaleSave();
    if (!committed) {
      // Refused because this is not Tandem's own window: the dialog stays
      // open with what was typed, Save goes unavailable, and it says why.
      modalError = access.blocked
        ? access.notice
        : (models.saveError ?? "Failed to save model changes.");
      return;
    }
    openGen++;
    lastReturnId = returnId;
    editorOpen = false;
    editingEntry = undefined;
    // Same task as the close (microtasks only), so focus is back in the list
    // before Settings' next-frame recovery looks for stranded focus.
    await tick();
    focusListAfterWindow(returnId);
  } catch (err) {
    if (gen !== openGen) return await afterStaleSave();
    // The API key could not be saved, so nothing was. `local-model-keys.ts`
    // already shapes the message, which never holds the key or raw server
    // output; surface it as-is.
    modalError = err instanceof Error ? err.message : "Failed to save";
  }
}

/** A save that settled after its window closed changes nothing, except that a
 *  rollback which removed the focused button (the list's "+ Add model" going
 *  back to the empty state, or a row moving back to its old bucket) has its
 *  focus put back in the list. Never while another window is open. */
async function afterStaleSave() {
  await tick();
  // By the window that closed LAST: the focused button a rollback can detach
  // is the one that close put focus on, not necessarily this save's own.
  if (!editorOpen && focusLost()) focusListAfterWindow(lastReturnId);
}

function closeModal() {
  const returnId = returnToId;
  lastReturnId = returnId;
  openGen++;
  const gen = openGen;
  editorOpen = false;
  editingEntry = undefined;
  modalError = null;
  models.clearError();
  // After the window unmounts, in the same task (microtasks only), so focus is
  // back in the list before Settings' next-frame recovery would put it on the
  // Models nav button.
  void tick().then(() => {
    if (gen === openGen && !editorOpen) focusListAfterWindow(returnId);
  });
}

const hasModel = (id: string) => models.models.some((m) => m.id === id);

/** Every row's entry id, in the order the list shows them. */
function rowIds(): string[] {
  return PROVIDER_ORDER.flatMap((p) => grouped.get(p) ?? []).map((m) => m.id);
}

// Focus through Delete (#1123, ADR-039 item 27; Rulings R-c, R-d). Each swap of
// Delete for Confirm and Cancel, and back, unmounts the focused button, so each
// hands focus on itself.
// A Confirm whose delete is still in flight (queued behind another write,
// say). Its button stays mounted meanwhile, so a doubled Enter would otherwise
// send the delete twice. Plain, never rendered.
const deleting = new Set<string>();

async function confirmDelete(id: string) {
  if (access.blocked) return;
  if (deleting.has(id)) return;
  deleting.add(id);
  try {
    await runDelete(id);
  } finally {
    deleting.delete(id);
  }
}

async function runDelete(id: string) {
  const ids = rowIds();
  const at = ids.indexOf(id);
  const successor = at === -1 ? undefined : (ids[at + 1] ?? ids[at - 1]);
  // The element this flow last focused. After the call settles or rolls back,
  // focus is moved only when it is truly lost (on <body> or a detached
  // element) or still on that element: anywhere else, including where
  // Settings' own recovery put it, it is left alone (the review session's
  // ruling on A5). Never while the add-model window is open.
  let placed: HTMLElement | null = null;
  const place = (el: HTMLElement | null) => {
    el?.focus();
    if (el) placed = el;
  };
  const mayMove = () => !editorOpen && (focusLost() || document.activeElement === placed);
  let call: Promise<void>;
  if (successor !== undefined) {
    // Another row stays: its Delete takes focus before this row can go (else,
    // should it be missing, whichever Add button there is).
    place(byTestId(`model-delete-btn-${successor}`) ?? byTestId("model-add-btn"));
    call = models.deleteModel(id);
  } else {
    // The only row. The store applies its removal when the write's turn comes
    // (at once when nothing is queued ahead of it), so the empty state's Add
    // button is focused only once the row is really gone; with an earlier
    // write queued, nothing yet (Accepted: Settings' recovery may put focus on
    // the Models nav button, and it then stays there).
    call = models.deleteModel(id);
    await tick();
    if (!hasModel(id)) place(byTestId("model-add-btn"));
  }
  await call;
  // Refused because this is not Tandem's own window: keep the pair on screen
  // (Confirm now unavailable, Cancel live) so the focused button does not
  // unmount under the keyboard. Only this row's pair: a Delete pressed on
  // another row meanwhile keeps its own.
  if (!access.blocked && pendingDeleteId === id) pendingDeleteId = null;
  if (hasModel(id)) {
    // Rolled back: the row is back (as new DOM). When focus is moved, the
    // restored row is the target, even when an Add button exists.
    await tick();
    if (!mayMove()) return;
    byTestId(
      pendingDeleteId === id ? `model-delete-cancel-${id}` : `model-delete-btn-${id}`,
    )?.focus();
  } else if (successor === undefined) {
    await tick();
    if (mayMove()) byTestId("model-add-btn")?.focus();
  }
}

async function askDelete(id: string) {
  if (access.blocked) return;
  pendingDeleteId = id;
  // Cancel, not Confirm (Ruling R-c): a held or doubled Enter cannot delete.
  await tick();
  byTestId(`model-delete-cancel-${id}`)?.focus();
}

async function cancelDelete(id: string) {
  if (pendingDeleteId === id) pendingDeleteId = null;
  await tick();
  byTestId(`model-delete-btn-${id}`)?.focus();
}
</script>

<!-- Mounted always and empty until there is something to say; see the comment
     on `announceReady`. The visible copy below is hidden from assistive tech so
     the sentence is not read twice. -->
<LiveRegion srOnly message={ownWindowAnnouncement} id="models-own-window-msg" data-testid="models-own-window-live" />
{#if access.blocked}
  <div
    aria-hidden="true"
    data-testid="models-own-window-notice"
    style="margin-bottom: var(--tandem-space-3); padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-warning-border); border-radius: var(--tandem-r-3); background: var(--tandem-warning-bg); color: var(--tandem-warning-fg-strong); font-size: 13px;"
  >
    {access.notice}
  </div>
{/if}

<SettingsChatAnswerer {access} {announceReady} />

<SettingsSection id="local-models">
  <p style="margin: 0 0 4px; font-size: 12px; color: var(--tandem-fg-muted);">
    Turning a model on, or making it the Default, doesn't choose who answers your chat.
  </p>
  <!-- #1123 R4 (S1, S2): what a local model can be and what Tandem sends it.
       Outside the list-state branch below, so it shows in all five states. -->
  <div
    data-testid="models-local-intro"
    style="display: flex; flex-direction: column; gap: 4px; margin-bottom: var(--tandem-space-3); font-size: 12px; color: var(--tandem-fg-muted);"
  >
    <p style="margin: 0;">{LOCAL_SERVERS_LINE} Model details are under Add model or Edit.</p>
    <p style="margin: 0;">{LOCAL_REQUEST_LINE}</p>
  </div>

  <div bind:this={listEl} style="display: flex; flex-direction: column; gap: var(--tandem-space-3);">
    {#if defaultBlocksLocalLine !== null}
      <!-- DD1 (#1123): a cloud or switched-off default keeps local models from
           answering. Above the first model row; static, no role, no live region. -->
      <p style="margin: 0; font-size: 12px; color: var(--tandem-fg-muted);">
        {defaultBlocksLocalLine}
      </p>
    {/if}
    {#if models.loading}
      <!-- Load in flight: a skeleton, NOT the "No models configured" empty state —
           `_models` is still [] mid-load and asserting "none" would be a lie. -->
      <div
        data-testid="models-loading"
        aria-busy="true"
        aria-label="Loading models"
        style="display: flex; flex-direction: column; gap: 4px;"
      >
        {#each [0, 1, 2] as i (i)}
          <div
            style="height: 44px; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-3); background: var(--tandem-surface-muted);"
          ></div>
        {/each}
      </div>
    {:else if models.loadFailed && access.foreign}
      <!-- A page that is plainly not Tandem's own (`http://localhost:<port>` can
           read nothing from the server) AND the read failed: the notice above is
           the whole explanation. No alert and no Retry — a Retry here could never
           succeed. (A development page that was merely refused a write is not
           `access.foreign`, so it keeps the ordinary load error and its Retry
           below. Its read is refused too, since the server's models reads
           answer only Tandem's own window once local models are on — #1123
           item 31 — so it reaches the load error rather than the list.) This branch is still TAKEN, so the list never
           falls through to "No models configured". -->
    {:else if models.loadFailed}
      <!-- Load threw: distinct from the empty state so we never claim "no models"
           when the truth is the fetch failed. Offers a retry via `reload`. -->
      <div
        role="alert"
        data-testid="models-load-error"
        style="padding: var(--tandem-space-5) var(--tandem-space-3); text-align: center; border: 1px dashed var(--tandem-error-border); border-radius: var(--tandem-r-3); color: var(--tandem-fg-muted); font-size: 13px;"
      >
        <p style="margin: 0 0 var(--tandem-space-3) 0;">Couldn't load your models from the server.</p>
        <button
          type="button"
          data-testid="models-reload-btn"
          onclick={() => models.reload()}
          style="padding: 6px var(--tandem-space-3); font-size: 13px; font-weight: 500; border: 1px solid var(--tandem-accent-border); border-radius: var(--tandem-r-2); cursor: pointer; background: var(--tandem-surface); color: var(--tandem-accent);"
        >
          Retry
        </button>
      </div>
    {:else if models.models.length === 0}
      <div
        data-testid="models-empty-state"
        style="padding: var(--tandem-space-5) var(--tandem-space-3); text-align: center; border: 1px dashed var(--tandem-border-strong); border-radius: var(--tandem-r-3); color: var(--tandem-fg-muted); font-size: 13px;"
      >
        <p style="margin: 0 0 var(--tandem-space-3) 0;">No models configured.</p>
        <button
          type="button"
          data-testid="model-add-btn"
          disabled={readOnly}
          aria-disabled={access.blocked}
          aria-describedby="models-own-window-msg"
          onclick={openAdd}
          style="padding: 6px var(--tandem-space-3); font-size: 13px; font-weight: 500; border: none; border-radius: var(--tandem-r-2); {disabledControlStyle(unavailable)} background: var(--tandem-accent); color: var(--tandem-accent-fg);"
        >
          Add your first model
        </button>
      </div>
    {:else}
      <div style="display: flex; flex-direction: column; gap: var(--tandem-space-3);">
        {#each PROVIDER_ORDER as provider (provider)}
          {@const bucket = grouped.get(provider) ?? []}
          {#if bucket.length > 0}
            <div>
              <h4 class="settings-section-label">
                {providerHeading(provider)}
              </h4>
              <div style="display: flex; flex-direction: column; gap: 4px;">
                {#each bucket as entry, i (entry.id)}
                  {@const unusableProvider = !isLocalProvider(entry.provider)}
                  {@const rowName = modelRowName(entry)}
                  {@const reasonId = `model-unavailable-${provider}-${i}`}
                  {@const rowDescribedBy = unusableProvider
                    ? `${reasonId} models-own-window-msg`
                    : "models-own-window-msg"}
                  <!-- An old cloud entry (#1123, ADR-039's "Shown as unavailable"):
                       listed, with why it can't be used; its Default and On/Off
                       keep their checked state but are unavailable and say why;
                       its window is a view; Delete works. The reason's HTML id is
                       built from the provider and index, never `entry.id`, which a
                       hand-edited file can fill with spaces. -->
                  <div
                    data-testid={`model-row-${entry.id}`}
                    style="display: flex; align-items: center; gap: var(--tandem-space-2); padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-3); background: var(--tandem-surface);"
                  >
                    <div style="flex: 1; min-width: 0;">
                      <div
                        style="font-size: 13px; color: var(--tandem-fg); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                      >
                        {entry.displayName}
                      </div>
                      <div
                        style="font-size: 11px; color: var(--tandem-fg-subtle); font-family: var(--tandem-font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                      >
                        {entry.modelId}
                      </div>
                      {#if unusableProvider}
                        <!-- Its colour is pinned by a source test on THIS tag (the one
                             carrying the sentence's data-testid); moving the style to
                             a class means moving that pin with it. -->
                        <div
                          id={reasonId}
                          data-testid={`model-unavailable-${entry.id}`}
                          style="font-size: 11px; color: var(--tandem-fg-muted);"
                        >
                          This provider can't be used in Tandem.
                        </div>
                      {/if}
                    </div>
                    <label
                      style="display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--tandem-fg-muted);"
                      title="Use as the default model"
                    >
                      <input
                        type="radio"
                        name="default-model"
                        data-testid={`model-default-${entry.id}`}
                        aria-label={rowControlName("Default", rowName, ": ")}
                        value={entry.id}
                        checked={models.defaultModelId === entry.id}
                        disabled={readOnly}
                        aria-disabled={access.blocked || unusableProvider}
                        aria-describedby={rowDescribedBy}
                        onclick={(e) => refuseDefaultWhen(e, access.blocked || unusableProvider)}
                        onchange={() => {
                          if (!access.blocked && !unusableProvider) void models.setDefault(entry.id);
                        }}
                        style="accent-color: var(--tandem-accent); {disabledControlStyle(unavailable || unusableProvider)}"
                      />
                      <span>Default</span>
                    </label>
                    <label
                      style="display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--tandem-fg-muted);"
                    >
                      <input
                        type="checkbox"
                        data-testid={`model-toggle-${entry.id}`}
                        aria-label={rowControlName(entry.enabled ? "On" : "Off", rowName, ": ")}
                        checked={entry.enabled}
                        disabled={readOnly}
                        aria-disabled={access.blocked || unusableProvider}
                        aria-describedby={rowDescribedBy}
                        onclick={(e) => refuseWhen(e, access.blocked || unusableProvider)}
                        onchange={() => {
                          if (!access.blocked && !unusableProvider) void models.toggleEnabled(entry.id);
                        }}
                        style="accent-color: var(--tandem-accent); {disabledControlStyle(unavailable || unusableProvider)}"
                      />
                      <span>{entry.enabled ? "On" : "Off"}</span>
                    </label>
                    <button
                      type="button"
                      data-testid={`model-edit-btn-${entry.id}`}
                      aria-label={rowControlName(unusableProvider ? "View" : "Edit", rowName)}
                      disabled={readOnly}
                      aria-disabled={access.blocked}
                      aria-describedby="models-own-window-msg"
                      onclick={() => openEdit(entry)}
                      style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg); {disabledControlStyle(unavailable)}"
                    >
                      {unusableProvider ? "View" : "Edit"}
                    </button>
                    {#if pendingDeleteId === entry.id}
                      <button
                        type="button"
                        data-testid={`model-delete-confirm-${entry.id}`}
                        aria-label={rowControlName("Confirm", rowName === "" ? "" : `deleting ${rowName}`)}
                        disabled={readOnly}
                        aria-disabled={access.blocked}
                        aria-describedby="models-own-window-msg"
                        onclick={() => confirmDelete(entry.id)}
                        style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-error-border); border-radius: var(--tandem-r-2); background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong); {disabledControlStyle(unavailable)}"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        data-testid={`model-delete-cancel-${entry.id}`}
                        aria-label={rowControlName("Cancel", rowName === "" ? "" : `deleting ${rowName}`)}
                        onclick={() => cancelDelete(entry.id)}
                        style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg-muted); cursor: pointer;"
                      >
                        Cancel
                      </button>
                    {:else}
                      <button
                        type="button"
                        data-testid={`model-delete-btn-${entry.id}`}
                        aria-label={rowControlName("Delete", rowName)}
                        disabled={readOnly}
                        aria-disabled={access.blocked}
                        aria-describedby="models-own-window-msg"
                        onclick={() => askDelete(entry.id)}
                        style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-error-fg-strong); {disabledControlStyle(unavailable)}"
                      >
                        Delete
                      </button>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/each}
      </div>

      <button
        type="button"
        data-testid="model-add-btn"
        disabled={readOnly}
        aria-disabled={access.blocked}
        aria-describedby="models-own-window-msg"
        onclick={openAdd}
        style="align-self: flex-start; padding: 6px var(--tandem-space-3); font-size: 13px; font-weight: 500; border: 1px solid var(--tandem-accent-border); border-radius: var(--tandem-r-2); {disabledControlStyle(unavailable)} background: var(--tandem-surface); color: var(--tandem-accent);"
      >
        + Add model
      </button>
    {/if}
  </div>
</SettingsSection>

<!-- Rendered outside the loading / load-failed / empty / list chain above, so
     the off switch is there in every state of the list. -->
<SettingsSection
  id="local-suggestions" data-testid="local-model-editing-section"
  style="display: flex; flex-direction: column; gap: var(--tandem-space-2); margin-top: var(--tandem-space-4); padding-top: var(--tandem-space-3); border-top: 1px solid var(--tandem-border);"
>
  <label
    style="display: flex; align-items: flex-start; gap: var(--tandem-space-2); font-size: 13px; color: var(--tandem-fg);"
  >
    <input
      type="checkbox"
      data-testid="local-model-editing-toggle"
      bind:this={editingBox}
      checked={editingSettled && localModel.editing}
      indeterminate={!editingSettled}
      aria-disabled={!editingSettled || access.blocked}
      aria-describedby="local-model-editing-help models-own-window-msg"
      onchange={onEditingChange}
      style="margin-top: 2px; accent-color: var(--tandem-accent); cursor: {editingSettled &&
      !access.blocked
        ? 'pointer'
        : 'not-allowed'}; opacity: {access.blocked ? 0.5 : 1};"
    />
    <span>Let local models comment and suggest changes</span>
  </label>
  {#if !editingSettled && !access.foreign}
    <!-- (Not shown on a page that can read nothing from the server, #2404: a
         Retry there could never succeed. On a page that was merely refused a
         write, the read error and its Retry stay — reads still work — but
         neither Switch off is offered: Off follows the same rule as On.)
         The server's value is not known (still reading, or the read failed), so
         the box above is indeterminate and inert. Switch off is offered in both
         cases: a read that hangs or fails must not be the reason commenting
         cannot be turned off. Live-region roles sit on the TEXT only.
         Known limit: "Checking…" mounts with its text already inside its
         `role="status"` element, and some screen readers announce a live
         region only when its content changes after it exists. -->
    <div
      style="display: flex; flex-wrap: wrap; align-items: center; gap: var(--tandem-space-2); font-size: 12px; color: var(--tandem-fg-muted);"
    >
      {#if localModel.loadFailed && !localModel.loading}
        <span role="alert" data-testid="local-model-editing-load-error">
          Couldn't read whether local models may comment and suggest changes.
        </span>
        <button
          type="button"
          data-testid="local-model-editing-retry"
          onclick={retryEditingRead}
          style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg); cursor: pointer;"
        >
          Retry
        </button>
        {#if !access.blocked}
          <button
            type="button"
            data-testid="local-model-editing-force-off"
            onclick={forceEditingOff}
            style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg); cursor: pointer;"
          >
            Switch off
          </button>
        {/if}
      {:else}
        <span role="status" data-testid="local-model-editing-loading">Checking…</span>
        {#if !access.blocked}
          <button
            type="button"
            data-testid="local-model-editing-force-off-pending"
            onclick={forceEditingOff}
            style="padding: 2px var(--tandem-space-2); font-size: 11px; border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-2); background: var(--tandem-surface); color: var(--tandem-fg); cursor: pointer;"
          >
            Switch off
          </button>
        {/if}
      {/if}
    </div>
  {/if}
  <p
    id="local-model-editing-help"
    style="margin: 0; font-size: 12px; color: var(--tandem-fg-muted);"
  >
    Experimental — review every suggestion. This applies only while chat is set to your local
    model; while chat is set to Connected assistant, local models are sent nothing. When this is on, your
    local model can add comments and suggest replacements, except in Solo mode, where it replies
    in chat only. When it is off, it can read your document and reply in chat only. A change here
    applies from your next message; switching it off also stops a reply that is already running
    from adding more.
  </p>
  {#if localModel.saveNotice && !access.blocked}
    <div
      role="alert"
      data-testid="local-model-editing-error"
      style="padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-error-border); border-radius: var(--tandem-r-3); background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong); font-size: 12px;"
    >
      {localModel.saveNotice}
    </div>
  {/if}
</SettingsSection>

<!-- List-level banner: the store's reactive `saveError`, set by a rolled-back
     fire-and-forget mutator (default/toggle/delete). Suppressed while the editor
     is open (the modal owns error display via `modalError` — else the same
     message co-shows here behind the scrim) and while `loadFailed` (that state
     renders its own message + retry above). -->
{#if models.saveError && !editorOpen && !models.loadFailed && !access.blocked}
  <div
    role="alert"
    data-testid="models-save-error"
    style="padding: var(--tandem-space-2) var(--tandem-space-3); border: 1px solid var(--tandem-error-border); border-radius: var(--tandem-r-3); background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong); font-size: 12px;"
  >
    {models.saveError}
  </div>
{/if}

{#if editorOpen}
  <ModelEditModal
    entry={editingEntry}
    error={modalError ?? (access.blocked ? access.notice : null)}
    saveUnavailable={access.blocked}
    onCancel={closeModal}
    onSave={handleSave}
  />
{/if}
