<script lang="ts">
import { warningStateColors } from "../utils/colors";

// Surface-wide forward-compat read-only notice, used by SettingsModal. Hosts
// gate rendering on their own `readOnly`; this component is presentational.
</script>

<div
  data-testid="settings-readonly-banner"
  role="note"
  style="flex-shrink: 0; padding: var(--tandem-space-2) var(--tandem-space-5); font-size: var(--tandem-text-xs); line-height: 1.4; background: {warningStateColors.background}; border-bottom: 1px solid {warningStateColors.border}; color: {warningStateColors.color};"
>
  Some preferences were saved by a newer Tandem. Those controls are read-only here.
</div>
