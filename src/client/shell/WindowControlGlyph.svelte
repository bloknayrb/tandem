<script lang="ts">
let {
  kind,
  isMaximized = false,
}: {
  kind: "minimize" | "maximize" | "close";
  isMaximized?: boolean;
} = $props();
</script>

{#if kind === "minimize"}
  <svg
    width="10"
    height="1"
    viewBox="0 0 10 1"
    aria-hidden="true"
    focusable="false"
  >
    <rect width="10" height="1" fill="currentColor" />
  </svg>
{:else if kind === "maximize"}
  {#if isMaximized}
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3 0H10V7H7V10H0V3H3V0ZM3 3H1V9H6V7H3V3ZM4 1V6H9V1H4Z"
        fill="currentColor"
      />
    </svg>
  {:else}
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M0 0H10V10H0V0ZM1 2V9H9V2H1Z" fill="currentColor" />
    </svg>
  {/if}
{:else}
  <svg
    width="10"
    height="10"
    viewBox="0 0 10 10"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M1 0L0 1L4 5L0 9L1 10L5 6L9 10L10 9L6 5L10 1L9 0L5 4L1 0Z"
      fill="currentColor"
    />
  </svg>
{/if}
