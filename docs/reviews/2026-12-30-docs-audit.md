# Documentation audit — 2026-12-30

A check of the live documents, their screenshots and the website against master at `6d4ba56c`
(everything in 1.5.1 but its version bump). It asked two things of each document: is it still true,
and does it leave out something a reader would look for. Dated plans, reviews, spikes, decision
records and past changelog entries were not audited, and the root `CLAUDE.md` was left to the pull
request that shortens it (#2949).

## What was wrong

- **Licensing read as still to come.** The README, positioning, the licensing docs and the settings
  reference said "at v1.0" and "from the next release" about things that shipped in 1.0. The update
  service was described as switched off; it has been live since 1.0, and the page now says which
  updates a trial, a license and an ended trial each get. The three `apply-changes` mentions went
  with Word support.
- **The trial read as a trial of the whole app.** The editor is free with no time limit; the 14 days
  and the price are for the AI features. The README, the guide, positioning and the licensing docs now
  say both together, as does tandem.ink.
- **Codex and OpenCode were missing.** Integrations, workflows, the CLI reference, data locations,
  positioning and the documentation hub named only the Claude apps, or said that nothing wakes the
  others. `tandem setup --target=` listed three of its four accepted values in two error messages.
- **Statements about local models.** The guide said Tandem sends no API key; it has been able to
  since 1.2.1. Cloud providers' keys were "planned"; that work is on hold.
- **Small facts.** The number of shortcuts, the CI job that runs the harness and the link check,
  routes and types that had been renamed, and one issue on the roadmap that had shipped.

## What was missing

- The Pages view of a `.pmd`, its thumbnails, **Export as PDF**, and writing your comments into the
  file. Three releases had shipped them with no page in the guide.
- The trial banner, seven formatting shortcuts, **Show changes** on a proposed rewording, and
  **Relaunch Claude in this folder**.
- `TANDEM_OPENCODE_CMD`, `TANDEM_ACP` and `TANDEM_CODEX_AGENT` in the settings reference, and three
  scripts in the CLI reference.

## Screenshots

Every automatic slot was captured again. Six had changed enough to replace: 09, 11, 20, 22, 23 and
25 (by hand). Slot 28, a `.pmd` beside its pages, is new. The others match what the app shows now.
The two animated demos still show the real flow; they predate only the **Export** and **Select…**
buttons, so they can wait for the next recording.

## What now stops a repeat

`tests/docs/next-release-claims.test.ts` fails when a live document says "from the next release",
which is true for one release and wrong for ever after. `tandem setup` builds its list of accepted
targets from the one the code checks against. Whether a page leaves something out is still a matter
of reading it.
