/**
 * While the desktop app installs an update, this window takes no input (#2868).
 *
 * The install stops Tandem's server and restarts the app, so anything typed
 * after the server last heard from this window would be gone. Once the update
 * is downloaded, the desktop side (`src-tauri/src/update_window.rs`) says so;
 * the window lets a word under way be finished, stops input, waits until the
 * server has everything, and answers.
 * It unlocks only when told that the app is not restarting after all: a timer
 * here could unlock in the middle of an install.
 *
 * Raw Markdown edits not applied yet make the desktop side refuse the install
 * (#2873; reported by `quit-risk.svelte.ts`).
 *
 * Not covered: text in a comment or chat box that was never sent, and a request
 * over HTTP (a reply) that is still on its way.
 */
import { quitRiskReported } from "../hooks/quit-risk.svelte.js";
import { allChangesReceived } from "../hooks/unsent-changes.svelte.js";
import { isTauriRuntime } from "../tauri/runtime.js";
import { sleep } from "../utils/sleep.js";
import { listenTauriEvent, type TauriEventModule } from "../utils/tauri-event.js";

const UPDATE_STOPPING_EVENT = "tandem://update-stopping";
const UPDATE_FAILED_EVENT = "tandem://update-failed";

/**
 * ProseMirror reads the end of an input-method composition up to 20 ms after the
 * editor loses focus, so the last typed characters are not in the document yet.
 */
const SETTLE_MS = 60;
/** Together with `GRACE_LIMIT_MS` two seconds shorter than `READY_LIMIT` in
 *  update_window.rs: an answer that comes too late to stop the install loses what
 *  it was about. */
const SEND_LIMIT_MS = 3000;
const POLL_MS = 25;
/** Nobody stops typing the moment a dialog opens, and on a slow machine keys
 *  pressed before it are still on their way. So it opens at the first pause of
 *  `PAUSE_MS`, or after `GRACE_LIMIT_MS` of typing without one. */
const PAUSE_MS = 400;
const GRACE_LIMIT_MS = 1500;

/** `settling`: keys are stopped, but the editor may still read what was typed. */
let phase = $state<"open" | "settling" | "locked">("open");

/** What the desktop side said this stop is for (`Stopping` in update_window.rs). */
let restartOnly = $state(false);

/** Whether the update is in place already, and Tandem only restarts. */
export function isRestartOnly(): boolean {
  return restartOnly;
}

/** Whether the "installing" dialog covers the window. */
export function isUpdateInstalling(): boolean {
  return phase !== "open";
}

/** Whether a change to a document must be refused: it could not be sent any more. */
export function isEditingFrozen(): boolean {
  return phase === "locked";
}

const KEY_EVENTS = ["keydown", "keypress"];
const EDIT_EVENTS = ["beforeinput", "paste", "cut", "drop"];

/** Input events seen, to tell typing from a pause. */
let inputs = 0;

function swallow(event: Event): void {
  inputs++;
  const stop = KEY_EVENTS.includes(event.type) ? phase !== "open" : phase === "locked";
  if (!stop) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * Wait for a pause in the typing. Counted in turns of the event loop, not by the
 * clock: a window too busy to read its keys has not seen a pause. A hidden one
 * is not waited for; nobody types there, and its timers are slowed down.
 */
async function pauseInTyping(): Promise<void> {
  const limit = performance.now() + GRACE_LIMIT_MS;
  let quiet = 0;
  while (quiet < PAUSE_MS && !document.hidden && performance.now() < limit) {
    const before = inputs;
    await sleep(POLL_MS);
    quiet = inputs === before ? quiet + POLL_MS : 0;
  }
}

interface UpdateLockDeps {
  loadEvent?: () => Promise<TauriEventModule>;
  ready?: (answer: { attempt: number; synced: boolean }) => Promise<unknown>;
}

/**
 * Call once, before the app is mounted: several components listen for keys on
 * `window` in the capture phase, and only a listener added earlier stops them.
 */
export function installUpdateLock(deps: UpdateLockDeps = {}): () => void {
  if (!isTauriRuntime()) return () => {};
  const loadEvent = deps.loadEvent ?? (() => import("@tauri-apps/api/event"));
  const ready =
    deps.ready ??
    (async (answer) => {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("update_window_ready", answer);
    });
  let current = 0;

  async function stop(attempt: number): Promise<void> {
    current = attempt;
    const latest = Date.now() + GRACE_LIMIT_MS + SEND_LIMIT_MS;
    await pauseInTyping();
    if (current !== attempt) return;
    // A busy window can stretch the pause past its limit; the answer stays on time.
    const deadline = Math.min(Date.now() + SEND_LIMIT_MS, latest);
    phase = "settling";
    await sleep(SETTLE_MS);
    if (current !== attempt) return;
    phase = "locked";
    while (!allChangesReceived() && Date.now() < deadline) await sleep(POLL_MS);
    // The desktop side decides on raw Markdown edits by the last report, so that
    // has to arrive before the answer.
    await Promise.race([quitRiskReported(), sleep(Math.max(0, deadline - Date.now()))]);
    if (current !== attempt) return;
    await ready({ attempt, synced: allChangesReceived() }).catch((err) =>
      console.warn("[update-lock] update_window_ready failed:", err),
    );
  }

  const events = [...KEY_EVENTS, ...EDIT_EVENTS];
  for (const type of events) window.addEventListener(type, swallow, { capture: true });
  const unlisten = [
    listenTauriEvent({
      loadEvent,
      event: UPDATE_STOPPING_EVENT,
      onEvent: (payload) => {
        const stopping = payload as { attempt: number; restartOnly: boolean };
        restartOnly = stopping.restartOnly;
        void stop(stopping.attempt);
      },
    }),
    listenTauriEvent({
      loadEvent,
      event: UPDATE_FAILED_EVENT,
      onEvent: () => {
        current = 0;
        phase = "open";
      },
    }),
  ];

  return () => {
    for (const type of events) window.removeEventListener(type, swallow, { capture: true });
    for (const off of unlisten) off();
    current = 0;
    phase = "open";
  };
}
