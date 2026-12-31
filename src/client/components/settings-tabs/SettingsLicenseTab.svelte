<script lang="ts">
import { untrack } from "svelte";
import { TANDEM_PURCHASE_URL, TANDEM_SUPPORT_EMAIL } from "../../../shared/constants";
import {
  formatGraceEndDate,
  licenseGraceMessage,
  licenseRemovalConsequence,
  unverifiableLicenseMessage,
} from "../../../shared/license-copy";
import { deactivateLicenseClient } from "../../hooks/useLicense";
import { licenseStore } from "../../hooks/useLicense.svelte";
import { DETAILS_UNREAD } from "../../settings/help-actions.svelte";
import { isTauriRuntime } from "../../tauri/runtime";
import LicenseActivateForm from "../LicenseActivateForm.svelte";
import type { SettingsTabContext } from "../SettingsModal.svelte";
import SettingsActionButton from "./SettingsActionButton.svelte";
import SettingsLinks from "./SettingsLinks.svelte";
import SettingsSection from "./SettingsSection.svelte";

// Settings → License (#1116). Shows the current status and reuses the shared
// activation form. Keep `$props()` as a single proxy and read via `ctx.foo`.
// (Destructuring `$props()` directly stays reactive — the compiler rewrites it
// to getters. What breaks is capturing into a local FIRST and then
// destructuring that: `let c = $props(); let { notify } = c` freezes at mount.)
let ctx: SettingsTabContext = $props();

// Captured once at init, not derived: the runtime never changes under a live
// component, and `EditorSettings.svelte` is the precedent for reading this
// discriminant that way.
const isDesktop = isTauriRuntime();

const ui = $derived(licenseStore.ui);
const status = $derived(licenseStore.status);
const statusUnavailable = $derived(licenseStore.statusUnavailable);
// Pre-flip (gate dark) `statusLabel` is "". The old fallback read "No license
// required", which tells a beta tester holding a free license that it's
// unnecessary — so they archive it, and then need it at the v1.0 flip. Say what
// is actually true instead: enforcement is off in THIS version.
// Whether a `tandem activate` would land where the server that answered us
// reads (#1789, review round 1). `isDesktop` alone is a WebView test, and the
// desktop sidecar serves this same client over http://127.0.0.1:3479 — opened
// there in a browser it reads false, so the withdrawn CLI hint came back on the
// one install where running it silently does nothing. Only the server can tell
// the two app-data roots apart, so it answers, and a missing field (LAN-scrubbed
// payload, failed poll, older server) reads as false: hide rather than mislead.
const cliActivateEffective = $derived(status?.cliActivateEffective === true);
const gateDark = $derived(status != null && !status.gateActive);
// On a dark build the gate reports nothing, so `statusLabel` is "". Say whether
// a license is actually installed — otherwise activating one changes nothing on
// screen and the "activate it now" hint below keeps nagging someone who just did.
const darkInstalled = $derived(gateDark && status?.licenseInstalled === true);
// The fallback is gated on `status != null` (#1789). With no status at all —
// a first poll that failed — `gateDark` and `darkInstalled` are both false, so
// the unconditional fallback read "Not enforced in this version": a claim about
// the build flag made from a fetch that never answered. The pill is the
// discriminating surface, so a warning line alone would leave the lie on screen.
const pillLabel = $derived(
  ui.statusLabel ||
    (status == null
      ? "License status unknown"
      : darkInstalled
        ? status.licenseeEmail
          ? `License installed for ${status.licenseeEmail} — takes effect at v1.0`
          : "License installed — takes effect at v1.0"
        : "Not enforced in this version"),
);

function onActivated(): void {
  ctx.notify("info", "License activated.");
}

// #2231: the grace period. The notice replaces the plain unverifiable warning
// rather than repeating its remedy beneath it.
const inGrace = $derived(status?.gateActive === true && status.status === "grace");
const graceEndsOn = $derived(status?.grace ? formatGraceEndDate(status.grace.endsAt) : "");

// #1943: "Remove license". Shown whenever there is a licence file to remove:
// a dark build says so with `licenseInstalled` (it verifies) or
// `licenseFileUnverifiable` (it does not — desktop has no `tandem deactivate`,
// so this button is the only route short of deleting it by hand); an armed one
// with the licensed status or an unverifiable code (grace included).
const canRemove = $derived(
  status != null &&
    (status.licenseInstalled === true ||
      (gateDark && status.licenseFileUnverifiable === true) ||
      (status.gateActive &&
        (status.status === "licensed" || status.licenseUnverifiable !== undefined))),
);
// What removing will do. Branches on the gate and on whether the key could be
// activated again here: a key failing BAD_SIGNATURE or UNSUPPORTED_VERSION is
// refused by activation too, so the copy must not promise otherwise.
const removeConsequence = $derived(
  licenseRemovalConsequence({
    gateActive: status?.gateActive === true,
    licenseUnverifiable: status?.licenseUnverifiable,
    darkFileUnverifiable: gateDark && status?.licenseFileUnverifiable === true,
  }),
);
// Someone without a license: the way to buy is the page's main button, above the
// key form, because that is the section every "AI is off" link and the trial
// banner land on. Never beside a license file that fails its check (that reader
// most likely paid), which the reason code covers, a trial included.
const offerPurchase = $derived(
  status?.gateActive === true &&
    (status.status === "trial" || status.status === "restricted") &&
    !(status.licenseUnverifiable || status.licenseFileUnverifiable),
);
let removeConfirming = $state(false);
let removing = $state(false);
let removeError = $state<string | null>(null);

// A poll can hide the Remove section while its confirm step is open; reset it
// so the section never reappears already armed.
$effect(() => {
  if (canRemove) return;
  untrack(() => {
    removeConfirming = false;
    removeError = null;
  });
});

async function confirmRemove(): Promise<void> {
  removing = true;
  removeError = null;
  const result = await deactivateLicenseClient();
  removing = false;
  if (!result.ok) {
    removeError = result.error;
    return;
  }
  removeConfirming = false;
  await licenseStore.refresh();
  // A failed refresh keeps the last status, so the tab would still show the
  // licence beside a "removed" toast; say so instead of contradicting it.
  const stale = licenseStore.statusUnavailable
    ? " Couldn't refresh the license status — reopen Settings to see it."
    : "";
  ctx.notify("info", (result.removed ? "License removed." : "No license was installed.") + stale);
}
</script>

{#snippet betaOffer()}
  Beta tester who sent feedback? Email
  <a
    data-testid="license-beta-link"
    href="mailto:{TANDEM_SUPPORT_EMAIL}"
    target="_blank"
    rel="noopener noreferrer">{TANDEM_SUPPORT_EMAIL}</a
  > for your free license.
{/snippet}

<div data-testid="license-settings-section" class="license-sections">
<SettingsSection id="license-status">
  <div class="license-pill" data-testid="license-status-pill">{pillLabel}</div>

  {#if gateDark && !darkInstalled}
    <div class="settings-hint" data-testid="license-gate-dark-hint">
      Tandem doesn't require a license yet. If you've already been sent one, activate it now —
      it will be needed in a future version, and a key that's been archived is easy to lose.
    </div>
  {:else if darkInstalled}
    <div class="settings-hint" data-testid="license-dark-installed-hint">
      Your license is saved on this device. Licensing isn't enforced in this version, so nothing
      changes yet — it will take effect automatically at v1.0. Nothing further to do.
    </div>
  {/if}

  {#if status?.gateActive && status.status === "licensed" && !status.updateWindowCurrent}
    <!-- The only in-app signal that updates have stopped. The updater itself
         reports "You're up to date" in this state, because a lapsed window is
         served the same no-update response as having nothing to install — so
         without this line the user has no way to learn it.

         There is no renewal link (removed 2026-10-09, ADR-040 decision B6):
         every key Tandem issues includes all future updates, so a dated window
         exists only on a key hand-signed with `--expires`, and there is no
         renewal product to sell. Support is the way out, because reaching this
         state with a sold key means something went wrong. -->
    <div class="license-warning" data-testid="license-update-window-ended">
      This license's update window has ended. Tandem keeps running exactly as it is, forever — but
      new releases are no longer offered on this device. Licenses normally include all future
      updates, so if you didn't expect this, email
      <a
        data-testid="license-window-support-link"
        href="mailto:{TANDEM_SUPPORT_EMAIL}"
        target="_blank"
        rel="noopener noreferrer">{TANDEM_SUPPORT_EMAIL}</a
      >.
    </div>
  {/if}

  <!-- The 60 s poll used to swallow every failure (#1789), so this state was
       invisible: either a frozen countdown the server may no longer agree with,
       or — on a first-poll failure — a pill asserting the gate is off. Split on
       whether there is a last known state at all.

       The `role="status"` container is rendered UNCONDITIONALLY and only its
       TEXT is toggled (review round 2). NVDA and JAWS announce changes to a live
       region that was already in the accessibility tree; a node inserted with its
       text already in place is routinely missed — which is the one case this
       block exists for, a screen-reader user sitting on an open Settings →
       License while the poll starts failing. Empty when there is nothing to say,
       so it occupies no space. Polite rather than `role="alert"` (the sibling
       below): it is transient and self-clearing on the next successful poll, so
       it must not interrupt. -->
  <div data-testid="license-status-live-region" role="status">
    {#if statusUnavailable}
      <div class="license-warning" data-testid="license-status-unavailable">
        {#if status != null}
          Tandem couldn't reach its local server, so this is the last known state and it may be
          out of date.
        {:else}
          Tandem hasn't reached its local server yet, so no license state is known on this device.
        {/if}
      </div>
    {/if}
  </div>

  {#if inGrace && status?.licenseUnverifiable}
    <!-- #2231: AI stays on until the grace period ends. Never a buy link (the
         one below is hidden whenever `licenseUnverifiable` is set). -->
    <div class="license-warning" data-testid="license-grace-notice" role="alert">
      {licenseGraceMessage(status.licenseUnverifiable, graceEndsOn || "the end of the grace period")}
    </div>
  {:else if status?.licenseUnverifiable}
    <div class="license-warning" data-testid="license-unverifiable-warning" role="alert">
      {unverifiableLicenseMessage(status.licenseUnverifiable)}
    </div>
  {/if}

</SettingsSection>

<SettingsSection id="activate-license">
  {#if offerPurchase}
    <div class="license-offer">
      <a
        class="settings-action license-buy"
        data-testid="license-buy-link"
        href={TANDEM_PURCHASE_URL}
        target="_blank"
        rel="noopener noreferrer">Buy a license</a
      >
      <div class="settings-hint">
        The editor is always free for personal use and individual self-hosting. A license is for
        the AI features: you pay once, and it runs forever and includes all future updates.
        {@render betaOffer()}
      </div>
    </div>
    <div class="settings-section-label" id="license-have-key">Already have a key?</div>
  {/if}
  <LicenseActivateForm {onActivated} quiet={offerPurchase} describedBy={offerPurchase ? "license-have-key" : undefined} />
  <!-- The CLI clause is browser/npm only (#1789). The desktop bundle ships no
       `tandem` binary — `bundle.resources` carries no `dist/cli` and
       `externalBin` is the two sidecars — and a separately installed npm CLI is
       worse than absent here: it writes `license.json` under its OWN env-paths
       root while the desktop points its sidecar at the Tauri app-data dir, so
       the activation succeeds and the app never sees it. No
       `npm install -g tandem-editor` escape hatch, for that reason.

       BOTH conditions, and the server's is the load-bearing one: `isDesktop` is
       a WebView test, so it misses the desktop's own client served over
       127.0.0.1 in a browser — the same wrong-root no-op, reached by a different
       route. `cliActivateEffective` is the server saying its app-data root is
       the npm one. `isDesktop` stays as the second layer for a desktop build
       whose sidecar somehow resolved the npm root anyway. -->
  <div class="settings-hint" style="margin-top: var(--tandem-space-1);">
    Paste a license key you received by email{#if !isDesktop && cliActivateEffective}, or run
      <code>tandem activate &lt;file&gt;</code> from the command line{/if}.{#if !offerPurchase}
      A valid license runs forever and includes all future updates.{/if}
  </div>
  <!-- The buy link hides from anyone holding an unverifiable licence file, a
       trial included (#1521, ADR-040 decision 8). `ui.aiNotice` is null during
       a trial by design, so this keys on the reason code directly: that reader
       most likely already paid. A dark build carries no reason code, only the
       additive `licenseFileUnverifiable` flag (#1943), and the Remove section
       beside this then says the file fails its check, so that flag hides it
       too. With no status yet (the first seconds after launch, or a first poll
       that failed) the reason code is not known either, so the link waits for
       it: an unverifiable holder saw it for ~10 s at launch (#2204 finding 1). -->
  <div class="settings-hint" style="margin-top: var(--tandem-space-2);">
    {#if status != null && !offerPurchase && !(status.licenseUnverifiable || status.licenseFileUnverifiable)}
      Don't have one yet?
      <a
        data-testid="license-buy-link"
        href={TANDEM_PURCHASE_URL}
        target="_blank"
        rel="noopener noreferrer">Buy a license</a
      >.
      <!-- The beta offer is for someone without a working key: never beside a
           licence that verifies, armed or dark. -->
      {#if !(darkInstalled || status?.status === "licensed")}
        {@render betaOffer()}
      {/if}
    {/if}
    <!-- Every mailto here opens in a new window: the desktop WebView has no
         handler for a same-window `mailto:` navigation. -->
    Trouble activating? Email
    <a
      data-testid="license-support-link"
      href="mailto:{TANDEM_SUPPORT_EMAIL}"
      target="_blank"
      rel="noopener noreferrer">{TANDEM_SUPPORT_EMAIL}</a
    > — please don't post your
    license key publicly, it contains your email address.
  </div>

</SettingsSection>

<SettingsSection id="license-terms">
  <div class="settings-hint" style="margin-bottom: var(--tandem-space-2);">
    The legal text Tandem is offered under. Your own license key is separate.
  </div>
  {#if ctx.help?.licenseOpenable}
    <SettingsActionButton
      data-testid="settings-modal-view-license-btn"
      action={ctx.help.license}
      ready={ctx.help.ready}
      label="Read license terms"
      busyLabel="Opening…"
    />
    {#if ctx.help.license.error}
      <div role="alert" data-testid="settings-modal-license-error" class="settings-action-error">
        {ctx.help.license.error}
      </div>
    {/if}
  {:else if ctx.help?.licensePath}
    <div class="settings-hint license-path" data-testid="license-terms-path" data-allow-context-menu>
      The text is in this file: <code>{ctx.help.licensePath}</code>
    </div>
  {:else if ctx.help?.ready}
    <div class="settings-hint">
      {ctx.help.unread
        ? DETAILS_UNREAD
        : "Tandem couldn't find the license file for this copy."}
    </div>
    <SettingsLinks to={["app-details"]} />
  {/if}
</SettingsSection>

    <!-- #1943: local only — deletes this device's license file and grace
         record, releases no seat. Inline two-step confirm (the Models & chat page's
         pattern), never `window.confirm`. -->
    <SettingsSection
      id="remove-license"
      ready={canRemove}
      data-testid="license-remove-section"
      style="padding-top: var(--tandem-space-5); border-top: 1px solid var(--tandem-border);"
    >
      {#if removeConfirming}
        <div class="license-warning" data-testid="license-remove-confirm">
          Remove the license from this device? {removeConsequence}
        </div>
        <div class="license-remove-actions">
          <button
            type="button"
            class="license-remove-danger"
            data-testid="license-remove-confirm-btn"
            disabled={removing}
            onclick={confirmRemove}>{removing ? "Removing…" : "Remove license"}</button
          >
          <button
            type="button"
            class="license-remove-cancel"
            data-testid="license-remove-cancel"
            disabled={removing}
            onclick={() => {
              removeConfirming = false;
              removeError = null;
            }}>Cancel</button
          >
        </div>
      {:else}
        <div class="settings-hint">
          Deletes the license from this device only. It is not released anywhere, and nothing is
          sent.
        </div>
        <div class="license-remove-actions">
          <button
            type="button"
            class="license-remove-danger"
            data-testid="license-remove-button"
            onclick={() => (removeConfirming = true)}>Remove license…</button
          >
        </div>
      {/if}
      {#if removeError}
        <div class="license-warning" data-testid="license-remove-error" role="alert">
          {removeError}
        </div>
      {/if}
      {#snippet unready()}
        {#if status != null}
          There is no license on this device to remove.
        {:else if statusUnavailable}
          Tandem couldn't reach its local server to check for a license on this device.
        {:else}
          Checking for a license on this device…
        {/if}
      {/snippet}
    </SettingsSection>
</div>

<style>
.license-sections {
  display: flex;
  flex-direction: column;
  gap: var(--tandem-space-5);
}

/* The browser's own link blue is unreadable on the dark theme. */
.license-sections a {
  color: var(--tandem-accent-fg-strong);
}

.license-offer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--tandem-space-2) var(--tandem-space-3);
  /* Room for the focus ring a jump puts on the heading above. */
  margin: var(--tandem-space-2) 0 var(--tandem-space-4);
}
.license-offer .settings-hint {
  flex: 1 1 220px;
}
/* The element name is needed to outrank the link color above. */
.license-sections a.license-buy {
  padding: var(--tandem-space-2) var(--tandem-space-5);
  font-weight: 600;
  color: var(--tandem-accent-fg);
  background: var(--tandem-accent);
  border-color: var(--tandem-accent);
}
.license-sections a.license-buy:hover {
  background: var(--tandem-accent-hover);
  border-color: var(--tandem-accent-hover);
}
.license-sections a.license-buy:focus-visible {
  outline-offset: 2px;
}

.license-sections .license-warning a {
  color: inherit;
}

.license-warning {
  margin-top: var(--tandem-space-2);
  padding: var(--tandem-space-2) var(--tandem-space-3);
  font-size: var(--tandem-text-sm);
  line-height: 1.5;
  color: var(--tandem-warning-fg-strong);
  background: var(--tandem-warning-bg);
  border: 1px solid var(--tandem-warning-border);
  border-radius: var(--tandem-r-2);
}
.license-path code {
  overflow-wrap: anywhere;
}
.license-remove-actions {
  display: flex;
  gap: var(--tandem-space-2);
  margin-top: var(--tandem-space-2);
}
.license-remove-actions button {
  padding: var(--tandem-space-1) var(--tandem-space-3);
  font-size: var(--tandem-text-sm);
  border-radius: var(--tandem-r-2);
  cursor: pointer;
}
.license-remove-actions button:disabled {
  cursor: default;
  opacity: 0.6;
}
.license-remove-danger {
  color: var(--tandem-error-fg-strong);
  background: var(--tandem-error-bg);
  border: 1px solid var(--tandem-error-border);
}
.license-remove-cancel {
  color: var(--tandem-fg-muted);
  background: var(--tandem-surface);
  border: 1px solid var(--tandem-border-strong);
}
.license-pill {
  display: inline-block;
  padding: var(--tandem-space-1) var(--tandem-space-3);
  font-size: var(--tandem-text-sm);
  color: var(--tandem-fg);
  background: var(--tandem-surface-sunken, var(--tandem-surface));
  border: 1px solid var(--tandem-border);
  border-radius: var(--tandem-r-pill);
}
</style>
