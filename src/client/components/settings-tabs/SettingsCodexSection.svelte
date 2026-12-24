<script lang="ts">
/**
 * "Codex" in Settings → AI Assistant: whether Tandem may start a turn in a
 * Codex session the user has open. The setting shows only once the server has
 * answered, so a failed read never shows a guess as the saved choice.
 */
import { onMount } from "svelte";
import {
  API_CODEX_WAKE,
  CODEX_WAKE_PROBLEMS,
  type CodexWakeProblem,
  type CodexWakeResponse,
} from "../../../shared/codex/contract";
import { API_BASE } from "../../utils/fileUpload";
import SettingsSection from "./SettingsSection.svelte";

const PROBLEM_COPY: Record<CodexWakeProblem, string> = {
  "not-found":
    "Tandem couldn't find the Codex program, so it can't wake Codex. Codex installed inside WSL can't be woken from here.",
  failed:
    "Codex refused Tandem's last attempt to wake it. It still sees your comments when you ask it to check Tandem.",
};

let status = $state<CodexWakeResponse | null>(null);
let unread = $state(false);
let saving = $state(false);
let error = $state<string | null>(null);

function parse(body: unknown): CodexWakeResponse | null {
  const { enabled, sessions, problem } = (body ?? {}) as Record<string, unknown>;
  if (typeof enabled !== "boolean" || typeof sessions !== "number") return null;
  const known = CODEX_WAKE_PROBLEMS.find((p) => p === problem);
  return { enabled, sessions, ...(known ? { problem: known } : {}) };
}

onMount(() => {
  const controller = new AbortController();
  void (async () => {
    try {
      const res = await fetch(`${API_BASE}${API_CODEX_WAKE}`, { signal: controller.signal });
      if (res.ok) status = parse(await res.json());
    } catch {
      // Said below, to a visit that asked for this section.
    }
    if (!controller.signal.aborted) unread = status === null;
  })();
  return () => controller.abort();
});

async function change(input: HTMLInputElement) {
  const enabled = input.checked;
  saving = true;
  error = null;
  try {
    const res = await fetch(`${API_BASE}${API_CODEX_WAKE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const next = parse(await res.json());
    if (next) status = next;
    if (!res.ok) {
      error =
        next && next.enabled === enabled
          ? "Changed for now, but it couldn't be saved. It may go back when Tandem restarts."
          : "Couldn't save this setting.";
    }
  } catch {
    error = "Couldn't save this setting.";
  } finally {
    saving = false;
    // The box shows what the server is doing, not what was clicked.
    if (status) input.checked = status.enabled;
  }
}
</script>

<SettingsSection id="codex" ready={status !== null}>
  {#snippet unready()}
    {unread ? "Tandem couldn't read this setting." : "Checking this setting…"}
  {/snippet}
  {#if status}
  <div class="codex-section" data-testid="settings-modal-codex">
    <label class="codex-option">
      <input
        type="checkbox"
        checked={status.enabled}
        disabled={saving}
        onchange={(e) => change(e.currentTarget)}
        aria-describedby="codex-wake-hint"
        data-testid="settings-modal-codex-wake"
      />
      <span>Wake Codex when I comment, reply or chat</span>
    </label>
    <div id="codex-wake-hint" class="settings-hint">
      Works with a Codex session you opened and connected to Tandem. Each wake starts a Codex turn,
      which uses your OpenAI plan.
      {#if status.enabled && status.sessions > 0}
        {status.sessions === 1
          ? "One Codex session can be woken now."
          : `${status.sessions} Codex sessions can be woken now.`}
      {/if}
    </div>
    {#if status.enabled && status.problem}
      <div class="settings-hint" role="status" data-testid="settings-modal-codex-problem">
        {PROBLEM_COPY[status.problem]}
      </div>
    {/if}
    {#if error}
      <div role="alert" class="codex-error" data-testid="settings-modal-codex-error">{error}</div>
    {/if}
  </div>
  {/if}
</SettingsSection>

<style>
  .codex-section {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }

  .codex-option {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    font-size: 12px;
    color: var(--tandem-fg);
  }

  .codex-error {
    font-size: 11px;
    color: var(--tandem-error-fg-strong);
  }
</style>
