<script lang="ts">
import { TANDEM_PURCHASE_URL, TANDEM_SUPPORT_EMAIL, TRIAL_DAYS } from "../../shared/constants";
import { AI_TRIAL_PHRASE } from "../../shared/license-copy";
import { readStorage, writeStorage } from "../hooks/scratchpad-storage";
import { licenseStore } from "../hooks/useLicense.svelte";
import {
  TRIAL_REMINDER_KEY,
  TRIAL_REMINDER_NEVER,
  trialReminderQuiet,
  trialSnoozeDays,
  trialSnoozeUntil,
} from "../utils/license-ui";
import LiveRegion from "./LiveRegion.svelte";
import "./tandem-banner.css";

interface Props {
  /** The user chose "Don't show this again". `saved`: whether it could be stored. */
  onRemindersOff: (saved: boolean) => void;
}
const { onRemindersOff }: Props = $props();

// Trial countdown banner (#1116). Only renders during an active trial; the
// store is dormant (and `ui.showTrialBanner` false) when the gate is dark.
const ui = $derived(licenseStore.ui);

// A trial user can hold a licence file that fails to verify (#1521). `aiNotice`
// is null in a trial, so this keys on the reason code. Such a reader most likely
// paid: they are never shown the purchase link (ADR-040 decision 8), and this is
// a fault to fix, not a reminder, so it can't be put away.
const unverifiable = $derived(licenseStore.status?.licenseUnverifiable !== undefined);

let reminder = $state(readStorage(TRIAL_REMINDER_KEY));

/**
 * The pressed button is about to go, which would drop focus to the page's start.
 * The banner's host stays, so the next Tab carries on from here.
 */
function keepPlace(e: MouseEvent & { currentTarget: HTMLElement }): void {
  e.currentTarget.closest<HTMLElement>("[tabindex='-1']")?.focus({ preventScroll: true });
}

/** False when the browser refused to store it: it then holds until a reload. */
function saveReminder(value: string): boolean {
  reminder = value;
  return writeStorage(TRIAL_REMINDER_KEY, value);
}

// No timer: every licence poll assigns a new `status`, which `ui` derives from,
// so the clock is read again each minute and a snooze ends in an open window.
// While polls fail it doesn't, which is fine: nothing else works then either.
const visible = $derived(
  ui.showTrialBanner && (unverifiable || !trialReminderQuiet(reminder, Date.now())),
);
// A choice made in another tab holds here too. Without this a tab still showing
// the banner could write a snooze over "never".
function onStorage(e: StorageEvent): void {
  if (e.key === TRIAL_REMINDER_KEY || e.key === null) reminder = readStorage(TRIAL_REMINDER_KEY);
}
const snoozeDays = $derived(trialSnoozeDays(ui.trialDaysRemaining));
</script>

<svelte:window onstorage={onStorage} />

<!-- #1431: the region has to outlive the banner, so the host wraps the `{#if}`
     instead of being the node it creates. Honest caveat recorded with the fix:
     `licenseStore` is module-level, so a trial already known at App mount puts
     the text here in the very first commit — no mutation, nothing to announce.
     That case is unreachable by any wrapper; the wrapper fixes every trial that
     becomes known while the app is already up. -->
<LiveRegion data-testid="license-banner-live" tabindex="-1" style="outline: none">
  {#if visible}
    <div class="license-trial-banner tandem-banner--warning" data-testid="license-trial-banner">
      <span class="license-trial-banner__text">
        {#if ui.trialDaysRemaining != null}
          <strong data-testid="license-trial-days">{ui.trialDaysRemaining}</strong>
          of {TRIAL_DAYS} days left in your {AI_TRIAL_PHRASE}.
        {:else}
          You're on a {TRIAL_DAYS}-day {AI_TRIAL_PHRASE}.
        {/if}
        The editor is always free.
        {#if unverifiable}
          Your installed license couldn't be verified — see Settings → License.
        {:else}
          <!-- A purchase link, not just "activate a license": telling someone their
               trial is ending without saying where to buy one is a dead end. -->
          <a
            class="license-trial-banner__buy"
            data-testid="license-trial-buy"
            href={TANDEM_PURCHASE_URL}
            target="_blank"
            rel="noopener noreferrer">Buy a license</a
          >
          to keep the AI, or activate one in Settings → License.
          <!-- Every word counts here: one more line of banner at 1200x800 and the
               Console theme loses its key column (console-keys.spec.ts).
               The README promises beta testers who sent feedback a free license
               (ADR-040), signed by hand on request. Without this line the banner
               points such a tester at the purchase link. `target="_blank"` as
               for the buy link: the desktop WebView has no handler for a
               same-window `mailto:` navigation, and the editor's own links
               reach the mail client through `window.open` (`openHref`). -->
          Sent beta feedback? Email
          <a
            class="license-trial-banner__buy"
            data-testid="license-trial-beta"
            href={`mailto:${TANDEM_SUPPORT_EMAIL}`}
            target="_blank"
            rel="noopener noreferrer">{TANDEM_SUPPORT_EMAIL}</a
          > for a free one.
        {/if}
      </span>
      {#if !unverifiable}
        <span class="license-trial-banner__actions">
          {#if snoozeDays !== null}
            <button
              type="button"
              class="tandem-banner__cta"
              data-testid="license-trial-snooze"
              onclick={(e) => {
                keepPlace(e);
                saveReminder(String(trialSnoozeUntil(snoozeDays, Date.now())));
              }}
            >
              {snoozeDays === 1 ? "Remind me tomorrow" : `Remind me in ${snoozeDays} days`}
            </button>
          {/if}
          <button
            type="button"
            class="tandem-banner__cta"
            data-testid="license-trial-never"
            onclick={(e) => {
              keepPlace(e);
              onRemindersOff(saveReminder(TRIAL_REMINDER_NEVER));
            }}
          >
            Don't show this again
          </button>
        </span>
      {/if}
    </div>
  {/if}
</LiveRegion>

<style>
.license-trial-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--tandem-space-2) var(--tandem-space-3);
  padding: var(--tandem-space-2) var(--tandem-space-4);
  font-size: var(--tandem-text-sm);
  color: var(--tandem-warning-fg-strong);
  background: var(--tandem-warning-bg);
  border-bottom: 1px solid var(--tandem-warning-border);
}
/* A small basis: the text wraps beside the buttons, which drop below it only in
   a narrow window. */
.license-trial-banner__text {
  flex: 1 1 22em;
}
.license-trial-banner__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--tandem-space-2);
}
.license-trial-banner__text strong {
  font-weight: 700;
}
.license-trial-banner__buy {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
}
</style>
