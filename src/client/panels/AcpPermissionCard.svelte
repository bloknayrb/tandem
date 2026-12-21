<script lang="ts">
import type { AcpPermissionOptionKind, AcpPermissionRequestView } from "../../shared/acp/contract";

/**
 * In-chat ACP tool permission card dock (OpenCode v1, ADR-060).
 *
 * Security & accessibility invariants:
 * - Fixed Tandem button labels mapped ONLY from `option.kind` — never renders
 *   agent-controlled `option.name` as button copy (spoofing defense).
 * - ADR-060 D6: `allow_always` is never rendered; only `allow_once`,
 *   `reject_once`, and `reject_always`.
 * - Plain-text `<pre>` for command previews and diffs (never `{@html}`).
 * - Capped at `max-height: 45%; overflow-y: auto` so a burst of requests never
 *   pushes the composer out of view.
 * - When `aiDisabled` is true, "Allow once" is disabled while "Deny" stays
 *   enabled so pending turns always unwind cleanly.
 */

interface Props {
  pending: AcpPermissionRequestView[];
  aiDisabled: boolean;
  decidingId?: string | null;
  error?: string | null;
  onDecide: (
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ) => void | Promise<unknown>;
}

let { pending, aiDisabled, decidingId = null, error = null, onDecide }: Props = $props();

const OPTION_LABEL: Record<AcpPermissionOptionKind, string> = {
  allow_once: "Allow once",
  reject_once: "Deny",
  reject_always: "Always deny",
};

function labelForOption(kind: AcpPermissionOptionKind): string {
  return OPTION_LABEL[kind];
}
</script>

{#if pending.length > 0}
  <div
    class="acp-perm-dock"
    data-testid="acp-permission-dock"
    role="region"
    aria-label="OpenCode permission requests"
  >
    {#if error}
      <div class="acp-perm-error" role="alert" data-testid="acp-permission-error">
        {error}
      </div>
    {/if}
    {#each pending as req (req.requestId)}
      {@const busy = decidingId === req.requestId}
      {@const safeOptions = req.options.filter((o) => o.kind in OPTION_LABEL)}
      <div class="acp-perm-card" data-testid="acp-permission-card" data-request-id={req.requestId}>
        <div class="acp-perm-header">
          <span class="acp-perm-badge">OpenCode permission</span>
          {#if req.toolKind}
            <span class="acp-perm-kind">{req.toolKind}</span>
          {/if}
        </div>
        <div class="acp-perm-title" data-testid="acp-permission-title">{req.title}</div>
        {#if req.commandPreview}
          <pre class="acp-perm-pre" data-testid="acp-permission-command">{req.commandPreview}</pre>
        {/if}
        {#if req.locations && req.locations.length > 0}
          <div class="acp-perm-locations" data-testid="acp-permission-locations">
            {#each req.locations as loc, locIdx (locIdx)}
              <span class="acp-perm-loc">{loc}</span>
            {/each}
          </div>
        {/if}
        {#if req.diffs && req.diffs.length > 0}
          <div class="acp-perm-diffs" data-testid="acp-permission-diffs">
            {#each req.diffs as diff, idx (idx)}
              {#if diff.path}
                <div class="acp-perm-diff-path">{diff.path}</div>
              {/if}
              {#if diff.oldText}
                <pre class="acp-perm-pre">- {diff.oldText}</pre>
              {/if}
              {#if diff.newText}
                <pre class="acp-perm-pre">+ {diff.newText}</pre>
              {/if}
            {/each}
          </div>
        {/if}
        <div class="acp-perm-actions">
          {#each safeOptions as opt (opt.optionId)}
            {@const isAllow = opt.kind === "allow_once"}
            <button
              type="button"
              class={isAllow ? "acp-perm-btn acp-perm-btn-allow" : "acp-perm-btn acp-perm-btn-deny"}
              data-testid={`acp-permission-btn-${opt.kind}`}
              disabled={busy || (isAllow && aiDisabled)}
              onclick={() => onDecide(req.requestId, "selected", opt.optionId)}
            >
              {labelForOption(opt.kind)}
            </button>
          {/each}
          {#if safeOptions.length === 0}
            <button
              type="button"
              class="acp-perm-btn acp-perm-btn-deny"
              data-testid="acp-permission-cancel"
              disabled={busy}
              onclick={() => onDecide(req.requestId, "cancelled")}
            >
              Deny
            </button>
          {/if}
        </div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .acp-perm-dock {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    max-height: 45%;
    overflow-y: auto;
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
  }
  .acp-perm-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg-strong);
  }
  .acp-perm-card {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-accent-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface);
    box-shadow: var(--tandem-shadow-1);
  }
  .acp-perm-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-2);
    font-size: var(--tandem-text-xs);
  }
  .acp-perm-badge {
    font-weight: 600;
    color: var(--tandem-accent-fg-strong);
  }
  .acp-perm-kind {
    color: var(--tandem-fg-muted);
  }
  .acp-perm-title {
    font-size: var(--tandem-text-sm);
    font-weight: 500;
    color: var(--tandem-fg);
    word-break: break-word;
  }
  .acp-perm-pre {
    margin: 0;
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-xs);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 120px;
    overflow-y: auto;
  }
  .acp-perm-locations {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-1);
  }
  .acp-perm-loc {
    font-size: var(--tandem-text-xs);
    font-family: var(--tandem-font-mono);
    color: var(--tandem-fg-muted);
  }
  .acp-perm-diffs {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
  }
  .acp-perm-diff-path {
    font-size: var(--tandem-text-xs);
    font-family: var(--tandem-font-mono);
    color: var(--tandem-fg-subtle);
  }
  .acp-perm-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-1);
  }
  .acp-perm-btn {
    border-radius: var(--tandem-r-2);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    font-size: var(--tandem-text-xs);
    font-weight: 500;
    cursor: pointer;
    border: 1px solid var(--tandem-border);
  }
  .acp-perm-btn-allow {
    background: var(--tandem-accent);
    border-color: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  .acp-perm-btn-deny {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .acp-perm-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
