Loaded when Claude reads or writes a file under `infra/`. Cross-cutting rules stay in the root
[CLAUDE.md](../CLAUDE.md); mechanism and evidence live in [docs/gotchas.md](../docs/gotchas.md).

## Licences and updates

- A paid license runs **forever** — the run gate checks the signature only; `expiresAt` governs the update window alone. The update endpoint's `.endpoints()` **replaces** the manifest list rather than falling back, so a missing entitlement means the app says "You're up to date" forever, silently. The Worker-side detection for that, and whether it is deployed, is in [docs/licensing-explained.md](../docs/licensing-explained.md); do not assume it is live.

## Accepted security findings

What Bryan accepted and what would undo it. If your change meets a condition below, stop and reopen the
finding in [docs/security.md](../docs/security.md#open-findings), which has the full entry. A `fixed, unverified`
one still owes a check.

- #2245 the issuance Worker's KV double-mint / refund race (revisit 2027-01-31; bounded to an update entitlement or a second key, never a paying user's run right; void if the run gate consults the entitlement record or the README's post-refund KV check is dropped).
- #2340 the issuance Worker's daily delivery check ignores an adjustment failure older than `EVENT_TTL_S` (revisit 2027-02-01; paid sales stay in view for Paddle's 90 days; void if the ops §5b reconcile is dropped).
- #2341 the issuance Worker accepts a `Paddle-Signature` `ts` up to `EVENT_TTL_S - 3600` old, so a captured body replays for that long (revisit 2027-02-01; marker-less outcomes re-run, and a capture of a delivery signed after first processing can outlive its marker, so ops §7's restore re-puts it; void if the past tolerance stops sitting at least an hour under the `evt:` marker TTL or Paddle's retry span outgrows it).
