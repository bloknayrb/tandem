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
    Sounds for tabs, buttons and other actions while the Console theme is on. With these on, a
    reply plays a Console sound, at this volume, instead of the reply sound above. If the reply
    sound is None or its volume is 0, replies stay silent.
  </div>
  <!-- Always there: screen readers announce a change inside a status, not a new one. -->
  <span role="status">
    {#if !consoleSoundSettings.remembered}
      This window can't save that choice. It lasts until you close the window.
    {/if}
  </span>
</div>

<style>
  .console-sound-setting input[type="range"] {
    flex: 1;
  }
</style>
