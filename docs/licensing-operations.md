---
tags: [audience/maintainer, topic/licensing, topic/operations]
aliases: [Licensing operations, Licensing runbook, Licence operations runbook]
---

# Licensing Operations Runbook

[Home](README.md) › [Security and licensing](maps/security-and-licensing.md)

> Operator guide for issuing Tandem licenses, grandfathering beta testers, and
> running the license-checked update endpoint. Audience: the project owner
> (Bryan). The decision is
> [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license);
> the current on-device system is described in
> [licensing-explained.md](licensing-explained.md).
> `docs/superpowers/specs/2026-06-18-licensing-system-design.md` is the historical
> design: its §4 still describes the per-tool and per-route gates (Surface A and
> Surface B) that #1521 deleted, so read it for rationale, not for what ships. The [gate](glossary.md#licensing-gate)
> is armed from v1.0 (`LICENSE_GATE_ENABLED = true` in `tsup.config.ts`); builds before 1.0 [shipped it **dark**](glossary.md#ships-dark).

**Contents**

- [Vocabulary](#vocabulary-use-these-words-consistently) — license key, order number and license id
- [0. Key management](#0-key-management-the-ceremony--do-this-once-and-it-freezes-more-than-the-key), including [rotating the signing key](#rotating-the-signing-key)
- [1. Grandfathering beta testers](#1-grandfathering-beta-testers-the-main-flow)
- [2. Issuing a paid license manually](#2-issuing-a-paid-license-manually-fallback), including [a key you sign by hand for a Paddle order](#2a-a-key-you-sign-by-hand-for-a-paddle-order) and [a buyer who gave the wrong email address](#2b-a-buyer-who-gave-the-wrong-email-address)
- [3. The update endpoint](#3-the-l3-update-endpoint-cloudflare--owner-deployed) and [3.5. the issuance endpoint](#35-the-issuance-endpoint-cloudflare--owner-deployed)
- [4. The v1.0 flag flip](#4-the-v10-flag-flip-enabling-enforcement)
- [5. First-sale verification and reconciling from Paddle](#5-first-sale-verification-and-reconciling-from-paddle)
- [6. Backing up the ledger](#6-back-up-ledger_kv)
- [7. Refunds, revocation and the kill switch](#7-refunds-revocation-and-the-kill-switch)
- [8. Pre-launch gate](#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay)
- [9. Quick reference](#9-quick-reference)

## Vocabulary (use these words consistently)

Three identifiers get confused constantly. Fix the words and most support
threads get shorter.

| Term | What it is | Who sees it |
|---|---|---|
| **License key** | The base64 signed blob. The credential. | The customer. This is what "paste your license key" means. |
| **Order number** | Paddle's transaction id, `txn_…`. The ledger key is `order:<mode>:<txn_id>`. | **The only identifier to ask a customer for.** You can look it up in Paddle and in the ledger. Which id Paddle's receipt email actually shows the buyer (the `txn_…` id or an invoice number) is **unverified (U6, §8)**; if it is the invoice number, find the transaction from it in the Paddle dashboard. |
| **License id** | `metadata.id`, a UUID. The KV join key. | Operator only. Never ask a customer for it — a customer with a broken license often can't read it, and a refunded one has no KV entry to look up. |

Other Paddle ids you will meet, none of which a customer should be asked for:
`ctm_…` (a customer, which the Worker looks up for the buyer's email),
`adj_…` (an adjustment: a refund, credit or chargeback), `pri_…` (a price; the
Worker mints only for the ones in `PADDLE_PRICE_IDS`) and `evt_…` (a webhook
event, the Worker's dedupe key; each delivery attempt also has its own
`notification_id`, which the Worker ignores).

## 0. Key management (the ceremony — do this once, and it freezes more than the key)

Licenses are Ed25519-signed offline. The **public** key is embedded in the app
(`src/server/license/public-key.ts`); the **private** key must never reach git.

**The ceremony was done on 2026-10-20.** The signing key is `c24dd9f66f449a56`,
generated outside any checkout and kept in two offline copies. The original
key, `79c10e75fb8cfa46` (added in #1133, 2026-06-13), was **retired as lost**:
its private half was written to a gitignored `keys/` in a checkout nobody can
find, and the ceremony had never been done for it. No license was ever issued
to a customer with it (the gate shipped dark then, nothing was sold, and no
grandfather key had been sent), so it was removed outright rather than rotated.
A license carrying no `keyId` (only that key ever signed without one) is now
refused as an unknown key.

Three decisions become irreversible the moment the first license is signed,
because changing any of them afterwards means re-issuing every customer or
supporting two schemas in `verifyLicenseSignature` forever:

1. **Key-leak recovery.** *Decided 2026-10-15: built.* Every license
   carries a `keyId`, and the app trusts a list of public keys
   (`TRUSTED_PUBLIC_KEYS`), so the signing key can be replaced without dropping
   anyone whose key is still trusted. The id is the key's own fingerprint,
   derived by the signer, so it cannot disagree with the key that signed.
   `keyId` is required: a license without one is refused. See "Rotating the
   signing key" below.
2. **What PII goes in the signed bytes.** *Decided 2026-10-20: email only.*
   Bryan: "drop it; email is enough". `LicenseMetadata` carries `email` and no
   `name`. The email identifies whose key it is if one turns up in a support
   thread or is posted publicly; there is no per-buyer rule (decided
   2026-10-15). Paddle, as merchant of record, still collects the buyer's name
   at checkout; the Worker never reads it. `version` stays `"1.0"`: no license
   with a `name` was ever issued, so there is no old shape to tell apart.
3. **Missing fields.** *Decided 2026-11-02: `version` is stored in the ledger.*
   Each new ledger record carries the `version` its license was signed under,
   and a re-drive re-signs with that, so a future `LICENSE_VERSION` change
   cannot make a resent blob diverge from the one the buyer holds. A record
   written before then has no `version` and is read as `"1.0"`, which is exact:
   `LICENSE_VERSION` has been `"1.0"` since it was introduced. A stored
   `version` that is not `<digits>.<digits>` makes the record corrupt
   (`stage: "ledger"`), never silently `"1.0"`. **`orderId` is not added to the
   signed bytes.** The verifier canonicalizes whatever keys are present, so it
   could be added later without a schema break, but doing so would make
   [security.md](security.md#licensing-activation-v10)'s "does not carry an
   order ID" false, and that sentence would have to change with it.

Then:

```bash
npx tsx scripts/generate-keys.ts        # writes keys/tandem-<keyId>.pem + .pub.pem (+ prints the public key and its id)
```

It never overwrites: each run is a new key beside the old one.

- Add the printed public key to `TRUSTED_PUBLIC_KEYS` in
  `src/server/license/public-key.ts`, its id to `TRUSTED_KEY_IDS` in
  `infra/license-issuance-worker/src/worker.ts`, and its id and fingerprint to
  `EXPECTED_KEYS` in `tests/server/license.test.ts`, all in the **same commit**.
  CI pins the shipped keys, so a swap by bad merge or stray paste fails the build
  instead of surfacing when customers' licenses stop verifying, and a parity test
  fails if the Worker's list and the app's list differ. If the new key replaces
  one outright (nothing was ever issued with it), remove the old key from all
  three lists in the same commit.
- Give the issuance Worker the private key with
  `npx wrangler@4.130.0 secret put TANDEM_PRIVATE_KEY`.
- **`wrangler secret put` is write-only. It is NOT a backup** — you cannot read
  a secret back out. Keep **two independent offline copies in different physical
  locations**. A single password-manager entry is doing 100% of the work, and
  losing it means you can never sign another license against the key every
  shipped binary trusts.
- For out-of-band signing, `scripts/sign-license.ts --key <path>` reads the
  private key (default `keys/tandem-<id>.pem` for the one trusted id, the name
  `generate-keys.ts` writes; with more than one trusted key there is no default
  and `--key` is required; `keys/` is gitignored). Point `--key` at an offline
  copy rather than keeping the key in a checkout. It stamps the key's id and
  refuses a key that is not in `TRUSTED_PUBLIC_KEYS`.
- **The issuance Worker refuses to sign with a key not in `TRUSTED_KEY_IDS`**:
  every webhook answers 503 at stage `config` until the secret matches a listed
  key. After setting or changing the secret, issue one sandbox order
  (`TANDEM_ISSUANCE_ENV=sandbox`, `wrangler dev` or a sandbox deploy) and check
  that the emailed key's `keyId` is the one you expect and that it activates.
  That run is also the only check that the Workers runtime derives the same id
  as the app; CI checks Node only.

- **Before the ceremony, confirm nothing was ever issued with the current dev
  key.** `/api/license/activate` works regardless of the gate flag by design, so
  a tester may already hold one. Note the list may be genuinely *unknowable*:
  Tandem has no telemetry, analytics, or signup — which is also why §1c exists.
  Anyone holding a pre-rotation license now sees an explicit "License not
  verified" message rather than "your trial ended".

### Rotating the signing key

The order matters, because a license from a key a build does not trust fails
verification on that build.

1. Generate the new key (above) and, in **one commit**, add it to
   `TRUSTED_PUBLIC_KEYS`, `TRUSTED_KEY_IDS` and `EXPECTED_KEYS`. Listing it
   early is harmless: the Worker signs only with whatever its secret holds.
2. Release that build and deploy the Worker. Wait until most installs have
   updated: a buyer on an older build who receives a new-key license is told it
   "may need to be reissued", and the real fix for them is to update.
3. Switch the **production** Worker's secret to the new key. To check it
   before a buyer does, put the same key on a sandbox Worker for the length of
   one sandbox order (`--env sandbox`, with `SANDBOX_SIGNING_UNTIL` and your own
   address in `SANDBOX_BUYER_EMAILS`), run the check above, then delete that
   Worker again (§3.5b). Production itself shows a bad key only as 503
   `config`, alerted, on the next webhook.
4. **After a leak, also retire the old key**: remove it from all three lists in
   one release. Every license it signed stops verifying, which is the point: those can no longer
   be told apart from forgeries. Reissue them under the new key; a resend from
   the Worker re-signs under the current key automatically.

## 1. Grandfathering beta testers (the main flow)

Grandfathered licenses are ordinary signed licenses with `type: "grandfathered"`
and `expiresAt: null` — they run forever **and** never lose the update window.
Since 2026-10-09 paid keys carry the same null window (every key includes all
future updates, ADR-040 decision A5), so the two types differ only in `type`.
There is no separate on-device grandfather code path; a tester activates one
exactly like a paid license.

### 1a. Sign and deliver (manual, the reliable path)

> **The script writes a Cloudflare KV entitlement, and needs credentials to do
> it.** Export `TANDEM_CF_ACCOUNT_ID`, `TANDEM_CF_KV_NAMESPACE_ID` (the update
> Worker's `LICENSE_KV`) and `TANDEM_CF_KV_API_TOKEN` first. Without them the
> script prints the key and then **exits non-zero** — deliberately. A license
> with no entitlement is served `204` by the update Worker, which the app
> reports to the user as "You're up to date", forever, while starved. Do not
> deliver a key the script refused to entitle; re-run it once KV is configured.
> (`--skip-entitlement` exists for offline testing and nothing else.)

For each beta tester:

```bash
npx tsx scripts/sign-license.ts \
  --email "jane@example.com" \
  --type grandfathered \
  --key "<path to your offline copy of keys/tandem-c24dd9f66f449a56.pem>"
```

The script prints the metadata and a base64 **license key**. Email that key to
the tester (or save it as a `jane.license` text file and attach it). The tester
activates in **Settings → License** (paste the key) — on the desktop app that is
the only route. On an npm install they can instead run:

```bash
tandem activate <paste-the-license-key>
# or
tandem activate ./jane.license
```

When a Tandem is running at the default address (`http://127.0.0.1:3479`), the
CLI hands the key to it and that Tandem saves it into its own app-data directory
— including a running desktop app (#2205). When none is running, a separately
installed CLI writes its own [app-data directory](glossary.md#app-data-directory), so running
`tandem activate` to license a desktop app that is not running succeeds and
changes nothing the desktop can see (see [licensing-explained.md](licensing-explained.md)). On an npm
install, confirm with `tandem license` — it prints `Status: licensed`, the licensee, and
`Updates: all future updates included` (a hand-signed `--expires` key shows its
window instead) even on a pre-1.0 build, where enforcement shipped dark.

> **Privacy:** the local signing script prints the licensee email to *your*
> console (fine). Any **server/log** record of issuance must log the license
> **id** only, never the email (spec §12 L1, `docs/superpowers/specs/2026-06-18-licensing-system-design.md`). The issuance Worker already does this.

> **Ledger caveat.** A script-issued license has no `LEDGER_KV` record, so it is
> invisible to reconcile (§5) and to any future resend endpoint. A $0 Paddle
> checkout does fire `transaction.completed` (U2, confirmed in the 2026-10-21
> sandbox run, #2244), so the coupon route in §1b is the preferred grandfather
> path once the live Worker is deployed: it goes through `issue()` and is
> ledgered, entitled and idempotent. Keep §1a regardless for the cases it uniquely solves: a buyer
> whose mail provider quarantined the automated email (re-sending through the
> same pipe cannot fix that), a buyer whose reversed chargeback or adjustment
> was tombstoned before their license was ever issued (§7), and any license you
> need to mint before payments exist. A key you sign for a Paddle order must be
> indexed under that order, or a refund won't revoke it: §2a.

### 1b. Via the issuance Worker (if you wire payments first)

If a beta tester goes through the checkout flow, add their email to the
issuance Worker's `GRANDFATHER_EMAILS` secret (comma/space-separated) **before**
they check out — see §3.5. The Worker lowercases + trims and issues
`type: "grandfathered"`, `expiresAt: null` automatically — no charge logic, just
the type/expiry branch. Re-`wrangler secret put GRANDFATHER_EMAILS` after
editing the list.

> A 100%-off discount code is the intended zero-cost path for listed testers.
> The Worker deliberately **ignores** a `$0` transaction from a *non*-listed
> email (a leaked code would otherwise mint unbounded free licenses), and when
> `GRANDFATHER_EMAILS` is empty it ignores every `$0` transaction before calling
> the Paddle API at all, so a leaked code cannot drive API traffic either.
> Neither is silent (#2350): an ignored `$0` order for a price the Worker sells
> writes a `notice:<mode>:free-unlisted:<txn_id>` record (or
> `free-list-empty`, when the list was empty; production only, a sandbox Worker
> stays silent there) and alerts, so a tester who checked out with another
> address is found rather than left with nothing. Step 4 below is the recovery.
> "Free" means both `details.totals.grand_total` and `details.totals.total` parse
> as integers ≤ 0; if either fails to parse the event is `dropped`, never
> treated as paid. A `$0` checkout does fire `transaction.completed` (U2,
> confirmed in the sandbox, #2244).

**Sending a tester a beta code.** **Precondition: no code, and no key, goes out
until installs can run a release that trusts the signing key
`c24dd9f66f449a56`, which is v0.29.0 or later** (§0; every earlier release
trusts only the retired key, and tells the tester their key "may need to be
reissued"). Then, in this order, for each tester:

1. Add their address to the cohort list (the gitignored
   `private/v1.0-launch/grandfather-cohort.csv`).
2. Run `npx wrangler@4.130.0 secret put GRANDFATHER_EMAILS` with the **full**
   list, every address so far. The put **replaces** the old value; it does not
   append, so a put holding only the new address un-lists everyone before them.
3. Send the code privately, with "check out with this same email", and tell
   them to **update Tandem to v0.29.0 or later before activating** the key that
   comes back. Every code email says both. The Worker matches the checkout's
   email against the list, not the person.
4. **Recovery, when they checked out with another address.** A $0 order from an
   unlisted email answers `ignored` and mints nothing, but it writes
   `notice:<mode>:free-unlisted:<txn_id>` (ids only:
   `{stage, txnId, eventId, eventType, at}`) and alerts. It writes no `evt:`
   marker, so a replay after you list the address runs in full. Two things
   start this: the alert (or the daily delivery check's `free-notices` cause,
   §3.5b, which repeats every day until the records are resolved or deleted), or a tester's
   support email with an order number. Either way:

   1. **Find the transaction.** From the alert, list the records
      (`kv key list --prefix "notice:live:free-unlisted:"`, as in §5b step 3);
      the `txn_…` id is the last part of the key. From a support email, find
      the transaction for their order number in Paddle, then look for its
      record. Read the record (`kv key get`); `eventId` is the event to replay.
   2. **Identify the tester** by the transaction's discount code (each tester
      has their own single-use code, below), and **confirm with them that the
      address they used is theirs** (anyone holding a code can check out with
      any address).
   3. Add the address to the cohort list and re-put the **full** list (steps 1
      and 2 above).
   4. **Find the notification and replay it** (§5b step 2). The replay needs the
      notification's `ntf_…` id: `GET /notifications?filter=<txn_id>`, which
      Paddle documents as taking "a Paddle ID or email address that appears in
      the event payload". That is documented but **not yet measured**; it is on
      the §8 sandbox list. Failing that, find the notification in Paddle's
      notification log by its `event_id`.
   5. **Verify the order.** The Worker clears that transaction's `free-*`
      records itself when the replay mints, right after it writes the order
      and before it sends the email. So check that `order:<mode>:<txn_id>`
      exists (`kv key get "order:live:<txn_id>"`, as in §5b step 3), and later
      that it shows `emailSent: true`; an email that fails is retried by
      Paddle and, if it never goes out, is the delivery check's `unresolved`
      case, not this record's. Delete the record by hand
      (`kv key delete "notice:live:free-unlisted:<txn_id>"`) only if it is
      still there once the order shows `emailSent: true`: every path that
      sends the key tries the delete first, so that means the delete failed,
      which it logs as `{result: "notice-clear-failed", notice, ref}`. (Before
      `emailSent: true`, a record can still be present because the mint
      answered `500` after the order write; Paddle's retry clears it.)
      If the record's `at` changed and there is no order, the replay was
      ignored again: the listed address does not match what Paddle holds.
   6. Add the issued address to the cohort CSV.

   - **Nobody vouches for the address:** treat the code as leaked. Archive or
     deactivate that discount in Paddle **first**, then delete the records. A
     real tester whose single-use code is now spent gets a hand-signed key
     (§1a) or a fresh code.
   - **A delivery-check alert names the event** (its first delivery answered
     `500`, and only a later one was ignored): when you decline, also write
     `ack:<mode>:<event_id>` (§5b step 5), or the check keeps alerting on the
     failed notification.
   - **Many records** (a leaked code): delete them in one call,
     `npx wrangler@4.130.0 kv bulk delete keys.json --remote --namespace-id <LEDGER_KV id>`,
     where `keys.json` is a JSON array of key-name strings
     (`["notice:live:free-unlisted:txn_…", …]`). It asks for confirmation;
     `--force` skips the prompt (both checked against `wrangler@4.130.0 kv bulk
     delete --help`).
   - **A `free-list-empty` record** means a $0 order arrived before any list was
     put. Put the full list, then replay each `free-list-empty` record's event
     the same way, and verify each order as in sub-step 5.

   Prefer a single-use code per tester (its own
   code, `usage_limit` 1), so a forwarded code is spent once at most; the limit
   is not exact under concurrent checkouts (below), so `GRANDFATHER_EMAILS`
   stays the real control.

**Discount codes in Paddle (the student code, and any 100% code).** Two
properties of Paddle discounts matter here:

- **`usage_limit` is an overall cap across all customers, not a per-customer
  one**, and concurrent checkouts can exceed it. Never rely on it to make a code
  single-use; for a 100% code, `GRANDFATHER_EMAILS` is the actual control.
- **The student discount** is $25 off the $45 price, as a code restricted
  (`restrict_to`) to the Tandem price. Students email the support inbox from a
  school address and are sent the code: honour system plus a school email, and
  nothing more. The Worker needs no logic for it: a $20 transaction is a paid
  transaction. The transaction does carry a `discount_id` (U10, confirmed in
  the sandbox, #2244), but the Worker does not read it, so the ledger does not
  record which code was used; Paddle's transaction record does.

### 1c. The cohort problem (settle this before the flip)

`README.md` publicly promises beta testers who sent feedback a free grandfathered
license that skips the trial once they activate it. (Through v0.29.0 it promised
every beta user one, claimed by email.) **There is no list of beta users, and no way to build one** — no telemetry, no
analytics, no signup. Both grandfather mechanisms (§1a and §1b) need the email
*in advance*, which is why the cohort is the people who already got in touch.

The flip choreography also actively misleads them if left alone:

- **Pre-flip**, Settings → License shows the license status pill. It now reads
  "Not enforced in this version" with an explicit prompt to activate anyway —
  it previously read "No license required", which tells someone holding a free
  beta license that it's unnecessary, so they archive it and lose it.
- **Post-flip**, the trial banner said only "N of 14 days left… Buy a license" —
  which reads as "you need to pay" to someone who was promised otherwise. It now
  adds "Sent beta feedback? Email support@tandem.ink for a free one." (#2698,
  shortened 2026-12-30).

Before flipping, decide and do:

1. ~~A **claim path** that works without a list.~~ **Done:** README.md's
   "The beta tester license" paragraph says the cohort is contacted directly,
   asks anyone who sent feedback and heard nothing to email support saying where
   they sent it, and says to activate in Settings → License as soon as the key
   arrives.
2. **Banner and wall copy naming the beta offer**, so a grandfathered user
   doesn't read the countdown as a bill. The trial banner (`LicenseBanner.svelte`)
   and Settings → License, beside its buy link, now name it (#2698). The banner can be put away; Settings keeps the offer.
   **Decided
   2026-12-09 (Bryan):** the "AI features are off" notice a tester sees once the
   trial ends names no beta offer, and that is enough: it points to Settings →
   License, which does.
3. Whether the README promise survives "we cannot identify beta users."
   Answered by narrowing it (2026-11-02): the promise now covers only testers
   who sent feedback, which the inbox and the tracker mostly enumerate and the
   README's write-in line covers the rest.

**Decided 2026-11-02: the cohort is the beta users who have sent feedback.**
Bryan: "ok we'll go back to just people who have sent me feedback". There is no
in-app invitation (an earlier idea, a v0.30 popup inviting everyone to email for
a code, was dropped); he contacts the cohort directly, from support@, and each
one gets a code through the procedure in §1b. The list lives in the gitignored
`private/v1.0-launch/grandfather-cohort.csv`, never in a tracked file.

Two follow-on calls, same day. A claim email sent under the old README promise
does not by itself qualify ("Feedback-givers only"). And the README keeps a line inviting anyone who sent feedback and
has heard nothing to email support@ and say where they sent it.

## 2. Issuing a paid license manually (fallback)

Same script, default type. No update window is the **default** for every type,
because every key includes all future updates (ADR-040, decision A5, 2026-10-09);
it was one year until then:

```bash
npx tsx scripts/sign-license.ts --email "buyer@example.com"
```

Every license runs forever. `--expires <days>` sets an **update window**
(`expiresAt`) and is now only for a test or a deliberate exception: nothing sells
a windowed key, and there is no renewal product (decision B6), so a buyer whose
window lapsed would have no way to extend it. After a window lapses the app
keeps running; it simply stops being offered new updates.

> **Omitting `--expires` now means `null` on purpose.** It used to *silently*
> mean `never` while the intended default was a year — that was D1. What made D1
> leave a license permanently un-updatable was the missing KV entitlement, not
> the null window, and the script now writes the entitlement and exits non-zero
> if it can't.

Same KV requirement as §1a: the script writes the update entitlement and exits
non-zero if it can't. Don't deliver a key it refused to entitle. For a buyer
with a Paddle order, follow §2a instead, which also indexes the key under the
order so a refund revokes it.

### 2a. A key you sign by hand for a Paddle order

Whenever you sign a key by hand **for a Paddle order** (`txn_id`), index it
under that order. That covers a replacement for a key the Worker minted (the
buyer's mail provider quarantined the automated email, or they lost the key)
and a sale you fulfil by hand while the Worker has no record of it (§5b). The
Worker's revoke tombstones the ledger's `licenseId` and every id listed under
`txnlic:live:<txn_id>:`, and nothing else (#2733). A hand-signed key is
neither, so without the index entry a later full refund or chargeback of that
order leaves it receiving updates, and when the order has a ledger record by
then (a Paddle retry or your §5b replay can write one after you fulfil by
hand) it raises no notice that would send you looking for it. The index entry
is what makes the Worker's revoke reach it, on both the matched path and the
`-unmatched` one.

1. Read the order: `npx wrangler@4.130.0 kv key get "order:live:<txn_id>"
   --remote --namespace-id <LEDGER_KV id>`.
   - `"refunded": true`, whether a full record or a refund tombstone (empty
     `licenseId`): the order was refunded or charged back, so no key, unless
     your support records hold a **current "restored by hand" note** for it:
     one "Restore by hand" (§7) wrote for a tombstone, which keeps
     `"refunded": true` on purpose. The note is current
     only while it is not marked superseded and Paddle shows no full refund,
     credit or chargeback on the transaction **approved** after it (one
     created earlier and still pending at the restore counts once it is
     approved); once one exists, the order is refunded after all, so mark
     the note superseded. With a current note, including
     for the key "Restore by hand" itself has you sign, go on
     with the type rule for "No record" below. A later full adjustment of it
     finds the tombstone, revokes every indexed key and raises an
     `-unmatched` notice.

     The other exception is a full record whose order has a **"key revoked,
     order still paid" note** ("Revoke one key, not the order", §7), which
     also keeps `"refunded": true` on purpose. It is current, and is marked
     superseded, by the same rule as a "restored by hand" note. With a
     current one, use the record's `type` and `email` as for
     `"refunded": false` below. A later full adjustment of it revokes every
     indexed key, the replacement included, and raises no notice.
   - A record with `"refunded": false`: use its `type`, and its `email`
     unless erased (below).
   - No record: use type `grandfathered` if the buyer's Paddle email is in
     your own copy of the `GRANDFATHER_EMAILS` list (§1b; the secret can't be
     read back), otherwise `personal` (the rule
     "Restore by hand" uses for a key it finds under the index).

   For the address only: if your support records hold a "wrong address" note
   for the order (§2b), never sign to the buyer's Paddle email. Use the
   record's `email`, which §2b corrected, or with no full record the address
   in the support thread the note names. If neither exists, treat the request
   as a new §2b.
2. Sign with that type and **no `--expires`**, with the §1a KV environment
   set:

   ```bash
   npx tsx scripts/sign-license.ts --email "<the buyer's email>" --type <type> \
     --key "<path to your offline copy of the signing key>"
   ```

   If it exits non-zero, stop: don't index or send the key. Note the
   license's `id` from the printed metadata (the `licenseId` used below). With no `--expires` the script writes
   `{"updateWindowEnd":null,"status":"<type>","version":"1.0"}`, the same
   value the Worker derives from a record, which is the value step 3 records
   and "Restore by hand" (§7) re-`PUT`s. (This holds while the script's hard-coded `version` matches the
   Worker's `LICENSE_VERSION`, both `"1.0"`; if either changes, recheck it.)
   For a restored tombstone (empty `licenseId`) or no record, use the
   buyer's Paddle email, unless your erasure log lists them: then use the
   address they wrote from and tell them the new key file carries it. If a full record's `email` is `""` (the buyer had it erased, §7
   "Erase by hand"), the script still needs one: use the address the buyer
   wrote from, and tell them the new key file carries it.
3. Record it in your support records **before** you touch the index, where
   you record every deliberate revocation (§7): the date, the `txn_id`, the
   new `licenseId`, "hand-signed, indexed (§2a)" and its value as step 2
   wrote it. This is how you tell it from a double mint (§5b step 4), and
   what `-unmatched` step 4 and "Restore by hand" read for it.
4. Write the index entry, **before you send the key**:

   ```bash
   npx wrangler@4.130.0 kv key put "txnlic:live:<txn_id>:<licenseId>" hand-issued \
     --remote --namespace-id <LEDGER_KV id>
   ```

   The Worker writes these entries with an empty value and reads only their
   names, so the value is a label for you. Confirm it by reading that exact
   key (a fresh write can take up to about a minute to show, so retry for a
   minute before treating a miss as a failure):

   ```bash
   npx wrangler@4.130.0 kv key get "txnlic:live:<txn_id>:<licenseId>" \
     --remote --namespace-id <LEDGER_KV id>
   ```

   It should print `hand-issued`. If it still doesn't after a minute, or
   the put reported an error, abort (below).
5. Wait about a minute after the write (the Worker's own listing of the
   index lags by up to about 60 s, so a refund in that window can still miss
   the entry), then read `order:live:<txn_id>` again. If `refunded` or
   `licenseId` changed, or a record vanished since step 1, a refund or a
   purchase event landed meanwhile: abort, and work out from
   Paddle what happened before starting again. Other changes, such as
   `emailSent` turning `true` when a Paddle retry finally sends the
   automated email, are harmless, and so is a record with `"refunded":
   false` appearing where there was none (a retry minted the Worker's key;
   yours is indexed beside it). Also open the transaction in Paddle and
   check that no adjustment was created since step 1: for an order restored
   by hand, or one with a "key revoked, order still paid" note, the record
   already reads `"refunded": true`, which a late refund rewrites unchanged,
   so the re-read alone can't see it. If one was, abort.

   **To abort:** tombstone the new `licenseId` (§7, "Revoking updates"),
   don't send it, and mark its support record "aborted, never sent: leave
   revoked". Leave any index entry in place: it points at a tombstoned key,
   and "Restore by hand" reads that mark and leaves the key revoked.
6. Send the key.

A key signed for an order **before this subsection existed (2026-12-16)** has
no index entry, and may carry a value step 2 would not write (`commercial`,
an `--expires` window, or one extended by hand, §3b). If your support records
list one, first read the order as in step 1 (and note the transaction's
adjustments in Paddle), then read the key's `LICENSE_KV` value and record it, following
`-unmatched` step 4's second step exactly (if it already reads `revoked`,
keep any earlier record and never record the tombstone as its value);
"Restore by hand" re-`PUT`s that recorded value. Then write its entry with
step 4 and do step 5's wait and checks; if a refund landed meanwhile,
tombstone the key as below. If the order reads
`"refunded": true` and your support records hold no current "restored by
hand" or "key revoked, order still paid" note for it (§2a step 1), also tombstone the key (§7, "Revoking updates"), so a later
restore of the order covers it; the key of an order with a current note stays live.

The buyer may now hold two working keys for one order, as after a double mint,
and a refund revokes both. A key you give the same buyer for some **other**
reason (a complimentary or grandfather key, §1a) is not this order's, so don't
index it: refunding the order should not revoke it.

### 2b. A buyer who gave the wrong email address

The key, and probably Paddle's receipt, went to an address the buyer can't
read. The address is signed into the key, so the fix is a new key, not a
re-send.

1. **Check it is their order.** Whoever does read that address holds the
   receipt, so nothing printed on a receipt proves anything, the order number
   included. Require all of these:
   - The order number (`txn_…`), which `tandem.ink/thanks` shows after
     checkout, in that browser tab only. Use it to open the transaction in
     Paddle. If they closed the page, look through that day's transactions for
     an address close to the one they meant to type, and ask for one more
     detail (below).
   - That the order's address is a plausible slip of the one they want the key
     sent to (`gmial.com`, a dropped letter). If it isn't, such as an old
     address a wallet filled in, ask for one more detail (below).
   - One detail that the transaction shows and the receipt doesn't, plus one
     more for each case above that applies. Compare the two before you ask,
     and never ask for a card number.

   Say only whether it matches, never what the record says. If it doesn't,
   issue nothing and refund nothing, because a full refund revokes the real
   buyer's updates. Point them to Paddle's own buyer support
   (`https://paddle.net`).
2. **Check the new address works**: write to it and wait for a reply. A second
   typo would repeat the problem.
3. **Correct the ledger record**, if `order:live:<txn_id>` has a full one
   with `"refunded": false`, or with `"refunded": true` and a current "key
   revoked, order still paid" note (§2a step 1; leave the flag `true`): set `email` to the new address and `emailSent` to
   `true`, and put the whole record back as in "Revoke by hand" step 1 (§7).
   This keeps a stranger's address out of the ledger, and stops Paddle retries
   sending the first key again. Read the record right before the put. Right
   after it, check the transaction in Paddle for a refund, credit or
   chargeback: your put may have overwritten one, so if there is any, set
   `refunded` back to `true`, follow "Revoke by hand", and stop. Change nothing
   else: a refund finds the order by its number, and revokes every key on it.
4. **Sign and index a new key** by following §2a, signing to the new address.
   In §2a step 3, before the key is sent, also record:
   - for the order: "wrong address, replaced by `<new licenseId>`", with a
     pointer to the support thread. Don't copy the address into the note: the
     ledger and its backups are the only records meant to hold buyers' addresses
     ([data-locations.md](data-locations.md#if-you-buy-a-license-what-the-seller-keeps)).
   - for every earlier key on the order signed to the wrong address (the
     ledger's `licenseId`, and any under `txnlic:live:<txn_id>:`): "wrong
     address, leave revoked".

   If §2a has you abort, take those "leave revoked" marks off again and skip
   step 5, because the earlier keys are then still the buyer's only ones.
5. **Stop updates for those earlier keys**: write each one's tombstone (§7,
   "Revoking updates"). Their AI features keep working for anyone who holds
   them, because a paid key is only checked by its signature. A Paddle
   redelivery of the order switches the ledger key's updates back on, which
   isn't worth chasing.
6. **Send the receipt too**, if they want it: attach the invoice PDF from the
   transaction in Paddle.

## 3. The L3 update endpoint (Cloudflare — owner-deployed)

Architecture (PII-free) is in spec §7. The repo ships the Worker source
(`infra/license-update-worker/`), `wrangler.toml`, the out-of-band KV entitlement writer used by
`scripts/sign-license.ts` (`src/server/license/kv-store.ts`; the paid path writes
KV inside the issuance Worker, §3.5), and the Rust updater wiring. **You** own the
Cloudflare account, KV namespace, custom domain, and secrets.

### 3a. Provision

1. Create a Cloudflare KV namespace; note its **namespace id** and your **account id**.
2. Create an API token scoped to *Workers KV Storage: Edit* for that namespace.
3. Set the manifest source `PUBLIC_LATEST_JSON_URL` — a plaintext `[vars]` entry in
   `wrangler.toml` (NOT a Worker *secret*; it's a public URL the Worker reads via
   `env.PUBLIC_LATEST_JSON_URL`) — then deploy:
   ```bash
   cd infra/license-update-worker && npx wrangler@4.130.0 deploy
   npx wrangler@4.130.0 secret list   # ALERT_WEBHOOK_URL must be listed
   ```

   For Tandem's own Worker the tracked file already holds production's values;
   `ALERT_WEBHOOK_URL` is a Worker secret, never a `[vars]` line. The first
   deploy from that file removes the var the 2026-12-02 deploy set, so follow
   it at once with `npx wrangler@4.130.0 secret put ALERT_WEBHOOK_URL` — the
   one-time switch in the Worker's [README](../infra/license-update-worker/README.md#deploy).

   The wrangler version is pinned deliberately: `./crypto.js` resolving to
   `crypto.ts` is the bundler rewriting the extension, and the bundle shape is
   wrangler's too, so two deploys of identical source can differ across wrangler
   versions. To advance it, re-run `npm view wrangler version` and update
   **every** pinned `wrangler@` call together (`grep -rn 'wrangler@' docs infra`) —
   among them §3 and §3.5b here, both §9 quick-reference rows,
   and the two Worker READMEs.
4. **Put a custom domain in front of it, and use that in `lib.rs`.** The
   endpoint URL is compiled into every shipped desktop binary
   (`LICENSE_UPDATE_ENDPOINT`, `src-tauri/src/lib.rs`). Ship `*.workers.dev` and
   every install is permanently pinned to one Cloudflare account name; if that
   host ever dies, those installs report "You're up to date" forever and the
   only fix is an update they can no longer be offered. It's one DNS record now
   versus a bootstrap deadlock later.
5. **Workers Paid ($5/mo) is cheap insurance** (enabled 2026-12-10; limits
   checked against Cloudflare's docs 2026-12-09). Workers Logs is on Free too (200k
   events/day, 3-day retention); only Logpush needs Paid, and nothing here uses
   it. What dropping back to Free would cost: **10 ms of CPU per invocation**, webhook included
   (unmeasured for the issuance webhook; an overrun means a key not delivered
   until Paddle retries) and the ledger backup cron, which outgrows it within a
   few thousand records (§6); and KV writes capped at **1,000/day** (~5 per
   order), whose breach cascades straight into the failed-delivery path in §5. Total infra is ~$6/mo at any volume in range;
   Paddle's cut (5% + 50¢ per transaction, about $2.75 on a $45 sale) is far
   larger at any real volume. Do not optimize Cloudflare.

> **The two Workers must bind the SAME `LICENSE_KV` id.** The update Worker's
> tracked `wrangler.toml` holds the live id (`0c83e42a…`, since 2026-12-09 it is
> production's deploy config); the issuance Worker's keeps a placeholder and is
> rebuilt from its live version. Compare the update file's id with
> `wrangler versions view` on the issuance Worker after any namespace change —
> a mismatch is invisible in behaviour: issuance succeeds, the buyer gets a
> working license, and the updater silently reports "up to date" forever.

### 3b. Entitlement writers

Two paths write `KV[licenseId] = { updateWindowEnd, status, version }`:

- **The paid path** — the issuance Worker (§3.5), using its own KV binding.
  Failure there is a retryable `500`, so Paddle re-delivers (live: up to 60
  retries over about 3 days; sandbox: 3 retries in 15 minutes; then the
  notification is marked `failed` and can be replayed by hand, §5b).
- **The out-of-band path** — `scripts/sign-license.ts` via
  `src/server/license/kv-store.ts`, over the KV REST API, using the
  `TANDEM_CF_*` env vars (§1a). Failure there exits non-zero.

> Every issued entitlement, paid or grandfathered, stores `updateWindowEnd: null`
> (decision A5) ⇒ the Worker treats it as always-current. A refund is told apart
> by `status: "revoked"`, which the Worker checks before the window.

> **A missing entitlement is the worst failure mode in this system, because it
> looks exactly like health.** An earlier version of this runbook said a skipped
> write meant "the updater simply uses the public GitHub endpoint — no error."
> **That is false, and it is the mental model that produced the bug.**
> `build_updater()` calls `.endpoints(vec![endpoint])`, which **replaces** the
> endpoint list — the public manifest is not a fallback. So the sequence is:
> no KV entry → Worker returns `204` → `tauri-plugin-updater` early-returns
> `Ok(None)` → `check_for_update` shows the user **"You're up to date."**
> Permanently. While starved.
>
> **That last step is conditional since #1819, and the condition deliberately
> does NOT rescue this case.** The `Ok(None)` arm now splits on
> `local_window_ended` — `UpdateRoute::Licensed` AND the sidecar probe not
> reporting `update_window_current` — and the ended arm shows an "Update Window
> Ended" warning instead. That is **this device's own copy of the license
> talking, not the Worker's verdict**, so it fires exactly when the local
> `expiresAt` has passed. A device whose local window is still open takes the
> up-to-date arm no matter what KV holds, which is precisely the scenario above:
> a missing entitlement against a still-current local license is still told
> "You're up to date." The new dialog covers the opposite mismatch (local
> window ended, entitlement possibly extended KV-side by hand, since no renewal
> product exists), and the Worker's `reason`
> remains the only detector for this one.
>
> The same dead state is reachable at least five ways: a failed write, a
> refund, the revocation procedure in §7, KV eviction, and a namespace-id
> mismatch between the two `wrangler.toml` files. **The first of those five is
> now distinguishable from the rest**: a refund and a §7 revocation write a
> `{"updateWindowEnd": null, "status": "revoked"}` TOMBSTONE rather than
> deleting the key, so the Worker answers `revoked` — deliberately not alerted
> on, because it is your own action. A key that is simply *gone* is the one
> that means something broke.
>
> **Detection.** The update Worker logs `{ result: "no-update", reason, ts }`,
> `[observability]` retains those lines, and `unknown-id` / `unparseable` POST
> an alert to `ALERT_WEBHOOK_URL` (throttled per reason, gated on a UUID-shaped
> id because the endpoint is unauthenticated). A log line nobody retains and
> nobody is notified about was never a detector — that is what #1786 fixed.
> Both halves are live since both Workers' 2026-12-02 deploys, with
> `[observability]` and `ALERT_WEBHOOK_URL` set (§8).
> **Repair:** re-`PUT KV[licenseId]` from the ledger record — `entitlementValue`
> is fully derivable, so nothing needs re-issuing. If the customer still has
> their key, that works too: the blob carries id/email/type/createdAt/
> expiresAt/version/keyId, i.e. everything a ledger record holds.

### 3c. Behavior

- The desktop app picks a route (`update_route` in `src-tauri/src/lib.rs`), in this order: (1) an empty `LICENSE_UPDATE_ENDPOINT` → the public GitHub `latest.json`, with no probe — the shipped state until the flip (#1785); (2) the loopback `GET /api/license/status` probe unreachable or non-2xx → no manifest at all (`status-unavailable`); (3) the sidecar reports the gate dark → public; (4) a license id present → the Worker with an `X-Tandem-License-Id` header, **whatever the local update window says** — an ended local window still routes to the Worker, which refuses it there, because KV is the authority; (5) `restricted` → no manifest (`no-entitlement`); (6) anything else, i.e. a trial device → public. §8 has the dialogs each arm produces.
- The Worker returns a **byte-identical no-update** response (HTTP 204) for all six refusal reasons — `no-header`, `unknown-id`, `unparseable`, `expired`, `revoked` (the refund/revocation tombstone) and `upstream` — so it is no existence oracle, and logs `{ result, reason, ts }` — the reason is a coarse enum about the *service's* state, never the license id.
- **The automatic detector is the alert on `unknown-id`/`unparseable`**; `[observability]` on both Workers is what retains the lines behind it; and the `revoked` tombstone is what keeps your own refunds and revocations out of the alert. Both halves are live since the 2026-12-02 deploys with `[observability]` and `ALERT_WEBHOOK_URL` set (§8).

## 3.5. The issuance endpoint (Cloudflare — owner-deployed)

The **issuance Worker** (`infra/license-issuance-worker/`) is the public seam
that turns a completed **Paddle Billing** transaction into a signed license.
Paddle is the merchant of record (chosen 2026-10-17, replacing Polar; ADR-040
§6). The Worker **replaced** the loopback-only server handler
`src/server/license/webhook.ts`, which no merchant could reach and which is now
deleted — issuance happens here and nowhere else, apart from the operator's own
`scripts/sign-license.ts` (§1a/§2). Like §3 it's owner-deployed; **you** own the
Paddle accounts (live and sandbox are separate accounts), the Worker, its KV
namespaces, and its secrets.

> **This has run against a Paddle sandbox account (2026-10-21, #2244, and
> 2026-12-10 to 13), and against the live account since the first live purchase
> (2026-12-03).** §8 ticks which of the unverified facts (U1–U12) those runs settled. U1 is mitigated by the
> asymmetric signature window below, not proven (whether a live retry carries a
> fresh `ts` is still unknown).

### 3.5a. What it does

1. **Verifies `Paddle-Signature`** before any parse or side effect. The header
   is `ts=<unix seconds>;h1=<hex>`; the Worker computes HMAC-SHA256 over
   `${ts}:${rawBody}` keyed with the destination's secret string (`pdl_ntfset_…`,
   used as-is, not base64-decoded: inferred from Paddle's SDK, and settled only
   by the first real sandbox delivery), and accepts if any `h1` matches (Paddle may
   send several during a secret rotation; more than 8 is refused). Exactly one
   integer `ts` is required. The window is **asymmetric**: `ts` may be up to
   300 s ahead of the Worker's clock, but up to 4 days minus 1 hour
   (`EVENT_TTL_S - 3600`) behind it, because a live Paddle retry can arrive up
   to 3 days after the first attempt and may keep its original `ts` (U1, §8).
   So the timestamp does not stop a replay of a captured body; the `evt:`
   marker and the ledger do (below). A capture of a delivery signed at or
   before the event's first processing expires before that event's marker
   does. A capture of a delivery signed **after** it (an operator replay of an
   already-processed event, or a Paddle retry after a `200` that was lost) can
   outlive the marker, and once the marker lapses a replay of it re-runs the
   event: a full refund re-revokes an order you restored by hand (§7's restore
   step re-puts the marker against this), a notice is rewritten, and an alert
   is sent. Inside the window a capture can also re-run any outcome that writes
   **no** marker: `dropped`, `issue()`'s `ignored` (a free order, an off-list
   sandbox buyer, an out-of-scope price) and every `500`. For a free order
   from an unlisted address, or with the list empty, that replay also rewrites
   its `free-*` notice (recreating one you deleted) and alerts again. Rotating the webhook secret invalidates every captured
   body. Accepted as [#2341](https://github.com/bloknayrb/tandem/issues/2341)
   ([security.md](security.md#accepted-bounded--decided-not-fixed)). A missing
   header is a `400`; a bad or stale signature is a
   `401` and **never alerts**, because anyone can send one (§5c).
2. **Routes by `event_type`:**

   | Event | What the Worker does |
   |---|---|
   | `transaction.completed` | `issue()`: mint, or re-drive an existing order (below) |
   | `adjustment.created`, `adjustment.updated` | `revoke()`: the first-match table below |
   | `api_key.expiring`, `api_key.expired` | `noticed` (`api-key-expiry`): replace the API key (§8) |
   | anything else | `ignored`, marked done |

3. **On `transaction.completed`**, in this order:
   1. The transaction id (`data.id`) must be `txn_…` and `data.status` must be
      `completed`; otherwise `dropped`.
   2. **Ledger read.** If `order:<mode>:<txn_id>` already exists, the event is a
      redelivery: re-assert the entitlement and resend a stuck email from the
      stored record, with no price check and no Paddle API call (so a resend
      still works for a price later removed by the kill switch, §7). A
      refunded record is never resurrected.
   3. **Totals.** `details.totals.grand_total` and `.total` must parse as integer
      minor-unit strings, or the event is `dropped` (never treated as paid).
      `balance` is never read: it is 0 on every completed transaction.
   4. **Price scope.** `data.items` must be non-empty and every
      `items[].price.id` must be in `PADDLE_PRICE_IDS`. A Paddle.js checkout
      accepts the public client token plus *any* active price id, so without
      this a leftover test price would mint perpetual licenses. An out-of-scope
      **paid** transaction is `dropped` (record and alert); an out-of-scope
      **free** one is `ignored`, with no record and no alert, because nobody
      paid and a record plus alert per free checkout would let anyone holding
      the client token drain the Resend quota that delivers licenses.
      **One transaction mints one license, whatever the quantity**, so set the
      checkout quantity to 1 in Paddle.
   5. `customer_id` must be `ctm_…` (a null one is `dropped`).
   6. A free transaction (§1b) with `GRANDFATHER_EMAILS` empty is `ignored` here,
      before any API call. On a production Worker it writes
      `notice:<mode>:free-list-empty:<txn_id>` and alerts (§1b step 4); on a
      sandbox Worker it stays silent, because the buyer is not known yet and
      the sandbox-buyer filter (step 8) has not run.
   7. **Buyer lookup.** Paddle's webhook carries no email, so the Worker calls
      `GET /customers/{customer_id}` with `PADDLE_API_KEY` (host from the key
      prefix: `pdl_live_` → `api.paddle.com`, `pdl_sdbx_` →
      `sandbox-api.paddle.com`) and reads `data.email` only. Paddle's
      `data.name` is ignored: a license carries no name (§0, decision 2).
      Outcomes:

      | Paddle API answer | Result |
      |---|---|
      | 200, usable email | continue |
      | 200, unusable email | `dropped` |
      | 404, or any other 4xx except 401/403/408/429 | `dropped` |
      | 401 / 403 | `500` stage `paddle-api-auth` (key expired or lacks `customer.read`; every sale fails until it is replaced) |
      | 408, 429, 5xx, 1xx/3xx, network error, unparseable 200 | `500` stage `paddle-api` (Paddle retries) |

   8. On a sandbox Worker (a `pdl_sdbx_` key), a buyer whose email is not in
      `SANDBOX_BUYER_EMAILS` is `ignored` (§3.5b).
   9. A free transaction from an email not in `GRANDFATHER_EMAILS` is `ignored`,
      and writes `notice:<mode>:free-unlisted:<txn_id>` and alerts (§1b step 4).
      The record holds ids only, never the address.
   10. Mint and sign (`personal`, or `grandfathered` for a listed email; both
      `expiresAt: null`, all future updates included), re-check the ledger, write
      the `txnlic:<mode>:<txn_id>:<licenseId>` index entry, write the **ledger**
      (`LEDGER_KV`), write the update **entitlement** (`LICENSE_KV`, the same
      namespace §3's update Worker reads), and email the blob via Resend.

4. **On `adjustment.created` / `adjustment.updated`** (refunds, credits,
   chargebacks), evaluated in this order, first match wins:
   1. `action`, `status` or `type` missing or outside Paddle's documented values
      → `dropped`. Then the transaction id (`data.transaction_id`) must be
      `txn_…`, else `dropped`.
   2. `status` `pending_approval` or `rejected` → `settled` (nothing to do).
   3. `status` `reversed` → `noticed` `adjustment-reversed`, whatever the
      action. A won dispute never re-revokes; you restore by hand (§7).
   4. Any status other than `approved` → `dropped`.
   5. With `status: approved`:

      | `action` | `type` | Outcome |
      |---|---|---|
      | `refund` | full (see below) | revoke → `revoked`; with no ledger record, `noticed` `refund-unmatched` (below) |
      | `refund` | `partial` | `noticed` `refund-partial`: the Worker revokes nothing. For a refund that really is partial, the buyer keeps the license (Bryan, 2026-10-18). But a full refund from Paddle's dashboard of an order minted before the item rule (#2658) also lands here, and so do partials that add up to a full refund, and those should revoke: for any `refund-partial` notice, follow "What a refund through Paddle does to the key" (§7). |
      | `credit` | full (see below) | revoke (a full credit is a refund in effect); with no ledger record, `noticed` `credit-unmatched` |
      | `credit` | `partial` | `noticed` `credit-partial`: the same as `refund-partial`, so follow "What a refund through Paddle does to the key" (§7) |
      | `chargeback` | `full` or `partial` | revoke; with no ledger record, `noticed` `chargeback-unmatched` |
      | `chargeback_warning`, `chargeback_warning_reverse` | any | `settled` |
      | `chargeback_reverse` | any | `noticed` `chargeback-reverse`: restore by hand (§7) |
      | `credit_reverse` | any | `noticed` `credit-reverse`: restore by hand if it was revoked (§7) |

      A refund or credit is **full** when its `type` is `full`, or by its
      items (#2658): `items` is a non-empty array, every item's `type` is
      `full` and it carries a string `item_id` (Paddle's `txnitm_…` line
      id), **and** both the number of items and the number of distinct
      `item_id`s equal the order's line count, so one line listed twice
      cannot stand in for two. The Worker records that count as `lines` on the ledger record when it
      mints (the paid transaction's `items.length`). An item being `full`
      means that one line was refunded whole, so one whole line of a
      two-line order is still partial. The item rule is the one a refund from
      Paddle's dashboard meets: entered for the whole amount, it arrives as
      `type: partial` with a single `full` item (first live refund,
      2026-12-03).

      Everything else is the `partial` row (a notice, no revoke):
      - `items` missing, empty, or not an array;
      - any item that is null or not an object;
      - any item typed `partial`, `tax`, `proration` or anything undocumented;
      - any item without a string `item_id`, or an `item_id` repeated;
      - an item count, or a distinct `item_id` count, that differs from
        `lines`;
      - a record without `lines`. Every order minted before this rule shipped
        is one, so a full refund from the dashboard for one of them still
        leaves a `refund-partial` notice, and you follow
        "What a refund through Paddle does to the key" (§7).

      **No ledger record** (#2673): a full refund or credit (by its top-level
      `type`, or when its items could be full: every item `full`, each with
      its own `item_id`), or any chargeback, for an order with no `order:`
      record, or whose record is only a refund tombstone (`refunded: true`,
      empty `licenseId`). Either the adjustment's webhook beat
      `transaction.completed`, or no purchase will ever write a record:
      `issue()` writes none on its dropped and ignored paths, and a license
      issued by hand (§1a) has none (one indexed under its order, §2a, is
      still swept with the index). The Worker **fails closed at once**, on
      every such path, through one function (`revokeUnmatched`): it writes
      the refund tombstone (or keeps the one it found), revokes every
      license in the `txnlic:` index (one `issue()` minted between the read
      and the tombstone write, the #2245 race), **and** it leaves an
      **alerted** `refund-unmatched`, `credit-unmatched` or
      `chargeback-unmatched` notice. It never answers a bare `revoked` here.
      Follow "An `-unmatched` notice" in §7.

      A found tombstone counts as unmatched because it carries no proof the
      §7 procedure ran. So a redelivery after a failed notice write (a
      retryable 500) alerts again rather than settling silently, and so does
      a different adjustment for the same transaction (a chargeback after a
      refund, or any full adjustment after a tombstone you wrote by hand).
      Redeliveries of one adjustment share one `notice:` key and one alert
      throttle key, so they collapse into one record.

      Why this is safe for an item-path refund: every order in this
      one-price store has `lines` = 1, so a full item refund of it is a full
      refund of the order. What the tombstone does in each case:
      - a purchase that lands later re-drives as `duplicate` and mints
        nothing. No key is emailed for a refunded order, and nothing depends
        on Paddle's retry timing;
      - a sale `issue()` dropped or ignored never mints, so the tombstone is
        harmless;
      - a license issued by hand and not indexed under the order (§1a, or
        one signed before §2a existed) is untouched by it; you revoke that
        license by hand. One indexed under it (§2a) is revoked with the
        index;
      - a genuinely partial refund of a multi-line order (unreachable while
        there is one price) wrongly blocks the buyer. You are alerted, and
        you undo the tombstone and mint by hand (§7).

      Items that already rule out full (a repeated or missing `item_id`, a
      non-`full` item) leave the `-partial` notice at once, with or without
      a record. A corrupt ledger record on this path gives the alerted
      500 `ledger`, as everywhere else.

      Chargebacks ignore the items.

      An automatic revoke of an order **with** a ledger record raises **no
      alert**, the same as the top-level `full` path always has. A dashboard full refund used to leave an
      alertable `refund-partial` notice; now, for an order with `lines`, it
      leaves only the `revoked` log line and the ledger's `refunded: true`.

      **Residual (probe-contingent):** after an earlier partial refund, a
      refund of the remainder may be typed `full` on its item by Paddle. If
      it is, that refund revokes automatically once the item count matches
      `lines`, where today's rule says you would decide by hand whether the
      partials add up to a full refund. The earlier partial still left its
      own notice. Whether Paddle types a remainder item `full` is unknown:
      no remainder refund has been sent, live or in the sandbox.

      **Assumption (probe-contingent):** `lines` counts the paid
      transaction's `items`. The rule assumes those correspond one to one
      with the lines an adjustment's `item_id`s name (the transaction's
      `details.line_items`). The single-line live refund is consistent with
      that. A multi-line order has not been refunded live or in the sandbox.

   **Revoke** first sets the ledger record's `refunded: true`, then overwrites
   the update entitlement of the ledger's license **and of every license in the
   transaction's `txnlic:` index** with the `revoked` tombstone,
   `{updateWindowEnd: null, status: "revoked"}`. The flag goes first so that a
   redelivered purchase racing the refund sees it and declines to re-drive, and
   so that a retry after a failed entitlement write revokes again. **A refund
   does not revoke the key itself**: the offline run-license keeps working by
   design (ADR-040 §4, and the "What a refund does" section of
   [tandem.ink/refunds](https://tandem.ink/refunds) says so); what stops is the updater
   offering that key new versions. A full refund that arrives before the
   purchase writes a tombstone ledger record, so the late purchase cannot mint,
   and leaves an alerted `-unmatched` notice (#2673).
   A notice writes only its `notice:` record, never an `order:` record. Whether Paddle
   sends an auto-created chargeback as `approved` is unverified (U3); if it sends
   anything undocumented, step 4 drops it and alerts, which is the safe side.

**Result kinds.** `issued`, `duplicate` (a redelivery, or an event already
marked done), `revoked`, `settled` and `noticed` reply `200` and mark the event
done (`evt:<mode>:<event_id>`, 4-day TTL; an `event_id` outside Paddle's
documented shape is keyed by the `body_…` digest instead). `ignored` replies `200`; it is marked
done for an unknown event type but **not** for a transaction `issue()` ignores
(a free one, or a sandbox buyer not on the list). An ignored free order for an
in-scope price also carries a notice (`free-unlisted`, or `free-list-empty` on a
production Worker) and is alerted, still unmarked (§1b step 4). `dropped`
replies `200` and is deliberately **not** marked, so a replay after you fix the
cause is processed again. `error` replies `500` (Paddle retries) with a
non-PII `stage`; `rejected` is a `400`/`401`/`405`.

**Every `noticed`, every `dropped` and every `free-*` `ignored` leaves a
durable record** before the 200 reply: `notice:<mode>:<stage>:<ref>` in
`LEDGER_KV`, holding `{stage, txnId?, eventId, eventType, at}` and no PII, with
no TTL. `eventId` is the event's own id (`evt_…`, or the `body_…` digest), which
you need to find the notification to replay and to key an `ack:`. The ref is the
adjustment, transaction, event or API-key id (`adj_…`, `txn_…`, `evt_…`,
`apikey_…`; the `free-*` notices use the `txn_…` id); for an unparseable body with no usable `event_id` it is
`body_<16 hex>`, a digest a replay reproduces. If that write fails the Worker
replies `500` (stage `notice-write`, alerted) and Paddle retries; the write is
idempotent. Paddle will not retry a 200, and the alert is best-effort, so **the
record is the guarantee**: §5b says how to list, act on and clear them.

Idempotent across Paddle retries in three layers: the asymmetric timestamp
window (step 1 above; it bounds how long a captured body stays usable, not
whether it replays), the `evt:<mode>:<event_id>` completion marker (keyed on
`event_id`, or its body digest when the id is malformed, never on the
per-attempt `notification_id`), and the durable
`order:<mode>:<txn_id>` ledger. The unmarked outcomes (`dropped`, `issue()`'s
`ignored`, with or without a `free-*` notice, every `500`) stay replayable for
the whole window. PII lives only in `LEDGER_KV`; `LICENSE_KV` is
PII-free; the HTTP response never carries the blob; logs are `{ result, ts }`
plus a non-PII `stage`/`status` or `notice`/`ref`, never an email or license id.

### 3.5b. Provision

```bash
cd infra/license-issuance-worker
npx wrangler@4.130.0 kv namespace create LEDGER_KV        # new, issuance-only (PII)
# reuse the update Worker's LICENSE_KV id, or create one and use it for both
# edit wrangler.toml: paste both ids, set RESEND_FROM, SUPPORT_EMAIL,
#   PADDLE_PRICE_IDS and TANDEM_ISSUANCE_ENV
npx wrangler@4.130.0 secret put TANDEM_PRIVATE_KEY        # Ed25519 PEM PKCS#8 (§0)
npx wrangler@4.130.0 secret put PADDLE_API_KEY            # pdl_live_apikey_... (scopes below)
npx wrangler@4.130.0 secret put RESEND_API_KEY            # re_... from Resend
npx wrangler@4.130.0 secret put GRANDFATHER_EMAILS        # optional (§1b)
# (a) deploy. With no PADDLE_WEBHOOK_SECRET yet, every webhook answers 503
#     (stage `config`) before anything is parsed or written, so nothing mints.
npx wrangler@4.130.0 deploy
# (b) in Paddle, create the notification destination at the deployed URL (below)
# (c) give the Worker that destination's secret and id:
npx wrangler@4.130.0 secret put PADDLE_WEBHOOK_SECRET     # pdl_ntfset_... from that destination
#     and set PADDLE_NOTIFICATION_SETTING_ID (ntfset_..., from the dashboard or
#     GET /notification-settings) in wrangler.toml [vars]
# (d) redeploy, so the var takes effect
npx wrangler@4.130.0 deploy
```

The order is forced: the destination needs the deployed Worker's URL, and the
secret and id come from the destination. Step (a) is safe because the webhook
secret is checked before any parse or write: a Worker without it answers every
delivery `503` (and alerts on the `config` stage), and Paddle has no
destination to send from yet anyway. Until `PADDLE_NOTIFICATION_SETTING_ID` is
set, the daily delivery check alerts every day with cause `destination` (it
cannot tell which destination is this Worker's); webhooks are not affected by
that var, so it never causes a `503`.

**Delete any leftover `POLAR_WEBHOOK_SECRET`** from a Worker deployed before the
switch: `npx wrangler@4.130.0 secret delete POLAR_WEBHOOK_SECRET` (with
`--env sandbox` for the sandbox instance). Nothing reads it now.

**Secrets and vars this Worker needs from Paddle:**

| Name | Kind | What, and what happens when it is wrong |
|---|---|---|
| `PADDLE_WEBHOOK_SECRET` | secret | The notification destination's secret key (`pdl_ntfset_…`). Missing → `503` stage `config`. Wrong → every delivery `401`s, **silently** (no alert, by design); Paddle retries into `failed` and the daily delivery check (below) is what tells you. |
| `PADDLE_API_KEY` | secret | `pdl_live_apikey_…` (live) or `pdl_sdbx_apikey_…` (sandbox). Give it **`customer.read`, `notification.read` and `notification_setting.read`, and nothing else**: the permissions Paddle's API reference names for the three calls the Worker makes (`GET /customers/{id}`, `GET /notifications`, `GET /notification-settings`; developer.paddle.com/api-reference, each endpoint's "Requires … permission" line). Never `notification.write`: replay keys are separate (§5b). Missing, legacy-format or unrecognised → `503` stage `config-paddle-api-key`. Expired or lacking `customer.read` → each sale `500`s at stage `paddle-api-auth` (alerted). **Paddle API keys expire** (90 days by default, one year at most, and cannot be renewed): create it with the one-year maximum and put a reminder in your calendar two weeks before it expires. Paddle also sends `api_key.expiring` seven days before, which the Worker turns into a notice and an alert, if you subscribed to it. |
| `PADDLE_PRICE_IDS` | var | **Required.** Comma-separated `pri_…` ids this Worker may mint for (empty entries from a stray comma are ignored). Empty or any malformed entry → `503` stage `config-price-ids`. |
| `SANDBOX_SIGNING_UNTIL` | var | **Required on any Worker holding a `pdl_sdbx_` key**, ignored otherwise. A full ISO timestamp with a zone, e.g. `2026-10-24T00:00:00Z`, no more than 7 days ahead. A date-only value is refused. Missing, unparseable, past or too far ahead → `503` stage `config-sandbox-until`. |
| `SANDBOX_BUYER_EMAILS` | var | **Required on any Worker holding a `pdl_sdbx_` key**, ignored otherwise. Comma/space-separated buyer emails (your own test addresses). The sandbox Worker mints only for these buyers; any other buyer's transaction is `ignored`, with no record and no alert. Empty → `503` stage `config-sandbox-buyers`. |

**The environment guard.** `TANDEM_ISSUANCE_ENV` defaults to `production`. A
`pdl_live_` key in a Worker whose env is anything else is refused (`503`
`config-env-mismatch`): a live key never runs in a test-mode Worker. A
`pdl_sdbx_` key is allowed with either env, but only because it must also carry
`SANDBOX_SIGNING_UNTIL` and `SANDBOX_BUYER_EMAILS`. The reason: a sandbox Worker
signs with the production key (below), and a Paddle sandbox checkout needs only
a public client token, an active price id and the 4242 test card, so without
the buyer list anyone reaching the sandbox checkout would get a real, permanent
run-license. The list limits minting to your own test buyers; the date makes a
forgotten sandbox Worker stop minting on its own within a week.

All config guards run in this order before any webhook processing: signing key
(`config`), `SUPPORT_EMAIL`, `RESEND_FROM`, `PADDLE_API_KEY`,
`PADDLE_PRICE_IDS`, env mismatch, `SANDBOX_SIGNING_UNTIL`,
`SANDBOX_BUYER_EMAILS`. A `503` means nothing
was written and Paddle re-delivers, so the event is fulfilled unchanged once the
value is fixed.

**The daily delivery check.** `wrangler.toml` declares a cron trigger
(`0 13 * * *`, once a day at 13:00 UTC). It calls
`GET /notifications?status=failed,needs_retry&from=<now − 89 days>&per_page=150`
and `GET /notification-settings` with the Worker's own API key, and raises an
operator alert (stage `delivery-check`) if any failed or waiting notification is
**unresolved**, if this Worker's own destination would not deliver a sale, if
any ignored-$0 `notice:` record remains (below), or if the check itself
could not run (no usable key, an API error, or a throw anywhere in the check;
that last alert skips the alert throttle, §5c). The alert and its log line carry
`causes=` with every cause that applies: `cannot-run` (no usable key, an API
or page failure, or a throw), `destination` (this Worker's destination would
not deliver a real sale, or its id is unset), `unresolved` and `free-notices`.
With `unresolved` it also names how many notifications are unresolved and the first
one's `ntf_` id (or its `evt_` id), so a new failure does not read like a
standing one. **`free-notices`** (#2350) means `notice:<mode>:free-unlisted:`
or `notice:<mode>:free-list-empty:` records exist: ignored $0 orders waiting for
§1b step 4. Paddle got a `200` for those, so they never appear as failed
notifications; the check lists both prefixes itself (one KV `list` each, needing
no Paddle key) and prints `free_notices=N`, or `N+` when a prefix held more keys
than one list page returns. It repeats daily while any record remains (the
Worker clears a record when its replay mints; otherwise you delete it, §1b
step 4), which is what catches an alert the per-stage throttle swallowed
(§5c). A list that throws is `cannot-run`, and logs
`{result: "error", stage: "delivery-check", note: "free-notice-list-failed"}`,
so a `cannot-run` from KV can be told apart from one from Paddle. This is what
notices a
webhook secret that no longer matches, since bad signatures never alert. The
comma-separated `status` filter was confirmed in the sandbox (#2244).

- **Resolved** means the outcome is on record. A replay creates a *new*
  notification and leaves the original `failed` forever (seen in the sandbox,
  U12), so "anything in the failed list" would alert daily after every
  recovered failure. A failure is resolved when its event's
  `evt:<mode>:<event_id>` marker reads `done`; when an operator has written
  `ack:<mode>:<event_id>` (any value, §5b), for any event type; or, for a
  `transaction.completed` (or any type the Worker does not know),
  when `order:<mode>:<txn_id>` exists with `emailSent: true` or
  `refunded: true`. Anything the check cannot prove is unresolved: no payload,
  an `event_id` outside Paddle's documented shape, a KV read that throws
  (including the per-invocation limit) or a record that will not parse.
- **How long each kind counts.** A paid sale stays in view for as long as
  Paddle keeps the notification: "Notifications older than 90 days aren't
  retained" (developer.paddle.com/api-reference/notifications/list-notifications),
  and the check asks for 89. It resolves only through the marker, an ack or the
  permanent ledger, so it can never flip back. Only the non-sale types the
  Worker subscribes to (`adjustment.created`, `adjustment.updated`,
  `api_key.expiring`, `api_key.expired`) count just while the notification's
  `occurred_at` is within `EVENT_TTL_S` (4 days); after that their marker may
  have expired, so they are ignored. A missing, unknown or renamed
  `event_type` is judged like a sale and never ages out.
- **Destinations.** The destination whose id is `PADDLE_NOTIFICATION_SETTING_ID`
  (this Worker's own) must be in the list, with `active: true`, `type: "url"`,
  `traffic_source` of `platform` or `all` (a `simulation` destination gets no
  real sale, so an empty failed list would prove nothing) and
  `transaction.completed` among its `subscribed_events` (the field names and
  values in Paddle's list-notification-settings reference). Another healthy
  destination does not count: ours could be deactivated beside it. An unset,
  malformed or placeholder id alerts rather than skipping the check. The
  destination's URL is not checked, because the Worker does not know its own
  public URL. So an entry edited to point somewhere else is **not** caught
  here: if that other address answers `200`, nothing fails in Paddle either,
  and the only trace is completed sales with no ledger record, which the §5b
  reconcile finds.
- **Paging.** The check follows `meta.pagination.next` while `has_more` is
  true (`next` is "Always returned, even if `has_more` is `false`", per the
  same list-notifications reference), only to a URL on the same Paddle API
  host, and stops after 2 pages of 150. At up to three KV reads a row (`evt:`,
  `ack:`, `order:`), plus the two `free-notices` lists, that is at most 902, under
  the 1,000 KV operations allowed per Worker invocation (developers.cloudflare.com/kv/platform/limits). More pages than that, a missing `meta.pagination`, or a page
  that fails to load alerts.
- **Known limit.** A paid sale whose notification never recovers alerts daily
  for as long as Paddle lists it, as before, until you either recover it or
  write its `ack:` key (§5b). Some failures can never resolve on their own: a
  sale you fulfilled by hand, or a replay that `issue()` answered `ignored`.
  Those need the ack. An adjustment failure alerts for about 4 days and then
  goes quiet: accepted as
  [#2340](https://github.com/bloknayrb/tandem/issues/2340), with the §5b
  reconcile (transaction list against the ledger, and the `notice:` records)
  as the backstop.

A second sandbox run exercised the check against the real API on 2026-12-11
to 13 (U12, §8). It named the right notification on the first two days and was
quiet on the third, which is evidence that the list response carries
`payload.event_id` (inferred from the quiet run, not read from the response).
It did not show where `from` really cuts off (the oldest failure known to have
been listed was about 4 days old).

**Set up the notification destination in Paddle** (Developer tools →
Notifications), one per account:

- URL: the deployed Worker.
- Events: **`transaction.completed`, `adjustment.created`, `adjustment.updated`,
  `api_key.expiring`, `api_key.expired`.** Nothing else is needed; anything else
  is `ignored`.
- Traffic source (`traffic_source`): `platform` on the live destination, so
  simulator traffic never reaches it; `all` on the sandbox destination, so you
  can use the simulator there. Never `simulation` alone: such a destination
  receives no real sale, and the delivery check alerts on it (cause
  `destination`).
- Copy the destination's secret key into `PADDLE_WEBHOOK_SECRET` and its
  `ntfset_…` id into `PADDLE_NOTIFICATION_SETTING_ID`, then redeploy (steps (c)
  and (d) above).

Paddle expects a `200` within 5 seconds. Live, it retries a failed delivery up
to 60 times over about 3 days; sandbox, 3 times in 15 minutes. After that the
notification is marked `failed` and can be replayed through the API (§5b).
Event order is not guaranteed.

**Before a live Worker sends its first license email**, the Terms
(`https://tandem.ink/terms`) and the Refund Policy (`https://tandem.ink/refunds`)
must be live: the license email links both, plus Paddle's buyer-support site
(`https://paddle.net`), because Paddle's seller handbook asks for them.

The wrangler version is pinned deliberately: `./crypto.js` resolving to `crypto.ts`
is the bundler rewriting the extension, and the bundle shape is wrangler's too, so
two deploys of identical source can differ across wrangler versions. To advance it,
re-run `npm view wrangler version` and update **all seven** deploy sites together —
§3, §3.5b and §6 here, both §9 quick-reference rows, and the two Worker READMEs.

**Roll forward, never back, past the 2026-10-20 name removal.** A Worker
deployed from before it treats a ledger record with no `name` as corrupt
(`stage: "ledger"`, retried forever), so once one sale is recorded, redeploying
an older version is not a rollback: fix forward.

Also set in `[vars]`: `SUPPORT_EMAIL` (the license email's `reply_to` — without
it a buyer whose activation fails has no inbound channel but the public issue
tracker, where they will paste a key carrying their own email address), and
`ALERT_EMAIL` (§5c). `ALERT_WEBHOOK_URL` is a Worker **secret**
(`npx wrangler@4.130.0 secret put ALERT_WEBHOOK_URL`), never a `[vars]` line:
its URL carries the ntfy access token (§5c).

`SUPPORT_EMAIL` is **required and enforced**: the Worker rejects every request
with 503 and `stage: "config-support-email"` while the value is unset, still the
`REPLACE_WITH_…` placeholder, not address-shaped, or longer than 70 characters.
`RESEND_FROM` is enforced the same way and for the same reason, under its own
`stage: "config-resend-from"`: the shipped `REPLACE_WITH_VERIFIED_SENDER` is
*present*, so a point-of-use presence check passed it and the Worker minted the
license, wrote the entitlement, then got a Resend 422 — buyer charged, license
issued, email never sent. Both guards now run before any webhook processing.

That is deliberate — the alternative was emitting a license email with no support
address at all, or with the placeholder printed in it, to a customer who has
already paid. The length bound is not cosmetic: the address prints on its own
line beneath the base64 key, and a line over 72 characters invites an MTA to
re-encode the body as quoted-printable, whose soft line break truncates that key.
A `Name <addr>` display name is allowed but counts toward the 70. A 503 makes
Paddle re-deliver, so the event is fulfilled unchanged once the var is fixed.
Note that the check is per-request, not a deploy-time gate: it alerts only when
a webhook arrives (§5c), and Paddle's notification log (§5b) shows the
retries.

Deploy a **separate sandbox instance** to test end-to-end. Paddle's sandbox is a
**separate Paddle account** with its own host, notification destination, webhook
secret and API key, and it needs no business verification, so this is unblocked
before any payout setup. The sandbox Worker is the **`[env.sandbox]` block** at
the end of `wrangler.toml`; it deploys as `tandem-license-issuance-sandbox`. The
block re-declares its own vars (`TANDEM_ISSUANCE_ENV = "sandbox"`,
`RESEND_FROM`, `SUPPORT_EMAIL`, the sandbox price ids in `PADDLE_PRICE_IDS`,
the sandbox destination's id in `PADDLE_NOTIFICATION_SETTING_ID`,
`SANDBOX_BUYER_EMAILS`, `SANDBOX_SIGNING_UNTIL`) and its **own KV namespaces**,
because Wrangler does not inherit vars or namespaces into an environment, so a
sandbox deploy can never fall back to production's. Fill in its placeholders,
then create its namespaces and run **every** sandbox command (`deploy`,
`secret put`, `secret delete`, `kv namespace create`) with `--env sandbox`. **A
bare command targets production**: run without the flag from
`infra/license-issuance-worker/`, each one acts on the production Worker.

```bash
npx wrangler@4.130.0 kv namespace create LEDGER_KV --env sandbox     # and LICENSE_KV
npx wrangler@4.130.0 secret put PADDLE_API_KEY --env sandbox          # pdl_sdbx_apikey_...
npx wrangler@4.130.0 secret put RESEND_API_KEY --env sandbox
npx wrangler@4.130.0 secret put TANDEM_PRIVATE_KEY --env sandbox
# (a) deploy; with no webhook secret yet every webhook answers 503 and nothing mints
npx wrangler@4.130.0 deploy --env sandbox
# (b) create the destination in the SANDBOX Paddle account at the sandbox URL
# (c) its secret, and its ntfset_... id as PADDLE_NOTIFICATION_SETTING_ID
#     in [env.sandbox.vars]:
npx wrangler@4.130.0 secret put PADDLE_WEBHOOK_SECRET --env sandbox
# (d) redeploy, so the var takes effect
npx wrangler@4.130.0 deploy --env sandbox
```

The sandbox needs the id too. Without it the delivery check alerts every day
with cause `destination`, and a test that waits for an `unresolved` alert could
mistake that alert for the one it is meant to see.

`SANDBOX_SIGNING_UNTIL` is at most 7 days ahead, so a sandbox session longer
than that means editing the date and redeploying. That is the point.

> **The sandbox instance signs with the production key.** Its
> `TANDEM_PRIVATE_KEY` must be a key in `TRUSTED_KEY_IDS`, so in practice the
> real one: a throwaway key answers every webhook 503 at stage `config`, and a
> key no build trusts could not pass the "it activates" check anyway.
> `TANDEM_ISSUANCE_ENV` does not change the signing, and the key is emailed as
> usual, so every sandbox order **from a buyer in `SANDBOX_BUYER_EMAILS`** sends
> that address a key that activates Tandem from a test-card payment. Orders from
> anyone else are ignored and mint nothing. (A minted one gets no updates: no
> entitlement reaches the live `LICENSE_KV`, because `sandbox` skips the write
> and `production` on the sandbox writes to its own namespaces.) Keep the
> buyer list to your own test addresses. `SANDBOX_SIGNING_UNTIL` makes a
> forgotten sandbox Worker stop minting within a week, but that is a backstop:
> once the end-to-end check passes, **delete the sandbox Worker**
> (`npx wrangler@4.130.0 delete --env sandbox`). Taking only the key off
> (`npx wrangler@4.130.0 secret delete TANDEM_PRIVATE_KEY --env sandbox`) stops
> the minting but leaves its daily delivery-check cron running, which alerts
> every day once its API key expires. **Target that Worker explicitly.** Run bare from `infra/license-issuance-worker/`,
> without `--env sandbox`, the command targets the production Worker and
> deletes the production key. If you ran the check with `wrangler dev`
> instead, the key sits in `.dev.vars` (gitignored); delete that file afterwards.

> **Which `TANDEM_ISSUANCE_ENV` the sandbox gets depends on what you're testing.**
> `sandbox` writes the ledger but suppresses the entitlement `put`, which is
> right for exercising issuance/dedup/refund logic — but it makes the
> "does the entitlement exist?" check (§5a step 3) structurally incapable of
> failing, because there was never going to be an entitlement. (The manifest
> check, step 4, never works from the sandbox: see §8.)
> **For the pre-launch end-to-end gate, set `TANDEM_ISSUANCE_ENV = "production"`
> in the `[env.sandbox.vars]` block** (it ships as `"sandbox"`) and keep its own
> KV namespaces, then put it back afterwards. Separate
> namespaces are required because the test/live mode segment lives only in
> *ledger* keys — entitlement keys are a bare `licenseId` and would collide with
> production. (With `production` the ledger keys also read `live`, so the
> namespaces are the only separation.) This configuration needs a `pdl_sdbx_`
> key, which is why `SANDBOX_SIGNING_UNTIL` and `SANDBOX_BUYER_EMAILS` are
> required with it.

### 3.5c. Recovery & monitoring

- The ledger record persists everything needed to **re-sign an identical blob**
  (no separate blob copy; after a signing-key rotation the re-signed blob uses
  the current key, so it differs but is equally valid), so a failed email is recoverable: the Worker returns
  a retryable `500` and Paddle's retry re-drives (re-asserts the entitlement,
  resends the email). Records with `emailSent: false` are the "who didn't get
  their license" worklist.
- Entitlement-write failure is likewise retryable (`500`) — the issuance Worker
  owns the KV binding directly, so it can afford to block-and-retry.
- Resend needs a **verified sending domain** with SPF, DKIM, and DMARC, or mail
  lands in spam — **and an unverified sender is not merely a spam problem**: it
  returns 422, which becomes a retryable 500, which is how every sale retries
  its way into Paddle's `failed` list. See §5b.
- Alerting is covered in §5c. Note that `emailSent: false` is only the worklist
  for orders that produced a ledger record at all; §5b explains why that is not
  the same as "every order that failed".
- **Known gap — concurrent-delivery races.** Workers KV has no
  compare-and-swap; two genuinely concurrent deliveries for the same
  transaction (e.g. a slow first request plus an ordinary Paddle retry 5 s
  later, not just an attacker) can both mint, or a refund's tombstone can be
  overwritten by a mint that lands just after its recheck. Every mint writes a
  `txnlic:<mode>:<txn_id>:<licenseId>` index entry before the ledger, so a later
  refund revokes **every** license a transaction minted, not only the one left
  in the ledger (and a key you signed by hand and indexed under it, §2a). Two residuals remain: KV `list()` is eventually consistent
  (about 60 s), so a full refund within a minute of a double mint can miss the
  second license, and a double mint sends the buyer two emails. See the Worker's
  README "Known limitation" section. **After refunding**, spot-check with
  `npx wrangler@4.130.0 kv key get "order:live:<txn_id>" --remote --namespace-id
  <LEDGER_KV id>` that `refunded: true`, list the transaction's licenses (§5b),
  and read each one's `LICENSE_KV` entry, until the tracked Durable-Object fix
  lands.

## 4. The v1.0 flag flip (enabling enforcement)

**Two consts flip, in two languages, and they must land in the SAME commit.**
`tests/docs/license-flip-consts.test.ts` asserts the biconditional — gate dark
⇔ endpoint empty — in both directions, and `check` is a required status check,
so a half-flip turns `master` red rather than shipping an armed run gate with an
inert update window (#1785).

1. Confirm the commercial-readiness exit criterion (ADR-040 / [roadmap-v1.md](roadmap-v1.md#v100-exit-criteria)).
2. Flip `const LICENSE_GATE_ENABLED = false` → `true` in `tsup.config.ts`.
3. Set `const LICENSE_UPDATE_ENDPOINT: &str = ""` in `src-tauri/src/lib.rs` to
   the deployed Worker URL, **in that same commit**. While it is empty,
   `resolve_update_route` returns `Public` on its first line without probing, so
   the update window gates nobody however the run gate is set.
4. **Verify** `tauri.conf.json`'s public endpoint is now reachable only from the
   trial and dark-gate arms of `update_route`. This is a check, **not a
   deletion**: `Public` is what still serves every trialing device, and removing
   the endpoint would cut off every evaluator on flip day.
5. Rebuild and release. On first launch of a gate-active build, each user starts
   a clean **14-day trial** (`trial.json` is only written when the gate is on, so
   prior dark installs don't pre-burn the clock).
6. Grandfathered/paid testers who already activated (Settings → License, or
   `tandem activate` on an npm install) are `licensed` immediately — no trial,
   no wall.

## 5. First-sale verification, and reconciling from Paddle

### 5a. Run this for the first ~5 sales

One dashboard check and three commands, end to end. Step 4 is the one that
catches a license that will silently never update — the failure no other check
sees.

> **`--remote` is not optional.** Wrangler v4 flipped the default for `kv key`
> commands to **local** storage. Without it these read an empty local store,
> return "key not found", and send you off re-issuing a license that was fine.

```bash
# 1. Paddle dashboard: the transaction is completed AND its transaction.completed
#    notification was delivered (Developer tools > Notifications).

# 2. The ledger has a complete record.
npx wrangler@4.130.0 kv key get "order:live:<txn_id>" --remote --namespace-id <LEDGER_KV id>
#    expect: emailSent: true, refunded: false. Note the licenseId.

# 3. The entitlement exists.
npx wrangler@4.130.0 kv key get "<licenseId>" --remote --namespace-id <LICENSE_KV id>

# 4. The updater is actually served a manifest.
curl -H "X-Tandem-License-Id: <licenseId>" https://<your-update-endpoint>/latest.json -i
#    expect: 200 with a manifest. A 204 means this customer will be told
#    "You're up to date" forever. THIS is the step that catches it.
```

Also ask those first buyers whether the email arrived at all — including in
spam. Nothing in the pipeline can tell you that.

### 5b. Reconcile from Paddle, not from the ledger

**Enumerate completed transactions from Paddle and diff against the ledger.**
The obvious design — scan the ledger for `emailSent: false` — cannot see the
failures that matter most, because they produce **no ledger record at all**:

> **A failing delivery retries into Paddle's `failed` list.** A single
> misconfiguration — an unverified `RESEND_FROM` returning 422, a webhook secret
> regenerated in Paddle without a matching `wrangler secret put`, an expired API
> key — makes every sale return a non-2xx. Paddle retries each one (live: 60
> times over about 3 days), then marks the notification `failed`. Whether Paddle
> also deactivates a destination that keeps failing is unverified (U5). Either
> way the Worker has no record of those sales, and a bad signature never alerts.
> The **daily delivery check** (§3.5b) is the in-band signal: it alerts once a
> day while any `failed` or `needs_retry` notification is unresolved (no
> marker, ledger record or operator ack shows it recovered, §3.5b), or no
> destination would deliver a sale. A recovered failure stops
> alerting even though Paddle keeps listing it as `failed`; an adjustment that
> never recovers alerts for about 4 days and then goes quiet (#2340), which is
> why the steps below are still the backstop. Paddle's notification log is the surface that shows the detail.

**The steps:**

1. In Paddle, list completed transactions for the period (the dashboard; the
   API's list-transactions call should do the same, but it is not exercised
   here), and for each one read
   `order:live:<txn_id>` from `LEDGER_KV`.
2. In Paddle's notification log (Developer tools → Notifications), look for
   `failed` notifications. Once the cause is fixed, **replay** each one.
   Use **Retry** in the failed notification's actions menu there (used in the
   sandbox on 2026-12-12, not yet tried on the live account). A `dropped` or
   `free-*` event was answered `200`, so Paddle shows it as `Delivered`, not
   `failed`. On the one `Delivered` notification checked (itself created by a
   Retry), the menu's Replay was greyed out. If it is greyed out for yours, use
   the API: `POST /notifications/{notification_id}/replay`. The API needs a key
   with
   `notification.write`, which the Worker's key deliberately lacks: create a
   separate key for replays, keep it off every Worker, and expire it promptly.
   A replay of an event the Worker already **processed** is safe: it answers
   `duplicate` from the `evt:` marker, and the ledger blocks a re-mint. That
   covers only processed events. An event that was `dropped`, `ignored` by
   `issue()` or failed with a `500` left no marker, so a replay runs it again
   in full, which is the point when you have fixed the cause. The one exception: replaying a
   full refund for an order you have since restored by hand (§7) revokes it
   again, once its 4-day `evt:` marker has lapsed; §7's restore step re-puts
   the marker for that reason. Replaying an already-processed event is also not
   free: the replay is a fresh signed delivery, so a capture of it stays usable
   for 4 days minus 1 hour from the replay, longer than the original marker
   (#2341). Replay only what failed, or what a `notice:` record asks you to
   replay (a `dropped` one, or a §1b step 4 `free-*` one). A replay passed the signature check in
   the sandbox (U1).
3. **List and act on the notices.** Every `dropped` and `noticed` event, and
   every $0 order ignored at the `free-unlisted` or `free-list-empty` stage,
   left a record:

   ```bash
   npx wrangler@4.130.0 kv key list --prefix "notice:live:" --remote --namespace-id <LEDGER_KV id>
   npx wrangler@4.130.0 kv key get "notice:live:<stage>:<ref>" --remote --namespace-id <LEDGER_KV id>
   ```

   The value names the stage, the transaction (`txnId`, when known), the
   event (`eventId`), the event type and when it was written (`at`). Act on
   it: for `refund-partial` and `credit-partial`, follow "What a refund
   through Paddle does to the key" (§7); for `refund-unmatched`,
   `credit-unmatched` and `chargeback-unmatched`, follow "An `-unmatched` notice" (§7); for the reversal notices, restore by
   hand (§7); for `api-key-expiry`, replace the key; for `free-unlisted` and
   `free-list-empty`, follow §1b step 4 (the Worker clears the record when the
   replay mints; you delete it by hand when you decide not to list the
   address, or when the order shows `emailSent: true` and the record is still
   there, meaning the Worker's delete failed: look for a `notice-clear-failed`
   log line). Then
   delete the record:

   ```bash
   npx wrangler@4.130.0 kv key delete "notice:live:<stage>:<ref>" --remote --namespace-id <LEDGER_KV id>
   ```

   **A `dropped` notice is different: it may be the only trace of a paid sale
   that never got its license**, so it is deleted only once the replay is
   proven to have worked. Fix the cause, then:

   1. Replay the event (step 2). Do not delete anything first.
   2. Wait a minute, then read the notice again, and the order:
      `kv key get "order:live:<txnId>"`.
   3. Delete the notice only once `order:live:<txnId>` shows
      `emailSent: true`.

   If the notice's `at` changed, the replay dropped again: the cause is not
   fixed. If neither the notice nor the order changed, the replay is still
   pending or answered `500`. In both cases keep the notice and look again.
   A replay that drops again alerts again, at most once per ref per isolate
   every five minutes once an alert is delivered (the alert throttle; one
   minute while alerts fail, §5c); that is expected (#2341). The `free-*`
   notices throttle on one shared key per stage instead (§5c), so a replay
   that is ignored again may send no alert of its own; the rewritten `at` and
   the daily `free-notices` cause still show it. A dropped event that is not a sale (an
   adjustment, or a body with no `txnId`) has no order record to prove it;
   check its effect by hand (for a refund, the revoked entitlement, §7) before
   deleting the notice.

4. **Check for double mints.** List every license a transaction minted:

   ```bash
   npx wrangler@4.130.0 kv key list --prefix "txnlic:live:<txn_id>:" --remote --namespace-id <LEDGER_KV id>
   ```

   Count only the keys whose value is empty (`kv key get` each one; an
   empty output is the Worker's empty value, not a missing key): the
   Worker's. A key whose value reads `hand-issued` is one you signed and
   indexed (§2a), listed in your support records. **More than one key with an
   empty value under one transaction is a double mint**: the buyer got two
   emails and holds two working licenses. Both are harmless to them. A
   later refund revokes every one listed; a refund that landed within about a
   minute of the double mint may have missed the second (KV `list()` is
   eventually consistent), so tombstone any listed license that is still live on
   a refunded order (§7), unless your support records hold a current
   "restored by hand" or "key revoked, order still paid" note for it (§2a
   step 1), whose keys are meant to be live, apart from any marked to stay
   revoked (§7).

5. **Acknowledge a failure that can never resolve itself.** The delivery check
   (§3.5b) alerts on a failed notification until the Worker has a record of
   recovering it, and some never will: a sale you fulfilled by hand (§2a,
   which indexes the key under the order; never plain §1a or §2 for a Paddle
   order), or a replay that `issue()` answered `ignored` (for example a $0 order
   from an address you then chose not to list, when its first delivery failed
   with a `500` and only a later one was ignored; an ignored notice replies
   `200` on its own and never reaches the failed list. Then the event sits in
   the failed list as well as in a `free-*` record, and deleting the record
   quiets only the `free-notices` cause). Each would repeat
   the same daily alert for up to 89 days. Once you have dealt with it, write an
   ack under the notification's `event_id` (`evt_…`, from `payload.event_id` in
   Paddle's notification log, or the `eventId` in its `notice:` record when
   that is an `evt_…` id). It never expires. The checker accepts any value,
   but **the value must carry no email and no name**: a date and a reason code
   only, e.g. `2026-11-05 manual-fulfil` or `2026-11-05 ignored-unlisted`. It
   sits in `LEDGER_KV` with no TTL, and the erasure steps (§7) look for it:

   ```bash
   npx wrangler@4.130.0 kv key put "ack:live:<event_id>" "2026-11-05 manual-fulfil" \
     --remote --namespace-id <LEDGER_KV id>
   # sandbox Worker: --env sandbox --binding LEDGER_KV in place of --namespace-id, and
   # "ack:test:<event_id>" unless its TANDEM_ISSUANCE_ENV is "production" (then "ack:live:")
   ```

   The ack only quiets the check. It is not an `evt:` marker, so a later
   replay of the same event is still processed in full: the §1b recovery
   replay still mints once the address is listed. Never write an `evt:` marker
   by hand to quiet the check, for exactly that reason (the one exception is
   §7's restore step).

For a transaction Paddle has and the ledger doesn't, replay its notification
once the cause is fixed. For an order that has a ledger record but no
entitlement, re-`PUT` the entitlement (§3b) — no re-issuing.

### 5c. Alerting

The issuance Worker raises operator alerts in-band on the results worth waking
for:

| Alerted | Means | Reply |
|---|---|---|
| `dropped` | A signed event could not be fulfilled; a paid sale may be behind it | 200 + `notice:` record |
| `noticed` | An adjustment or API-key event a human must act on | 200 + `notice:` record |
| `ignored` with notice `free-unlisted` or `free-list-empty` | A $0 order for a price the Worker sells came from an address not in `GRANDFATHER_EMAILS`, or arrived while the list was empty (production only); a beta tester may be waiting (§1b step 4) | 200 + `notice:` record, no `evt:` marker |
| stage `email` | A license was minted but not emailed | 500 |
| stage `paddle-api` | The Paddle API could not be reached to look up a buyer | 500 |
| stage `paddle-api-auth` | The Paddle API key is expired or lacks `customer.read`; every sale fails until it is replaced | 500 |
| stage `notice-write` | A notice or drop record could not be written to `LEDGER_KV` | 500 |
| stage `ledger` | A ledger record exists but cannot be parsed; that order cannot be issued or refunded until it is repaired by hand (never re-minted) | 500 |
| the **config stages**: `config`, `config-support-email`, `config-resend-from`, `config-paddle-api-key`, `config-price-ids`, `config-env-mismatch`, `config-sandbox-until`, `config-sandbox-buyers` | The Worker is refusing every webhook | 503 |
| stage `delivery-check` | Raised by the daily cron, not a webhook (§3.5b) | — |

Not alerted, deliberately: `rejected` (a missing or bad signature, a stale
timestamp, an oversized body, a non-POST: anyone on the internet can produce
these, and an alert per request would drain the Resend quota that delivers
licenses), `unexpected` / `blob-size` (transient, retried), and the quiet 200s
(`issued`, `duplicate`, `revoked`, `settled`, and `ignored` without a notice).
The silent `ignored` cases are an unknown event type, a free transaction for a
price outside `PADDLE_PRICE_IDS` and, on a sandbox Worker, a buyer outside
`SANDBOX_BUYER_EMAILS` or any free order while `GRANDFATHER_EMAILS` is empty:
none of these leaves a record.

The config stages are enumerated rather than prefix-matched, and they are the
only alerts raised before signature verification, so their volume is bounded by
inbound requests against the per-isolate throttle rather than by authenticated
ones. An alert about a broken `RESEND_FROM` never goes through Resend, for the
same reason an email-stage one does not: the fallback would send *from* the
broken address.

A 200-reply alert (`dropped`, `noticed`, a `free-*` `ignored`) says "Paddle will not retry this" and
points at the `notice:` keys (§5b); a 500-reply alert says Paddle retries for up
to 3 days (60 attempts) and then marks the notification failed.

- `ALERT_WEBHOOK_URL` — any incoming webhook (Slack, Discord via its Slack-compatible `/slack` URL, ntfy). A Worker
  **secret** on both Workers, never a `[vars]` line: the production URL carries
  an ntfy access token (`?auth=`). **Required to be alerted about email
  failures**, which cannot be reported through Resend, because Resend is what
  just failed. Without it, an email-stage alert is deliberately dropped rather
  than sent down the broken path, and logs `alert-undeliverable` (at most once a
  minute per isolate, since a failed alert holds its key for a minute only).
- `ALERT_EMAIL` — operator inbox for everything else, via Resend.

**ntfy.sh.** For a URL whose host is exactly `ntfy.sh`, both Workers post the
alert as plain text (`text/plain; charset=utf-8`) with a `Title` header
(`Tandem issuance: <stage>` / `Tandem updates: <reason>`), cut to 3,900 bytes
with a `[truncated]` marker, because ntfy turns a body over 4,096 bytes into an
attachment. Every other host, including a self-hosted ntfy, gets
`{"text": ...}` JSON; a self-hosted ntfy shows that JSON as the message. The
production topic is published with a paid-tier access token because ntfy.sh
limits anonymous publishes per IP, and Cloudflare Workers egress from shared
IPs: anonymous posts were refused with HTTP 429 (ntfy code 42908, measured
2026-12-10). The token is account-wide: it can publish to any topic on the
account and read the reserved ones, so treat the URL as a credential. To
rotate it, revoke the token in ntfy's account settings, make a new one, then
`npx wrangler@4.130.0 secret put ALERT_WEBHOOK_URL` on **both** Workers.

Alert bodies carry the coarse result/stage only — never an email, license id,
Paddle id, or payload bytes; the ids are in the `notice:` record and the log
line. Alerts are throttled per isolate by (result, stage), so a retry storm
doesn't become an alert storm: a **delivered** alert holds its key for five
minutes, and a failed, timed-out or runtime-cancelled one for one minute, so
the next event retries (#2710). Each channel's fetch is cut off after 5
seconds. The trade is a rare duplicate rather than a loss: if the runtime
cancels the task after the channel accepted the alert but before it is
confirmed, the same alert can go out again a minute later. `noticed` and `dropped` are throttled by (result, stage, ref) instead,
so two different transactions never share a slot. The `free-*` notices are the
exception: they share **one** slot per stage (`ignored:<stage>`), because
anyone holding a leaked 100% code can make many distinct transactions, and a
per-ref slot would send an email for each. So a second same-stage event inside
one isolate's five minutes after a delivered alert sends no alert of its own;
its record is still written, and the daily delivery check reports every record
that remains (`free-notices`, §3.5b), so a swallowed alert is late by a day at
most. Records remain until resolved (the Worker clears one when its replay
mints) or deleted by hand.

`wrangler tail` is a **debugging tool, not an alert**: no history, no thresholds,
no notification, and it dies with the terminal session. Cloudflare offers nothing
free that emails on a log condition, so don't plan around one.

**The update Worker (#1786).** It alerts too, on `unknown-id` and `unparseable`
— an entitlement *nobody removed* is gone, which is the "You're up to date
forever" state. One channel only: `ALERT_WEBHOOK_URL`. There is deliberately no
`ALERT_EMAIL` here, because this Worker has no Resend binding and the one
surface that must answer every anonymous updater should not hold a mail secret.
Three properties worth knowing before you read a quiet channel as health:

- `expired` and `revoked` never alert. Both are expected — the second is your
  own refund or §7 revocation, and paging you for it on every check for the life
  of the blob is how a channel gets muted.
- The alert fires only for a **UUID-shaped** id. The endpoint is
  unauthenticated, so without that gate a scanner pages you on a healthy system.
  A non-UUID id is still logged; it just never pages.
- **Residual, stated rather than fixed:** a UUID-shaped flood still reaches the
  channel and holds the per-isolate throttle key, which can suppress a genuine
  event for five minutes after a delivered alert (one minute after a failed
  one). Bounding that needs a KV counter, i.e. a write per request, and is not
  worth it.

The update Worker throttles, times out and renders for ntfy exactly as the
issuance Worker does (above).

Both halves are live since the 2026-12-02 deploys with `[observability]` and `ALERT_WEBHOOK_URL` set (§8).

## 6. Back up `LEDGER_KV`

`LEDGER_KV` is the only copy of the only non-derivable data in the system. A
`licenseId` exists nowhere else except inside the customer's own blob, and
Workers KV has **no point-in-time restore, no snapshots, and no single export
command**.

- `LICENSE_KV` needs no backup — every value is derivable from a ledger record
  via `entitlementValue(rec)`. Said explicitly so the habit sticks on the
  namespace that actually matters.
- It is **scheduled, not remembered** (#2662): the issuance Worker's second
  cron (`0 4 * * *`, UTC) exports every `LEDGER_KV` key to the private R2
  bucket bound as `LEDGER_BACKUP`, as `ledger/YYYY-MM-DD.ndjson` (the UTC date
  of the run). One line per key: `{"key":…,"value":…}`, where `value` is the
  parsed JSON for a JSON object (the `order:` records) and the stored string
  for anything else, plus `"expiration"` (epoch seconds) on a key that has one
  (the `evt:` markers). It reads with KV bulk gets (100 keys per operation),
  in its own invocation, so it never shares the delivery check's operation
  budget.
- **It needs Workers Paid** (the §8 item). On the Free plan a cron invocation
  gets 10 ms of CPU, which the export (parse and re-serialise every record)
  outgrows within a few thousand records; the runtime then kills it, which only
  the dead-man check below would notice.
- **Retention:** after writing today's export it deletes exports
  `LEDGER_BACKUP_RETENTION_DAYS` (default 30) or more days old. It deletes only
  keys of exactly that `ledger/<date>.ndjson` shape, and only after today's
  export was written, so a job that keeps failing never deletes the last good
  backup (and older exports then stay until it works again). A bad value for
  the var writes the export, deletes nothing, and alerts.
- **Failure** alerts through the usual channel with `stage=backup` and a
  `cause=` of `export`, `write`, `retention-config` or `prune`, never a key or a
  value. No webhook is affected. A run that succeeds logs one `backup-written`
  line (object key and counts). A Worker without the binding (deployed before
  the bucket, or the sandbox) logs one `backup-skipped` line and does nothing.
- **Dead-man check.** The 13:00 UTC delivery-check run also asks R2 whether
  today's export exists, and alerts `stage=backup` with `cause=missing` when it
  does not (`cause=unverified` when R2 cannot be asked). That catches a backup
  that did not finish. Its causes, which the alert lists too:
  - the 04:00 run failed: that day already had an earlier `stage=backup`
    alert, whose `cause=` names the step;
  - a deploy landed after 04:00 UTC that day, or an erasure after 04:00 UTC
    deleted that day's export (both expected, once);
  - the deployed config dropped the `0 4 * * *` cron, or its string no longer
    matches `LEDGER_BACKUP_CRON` (the run then logs `cron-unrecognised` and
    does the delivery check instead);
  - the runtime killed the run (CPU or memory): no earlier alert and no
    `backup-written` line.
- **Every deploy config must carry both crons**, `0 13 * * *` and `0 4 * * *`.
  A deploy replaces the Worker's whole schedule with the config's list.

> **Why R2 and nowhere else.** The export contains every customer's email in
> plaintext. The destination is a **private Cloudflare R2 bucket** in the same
> account (Bryan, 2026-12-04). tandem.ink/privacy says "Any backup I make of
> the order records is kept with Cloudflare too", so a backup anywhere else (a
> private repo, a GitHub workflow artifact, another storage provider, your own
> machine) makes that page false. The one local file in the steps below (a
> restore's `kv bulk put` input, in a `mktemp` path outside the repo) is a
> working copy for that task: delete it when it is done.
- The R2 bucket is a PII store, named as one in `docs/security.md` and
  `docs/data-locations.md`; keep those true.

Every `wrangler r2 object` and `kv` command below needs `--remote`; without it,
Wrangler 4 acts on a local simulation and changes nothing real. The
`r2 bucket` commands (create, dev-url, domain, lifecycle) always act on the real
account and take no `--remote`.

**Create the bucket and check it is private** (once). `<bucket>` is the name
you choose:

```bash
cd infra/license-issuance-worker
npx wrangler@4.130.0 r2 bucket create <bucket>
npx wrangler@4.130.0 r2 bucket dev-url get <bucket>     # must say the r2.dev URL is disabled
npx wrangler@4.130.0 r2 bucket domain list <bucket>     # must list no custom domain
npx wrangler@4.130.0 r2 bucket lifecycle add <bucket> expire-ledger ledger/ --expire-days 29
npx wrangler@4.130.0 r2 bucket lifecycle list <bucket>  # must show expire-ledger: ledger/, 29 days
```

The lifecycle rule is what makes /privacy's "deleted automatically within 31
days" true when the job fails. The job's own prune runs only after a
successful export, so while exports fail it deletes nothing; the rule expires
each object at 29 days whatever the Worker does. R2 removes expired objects
"typically within 24 hours" and may round expiry up to the next UTC midnight,
so 29 leaves about a day of margin under 31. (The prune already keeps no
export older than 29 days, so the rule never shortens normal retention by
more than a few hours.) Never remove it or lengthen it without changing
/privacy first. `LEDGER_BACKUP_RETENTION_DAYS` is capped at 30 for the
same reason.

A new bucket has no public access; never enable the r2.dev URL or attach a
domain. Then review the account's R2 API tokens (dashboard: R2 → Manage R2 API
Tokens) and any account API token holding an R2 permission: a token scoped to
all buckets can read this one. Scope each such token to the buckets it needs,
or revoke it.

**Deploy with the binding.** Never deploy the repo's `wrangler.toml` as it
stands: it holds `REPLACE_WITH_…` placeholders, and a deploy replaces the live
Worker's vars and bindings with whatever the config says (`--keep-vars` does
not help: a var the config sets still overwrites). A plain `wrangler deploy`
from the repo would set `RESEND_FROM`, `SUPPORT_EMAIL` and `PADDLE_PRICE_IDS`
to placeholders, and every webhook would get a 503. The live values exist only
on Cloudflare, so rebuild the config from them with `scripts/live-toml.mjs`
(README "Redeploy"). The binding's first deploy is the one case where the live
Worker lacks something the tracked file declares, so name the bucket with
`--r2`:

1. `npx wrangler@4.130.0 deployments list --name tandem-license-issuance` and
   note the version at 100%. Record its id: step 4 rolls back to it.
2. From a clean checkout of master, in `infra/license-issuance-worker`:

   ```bash
   set -o pipefail
   npx wrangler@4.130.0 versions view <that id> --name tandem-license-issuance --json \
     | node scripts/live-toml.mjs --r2 LEDGER_BACKUP=<bucket> > wrangler.live.toml \
     && npx wrangler@4.130.0 deploy --dry-run -c wrangler.live.toml
   ```

   The dry-run must list the live KV ids and vars plus `LEDGER_BACKUP` →
   `<bucket>`, and both crons. It prints every var's value, so run it where the
   output is not recorded. It lists no secrets: `ALERT_WEBHOOK_URL` is one
   since 2026-12-10 (§5c), so check it with `versions view` afterwards, which
   must show it as a secret. `wrangler.live.toml`
   is gitignored; `git status` must not list it. Later redeploys drop the
   `--r2` flag, since the live Worker then carries the binding itself.
3. `test -s wrangler.live.toml && npx wrangler@4.130.0 deploy -c wrangler.live.toml --message "ledger backup binding (#2662)"`
4. Check, then clean up:
   - `versions view` on the new version shows the same KV ids and var values
     as the step 1 version, plus the `LEDGER_BACKUP` R2 binding.
   - The dashboard (the Worker → Settings → Trigger events) lists both crons,
     `0 13 * * *` and `0 4 * * *`.
   - An unsigned POST is refused for lack of a signature, not a config fault:
     `curl -s -o /dev/null -w '%{http_code}\n' -X POST <the Worker's URL>`
     prints `400`. A `503` means a var went wrong: redeploy the step 1
     version (`npx wrangler@4.130.0 rollback <id>`) and fix the config.
   - `rm wrangler.live.toml`.

The next day, the Worker's logs should show `backup-written` from 04:00 UTC,
the bucket should hold `ledger/<that date>.ndjson`, and the 13:00 run should
raise no `cause=missing` alert.

**List exports.** Wrangler has no object list. Use the dashboard (R2 → the
bucket → Objects, prefix `ledger/`). Normally there is one per UTC day for the
last `LEDGER_BACKUP_RETENTION_DAYS` days. While pruning is failing there can be
gaps or extra days, but none older than about 31: the lifecycle rule deletes them.

**Restore** keys from an export with
`infra/license-issuance-worker/scripts/ledger-restore.mjs`. The export streams
through `--pipe` into it, and the only file it writes is the `kv bulk put`
input, at a `mktemp` path outside the repo:

```bash
cd infra/license-issuance-worker
# Every key the erasure log (§7 step 5) names since the export's date. Each
# goes back as §7 left it: an order: key with its email blanked and any legacy
# name removed, an ack: key with only a date and a reason code.
ERASED="order:live:txn_A ack:live:evt_B"   # or ERASED="" when there were none
OUT="$(mktemp)"
set -o pipefail   # a failed download must fail the pipeline, not convert a stub
npx wrangler@4.130.0 r2 object get <bucket>/ledger/2026-12-04.ndjson --pipe --remote |
  node scripts/ledger-restore.mjs "$OUT" $ERASED
# It prints "N keys written from M export lines (E expired)". M must equal the
# records= count in that day's backup-written log line; fewer means the
# download was cut short, so do not restore from it.
# Edit "$OUT" down to the keys you mean to restore: a bulk put overwrites, so
# restoring the whole file over a live ledger rolls every newer record back to
# that day. For an order with a current "key revoked, order still paid" note
# (§7), make sure its line says "refunded": true, which an older export won't.
npx wrangler@4.130.0 kv bulk put "$OUT" --namespace-id <LEDGER_KV id> --remote
rm -f "$OUT"; unset OUT ERASED
set +o pipefail
```

The script drops keys that expire within a minute, refuses a log entry that is
neither `order:` nor `ack:`, and stops on any line that is not an export line,
naming the line number but never printing it. An erased `ack:` value that is
already only a date and a reason code is kept; any other becomes its leading
date (or today's) followed by `erased`. For each erased key the export does not
hold it prints a warning naming the key. That is expected for an order newer
than the export, but a mistyped id in the erasure log looks the same and would
restore that buyer's email, so check every warning against the log before the
bulk put.

**Delete exports for an erasure** (optional, §7 "Erase by hand" step 3). The
exports expire on their own within 31 days, which is all /privacy promises. Do
this only when you want the address gone sooner, e.g. because the buyer asked:

1. Do the erasure (§7 steps 1–2) outside 03:50–04:15 UTC. KV is eventually
   consistent, so an export already running, or one starting within about a
   minute of the edit, can capture the old record again.
2. In the dashboard (R2 → the bucket → Objects), delete **every** object under
   `ledger/`. Every one of them was written before the erasure, and while
   pruning has been failing there can be more than `LEDGER_BACKUP_RETENTION_DAYS`
   of them, so do not delete by a date window. Afterwards the prefix must be
   empty. Until the next 04:00 UTC run, `LEDGER_KV` is the only copy, and if
   you erased after 04:00 UTC that day's 13:00 check alerts `cause=missing`.
3. After the next 04:00 UTC export, check it no longer holds the address. Read
   the export through stdout only, never to a file, and type the address at a
   hidden prompt so it stays out of your shell history:

   ```bash
   read -rs ADDR   # paste the erased address, then Enter; nothing is echoed
   if EXPORT="$(npx wrangler@4.130.0 r2 object get <bucket>/ledger/<that date>.ndjson --pipe --remote)" &&
      [ -n "$EXPORT" ]; then
     # lowercase both sides: Git Bash's grep 3.0 aborts on -i combined with -F
     printf '%s\n' "$EXPORT" | tr '[:upper:]' '[:lower:]' |
       grep -cF -- "$(printf '%s' "$ADDR" | tr '[:upper:]' '[:lower:]')"
   else
     echo "UNVERIFIED: the download failed or was empty" >&2
   fi
   unset ADDR EXPORT
   ```

   In PowerShell:

   ```powershell
   $addr = Read-Host -MaskInput   # paste the erased address; nothing is echoed
   $export = npx wrangler@4.130.0 r2 object get <bucket>/ledger/<that date>.ndjson --pipe --remote
   if ($LASTEXITCODE -ne 0 -or -not $export) {
     Write-Error "UNVERIFIED: the download failed or was empty"
   } else {
     ($export | Select-String -SimpleMatch $addr).Count
   }
   Remove-Variable addr, export
   ```

   The export is held in a shell variable, never a file, so a failed or empty
   download can be told apart from a clean one: either prints `UNVERIFIED`,
   which means the check did not run, not that the address is gone. Fix the
   download and check again. Only a printed count counts, and it must be `0`.
   `grep -c` and `.Count` print the number, never a line, and both match
   case-insensitively (the bash version by lowercasing both sides) because an
   address may have been stored in another case.
   (`grep` exits 1 when it counts `0`, so its exit status is not the signal;
   the `UNVERIFIED` line is.)

**Customers are a distributed backup, and this is why the copy-key button
exists.** `metadataFrom` puts id, email, type, createdAt, expiresAt, version
and keyId into the signed blob — so the blob *is* a complete ledger record. A
customer who emails you their key hands you everything needed to rebuild their
record and re-`PUT` their entitlement. First check your support records for
its `licenseId`: never re-`PUT` one marked to stay revoked (§7), whoever sends
you the key, because whoever holds a leaked key can send it too.

## 7. Refunds, revocation, and the kill switch

- **A refund does not stop the software running, and that is intentional.**
  Paddle, as merchant of record, processes the refund itself; the Worker only
  hears about it. `applyRefund` writes a revocation **tombstone** over the
  update entitlement of every license the transaction minted; the signed blob
  still verifies forever (ADR-040 §4 — activation is air-gapped by design), so
  what a refund stops is new versions being offered to that key. Consumer law
  obliges returning the money, not technical revocability. Which adjustments
  revoke, and which only leave you a notice, is the table in §3.5a.
- Note the arithmetic before pricing: 14-day trial + the 14-day money-back
  guarantee (every buyer) + perpetual run ≈ **28 days of legitimate free use
  ending in a permanent license.** That's a deliberate consequence of the
  design, not a leak to plug — but it should be a decision, not a surprise.
- **Counting days for a refund request.** Day 0 is the UTC date of the Paddle
  transaction's `completed_at`; days are calendar days. A window includes its
  last day, and a request counts if it was sent on or before that day in any
  time zone (a tie goes to the buyer). A buyer is **pre-1.0** if their
  `completed_at` UTC date is on or before the 1.0.0 date recorded below (a
  purchase on the release day itself may have come before the publish, so the
  tie goes to the buyer), or any buyer while no date is recorded. A buyer whose
  license email carried the "Bought before Tandem 1.0?" line (any `completed_at`
  before the issuance redeploy recorded below) is pre-1.0 too, because that
  email promised them the longer window.
- **Every buyer: 14 days, for any reason.** Requests arrive through Paddle's
  buyer support or at support@; honour both. Issue a **full** refund from
  Paddle's dashboard within 5 days of receiving the request (a partial refund
  leaves the key's updates on, §3.5a). The 5-day deadline is an operating rule
  set with this procedure (2026-12-03), not a decision of Bryan's. **Out of the
  window (for a pre-1.0 buyer, see the next bullet first) no refund is owed:** whether to make a goodwill one is Bryan's call, and
  one the payment method still allows goes through Paddle as usual. A buyer who
  says Tandem doesn't work as described is asked (by /refunds) to write to
  support@ first: try to fix it, and refund if it can't be fixed and their legal
  rights require it (an operating rule, like the deadline; /refunds promises
  only the attempt to fix). Paddle's own policy and the buyer's legal rights still
  apply.
- **Pre-1.0 buyers: a longer window.** It ends at whichever comes first: 14
  days after the recorded 1.0.0 date, or day 104 (so day 104 while no date is
  recorded). After day 14, /refunds sends these requests to support@ rather
  than Paddle, because Paddle's buyer support may apply its default 14-day
  policy (stated on the website's side, tandem-website #84; not verified
  here). If a buyer reports that **Paddle's buyer support turned them down**,
  honour the request anyway when it is in the window. The 5-day processing deadline keeps the latest owed refund (sent
  on day 104, received on UTC day 105) at day 110, inside Paddle's 120-day card
  limit. The decision and its history are the
  [ADR-040 2026-12-03 amendment](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license).

  1.0.0 published: **2026-12-10** (UTC date of the GitHub Release's
  `publishedAt`, 2026-12-10T18:58:14Z; recorded per the release skill's former v1.0.0
  step, removed 2026-12-14; neither the tag date nor a release candidate counts). So the last
  pre-1.0 window ends on 2026-12-24.

  Issuance Worker redeployed without the pre-1.0 email line: **2026-12-11
  16:57:38Z**, version `69ed4fdd-7a84-4f8e-862c-f460d2b08240`, from master
  b9e96959 (#2713). The `LEDGER_KV` check just before it found one live order,
  its email already sent, so no pre-1.0 buyer was left unsent. Before that
  redeploy, list `LEDGER_KV` for orders with `emailSent: false`: the Worker
  re-sends a failed email on Paddle's retry with whatever text it then carries,
  so a pre-1.0 order still unsent would get the 1.0 text. Write to any such
  buyer from support@ with the pre-1.0 refund line once their key is sent.
- **An owed refund Paddle can't process** (the dashboard refund is rejected,
  or the payment is past the method's limit): stop and ask Bryan, who decides
  each case. This is different from a buyer reporting that Paddle's buyer
  support declined them (previous bullet), and from an out-of-window request,
  which no one owes. Any refund
  made outside Paddle needs a revoke by hand (below). The customer-facing
  wording is [tandem.ink/refunds](https://tandem.ink/refunds); if that page's
  windows change, update these four bullets with it.
- **Paddle can refund only recent payments**: "card payments can only be
  refunded on transactions less than 120 days old", and PayPal payments only
  if "less than 179 days old" (paddle.com/help/manage/your-customers/how-do-i-issue-refunds;
  Paddle introduces these with "for example", so other payment methods may
  differ). Past that limit, or when Paddle rejects one, see "An owed refund
  Paddle can't process" above.
- **What a refund through Paddle does to the key**: an `adjustment.*` event
  arrives, and the Worker revokes when it reads the refund or credit as full
  (§3.5a). It revokes nothing when it leaves a `refund-partial` or
  `credit-partial` notice. Every order minted before the item rule (#2658)
  gets one even for a full refund from the dashboard, and so does a refund
  that really is partial. For such a notice, first check in Paddle whether
  the adjustments so far refund or credit **every line** in full. If not,
  the key stays: read `order:live:<txn_id>`, and if it is a refund tombstone
  (`refunded: true`, empty `licenseId`) the buyer is wrongly blocked, so
  follow step 1 of "An `-unmatched` notice"; otherwise delete the notice.
  If so, read `order:live:<txn_id>`:
  - `refunded: true` with an empty `licenseId` is a refund tombstone. Follow
    "An `-unmatched` notice" below from its step 2, whether or not that
    notice exists (its write can fail, or it was already deleted).
  - No record at all: the Worker wrote no tombstone, so a later purchase
    event would still mint. Write one, wait about a minute (a purchase
    already running can still write its record and `txnlic:` key, and KV's
    listing lags, §5b step 4), then follow "An `-unmatched` notice" from its
    step 2, which re-reads the record and lists the index:

    ```bash
    npx wrangler@4.130.0 kv key put "order:live:<txn_id>" \
      '{"orderId":"<txn_id>","licenseId":"","email":"","type":"personal","createdAt":"<now, ISO 8601>","updateWindowEnd":null,"emailSent":true,"refunded":true}' \
      --remote --namespace-id <LEDGER_KV id>
    ```

  - Any other record: "Revoke by hand" below.

  In every case, delete the `notice:live:<stage>:<adj_id>` key that started
  this as well.

  With no ledger record, a full refund, credit or chargeback writes the
  tombstone itself and always leaves an alerted `refund-unmatched`,
  `credit-unmatched` or `chargeback-unmatched` notice (§3.5a, #2673).
- **Revoking updates** = writing a TOMBSTONE over `KV[licenseId]`, never
  deleting it:

  ```bash
  npx wrangler@4.130.0 kv key put "<licenseId>" '{"updateWindowEnd":null,"status":"revoked"}' \
    --remote --namespace-id <LICENSE_KV id>
  ```

  **Do not `kv key delete`.** A deleted key is indistinguishable from a key that
  was lost (a failed write, an eviction, a namespace-id mismatch), and the
  update Worker alerts on that absence — so deleting would page you for your own
  deliberate action on every check that customer's install makes, forever, until
  you mute the channel and stop detecting the real thing. The tombstone answers
  `revoked` instead: retained and readable, never alerted on. It still puts the
  customer into the "You're up to date, forever" state described in §3b, so
  record every deliberate revocation somewhere you'll look when they open a
  ticket.
- **Kill switch: stop the sales first.** If issuance is broken, the instinct is
  to debug while broken sales keep arriving. Every minute spent debugging a live
  checkout is another customer to reconcile by hand. Three steps, in this order:
  1. **Archive the price** in Paddle (Catalog → Products → Tandem), so no new
     checkout can use it. It does **not** stop a checkout that is already
     open (U9): one already on the payment step when the price was archived
     still completed, which is why step 2 matters.
  2. **Remove the price from `PADDLE_PRICE_IDS`** and redeploy, so a
     transaction that still gets through is `dropped` (and alerted, and
     recorded) instead of minted, while redeliveries of orders already in the
     ledger still re-drive (the ledger read comes before the price check). If
     it was the only listed price, an empty list is a config error: the Worker
     answers every webhook `503` (`config-price-ids`), refunds included, and
     Paddle holds everything for retry until the list is non-empty again.
  3. If the Worker itself is the problem, **deactivate the notification
     destination** in Paddle, so events stop hitting a broken Worker. Paddle
     then logs no notification for it: a sale made while it was off left
     none, and none appeared after it was reactivated (U11). So there is
     nothing to replay. The daily delivery check alerts with cause
     `destination` every day while it is off, but it reads only
     `failed`/`needs_retry` notifications (§3.5b), so once the destination
     is reactivated nothing flags the sales made in between. Note when it went
     off, and as soon as the Worker is fixed reconcile every sale from that
     window from the transaction list (§5b step 1). Prefer steps 1 and 2 when
     the Worker can still answer.

### Revoke by hand

For any revocation of a whole order you decide on, such as a refund made
outside Paddle. To stop one key while the order stays paid (a leaked key,
say), use "Revoke one key, not the order" below instead. If your support
records hold a "restored by hand" or "key revoked, order still paid" note
for the order, mark it superseded (§2a step 1). For
a key with no `txn_id` at all, use
the "issued by hand and not indexed" case of step 4 of "An `-unmatched`
notice" below, which records the key's value before tombstoning it. For a Paddle order with no record (a license issued by
hand): first write a refund tombstone at
`order:live:<txn_id>` with the command in "What a refund through Paddle does
to the key" above, so a later purchase retry or replay cannot mint a fresh
key. Wait about a minute (a purchase already running can still write its
record and `txnlic:` key), then re-read the record: a non-empty `licenseId`
means a purchase overwrote the tombstone, so follow the three steps below
instead, and also revoke any hand-signed key of the order that is not in the
index, as in the next sentences. Otherwise list `txnlic:live:<txn_id>:` and tombstone every listed
id, noting each `hand-issued` one in its support record; for a hand-issued
key not in the list, use the "issued by hand and not indexed" case of step
4 of "An `-unmatched` notice" below, which records the key's value before
tombstoning it.

With a ledger record, do all three steps below (for a refund tombstone,
step 1 is already done and step 2 covers only the `txnlic:` ids), and also
revoke any
hand-signed key of the order that is not in the index (one signed before
§2a and not yet backfilled), through that same step 4 case. A `-partial` notice comes here only through "What a refund
through Paddle does to the key" above, which first rules out a missing
record and a tombstone. All three steps, because the ledger flag is what
stops a replayed `transaction.completed` from re-driving the order
and writing the live entitlement back (`reDrive` re-asserts it for any record
not marked refunded):

1. In the ledger record `order:live:<txn_id>`, set `"refunded": true` and put it
   back (read it, edit that one field, write the whole JSON):

   ```bash
   npx wrangler@4.130.0 kv key get "order:live:<txn_id>" --remote --namespace-id <LEDGER_KV id>
   npx wrangler@4.130.0 kv key put "order:live:<txn_id>" '<the record, with "refunded":true>' \
     --remote --namespace-id <LEDGER_KV id>
   ```

2. Tombstone **the ledger's `licenseId` and every `licenseId` listed under
   `txnlic:live:<txn_id>:`** (§5b step 4):

   ```bash
   npx wrangler@4.130.0 kv key put "<licenseId>" '{"updateWindowEnd":null,"status":"revoked"}' \
     --remote --namespace-id <LICENSE_KV id>
   ```

3. Delete the `notice:` key that prompted it, if there was one.

### Revoke one key, not the order

For a key whose updates you stop for a reason other than a refund, credit,
chargeback or wrong address (§2b), when the order itself is still paid: a
leaked key, say. It covers any key of a Paddle order, whether the Worker
minted it or you signed it (§2a). The AI features keep working for anyone who
holds the key, as after a refund.

1. Read `order:live:<txn_id>`, and open the transaction in Paddle. Treat the
   order as **not paid** if either is true:
   - the record reads `"refunded": true` and your support records hold no
     current "restored by hand" or "key revoked, order still paid" note for
     it (§2a step 1). This includes a refund made outside Paddle.
   - Paddle shows a full refund, credit or chargeback that has not been
     reversed, and there is no such current note.

   A chargeback or credit that was since reversed, on a record that reads
   `"refunded": false`, is a restored order: carry on. For an order that is
   not paid, do step 2's key mark only, check that the key already reads
   `revoked` (tombstone it if not), and stop: the mark is what keeps a later
   restore from bringing it back. If its record still reads
   `"refunded": false`, also follow "Revoke by hand".
2. **In your support records, before you change anything**, mark the key:
   the date, the `txn_id`, the `licenseId`, the reason, the key's current
   `LICENSE_KV` value if you signed it by hand, and the words **"revoked for
   another reason, leave revoked"**. This mark never lapses. "Restore by
   hand" and the `-unmatched` procedure read it for every key, the Worker's
   own included.
3. **Only if the key is the record's own `licenseId`:** note on the order
   **"key revoked, order still paid"** with the date, then set
   `"refunded": true` in the record and put it back as in "Revoke by hand"
   step 1. The flag is what stops a replayed `transaction.completed` from
   switching the key's updates back on, and the note is what tells the order
   from a refunded one (§2a step 1). For any other key leave the record
   alone: a replay re-asserts only the record's `licenseId`.
4. Tombstone that one `licenseId` ("Revoking updates" above). Leave its
   `txnlic:` entry in place, and the order's other keys live.
5. Wait about a minute, then read the key's `LICENSE_KV` value again and, if
   you did step 3, the order record too: a purchase event already running can
   write either one back. If the record no longer reads `"refunded": true`,
   repeat step 3's put on the record as it now reads. If the key does not
   read `revoked`, repeat step 4. After any repeat, wait and check both
   again. Then check Paddle again for a full
   refund, credit or chargeback approved since step 1: if there is one,
   follow "Revoke by hand", which supersedes the note.
6. If the buyer should have a replacement, sign and index one through §2a.
   Don't restore the old key, and don't replay the purchase: with the flag
   set a replay mints and sends nothing.

### An `-unmatched` notice

A `refund-unmatched`, `credit-unmatched` or `chargeback-unmatched` notice
means the adjustment was a full refund or credit (by its top-level `type` or
by its items), or a chargeback, for a transaction the ledger had no `order:`
record of, or only a refund tombstone (§3.5a, #2673). The Worker has already
written a refund tombstone at `order:live:<txn_id>` (`refunded: true`, empty
`licenseId`), so no later purchase event can mint for this order, and has
revoked every license it found under `txnlic:live:<txn_id>:`.

**First, a restored order.** If your support records hold a **current**
"restored by hand" note for this order (§2a step 1: not superseded, and no
full adjustment approved after it), and the notice's `<adj_id>` is the
adjustment that restore already dealt with, this notice is a repeat for it
(see below), and the sweep revoked the restored keys wrongly.
Skip steps 1 to 5: re-`PUT` the keys the sweep revoked as "Restore by hand"
does, re-put this event's completion marker as in its step 3 so a replay
cannot revoke again, keep the note, and delete the notice.

1. In Paddle, open the transaction (`txnId` in the notice) and check whether
   the adjustment refunded or credited **every line** in full. Skip this
   step for `chargeback-unmatched`: a chargeback revokes whatever its type.
   - **If it was partial** (a line kept, or only part of a line refunded),
     the tombstone is wrong: the buyer is owed a license. First list
     `txnlic:live:<txn_id>:` (`kv key list --prefix`): a license under it
     was minted and then revoked by the Worker's sweep, so re-`PUT` its live
     entitlement (as for a `txnlic:` key on a tombstone, in "Restore by
     hand" below; for one whose value reads `hand-issued`, the value your
     support records hold, §2a step 3, as "Restore by hand" step 2 reads it,
     and leave revoked one they mark "aborted, never sent", "wrong address"
     (§2b) or revoked for another reason, never using it as the record's `licenseId`; the same goes for a key of the Worker's with one of those marks) instead of minting a second
     key, and rewrite the record from it rather than deleting it: from the
     Worker's key (empty value) if there is one without such a mark. With no such key but
     an unmarked hand-signed one, rewrite it only if the value your support records hold for that key is
     `{"updateWindowEnd":null,"status":"personal"|"grandfathered","version":"1.0"}`,
     and write it in full:
     `{"orderId":"<txn_id>","licenseId":"<that id>","email":"<the buyer's Paddle email, or the corrected one (§2b)>","type":"<its status>","createdAt":"<now, ISO 8601>","updateWindowEnd":null,"emailSent":true,"refunded":false,"version":"1.0","lines":1}`
     (with `"email":""` instead if your erasure log lists the buyer; without `lines`, a full refund Paddle sends as top-level `partial`
     with full items, as the dashboard does, leaves a `refund-partial`
     notice that revokes nothing; and the Worker rejects any other `type`). For any other value (`commercial`, a window), leave the
     tombstone in place and note in your support records that the order was
     restored by hand, because a replay re-drives a record and would write
     the derived value over the key's own. Only when
     the list is empty, or holds only keys your support records mark
     "aborted, never sent", "wrong address" (§2b) or revoked for another reason
     (those stay revoked), delete the
     tombstone (`npx wrangler@4.130.0 kv key delete "order:live:<txn_id>"
     --remote --namespace-id <LEDGER_KV id>`) and replay the purchase's
     `transaction.completed` (§5b) so the Worker mints, or sign one by hand
     through §2a (which indexes it). For an order with a "wrong address" note,
     always sign by hand: a replay emails the key to the wrong address. If the purchase already arrived and re-drove as `duplicate`, its
     `evt:live:<event_id>` marker answers a replay within 4 days; delete that
     key first. Then delete the notice and stop.
2. Check the tombstone: read `order:live:<txn_id>` and confirm `refunded` is
   `true`. If the record has a non-empty `licenseId`, `issue()` wrote its
   record after the tombstone and overwrote it, so the order is live; follow
   "Revoke by hand" above instead.
3. List `txnlic:live:<txn_id>:` (`kv key list --prefix`). A purchase can land
   between the Worker's read and its tombstone write, and mint; `issue()`
   writes this index before its order record, so any key here is a license
   minted for this order (by the Worker, or a key you signed by hand and
   indexed under it, §2a). If there are any, follow "Revoke by hand" above (its
   step 2 covers every `licenseId` in the index).
4. Find out how the buyer got a key, if they did:
   - **A license signed by hand and indexed under this order** (§2a, its
     `txnlic:` value reads `hand-issued`): step 3 tombstoned it with the
     order's other indexed keys. Confirm it reads `revoked`, and that your support records
     hold the value §2a step 3 recorded; "Restore by hand" needs it. Nothing
     more to do for it.
   - **A license issued by hand and not indexed** (`scripts/sign-license.ts`, §1a, or a sale
     fulfilled by hand, §5b, before §2a existed): the tombstone doesn't reach it. In this order:
     1. Read its current value:
        `npx wrangler@4.130.0 kv key get "<licenseId>" --remote --namespace-id <LICENSE_KV id>`.
     2. Record it, before you change anything, where you record every
        deliberate revocation ("Revoking updates" above): the `txn_id` (if
        there is one), the `licenseId`, and the value exactly as read, or
        "absent" if the read found nothing (a key signed with
        `--skip-entitlement`, or one whose write failed). The Worker never
        writes a hand-issued key, so this record is the only copy of its
        update window and `status` (which may be `commercial`, or a window
        extended by hand, §3b), and a restore re-PUTs it from here. If the
        read found nothing, also record the key's `expiresAt`, `type` and
        `version`, decoded from your copy of the key (below), so a restore
        months later does not depend on the terminal output from signing.
        If you hold no copy, say so in the record; the key must then come
        from the buyer before any restore.
        If the key already reads `revoked` (a repeat notice, below, or a
        tombstone written earlier), look for why: keep any earlier record
        and don't overwrite it. If it was revoked earlier for another reason
        (a leaked key, say), record that as "revoked for another reason, leave
        revoked", and a restore of this order must leave it revoked. With no earlier record at all, record the value as
        "unknown (already revoked)" plus the decoded `expiresAt`, `type` and
        `version`, never the tombstone as the value.

        To decode a key, which is base64 of a JSON object whose `metadata`
        holds `expiresAt`, `type` and `version`:
        `node -e "console.log(JSON.parse(Buffer.from(process.argv[1], 'base64')).metadata)" "<license key>"`.
     3. Tombstone that `licenseId` in `LICENSE_KV`, as in "Revoking updates"
        above.
   - **A sale `issue()` dropped or ignored** (a `notice:live:dropped:` record,
     or nothing at all), with an empty `txnlic:` list: no license was
     minted, so nothing more to revoke.
5. If your support records hold a "restored by hand" note for this order,
   mark it superseded (§2a step 1): the order is refunded again.
6. Delete the `notice:live:<stage>:<adj_id>` key.

A second `-unmatched` notice for the same transaction after this one is
expected: a later approved event for the same adjustment (same `notice:` key),
a redelivery after a failed notice write, or a different full adjustment
(a chargeback after a refund) finds the tombstone and alerts again, because
the tombstone carries no proof this procedure ran. Once it is done, delete
those notices too.

### Restore by hand

Throughout this section, leave revoked any `licenseId` your support records
mark "wrong address, leave revoked" (§2b), "aborted, never sent" (§2a) or
"revoked for another reason" ("Revoke one key, not the order" above), whether
the Worker minted it or you signed it, the ledger's own included.

For a reversed chargeback, credit or adjustment (`chargeback-reverse`,
`credit-reverse`, `adjustment-reversed`):

1. Set `"refunded": false` in `order:live:<txn_id>`, as above. **Exception:**
   if the record's own `licenseId` is marked "revoked for another reason",
   leave `"refunded": true`, or a replayed purchase would switch that key back
   on, and write a new "key revoked, order still paid" note for the order
   (§2a step 1), dated now.
2. Re-`PUT` the live entitlement for the ledger's `licenseId` and every
   `licenseId` under `txnlic:live:<txn_id>:`, except those marked to stay
   revoked. If that leaves the buyer with no live key and they should have
   one, sign one through §2a after step 3. For an id whose `txnlic:` value reads `hand-issued` (§2a), write the value your support records hold for
   it, verbatim, unless they mark it "aborted, never sent" or revoked for
   another reason: leave that one revoked. If the recorded value is "absent"
   or "unknown (already revoked)" (a key backfilled under §2a), write what
   `scripts/sign-license.ts` would have, from the recorded `expiresAt`,
   `type` and `version`, as the tombstone paragraph below describes. For every other id the value is fully derivable from
   the record (`entitlementValue`): `status` is the record's `type`,
   `personal` or `grandfathered`, and `version` is the record's `version`
   (`"1.0"` when the record has none, i.e. it predates 2026-11-02):

   ```bash
   npx wrangler@4.130.0 kv key put "<licenseId>" '{"updateWindowEnd":null,"status":"<type>","version":"<version>"}' \
     --remote --namespace-id <LICENSE_KV id>
   ```

3. Re-put the completion marker of the refund (or chargeback, or credit) event
   that revoked the order, so a replay of it cannot revoke again. The event id
   is the `evt_…` of the `adjustment.*` notification in Paddle's log:

   ```bash
   npx wrangler@4.130.0 kv key put "evt:live:<event_id>" done --ttl 345600 \
     --remote --namespace-id <LEDGER_KV id>
   ```

   The original marker may already have lapsed (it lives 4 days from first
   processing), and a captured copy of a delivery signed later than that, such
   as an operator replay or a Paddle retry after a lost `200`, stays valid for
   up to 4 days minus 1 hour from its own `ts` (#2341). A fresh 4-day
   (345,600 s) marker written now outlives any delivery signed before the
   restore.
4. Delete the `notice:` key.

If the record is a **tombstone** (empty `licenseId` and `email`: a full refund
or chargeback arrived with no ledger record), **skip step 1: leave the
tombstone exactly as it is.** Before re-`PUT`ting anything, note in your
support records that this order was **restored by hand** (§2a step 1), so a
reconcile or §2a run in the meantime treats its keys as meant to be live.
Setting `refunded: false` on a record with an
empty `licenseId` makes a later purchase replay re-drive with an empty
license id and email, and a later refund revoke without an alert. Check
whether the `-unmatched` procedure revoked a license: one issued by hand (its
step 4) or one under `txnlic:live:<txn_id>:` (its step 3). If it did, re-`PUT`
its live entitlement: for a key under `txnlic:` whose value reads
`hand-issued` (§2a), the value your support records hold for it (leave it
revoked if they mark it "aborted, never sent" or revoked for another reason); for any
other key under `txnlic:` not marked to stay revoked, as in step 2's template
but not from the tombstone, whose `type` is a placeholder and which has no
`version`: write `status` `grandfathered` if the buyer's Paddle email is in
your copy of the Worker's `GRANDFATHER_EMAILS` (§1b) and `personal` otherwise, and `version` `"1.0"` (the
only version the Worker has minted). The update Worker reads `status` only
to refuse `revoked`, so don't wait on the buyer for this; if their key
later shows otherwise (decoded as in the `-unmatched` notice's step 4),
correct the value then. For a key issued by hand, the value its step 4 recorded,
verbatim, not step 2's template, which would give a hand-signed `--expires`
key unlimited updates; if that record says the key was revoked earlier for
another reason, leave it revoked. If the record says "absent" or "unknown (already
revoked)", write what `scripts/sign-license.ts` would have:
`{"updateWindowEnd":"<the key's expiresAt>","status":"<its type>","version":"<its version>"}`,
with `"updateWindowEnd":null` (unquoted) for a key with no `expiresAt`, the
fields taken from the `expiresAt`, `type` and `version` step 4 recorded.
If every key it revoked is marked to stay revoked, or it revoked nothing
(nothing was ever issued), hand-sign the buyer a license instead, through §2a (which indexes
it), after the note above. The note matters because the tombstone still
reads `"refunded": true`, and §2a and §5b read it to tell the order from a
real refund. Do step 3 in
either case, so a replay of the revoking event cannot revoke again. A late
approved full refund that arrives after you restore will revoke again; watch
for it after any reversal.

A key issued by hand with **no Paddle order at all** (no `txn_id`, revoked
through "Revoke by hand" and the `-unmatched` step 4) has neither a record
nor a revoking event: skip this section's steps 1, 3 and 4 and re-`PUT`
its entitlement from what the `-unmatched` notice's step 4 recorded, as in
the paragraph above.

### Erase by hand

For a buyer who asks support@ to have their details erased (the promise in
[data-locations.md](data-locations.md#if-you-buy-a-license-what-the-seller-keeps)).
Their license and its updates keep working, because the entitlement is keyed by
the license id alone. Do steps 1–2 outside 03:50–04:15 UTC, when the daily
backup runs (§6):

1. In `order:live:<txn_id>`, set `"email": ""`, and set
   `"emailSent": true` so no retry ever tries to send to the blank address, and
   delete the `name` field if the record has one (records written before
   2026-10-20 may still carry the buyer's name, #2250; a Worker deployed since
   then reads a record without it). The record should then hold only
   `orderId`, `licenseId`, `email`, `type`, `createdAt`, `updateWindowEnd`,
   `emailSent`, `refunded` and, when present, `version` and `lines`; if any
   other field appears, stop and ask before putting it back. Put the whole
   record back, as in "Revoke by hand" step 1. Keep every other listed field:
   the ids and the `refunded` flag are what stop a replay from re-minting or
   un-revoking.
2. `notice:` and `txnlic:` keys hold ids only (a `txnlic:` value is empty or
   the fixed label `hand-issued`, §2a), so leave them. `ack:` keys hold
   text you wrote by hand (§5b step 5), so check them: find the buyer's event
   ids (the `evt_…` of each notification for their transactions, in Paddle's
   notification log), read `ack:live:<event_id>` for each, and if a value holds
   anything beyond a date and a reason code, rewrite it to just that
   (`kv key put` over it, same command as §5b step 5). Keep the key itself: it
   is what stops the delivery check alerting on that failure again. A restore
   (§6) does the same to an `ack:` key in the erasure log, writing
   `<date> erased` unless the value is already only a date and a reason code.
3. Every export in the backup bucket was written before the erasure and still
   holds the old record. Leave them: /privacy promises only that backups are
   deleted automatically within 31 days, and the job's prune plus the bucket's
   lifecycle rule (§6 "Create the bucket") keep that true even while the job
   fails. Check the lifecycle rule is still there
   (`npx wrangler@4.130.0 r2 bucket lifecycle list <bucket>`, which takes no
   `--remote`). To remove the address
   sooner, follow §6 "Delete exports for an erasure".
4. Tell the buyer what this does not reach: Paddle's customer record (they ask
   Paddle, at `https://paddle.net`, or you forward the request), Resend's
   delivery log of the license email (kept under Resend's retention), and the
   license file on their own machine, which carries their email inside
   its signature and cannot be changed without re-issuing it.
5. Add the date and the `order:live:<txn_id>` key (never the email) to your
   erasure log in your support records, with any `ack:` key you rewrote in
   step 2. A restore from an export older than the erasure needs that list
   (§6, "Restore"), or it would bring the address back.

### Support template

When a customer reports an activation or update problem, ask for **the order
number** (see Vocabulary; payment questions go to Paddle's buyer support at
`https://paddle.net`, which the license email links, while refund requests may
come to support@ instead: see §7) — never the license key (it contains their email address, and they'll
paste it into a public issue if you let them) and never the license id (a
customer with a broken license often can't read it).

Then check your support records for that order. With a current "key revoked,
order still paid" note (§2a step 1), `"refunded": true` and a revoked ledger
`licenseId` are expected and don't mean a refund: run §5a steps 3–4 on the
replacement's `licenseId` instead (the support records name it, and it is
listed under `txnlic:live:<txn_id>:`). Otherwise walk §5a steps 2–4 with that
order number.

## 8. Pre-launch gate (all of these, before a stranger can pay)

Sales open before 1.0 (decided 2026-11-02), so the gate is in two parts: what
must hold before anyone can buy, and what must hold before a build that
enforces the license (the flip, §4) ships. A ticked line records what the
sandbox runs (2026-10-21, #2244, and 2026-12-10 to 13), a merged change, or a
dated check of the live deployment or Paddle's dashboard settled, and names
that evidence.

### Before a stranger pays

- [x] Key ceremony done (§0), including the three now-or-never decisions, two
      offline private-key copies, and the CI fingerprint updated in the same commit.
- [x] Both deployed Workers bind the **same** `LICENSE_KV` id. Checked
      on the deployed Workers (the issuance repo copy holds a placeholder; the
      update Worker's tracked file has held the live id since 2026-12-09):
      `wrangler versions view` shows the same `LICENSE_KV` binding on
      `tandem-license-issuance` and `tandem-license-update` (2026-12-04).
- [x] Workers Paid enabled (Bryan, 2026-12-10).
- [ ] Resend sending domain verified with SPF, DKIM and DMARC.
- [x] **Resend proven end-to-end through the deployed Worker** — this is the
      cheap way to buy off the failed-delivery risk in §5b, and it is
      non-negotiable while `stage: "email"` returns a retryable 500.
      Proven by the first live $45 purchase (2026-12-03): the key email from
      `hello@tandem.ink` arrived with the `tandem.license` attachment and the
      ledger reads `emailSent: true`.
- [x] `SUPPORT_EMAIL` set, the mailbox actually exists, and someone reads it.
      The Worker enforces the first clause (503 on unset/placeholder/malformed);
      the mailbox existing and being read is still only this checklist line.
      `support@tandem.ink` received the 2026-12-02 config alert, and Bryan read
      it and asked about it.
- [x] `RESEND_FROM` set to the **verified** sender, not the shipped
      `REPLACE_WITH_VERIFIED_SENDER`. Enforced like `SUPPORT_EMAIL` (503,
      `stage: "config-resend-from"`, before anything is minted); that the domain
      is actually verified in Resend is still only this checklist line, and it is
      what the end-to-end send test above proves. The deployed var is
      `Tandem <hello@tandem.ink>` (2026-12-04), and the live key email above was
      accepted by Resend and delivered from that address. Resend sends nothing
      from an unverified domain. The SPF/DKIM/DMARC line stays open, because it
      asks for DMARC as well.
- [x] `ALERT_WEBHOOK_URL` set on the **issuance** Worker and reachable. One box,
      two reasons: the config-stage 503s are now alertable and a broken
      `RESEND_FROM` cannot be reported through Resend (its own arm skips the
      Resend fallback), and without the webhook you cannot be alerted about the
      email failures that send every sale into Paddle's `failed` list (§5c).
      Set on 2026-12-10 as a **secret** (dashboard; live version `f7e33e74`)
      holding the paid-tier ntfy URL, after anonymous posts from Cloudflare's
      shared egress were refused with 429 code 42908 (§5c). It was a `[vars]`
      line until then; the next redeploy must keep it a secret (README
      "Redeploy"). Reachable: the exact URL saved took a test publish (HTTP
      200) on 2026-12-10 just before it was saved. A
      Worker-sent issuance alert through it is not yet on record (next box).
- [x] `ALERT_WEBHOOK_URL` set on the **update** Worker too (a secret), and
      `[observability]` deployed on **both** (the update Worker's 2026-12-02
      deploy, read 2026-12-09). That deploy predated `invocation_logs = false`
      (next box).
- [x] **After deploying #2710**, provoke one alert on the update Worker: a
      request carrying a UUID-shaped id that has no entitlement. The phone
      must show plain text with the `Tandem updates: unknown-id` title, not
      raw JSON, and `wrangler tail` must show no `alert-undeliverable`. The
      issuance Worker's rendering is verified at its first real alert or by the
      daily delivery check. Done 2026-12-10 on update version `f46dd72b`
      (issuance `e98a1645` deployed the same hour): the alert arrived on the
      phone as titled plain text. No tail ran: the "no
      `alert-undeliverable`" half is inferred, because `sendOperatorAlert`
      sends once and logs that line only when the send fails. Re-check it
      with a tail if the send path ever gains a retry or fallback.
- [x] **Verify what Cloudflare's retained invocation record actually holds**,
      against a real deployment. Read on the live update Worker on 2026-12-09
      with a dummy id: the invocation record stores every request header, so
      `X-Tandem-License-Id` (plus the client IP and location) would be kept,
      i.e. exactly the per-customer update history the no-id invariant exists
      to prevent. The update Worker therefore sets `[observability.logs]
      invocation_logs = false` and leaves traces off (both pinned by
      `tests/scripts/update-worker-toml.test.ts`), so that only its own
      `{result, reason, ts}` lines are expected to be kept.
- [ ] **Deploy that and re-read** (after every redeploy of the update Worker,
      from a config that carries `[observability.logs]`). Send one request with
      a dummy, non-UUID id, then in Workers Logs confirm (a) no
      `cf-worker-event` row exists for it, (b) the Worker's own row holds
      neither the header value nor the client IP in any field, including every
      `$workers.event.request.*` field, and (c) traces are off on the Worker's
      settings page. If (b) fails, the response is to stop sending the id in a
      header. Records kept before the redeploy stay queryable until Workers Logs
      retention (3 days on Free, 7 on Paid) expires them; recheck after that.
- [x] A sandbox purchase completed end-to-end. What #2244 records, and all
      this tick claims: purchase → `issued` → a ledger record and an
      entitlement written in the sandbox's own namespaces → the Resend email
      delivered from the verified domain → the key activates on a master build
      (`tandem license` reports `licensed`). To repeat it, read §5a steps 2–3
      **against the sandbox's own namespaces** (`--env sandbox --binding LEDGER_KV` /
      `--binding LICENSE_KV` in place of `--namespace-id`).
      Deploy the sandbox (`--env sandbox`) with **`TANDEM_ISSUANCE_ENV =
      "production"` in `[env.sandbox.vars]`, its own KV namespaces, and the
      test buyer's address in `SANDBOX_BUYER_EMAILS`** — `sandbox` suppresses
      the entitlement write, so step 3 would be structurally incapable of
      failing. Use separate namespaces because the mode segment lives only in
      *ledger* keys; entitlement keys are a bare `licenseId` and would collide.
      **§5a step 4 (the manifest) cannot pass here, by design:** the update
      Worker reads production's `LICENSE_KV`, and the sandbox writes its own.
      Never point the sandbox at production's `LICENSE_KV` to make it pass:
      that would give a test-card license, signed with the real key, permanent
      production updates. Step 4 is first proven on the first real sale (§5a).
- [x] **The sandbox "it activates" check runs on a build from `master`**
      (a dev build, `npm run dev:standalone` or a fresh `npm run build`) made
      after the 2026-10-20 key ceremony merged — never on an installed
      release. Every release before that trusts only the retired key
      `79c10e75fb8cfa46` (§0), so a key signed with `c24dd9f66f449a56` is refused
      there as "may need to be reissued", which proves nothing about the Worker.
- [ ] **No grandfather or live key is sent until a release carrying
      `c24dd9f66f449a56` has shipped and installs have updated.** Until then a
      tester or buyer on the build they have is told their key is unverifiable.
      The first half holds: the key has shipped since v0.29.0 (2026-10-22,
      CHANGELOG), so any install on 0.29.0 or later verifies it. Whether
      installs have updated is Bryan's call, so the box stays open.
- [ ] **The §1b step 4 recovery, end to end in the sandbox (#2350).** With a non-empty `GRANDFATHER_EMAILS` that leaves
      out one test buyer who is in `SANDBOX_BUYER_EMAILS`, check out at $0 with
      that buyer: a `notice:<mode>:free-unlisted:<txn_id>` record appears and
      an alert arrives. List the buyer, re-put the full list, replay, and see
      `issued` and `order:<mode>:<txn_id>` with `emailSent: true`. Measure two
      things on the way: (a) whether `GET /notifications?filter=<txn_id>` finds
      the notification to replay (documented, not yet measured); (b) whether
      Paddle emails the buyer a receipt with an order number for a $0 order,
      which tandem.ink's `/thanks` copy relies on. Confirm the record is gone
      once the replay mints (the Worker clears it); if it is not, look for a
      `notice-clear-failed` log line, then delete it.
- [ ] **U1 — mitigated by the widened window (#2341); live retry behaviour
      unproven.** Does a Paddle retry, and an API replay, carry a *fresh* `ts`
      in `Paddle-Signature`? The replay half passed in the sandbox (an API
      replay 32 minutes after the original attempt carried a fresh `ts` and
      issued). The retry half could not be tested there (the sandbox retries
      within about a minute), so whether a late live retry keeps its original
      `ts` is unknown. The past-side window (§3.5a step 1: a `ts` up to 4 days
      minus 1 hour old is accepted) is what keeps such a retry working, and it
      holds only while Paddle's retry span (3 days) stays under 4 days minus
      1 hour. Stays unticked until a live retry is seen; the window's cost is
      accepted as #2341.
- [ ] **The other unverified facts (U2–U12), settled in the sandbox** and
      captured as fixtures (email and name scrubbed). U4, whether checkout
      fills the customer's name, was retired on 2026-10-20: a license no
      longer carries one. Each one has its own box:
- [x] **U2** — does a $0 (100%-code) checkout fire `transaction.completed` at
      all? Yes (#2244); §1b is the grandfather path once the live Worker is up.
- [ ] **U3** — what `status` does an auto-created chargeback adjustment carry?
      Anything but `approved` is dropped and alerted rather than revoked.
- [ ] **U5** — does Paddle deactivate a destination that keeps failing?
- [x] **U6** — which id does Paddle's receipt show the buyer (Vocabulary)?
      The `txn_` id, labelled **"Transaction ID"** (live receipt, 2026-12-03);
      its PDF is named after an invoice number. Naming that label in the
      site's "order number" copy was tandem-website #73, fixed by #87
      (merged 2026-12-06).
- [x] **U7** — are simulator deliveries signed? Yes. Sandbox, 2026-12-10: a
      simulated `transaction.completed` passed the Worker's signature check
      and was then `dropped` by a later check, which an unsigned body never
      reaches.
- [ ] **U8** — how large is a real `transaction.completed`? The Worker
      refuses bodies over 256 KiB before verifying them.
- [x] **U9** — does archiving a price block a checkout that is already open
      (§7 kill switch)? No. Sandbox, 2026-12-10: a hosted checkout already
      on the payment step when the price was archived completed a test sale
      after it. A checkout opened earlier but not yet at payment was not
      tried.
- [x] **U10** — does the transaction carry `discount_id`? Yes (#2244). The
      ledger still does not record it (§1b).
- [x] **U11** — does Paddle create notifications for a destination that is
      deactivated (§7 kill switch step 3)? No. Sandbox, 2026-12-10: a sale
      made while the destination was inactive left no entry in its
      notification log (checked about three minutes after the sale), and none
      appeared within a minute of reactivating it. So there
      is nothing to replay afterwards, and sales made meanwhile are recovered
      from the transaction list (§5b step 1) instead.
- [x] **U12** — does a replay create a new notification and leave the
      original `failed`? Yes, so the daily delivery check counts only failures
      the Worker has no record of recovering, bounded by `from` (§3.5b).
      Settled by three daily checks on sandbox Worker version `b4ac135d`,
      deployed from a sandbox copy of the config with
      `TANDEM_ISSUANCE_ENV = "production"` (the §8 gate setup), so markers
      and acks were read under `live`:
      - **2026-12-11:** `causes=unresolved`, count 1, naming an
        `api_key.expired` notification that had really failed on 7 December.
        No `destination` cause, so the destination half passes on the real
        response; no `cannot-run`, so both calls work with the key's scopes
        and Paddle accepts `from`. A sale that failed in October and was later
        recovered was not counted (see 2026-12-13 for the stronger evidence
        that `payload.event_id` is present).
      - **2026-12-12:** after a test sale whose webhook went to a host that does
        not exist, `causes=unresolved`, count 1, naming that sale's
        notification. The 7 December failure was no longer counted, consistent
        with the 4-day limit in §3.5b.
      - **2026-12-13:** quiet. Cloudflare's log shows the 13:00 UTC cron
        invocation, and no result line and no error after it. The test sale's
        original notification was still `failed` in Paddle's log on 12-12 and
        again on 12-14, so the `status=failed` list should still have returned
        it. The only thing that changed since 12-12 was the `ack:` key written
        after the replay below, and an ack is looked up by the notification's
        `payload.event_id`, so the list response carries it.
        Inferred, not read from a response: had Paddle stopped listing it, the
        run would be quiet for that reason instead.

      The plan was to see one quiet check, then break the webhook secret, make
      a sandbox purchase and see the alert name it. Two things differed, and the
      box is ticked anyway:
      - The destination's URL was pointed at a host that does not exist instead,
        so no secret had to be handled. Either way the delivery fails and Paddle
        should list the notification as `failed`, which is where the check
        starts; only the dead-host case was run.
      - The quiet check came last instead of first, because the 7 December
        failure was still in range on the first run. Its job, proving the
        destination half passes, was already done by the first run raising no
        `destination` cause.

      Not shown: where `from` really cuts off. The oldest failure any run is
      known to have listed was about 4 days old. If Paddle ignored `from`, the
      list would gain about a day of older failures (it keeps 90 days), which is
      harmless. If `from` cut off later than asked, an older unrecovered sale
      would drop out silently; the §5b reconcile is the backstop for that.

      Replaying the test sale afterwards (the dashboard's Retry) delivered a new
      notification and left the original `failed`. The Worker answered
      `ignored`, because the buyer's address was not in `SANDBOX_BUYER_EMAILS`,
      so an `ack:live:` key was written for it (§5b step 5), and the next
      check was quiet. The sandbox Worker and its KV namespaces were deleted on
      2026-12-14 (UTC); §3.5b describes how to set one up again.
- [x] The Worker's Ed25519 import works on real Cloudflare (#2244). A
      key-import failure fails closed to 503 on *every* webhook, so this had
      to be seen once.
- [x] **`PADDLE_API_KEY` expiry is in your calendar**, two weeks before the
      date Paddle shows (one year at most from creation), and the live
      destination is subscribed to `api_key.expiring` / `api_key.expired`. An
      expired key turns every sale into a `paddle-api-auth` 500. The key
      expires 1 Dec 2027; a reminder is on Bryan's Google Calendar for
      17 Nov 2027 (added 2026-12-04). The live destination was created on
      2026-12-02 with five events, including `api_key.expiring` and
      `api_key.expired` (seen in Paddle's dashboard at setup).
- [ ] **`PADDLE_NOTIFICATION_SETTING_ID` on the live Worker is the live
      destination's `ntfset_…` id** (§3.5b), set after that destination was
      created, and the first daily delivery check after it ran quiet. Unset or
      wrong, the check alerts every day, which hides the alert that matters.
      Half checked 2026-12-04: the deployed var is the `ntfset_` id recorded
      when the live destination was created. "Ran quiet" is NOT shown. Alerts
      go to `ALERT_WEBHOOK_URL` (ntfy) first and reach `support@` only if that
      fails, so a quiet inbox proves nothing. Check the ntfy topic's history,
      or the Worker's logs for a 13:00Z run.
- [x] **`PADDLE_PRICE_IDS` on the live Worker lists only the live $45 price**,
      and no sandbox Worker is left holding the production signing key (§3.5b).
      First half checked 2026-12-04 (one id, the live $45 price). The second
      half can't be read back, because secret values are opaque: it stays open
      until the sandbox Worker's `TANDEM_PRIVATE_KEY` is known to be the sandbox
      key (or that Worker is deleted). Closed 2026-12-14 (UTC): the sandbox
      Worker was deleted.
- [x] Any `POLAR_WEBHOOK_SECRET` left on a deployed Worker is deleted (§3.5b).
      `wrangler secret list` on 2026-12-04: the issuance Worker holds
      `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `RESEND_API_KEY` and
      `TANDEM_PRIVATE_KEY`; the update Worker holds none; and
      `tandem-license-issuance-sandbox`, then still deployed, held no POLAR
      secret either (it was deleted on 2026-12-14).
- [x] **The Terms (`https://tandem.ink/terms`) and the Refund Policy
      (`https://tandem.ink/refunds`) are live** before the live Worker sends a
      license email: the email links both. Paddle's domain review also wants
      them reachable from the site menu, naming the seller and Paddle as
      merchant of record. **Live** (tandem-website #84 and earlier, checked
      2026-12-03): the home page footer links Terms, Refunds and Privacy;
      /refunds cross-links Terms and Privacy; /terms §1 names the seller; both
      pages name Paddle as merchant of record. This tick covers the pages
      being live and linked; the site-menu half is **not** settled here and
      stays open in the Paddle-review line below.
- [ ] **Every payment method enabled in Paddle can be refunded through Paddle
      more than 110 days after purchase** (§7: the latest owed pre-1.0 refund
      lands on day 110). Paddle's help page names cards (under 120 days) and
      PayPal (under 179) "for example". Disable any method that falls short, or
      ask Bryan.
- [ ] **Does a dashboard refund wait in `pending_approval`, and for how
      long?** If it does, a day-110 refund must still clear inside each
      method's limit; if it can't, ask Bryan. **It does wait.** The live test
      refund (2026-12-03) was requested at 14:21Z, showed "Full refund
      requested", and Paddle approved it at 14:25Z. That is one sample on a
      same-day purchase, so it says nothing yet about how long a refund on an
      older transaction waits. It also arrived with top-level
      `type: "partial"` and did not auto-revoke (#2658). #2669 fixed that for
      orders minted from the 2026-12-07 redeploy on (it reads the `lines`
      field written at mint); an order minted before it, the 2026-12-03 one
      included, still gets only a notice from a full dashboard refund and needs
      §7's hand handling. The box stays open for the older-transaction wait.
- [ ] **Paddle's review accepts the published refund terms and the site's
      layout**: a pre-1.0 window longer than 90 days (tandem-website #84 cites
      an unverified Paddle developer note that a refund window must be 14–90
      days), late pre-1.0 requests
      routed to support@ rather than Paddle, and the legal pages linked from
      the footer rather than a header menu. If any is refused, the ADR-040
      2026-12-03 amendment's fallback applies.
- [ ] **Can a seller refund a buyer outside Paddle at all** under Paddle's
      seller terms? Record the answer in §7 for Bryan's case-by-case calls.
- [x] **Checkout copy states that a key is not for a shared or hosted
      deployment** (moved here from `docs/licensing-terms.md` §7). /buy says it
      beside the checkout, in the words of Terms §4 (`data-shared-use-note` in
      the website's `buy.astro`).
- [x] **The live Worker sends the license email that tells pre-1.0 buyers
      where to ask for a late refund** (the `fix/license-email-refund-routing`
      change, #2661), redeployed before the first sale. The issuance Worker
      deployed on 2026-12-07 at 15:48Z carries the late-refund text (read from
      its deployed code on 2026-12-07). The 2026-12-03 live purchase, Bryan's
      own test, came before it, and Bryan checked Paddle on 2026-12-07: no
      other sale had been made, so no buyer received the old email.
- [x] **The refund race is fixed or accepted.** A refund overlapping a
      redelivered `transaction.completed` can leave a live entitlement behind, through
      `issue()`'s recheck window or `reDrive()`, which has no recheck at all
      (`infra/license-issuance-worker/README.md`). Since keys carry no update
      window (decision A5), that entitlement never runs out. Either serialise
      per order (the Durable Object fix the README names) or record an
      acceptance in `docs/security.md`'s register. **Accepted** for launch
      (#2245, revisit 2027-01-31); the README's post-refund KV check is its
      mitigation.
- [x] `LEDGER_KV` backup scheduled (§6). Built (#2662). Live since
      2026-12-07:
  - The bucket was created that day, with the r2.dev URL disabled and no
    custom domain.
  - `r2 bucket lifecycle list` shows `expire-ledger` on `ledger/` expiring at
    29 days.
  - Worker version 856a19e7 added the `LEDGER_BACKUP` binding and both crons.
  - The first run, at 04:00 UTC on 2026-12-08 under version 92ee331c, logged
    `backup-written` with `records=2`, `bytes=416`, `pruned=0` for
    `ledger/2026-12-08.ndjson` (read from Workers Logs on 2026-12-08).
  - That object exists. Read through `--pipe` and counted without printing
    values, it holds the same 2 keys as `LEDGER_KV` (one `order:`, one
    `txnlic:`).
  - Workers Logs searched after 13:00 UTC on 2026-12-08 show no `missing`
    entry, so the day's 13:00 check raised no `cause=missing` backup alert.
- [x] Terms, refund policy and privacy notice published (see
      `docs/licensing-terms.md`): tandem.ink/privacy (2026-07-22), /terms
      and /refunds (2026-10-20, tandem-website #66); the pre-1.0 refund
      window was added to /refunds on 2026-12-03 (#84).

### Before the flip

These need the armed build (§4) or the update endpoint it compiles in, so they
can wait until sales are open, but not past the flip.

- [x] Custom domain in front of the update Worker, and that URL — not
      `*.workers.dev` — compiled into `LICENSE_UPDATE_ENDPOINT`.
      `https://updates.tandem.ink` attached to `tandem-license-update`,
      `workers.dev` off, answering 204 (2026-12-09, from Bryan's PC);
      compiled in by #2708. The repo `wrangler.toml` stays a template.
- [x] Beta-cohort claim path and copy settled (§1c).
- [x] **The release skill carried the v1.0.0 step** (added 2026-12-03): for
      exactly `v1.0.0` it recorded the first full release's UTC date in §7,
      removed the pre-1.0 refund sentence from the license email and
      redeployed the issuance Worker. It ran on 2026-12-10/11 (#2713) and was
      removed from the skill on 2026-12-14.
- [ ] **A license whose update window has ENDED reaches the Worker and is
      refused there** — not served public builds. Only a key hand-signed with
      `--expires` can carry a window now (decision A5); sign one for this check. `update_route` classifies it
      `Licensed`, so the check carries `X-Tandem-License-Id` and the Worker's KV
      is what decides; expect the 204 and an `expired` reason in the Worker log
      (#1785). Serving that device a public manifest is the defect the route
      exists to prevent, so this is the one §8 line a passing §5a cannot cover.
- [ ] **A restricted install receives no in-app update at all** — `update_route`
      answers `NoUpdates("no-entitlement")`, `build_updater` returns
      `Ok(UpdateOutcome::Withheld(reason))`, and no request is issued. Grep for
      `UpdateOutcome::Withheld`, not `Ok(None)`: the bare `None` threw the reason
      away and is the shape this arm was rewritten out of, so finding it would
      mean the fix is absent. A manual check shows `show_update_withheld_dialog`
      — a native dialog whose copy differs per `WithheldReason`, so a paying
      customer with a dead sidecar reads "Update Check Unavailable" rather than
      being told to buy a license — never "You're up to date" (#1786 owns the
      final surfacing, #1819 the wording).

## 9. Quick reference

| Task | Command |
|---|---|
| Generate keypair | `npx tsx scripts/generate-keys.ts` |
| Sign grandfathered license | `npx tsx scripts/sign-license.ts --email E --type grandfathered --key K` |
| Sign paid license (all future updates) | `npx tsx scripts/sign-license.ts --email E --type personal --key K` |
| Activate (tester) | Settings → License (paste the key) — the only route on the desktop app; on an npm install, `tandem activate <key-or-path>` |
| Check status (tester) | Settings → License; on an npm install, `tandem license` |
| Deploy update Worker | `cd infra/license-update-worker && npx wrangler@4.130.0 deploy`, then `secret list` must show `ALERT_WEBHOOK_URL` (first deploy from the tracked file: `secret put` it; [README](../infra/license-update-worker/README.md#deploy)) |
| Deploy issuance Worker | `cd infra/license-issuance-worker && npx wrangler@4.130.0 deploy` |
| Read an order's ledger record | `npx wrangler@4.130.0 kv key get "order:live:<txn_id>" --remote --namespace-id <LEDGER_KV>` |
| List open notices (§5b) | `npx wrangler@4.130.0 kv key list --prefix "notice:live:" --remote --namespace-id <LEDGER_KV>` |
| List a transaction's licenses (read each value before counting a double mint: §5b step 4) | `npx wrangler@4.130.0 kv key list --prefix "txnlic:live:<txn_id>:" --remote --namespace-id <LEDGER_KV>` |
| Read an entitlement | `npx wrangler@4.130.0 kv key get "<licenseId>" --remote --namespace-id <LICENSE_KV>` |
| **Prove a license gets updates** | `curl -H "X-Tandem-License-Id: <licenseId>" https://<endpoint>/latest.json -i` (expect 200, not 204) |
| Revoke updates (tombstone, never delete — §7) | `npx wrangler@4.130.0 kv key put "<licenseId>" '{"updateWindowEnd":null,"status":"revoked"}' --remote --namespace-id <LICENSE_KV>` |
| Stop the bleeding (§7) | Archive the Paddle price; remove it from `PADDLE_PRICE_IDS`; deactivate the destination only if the Worker cannot answer (Paddle then creates no notifications to replay: reconcile that window from the transaction list) |

## Related

- [Security and licensing map](maps/security-and-licensing.md) — the other licence and security docs.
- [How Tandem licensing works](licensing-explained.md) — what the system does and why; this runbook says what to do.
- [Licence terms](licensing-terms.md) — the background and decision record behind the published Terms, Refund Policy and Privacy Notice (tandem.ink/terms, /refunds, /privacy).
- [The issuance Worker](../infra/license-issuance-worker/README.md) and [the update Worker](../infra/license-update-worker/README.md) — the code behind §3 and §3.5.
- [Release smoke checklist](release-smoke-checklist.md) — the per-release check the flip release also has to pass.
- [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license) — the decision, including the amendments this runbook cites.
- [Glossary: licensing gate](glossary.md#licensing-gate) — the one-paragraph definition.
