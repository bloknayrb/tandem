<script lang="ts">
import { consoleSoundSettings } from "../shell/console-sound-settings.svelte";
import { playConsoleSound } from "../shell/console-sounds";
</script>

<div class="console-sound-settings">
  <label class="console-sound-setting">
    <input
      type="checkbox"
      data-testid="console-sounds-toggle"
      checked={consoleSoundSettings.enabled}
      onchange={(e) => consoleSoundSettings.setEnabled(e.currentTarget.checked)}
    />
    Console sounds
  </label>
  <label class="console-sound-setting">
    Volume
    <input
      type="range"
      data-testid="console-sounds-volume"
      min="0"
      max="100"
      step="5"
      aria-label="Console sounds volume"
      value={consoleSoundSettings.volume}
      disabled={!consoleSoundSettings.enabled}
      oninput={(e) => consoleSoundSettings.setVolume(e.currentTarget.valueAsNumber)}
      onchange={() => playConsoleSound("tab")}
    />
  </label>
  <div class="settings-hint">
    With these on, a reply from Claude plays a Console sound instead of the one under Notifications.
    If the sound there is None, or its volume is 0, replies stay silent.
  </div>
  {#if !consoleSoundSettings.remembered}
    <span role="status">This window can't save that choice. It lasts until you close the window.</span>
  {/if}
</div>

<style>
  .console-sound-setting input[type="range"] {
    flex: 1;
  }
</style>
