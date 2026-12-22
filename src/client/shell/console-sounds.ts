// Independent of message notifications. Silence is the default even if
// storage is unavailable, and no audio device opens until a user gesture.
const key = "tandem:console-control-sounds";
export function soundsEnabled(): boolean {
  try {
    return localStorage.getItem(key) === "on";
  } catch {
    return false;
  }
}

let context: AudioContext | undefined;
function play() {
  if (typeof AudioContext === "undefined") return;
  try {
    context ??= new AudioContext();
    const audio = context;
    if (audio.state !== "running") {
      // Don't queue notes that would all play on the next gesture.
      void audio.resume().catch(() => {});
      return;
    }
    const time = audio.currentTime;
    const tone = audio.createOscillator();
    const envelope = audio.createGain();
    tone.frequency.setValueAtTime(880, time);
    tone.frequency.setValueAtTime(1320, time + 0.028);
    envelope.gain.setValueAtTime(0, time);
    envelope.gain.linearRampToValueAtTime(0.025, time + 0.004);
    envelope.gain.exponentialRampToValueAtTime(0.0001, time + 0.085);
    tone.connect(envelope).connect(audio.destination);
    tone.start(time);
    tone.stop(time + 0.09);
  } catch {
    // An unavailable output device must never prevent a command.
  }
}

export function setSounds(enabled: boolean): boolean {
  try {
    localStorage.setItem(key, enabled ? "on" : "off");
  } catch {
    return false;
  }
  if (enabled) play();
  else closeAudio();
  return true;
}

function closeAudio() {
  void context?.close().catch(() => {});
  context = undefined;
}

export function consoleSounds(node: HTMLElement, active: boolean) {
  function click(event: MouseEvent) {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const button = event.target.closest("button:enabled");
    if (
      !button ||
      button.matches('[aria-disabled="true"]') ||
      !button.closest(
        ".title-bar, .tandem-fmtbar-wrap, .rail-tabs-row, .console-footer, .status-dock, .outline-item, .peek-strip",
      )
    )
      return;
    if (soundsEnabled()) play();
  }
  function update(enabled: boolean) {
    if (enabled) node.addEventListener("click", click, true);
    else {
      node.removeEventListener("click", click, true);
      closeAudio();
    }
  }
  update(active);
  return { update, destroy: () => update(false) };
}
