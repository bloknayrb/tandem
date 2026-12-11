# Tandem license-issuance Worker

The public seam that turns a completed **Paddle Billing** transaction into an
Ed25519-signed license: verify the webhook, look the buyer up, mint + sign the
license, record it, email it. Part of the licensing system (#1116, ADR-040).
Paddle replaced Polar as merchant of record on 2026-10-17 (ADR-040 §6).

This **replaced** the loopback-only server handler `src/server/license/webhook.ts`
(which no merchant could ever reach). That handler and its `/webhooks/license`
route are now deleted — issuance lives here and nowhere else. Do not re-add a
payment-processor endpoint to a server that binds to loopback.

- **Source:** `src/worker.ts` (pure `handleIssuance` + default `fetch` and
  `scheduled` exports), `src/crypto.ts` (canonicalize parity + `Paddle-Signature`
  verify + Ed25519 signing).
- **Tests:** `tests/server/license-issuance-worker.test.ts` — mock KV + mock
  mailer + mock Paddle API + a real generated Ed25519 key; runs under the normal
  `npm test`, no Cloudflare runtime needed. Includes a signature vector built the
  way `@paddle/paddle-node-sdk` 3.10.0 computes it, canonicalize parity with the
  real on-device verifier, and the sign→verify round-trip. **It has run against
  a Paddle sandbox account (2026-10-21, #2244), not yet the live one.** The
  test payloads are still hand-built from Paddle's documentation (no captured
  sandbox fixtures yet); which of the twelve unverified facts (U1–U12) that run
  settled is in `docs/licensing-operations.md` §8.

## How it works

1. Paddle `POST`s a signed event. The Worker verifies `Paddle-Signature`
   (`ts=<unix>;h1=<hex>`, HMAC-SHA256 over `${ts}:${rawBody}` keyed with the
   destination's `pdl_ntfset_…` secret, any matching `h1` accepted, at most 8)
   and rejects a `ts` more than 300 s in the future or more than 4 days minus
   1 hour (`EVENT_TTL_S - 3600`) in the past — **before** any parse or side
   effect. The past side is wide because a live Paddle retry can come 3 days
   late and may keep its original `ts` (U1); a captured body can therefore be
   replayed inside that window, but only outcomes that write no completion
   marker re-run (accepted as #2341, `docs/security.md`). A bad signature is a
   `401` and is never alerted (anyone can send one).
2. On **`transaction.completed`** it checks the transaction (`txn_…`, status
   `completed`), re-drives an order already in the ledger, parses the totals,
   requires every item's price to be in `PADDLE_PRICE_IDS` (an out-of-scope paid
   transaction is dropped; an out-of-scope free one is ignored, with no record
   or alert), looks the buyer up with
   `GET /customers/{customer_id}` (the webhook carries no email), and mints a
   license: `personal`, or, for a grandfather-listed email, `grandfathered`.
   An in-scope free transaction from an unlisted email, or (production only)
   one that arrives while `GRANDFATHER_EMAILS` is empty, mints nothing: it is
   `ignored` with a `free-unlisted` / `free-list-empty` notice and an alert
   (#2350, ops §1b step 4).
   Both carry `expiresAt: null`: every key includes all future updates (ADR-040,
   decision A5, 2026-10-09). It signs the canonical metadata (byte-compatible
   with `verifier.ts`), writes a `txnlic:` index entry and the issuance
   **ledger** record, writes the update **entitlement** (`LICENSE_KV`, the same
   namespace the update Worker reads), and emails the blob via Resend. One
   transaction mints one license, whatever the quantity.
3. On **`adjustment.created` / `adjustment.updated`** it applies a first-match
   table (`docs/licensing-operations.md` §3.5a): an approved full refund, full
   credit or chargeback first marks the ledger record refunded (so a racing
   redelivery declines to re-drive), then revokes the update entitlement of
   every license the transaction minted (the offline run-license is perpetual
   by design); with no ledger record it writes a refund tombstone and leaves
   an alerted `-unmatched` notice instead (#2673); pending, rejected and
   warning adjustments are `settled`; partial refunds and credits, and every
   reversal, are `noticed` for a human.
4. On **`api_key.expiring` / `api_key.expired`** it leaves a notice: replace
   the API key.
5. Once a day (`[triggers] crons`) it asks the Paddle API for failed or
   retrying notifications from the last 89 days (`from`, paged, at most 2
   pages of 150) and for its notification destinations. It alerts on a failure
   nothing records as recovered (no `evt:` marker, no operator
   `ack:<mode>:<event_id>` key, and, for a sale or an unknown event type, no
   `order:` record with `emailSent` or `refunded`), unless this Worker's own
   destination (`PADDLE_NOTIFICATION_SETTING_ID`) is an active `url`
   destination taking real traffic (`traffic_source` `platform` or `all`) and
   subscribed to `transaction.completed`, or when the check cannot run or
   throws (that alert skips the throttle). It also lists the
   `notice:<mode>:free-unlisted:` and `notice:<mode>:free-list-empty:` keys
   and alerts while any remain (until resolved or deleted), since Paddle got a
   200 for those and never lists them as failed; a list that throws is
   `cannot-run`, logged with `note: "free-notice-list-failed"`. The alert lists every cause that
   applies (`causes=cannot-run,destination,unresolved,free-notices`) and, for
   `unresolved`, the count and the first `ntf_` id; for `free-notices`,
   `free_notices=N` (`N+` when a list page was incomplete). A replay leaves the original
   notification `failed` forever (#2244), which is why a recorded recovery is
   what counts. An adjustment or API-key failure older than `EVENT_TTL_S` is
   ignored, since its marker may have expired (accepted as #2340).
6. A second daily cron (`0 4 * * *`, its own invocation) exports every
   `LEDGER_KV` key as NDJSON to the private R2 bucket bound as `LEDGER_BACKUP`
   (`ledger/YYYY-MM-DD.ndjson`), then deletes exports
   `LEDGER_BACKUP_RETENTION_DAYS` (default 30) or more days old. A failure
   alerts with `stage=backup` and a `cause=`; without the binding it logs
   `backup-skipped` and does nothing. See `docs/licensing-operations.md` §6.

**Idempotency (three layers):** a timestamp window (above; it bounds how long a
captured body stays usable, not whether it replays), an
`evt:<mode>:<event_id>` completion marker (blocks replays of processed events;
never the per-attempt `notification_id`), and the durable
`order:<mode>:<txn_id>` ledger (blocks re-mint; a retry of a *failed* delivery
re-drives — re-asserts the entitlement and resends the email). A full refund
that outraces its purchase writes a **tombstone** so the late purchase can't mint
a live entitlement for a refunded order. Outcomes that write no marker
(`dropped`, `issue()`'s `ignored`, every 500) are reprocessed by any replay;
some of those `ignored` outcomes (the `free-*` ones below) still write a record.

**Durable notices:** every `dropped` event (signed, but unusable: schema drift,
a foreign price, a missing customer, …), every `noticed` one, and every
in-scope $0 order `issue()` ignored (`free-unlisted`, `free-list-empty`) writes a
`notice:<mode>:<stage>:<ref>` record to `LEDGER_KV` (ids only, no PII:
`{stage, txnId?, eventId, eventType, at}`) before answering 200. `dropped` and
the `free-*` notices are deliberately NOT marked done, so replaying them from
Paddle after a fix reprocesses them. The `free-*` alerts throttle on one key per
stage rather than per transaction, so a leaked code cannot send one per checkout;
the daily check repeats them until the records are resolved or deleted. Every
alert key is held five minutes after a delivered alert and one minute after a
failed, timed-out or cancelled one, so a lost alert is retried (#2710; ops §5c). When a
$0 order later mints (the ops §1b step 4 replay), `issue()` clears its `free-*`
records right after writing the order, before the email; an email that then
fails is re-driven by Paddle's retry and is the delivery check's `unresolved`
case. `reDrive` clears again before resending a stuck email, which covers a
mint that answered `500` after the order write. If a delete fails, it logs
`{result: "notice-clear-failed", notice, ref}`; once the order shows
`emailSent: true` a record still present is that case, and it stays for the
operator. The alert is best-effort; the record is
what the operator lists and clears (`docs/licensing-operations.md` §5b).
`issue()` and `revoke()` each re-read the ledger a second time immediately
before their first commit, narrowing (not eliminating) the window for a
same-transaction race against a concurrent delivery — see "Known limitation"
below.

**Privacy:** PII (the buyer's email) lives ONLY in `LEDGER_KV` and its daily
backups in the private `LEDGER_BACKUP` R2 bucket; `LICENSE_KV` is PII-free. The HTTP response never contains the license blob (it would leak into
Paddle's notification logs) — it reaches the buyer by email alone. Logs carry
`{ result, ts }` plus a non-PII failure `stage` (and upstream HTTP status) or a
`notice`/`ref` id, never an email or license id; alerts carry no ids, except
that the delivery-check alert names one Paddle `ntf_`/`evt_` id. The
`PADDLE_API_KEY` can read **every** Paddle customer's email and name, not only
the ones the ledger holds (the Worker itself reads only the email; a license
carries no name since 2026-10-20), so keep its permissions to exactly
`customer.read`, `notification.read` and `notification_setting.read`, the ones
Paddle's API reference names for the three calls it makes (`docs/security.md`).

## Deploy

```bash
# One entitlement namespace (shared with the update Worker) + one ledger namespace
npx wrangler@4.130.0 kv namespace create LICENSE_KV   # or reuse the update Worker's id
npx wrangler@4.130.0 kv namespace create LEDGER_KV
# The ledger backup bucket: private, never public (ops §6)
npx wrangler@4.130.0 r2 bucket create <bucket>
# Expire every export at 29 days even when the job fails: /privacy depends on it (ops §6)
npx wrangler@4.130.0 r2 bucket lifecycle add <bucket> expire-ledger ledger/ --expire-days 29
# edit wrangler.toml: paste both ids and the bucket name, set RESEND_FROM, SUPPORT_EMAIL,
#   PADDLE_PRICE_IDS and TANDEM_ISSUANCE_ENV. SUPPORT_EMAIL, RESEND_FROM and
#   PADDLE_PRICE_IDS (and the PADDLE_API_KEY secret) are ENFORCED: the Worker
#   503s every webhook while one is unset, a placeholder or malformed.
#   TANDEM_ISSUANCE_ENV defaults to production when unset; a pdl_live_ key with
#   any other value is the config-env-mismatch 503. A pdl_sdbx_ key also 503s
#   without a valid SANDBOX_SIGNING_UNTIL and an address-shaped
#   SANDBOX_BUYER_EMAILS.
npx wrangler@4.130.0 secret put TANDEM_PRIVATE_KEY     # Ed25519 PEM PKCS#8
npx wrangler@4.130.0 secret put PADDLE_API_KEY         # pdl_live_apikey_..., customer.read + notification.read + notification_setting.read ONLY
npx wrangler@4.130.0 secret put RESEND_API_KEY         # re_...
npx wrangler@4.130.0 secret put GRANDFATHER_EMAILS     # optional, comma/space-separated
# (a) deploy: with no PADDLE_WEBHOOK_SECRET every webhook 503s before any parse
#     or write, so nothing mints
npx wrangler@4.130.0 deploy
# (b) create the Paddle notification destination at the deployed URL
# (c) its secret, and its ntfset_... id as PADDLE_NOTIFICATION_SETTING_ID in
#     wrangler.toml (unset, the daily check alerts with cause `destination`;
#     it never 503s a webhook)
npx wrangler@4.130.0 secret put PADDLE_WEBHOOK_SECRET  # pdl_ntfset_... from that destination
# (d) redeploy so the var takes effect
npx wrangler@4.130.0 deploy
```

`wrangler.toml` also declares the two daily crons (`[triggers] crons`), the
delivery check and the ledger backup; deploying it is what schedules them, and
a deploy replaces the whole schedule, so every deploy config must carry both.

**Once the Worker is live, never redeploy from the repo's `wrangler.toml`.** It
holds placeholders, and a deploy replaces the live vars and bindings with the
config's (`--keep-vars` does not stop a var the config sets): `RESEND_FROM`,
`SUPPORT_EMAIL` and `PADDLE_PRICE_IDS` would become placeholders and every
webhook would 503. Build an uncommitted deploy config from the live version
instead (`docs/licensing-operations.md` §6, "Deploy with the binding"). Delete any leftover
`POLAR_WEBHOOK_SECRET` from a Worker deployed before the switch
(`npx wrangler@4.130.0 secret delete POLAR_WEBHOOK_SECRET`).

### Redeploy

The tracked `wrangler.toml` keeps its placeholders, so the live Worker's real
values (KV ids, price id, addresses) exist only on Cloudflare. The alert URL,
which carries an ntfy access token, is a secret (`ALERT_WEBHOOK_URL`, since
2026-12-10), and secrets carry over a deploy. (The shared `LICENSE_KV` id is also in the update Worker's tracked
file, which is that Worker's production config; it is not a credential.) **Never redeploy from the tracked file**: a placeholder
`SUPPORT_EMAIL` or `RESEND_FROM` makes every webhook 503, and a var the file
leaves out is removed. Rebuild the config from the live version instead, and
keep no saved copy: one goes stale the moment a value changes on Cloudflare.

```bash
# from a clean checkout of master, in infra/license-issuance-worker
npx wrangler@4.130.0 deployments list --name tandem-license-issuance   # note the 100% version id
# pipefail + && so a failed rebuild stops here instead of dry-running an empty file
set -o pipefail
npx wrangler@4.130.0 versions view <version-id> --name tandem-license-issuance --json \
  | node scripts/live-toml.mjs > wrangler.live.toml \
  && npx wrangler@4.130.0 deploy --dry-run -c wrangler.live.toml   # bindings must match the live version
# only after comparing the dry-run's bindings with the live version's:
test -s wrangler.live.toml && npx wrangler@4.130.0 deploy -c wrangler.live.toml --message "<commit>: <why>"
rm wrangler.live.toml
```

The script carries the live vars, KV ids and R2 bucket names. Everything else
(the cron, `[observability]`, `compatibility_date`, any other table) comes from
the tracked file, so a cron changed in the dashboard is reverted by a redeploy.
A tracked R2 binding the live Worker does not have yet (its first deploy) needs
`--r2 BINDING=<bucket>` (ops §6 "Deploy with the binding").
It refuses rather than guesses: a live binding of another type, a KV or R2
binding only one side declares, a var in the tracked `[vars]` that the live Worker
lacks (even one such as `PADDLE_NOTIFICATION_SETTING_ID` that may run unset:
set it on Cloudflare first), a value TOML cannot hold, or a live value still
holding a placeholder stops it. A live var the tracked file does not declare
(such as `ALERT_EMAIL`) is carried as it is. It rebuilds production only
and refuses the sandbox Worker's bindings. **The dry-run
and the deploy print every var's value** (addresses, ids), so run them where
that output is not recorded (not in a shared transcript). They list no secrets,
so check that `ALERT_WEBHOOK_URL` is still there, as a secret, with
`versions view` on the new version; it must never reappear as a var.

Secrets carry over a deploy. Afterwards: an unsigned `POST` answers 400 (not
503), a `GET` 405, and `versions view` on the new version lists the same
bindings as the old one. A "refusing every webhook" alert can fire if a webhook
lands in the ~20 s the new version takes to spread.

**`PADDLE_API_KEY` expires** (one year at most, no renewal): put a reminder in
your calendar two weeks before, and subscribe the destination to
`api_key.expiring` / `api_key.expired`. An expired key makes every sale fail at
stage `paddle-api-auth`.

**Deploy preconditions for the live Worker:** the "Before a stranger pays"
half of `docs/licensing-operations.md` §8, including the Terms
(`https://tandem.ink/terms`) and Refund Policy (`https://tandem.ink/refunds`)
being live, because the license email links both.

**Roll forward, never back, past the 2026-10-20 name removal.** Ledger records
written since then carry no `name`, and a Worker deployed from before that change
treats a name-less record as corrupt (`stage: "ledger"`, retried forever). A
redeploy of an older version is therefore never a safe rollback once a sale has
been recorded; fix forward instead.

The version is pinned deliberately: `./crypto.js` resolving to `crypto.ts` is the
bundler rewriting the extension, and the bundle shape is wrangler's too, so two
deploys of identical source can differ across wrangler versions. To advance it,
re-run `npm view wrangler version` and update **all seven** deploy sites together —
`docs/licensing-operations.md` §3, §3.5b, §6 and both §9 quick-reference rows, plus
the two Worker READMEs.

Point the Paddle notification destination (events `transaction.completed`,
`adjustment.created`, `adjustment.updated`, `api_key.expiring`,
`api_key.expired`; traffic source `platform` on live, never `simulation`
alone) at the deployed URL: that is step (b) above.

**Sandbox.** Paddle's sandbox is a separate account with its own destination,
secret and `pdl_sdbx_` API key. Its Worker is the `[env.sandbox]` block at the
end of `wrangler.toml` (deployed as `tandem-license-issuance-sandbox`), which
re-declares its own vars and its own KV namespaces, since Wrangler does not
inherit those into an environment. Two vars are required there with a
`pdl_sdbx_` key: `SANDBOX_BUYER_EMAILS` (it mints only for these buyers and
ignores everyone else; empty → 503 `config-sandbox-buyers`) and
`SANDBOX_SIGNING_UNTIL` (a full ISO timestamp with a zone, at most 7 days ahead;
503 `config-sandbox-until` otherwise). It signs with the production key, so each
listed buyer's sandbox checkout mints a real license until that date. **Every**
sandbox command takes `--env sandbox`; a bare command targets production:

```bash
npx wrangler@4.130.0 kv namespace create LEDGER_KV --env sandbox   # and LICENSE_KV
npx wrangler@4.130.0 secret put PADDLE_API_KEY --env sandbox
npx wrangler@4.130.0 secret put TANDEM_PRIVATE_KEY --env sandbox
npx wrangler@4.130.0 secret put RESEND_API_KEY --env sandbox
npx wrangler@4.130.0 deploy --env sandbox        # (a) 503s every webhook until (c)
# (b) create the destination in the sandbox Paddle account at the sandbox URL
# (c) its secret, and its ntfset_... id as PADDLE_NOTIFICATION_SETTING_ID in
#     [env.sandbox.vars]
npx wrangler@4.130.0 secret put PADDLE_WEBHOOK_SECRET --env sandbox
npx wrangler@4.130.0 deploy --env sandbox        # (d)
```

A `pdl_live_` key in a Worker whose `TANDEM_ISSUANCE_ENV` is not `production` is
refused. Once the end-to-end check is done, delete the sandbox Worker:
`npx wrangler@4.130.0 delete --env sandbox`. Deleting only its signing key
stops the minting but leaves its daily cron alerting once its API key expires
(`docs/licensing-operations.md` §3.5b).

## Known limitation: concurrent-delivery races (tracked, not yet closed)

Workers KV has no compare-and-swap. `issue()` and `revoke()` each re-read the
`order:<mode>:<txn_id>` ledger record immediately before their first commit,
so a same-transaction write from a genuinely concurrent request (another
`transaction.completed` delivery, or an `adjustment.*` racing it) is detected
and deferred to instead of blindly overwritten — this narrows the window from
the whole request (including the Paddle API lookup and the async Ed25519 sign)
down to one KV round trip. It does **not** make the pair atomic: two requests
that are truly simultaneous through both reads can still both commit — a
double-mint (two valid licenses for one transaction), or a refund that fails to
revoke an entitlement minted just after its recheck. Cloudflare KV's eventual
consistency (propagation lag across edge locations) means this isn't only a
contrived race: a slow first request plus Paddle's retry 5 s later can trigger
it, and the buyer lookup makes a slow first request likelier.

**A double mint is now revocable.** Every mint writes
`txnlic:<mode>:<txn_id>:<licenseId>` before the ledger, and a refund tombstones
every licenseId it lists plus the ledger's own. Two residuals, accepted:

- KV `list()` is eventually consistent (about 60 s), so a full refund landing
  within a minute of a double mint can miss the second licenseId. The
  reconcile in `docs/licensing-operations.md` §5b lists the index later and
  catches it.
- A double mint sends the buyer two emails. Harmless to them.

A second route has no recheck at all: `reDrive()` re-asserts the live
entitlement from a ledger record read at the start of the request, so a
redelivered `transaction.completed` that overlaps a refund can write the live
entitlement back over the refund's tombstone, and when the order's `emailSent`
is still false it also rewrites the ledger with `refunded: false`.

**Since every key includes all future updates (2026-10-09, ADR-040 decision
A5), a live entitlement that survives a refund this way never runs out.**
Before, it carried a one-year window and expired with it. The check below is now
the only backstop, so it matters more than it did.

**Operational mitigation until this is closed:** after a refund, verify with
`npx wrangler@4.130.0 kv key get "order:live:<txn_id>" --remote --namespace-id
<LEDGER_KV id>` that `refunded: true`, list the transaction's licenses with
`npx wrangler@4.130.0 kv key list --prefix "txnlic:live:<txn_id>:" --remote
--namespace-id <LEDGER_KV id>`, then read each entitlement with
`npx wrangler@4.130.0 kv key get "<licenseId>" --remote --namespace-id <LICENSE_KV id>`.

**Read the value, not its presence.** Revocation writes a TOMBSTONE rather than
deleting the key (a deletion is indistinguishable from an eviction or a failed
write, and the update Worker pages on that), so a successful revocation and the
failure this check exists to catch both return a value:

- pass — the tombstone, exactly `{"updateWindowEnd":null,"status":"revoked"}`.
  Both shapes carry a null window, so read `status`, never the window;
- fail — a live entitlement, `{"updateWindowEnd":null,"status":"personal",…}`,
  i.e. a mint that landed after the refund's recheck. Re-run the §7
  revoke-by-hand procedure.

`expectRevoked()` / `expectLive()` in `tests/server/license-issuance-worker.test.ts`
assert the same two shapes.

**Proper fix (follow-up, not built here; tracked by #2245, whose race is accepted for launch in `docs/security.md`'s register with a revisit date of 2027-01-31):** a Cloudflare Durable Object keyed
on the transaction id, using `blockConcurrencyWhile` (or a single serialized
queue) to make the read-then-write in `issue()`/`revoke()` atomic per
transaction. Outside the current design — it's a new binding + wrangler config +
migration, not a same-shape change to the existing pure-handler design. It would
also retire the `txnlic:` listing residual above.

## Not yet built (follow-ups)

- The Durable-Object-based fix for the concurrent-delivery race above, which
  also closes the KV-list residual.
- A rate-limited **"resend my license"** endpoint (needs an email index +
  rate-limit store).
- The rest of U1–U12 (`docs/licensing-operations.md` §8), including a second
  sandbox run on this Worker version that confirms the delivery check against
  the real API (U12).
- Recording which discount code a transaction used: Paddle's transaction does
  carry `discount_id` (U10, #2244), and the Worker does not read it yet.

## Related

- [Security and licensing map](../../docs/maps/security-and-licensing.md) — where this Worker sits among the licence and security docs.
- [Licensing operations](../../docs/licensing-operations.md) — the owner's runbook for provisioning, deploying and monitoring it ([§3.5](../../docs/licensing-operations.md#35-the-issuance-endpoint-cloudflare--owner-deployed)), including the [pre-launch gate](../../docs/licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay).
- [How Tandem licensing works](../../docs/licensing-explained.md#delivery-why-the-email-looks-the-way-it-does) — why the licence email looks the way it does.
- [The update Worker](../license-update-worker/README.md) — the sibling Worker that reads the entitlements this one writes.
- [Security: licensing activation](../../docs/security.md#licensing-activation-v10) — the Paddle API key this Worker holds, read as a risk.
