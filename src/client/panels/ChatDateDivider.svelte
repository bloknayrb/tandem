<script lang="ts">
let { label }: { label: string } = $props();
</script>

<div class="chat-date-divider" role="separator"><span>{label}</span></div>

<style>
  .chat-date-divider {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    margin: var(--tandem-space-3) 0;
    color: var(--tandem-fg-subtle);
    font-size: var(--tandem-text-xs);
  }
  .chat-date-divider::before,
  .chat-date-divider::after {
    content: "";
    height: 1px;
    flex: 1;
    background: var(--tandem-border);
  }
</style>
