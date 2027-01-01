---
tags: [audience/maintainer, audience/user, topic/licensing]
aliases: [How Tandem licensing works, Licensing explained, Licence system, AI admission points]
---

# How Tandem licensing works

[Home](README.md) › [Security and licensing](maps/security-and-licensing.md)

> One document, two readings. **Part 1** is for anyone — no code, no jargon.
> **Part 2** is the engineering detail. **Part 3** is the failure modes, which
> is the part worth reading twice.
>
> Related: [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license) (the decision),
> [licensing-operations.md](licensing-operations.md) (the runbook — what to *do*),
> [licensing-terms.md](licensing-terms.md) (what a purchase grants),
> [security.md](security.md), [data-locations.md](data-locations.md).
>
> **Status: the system is on since v1.0.** Release builds from v1.0.0 enforce what this page describes.
>
> **Going live was TWO constants, in two languages** ([#1785](https://github.com/bloknayrb/tandem/issues/1785)).
> `const LICENSE_GATE_ENABLED = true` in `tsup.config.ts` turns the [run gate](glossary.md#licensing-gate) on, and
> `const LICENSE_UPDATE_ENDPOINT: &str = "https://updates.tandem.ink/latest.json"` in `src-tauri/src/lib.rs`
> points the desktop updater at the deployed Worker. If that string were empty, `resolve_update_route()` would
> short-circuit on its first line and `build_updater()` would take its `Public` arm, `app.updater()`, so every
> build, licensed or not, would check the PUBLIC manifest from `src-tauri/tauri.conf.json` and the
> `X-Tandem-License-Id` path described in Part 2 would be unreachable. Flipping only the first const ships a
> gate whose update window is not actually enforced; `tests/docs/license-flip-consts.test.ts` refuses that
> half-flip, in either direction.
>
> **Symbol names, not line numbers, on purpose.** This banner is the flip checklist, and it
> already sent an operator to the wrong line once: the number that used to sit here landed on
> `LICENSE_STATUS_URL`, one const above the target — also a URL, also license-related, so
> "point it at the Worker" repoints
> the loopback probe instead — after which `update_route` answers
> `NoUpdates("status-unavailable")` for *every* device, licensed and trial alike, with only a
> `log::warn!` to show for it. A line number in a file under active edit is a pointer that
> goes stale silently; grep the const name.

---

# Part 1 — The plain-English version

## The idea in four sentences

You buy a license for the AI features once. You get a **license key** by email — a long block of
letters and numbers, plus a `tandem.license` file attached. You paste the key in
(**double-clicking the file does nothing** — Tandem registers no `.license` file
association; its only associations are `.md`/`.markdown`, `.txt` and `.html`,
`bundle.fileAssociations` in `src-tauri/tauri.conf.json`), and Tandem is yours: it keeps working
forever, with no internet connection required to prove it. Every future update
is included too, with no time limit, though no one can promise that future
updates will come.

**Where you paste it depends on which Tandem you're running.** On the desktop app
the only route is Settings → License; the desktop bundle ships no `tandem`
command, so there is nothing to run. The `tandem activate <file>` command belongs
to the npm install. When a Tandem is running at the default address it hands the
key to that Tandem, which saves it into its own app-data directory — the
desktop's, if the desktop app is the one running (#2205). When none is running
it writes into **that install's own app-data directory** — so running a
separately installed CLI to license a desktop app that is not running succeeds
and changes nothing the desktop can see. Nothing reports that, which is why it
is worth stating here. That holds even if you reach the desktop's own
editor through a browser (it serves the same UI on `http://127.0.0.1:3479`): the
server there still reads the desktop's [app-data directory](glossary.md#app-data-directory), so Settings → License
is still the only route, and it stops offering the command accordingly.

## What you get, precisely

| | |
|---|---|
| **The version you have** | Yours forever. No subscription, no expiry, and no licence check over the network. |
| **New versions** | All future updates are included, for as long as they are released. There is no update year, no renewal and no paid upgrade. No future update is guaranteed. |
| **Devices** | Not counted, and not limited by the license. |
| **Offline** | Activation and running work with the network unplugged — no server is ever asked whether your licence is valid. (Checking for *updates* does contact us, and sends an opaque id. See Part 2.) |

## Why the key is so long

It's a **signed document**, not a password. Inside it are your email address,
what kind of license it is, and an update-window field that issued keys leave
empty — all sealed with a
cryptographic signature that Tandem can check by itself, offline.

That's the whole trick. Tandem doesn't need to ask a server "is this key real?",
because the key *proves it's real* on its own. That's what makes activation work
on a plane, and what means we never learn when or how often you use the app.

The cost is length: you can't make a self-proving document short. So we made
sure you never have to type it. The email attaches it as a file, and you can
paste it in one go.

## The public beta stays free for personal use

Everything on this page describes v1.0 and later. **Every pre-1.0 release is free
for personal use and individual self-hosting, with no time limit and nothing to
activate.** That is the first paragraph of the BUSL Additional Use Grant in
[LICENSE](../LICENSE), so it is a term you are granted rather than an enforcement
gap you are getting away with. The grant also reaches back: it covers every
pre-1.0 release that shipped under an earlier wording of the licence, including
v0.14.2 to v0.25, whose own `LICENSE` offered only a thirty-day evaluation. This wording
first shipped in v0.29: v0.26 to v0.28 carry the earlier wording in their
own `LICENSE`. Releases
before v0.11.0, and the v0.11.0 to v0.14.3 desktop builds whose package metadata
said MIT, are MIT-licensed. None of it was enforced in those builds: the gate
shipped dark until v1.0, so a beta build has no trial clock running at all and
the states below are unreachable in it.

v1.0 turned the gate on. The 14-day trial starts on every install at its first
launch of v1.0 or later, beta installs included, and an activated key takes
precedence over it. **Beta testers who sent feedback get a free license, and they skip the
trial by activating it** — see the README's "The beta tester license" paragraph. Tandem has no telemetry
and therefore no list of beta users to work from, so the cohort is the beta testers who sent feedback.

## The states Tandem can be in

**The editor is free in every one of them**, for personal use and individual self-hosting. The trial
and the license are only about the AI features.

1. **Trial** — the AI features are free for 14 days from first launch. A banner counts down, and can
   be put away for a few days or for good. The choice is kept per browser or
   desktop app (`tandem:trial-reminder` in localStorage). Settings → License keeps
   the buy link and the days left.
2. **Licensed** — you activated a key. Everything works, forever.
3. **Grace** — a key is installed but stopped passing its check (see *If
   something goes wrong*). Everything keeps working while it gets sorted out,
   for 14 days from its first failure, and Tandem tells you to email support
   (#2231).
4. **Restricted** — the trial ended and there's no license. **Your documents are
   never held hostage:** Tandem stays a working editor. You can open, edit, save
   and export your documents. What a key adds is the AI features, such as Claude
   (or any other agent) over the [MCP server](glossary.md#mcp-server), the [chat](glossary.md#chat) panel and [local models](glossary.md#local-model-collaborator). The
   [LICENSE](../LICENSE) grants exactly that: v1.0 and later may be used without
   a key, for personal use and individual self-hosting, provided the use does
   not include the AI features.

That last one matters and is easy to get wrong, so to be blunt: **we do not
lock you out of your own files.** They're plain files on your disk, and nothing
stops you opening them anywhere else.

**The server and the editor's screens both work this way (#1521).** An unlicensed
Tandem refuses Claude, chat, push and the local model, and never refuses an edit;
the MCP refusal and `tandem license` say so. The editor matches: there is no
activation wall and the document stays editable. An "AI features are off" notice
sits in the right rail and links to Settings → License, the status pill reads "AI
off", and the AI controls (the chat composer, the comment segment, Send to Claude,
replies to a comment, the AI context-menu items) are disabled in place. None of it
is reachable in a pre-1.0 build, where the gate shipped dark.

## If something goes wrong

Every failure now says which failure it is, because "License could not be
verified" was previously shown for eight different problems — including ones
that were entirely our fault.

| What you see | What it actually means |
|---|---|
| "That's longer than a license key…" | You pasted the whole email. Just the long block, or use the attachment. |
| "That doesn't look like a license key." | Something got mangled in copying. |
| "This key wasn't issued for this build…" | Update Tandem first — a newer build may trust the key that signed it. If it still fails, it's genuinely ours to fix: email support and we'll reissue it. |
| "This license needs a newer version of Tandem." | Update Tandem, then activate. |
| "Your license is valid, but Tandem couldn't save it…" | Our problem, not your key. A permissions issue on your machine's app-data folder. |

One more, worth knowing about: if a license file is already installed but stops
verifying, Tandem now says **that**, instead of telling you your trial ended —
which was especially wrong for beta testers who never had a trial.

And it does not cut you off for it (#2231). A key that fails its check keeps the
AI features on for a 14-day grace period, counted from the first time this device
saw it fail, while you email support@tandem.ink to get it fixed or reissued. The
notice sits in the activity tray and in Settings → License, and `tandem license` and
`tandem doctor` show the date it ends. Updates keep arriving during it, so a key
that needs a newer Tandem can get one. Once the grace period runs out, the AI
features turn off, unless the trial is still running (the editor never does),
until the key is fixed.

**Removing a license.** Settings → License → Remove license, or `tandem
deactivate`, deletes the license from this device (#1943). It is local only:
nothing is sent and no seat is released anywhere. Activate the same key again any
time from the email it came in, unless the key itself was rejected on this
version (wrongly signed, or needing a newer Tandem), in which case activation
refuses it too. Tandem says so before you confirm. Settings offers it for a
license file that fails its check as well, including before v1.0 while
licensing is not enforced (a beta key from before the 2026-10-20 key change,
say), so the desktop app, which has no `tandem deactivate`, can remove one
without deleting it by hand.

## The thing we most want to avoid

There's one failure that looks exactly like everything being fine: your license
works, Tandem runs, but you silently stop being offered updates — and the app
cheerfully reports **"You're up to date"** forever.

Half of that is now closed on the device itself: if *this* copy of Tandem can see
that its own update window has ended, a manual check for updates says so and
points at Settings → License, rather than claiming you are current. The other
half — the case where the device still believes it is entitled and the server
disagrees — is invisible from here (it arrives as an ordinary "nothing new"
response), so the server's own refusal reason stays the authoritative detector.

That's the worst kind of bug, because nobody files a ticket for it. A large part
of the engineering below exists purely to make that state detectable.

---

# Part 2 — How it actually works

## The pieces

```
  Buyer                Paddle           Cloudflare Workers          Their machine
    |                    |                      |                        |
    |--- pays ---------->|                      |                        |
    |                    |-- transaction. ----->| issuance Worker        |
    |                    |   completed          |  . verify signature    |
    |                    |   (Paddle-Signature) |                        |
    |                    |<-- GET /customers ---|  . look up the buyer   |
    |                    |--- email ----------->|                        |
    |                    |                      |  . mint + Ed25519-sign |
    |                    |                      |  . write LEDGER_KV     |
    |                    |                      |  . write LICENSE_KV    |
    |<---- email with .license attachment ------|  . send via Resend     |
    |                                           |                        |
    |------------- paste / tandem activate --------------------------->  |
    |                                           |         verify offline against
    |                                           |         the pinned public key
    |                                           |                        |
    |                    update check           |<-- X-Tandem-License-Id-|
    |                    update Worker -------->|  200 manifest, or 204  |
```

Four moving parts:

1. **`infra/license-issuance-worker/`** — a Cloudflare Worker. Receives
   Paddle's `transaction.completed` webhook (Paddle is the merchant of record),
   looks the buyer's email up through the Paddle API, because the
   webhook carries none, then mints and signs the license, records it, and
   emails it. Refunds and chargebacks arrive as `adjustment.*` events. It ran
   against a Paddle sandbox account first (#2244), and the first live purchase went through
   on 2026-12-03; what those runs settled, and what is still open, is U1–U12
   in [licensing-operations.md §8](licensing-operations.md#8-pre-launch-gate-all-of-these-before-a-stranger-can-pay).
2. **`infra/license-update-worker/`** — a second Worker. Decides whether a given
   license id may be served the update manifest.
3. **`src/server/license/`** — the on-device gate. Verifies, tracks the trial,
   and enforces.
4. **`scripts/sign-license.ts`** — the operator's out-of-band path, for
   complimentary licenses and for the buyer whose mail provider ate theirs.

## The license itself

```jsonc
// base64 of this:
{
  "metadata": {
    "id": "…uuid…",          // opaque; the only thing sent over the network
    "email": "jane@example.com",  // the only identity field: no name (2026-10-20)
    "type": "personal",       // personal | commercial | grandfathered
    "createdAt": "2026-07-26T…",
    "expiresAt": null,        // END OF UPDATE WINDOW (null = none, every issued key) — never end of the license
    "version": "1.0",
    "keyId": "…16 hex…"       // which trusted public key signed it; required
  },
  "signature": "…Ed25519 over canonicalize(metadata)…"
}
```

`canonicalize` sorts keys recursively so the signed bytes are deterministic
across platforms. Ed25519 is deterministic per RFC 8032, which is load-bearing
elsewhere: re-signing the same metadata produces a byte-identical blob, so a
resend can be reconstructed from the ledger without storing the blob.

**`expiresAt` is the single most misread field in this system.** It governs the
update window and nothing else. The run gate deliberately calls
`verifyLicenseSignature`, which checks the signature and never the date, and no
verifier that rejects a past `expiresAt` exists any more (`verifyLicense` did, had
no production caller, and was deleted in #2631). The type system backs that up: the
run gate demands a `SignatureVerified` branded type that only the signature-only
function produces, so wiring in a stricter one that returns plain metadata is a
**compile error**. Without that, someone adding one would silently lock out
every holder of a dated key the day its window ended. Since 2026-10-09 every
issued key has `expiresAt: null` (all future updates included, ADR-040 decision
A5), so a date appears only on a key hand-signed with `--expires`; the guard
stays, because the field still exists.

## On-device state resolution

`resolveLicenseState()` answers "what is this machine entitled to", and is
**deliberately cache-free** — it re-reads from disk on every call. A cache
caused two-writer staleness and mid-session-expiry bugs, so the cost (one small
file read, at most one Ed25519 verify) is paid per dispatch instead.

```
gate dark?                      -> { gateActive: false }              (never in a release since v1.0)
license.json verifies?          -> licensed          (runs forever; clears license-grace.json)
   ...doesn't verify?           -> record WHY, then:
      first failed < 14 days ago?  -> grace          (AI on, updates on; #2231)
trial.json says < 14 days?      -> trial
otherwise                       -> restricted
```

The grace step reads `license-grace.json`, beside `trial.json`, which holds the
first-failure date per licence file, keyed by the SHA-256 of the stored blob (of
the raw bytes when the file does not parse, and a constant `read-error` key when
it cannot be read). The live state resolver writes it: every AI admission and
every `GET /api/license/status` (so on an armed build the grace clock starts at
the first of either, a Settings status poll included); `tandem license` only
reads it, on an armed build; nothing reads it on a dark build. Grace outranks a
running trial so a licence holder is not framed as an evaluator. The full rules and their
limits are the 2026-10-28 amendment to
[ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license).

The result is a discriminated union, so illegal combinations are
unrepresentable — you cannot construct a restricted state carrying a license.

`licenseUnverifiable` carries a **code**, not a boolean: "have it reissued",
"the file is damaged" and "update Tandem" are three different user actions, and
a boolean forced every surface to hedge across all three in one sentence. It
is deliberately **not** a `status` value of its own: the AI-surface decision
(`aiRefusal()`) branches on `status === "restricted"`, so any new status
**fails open** at every admission point. That is exactly why `grace` (#2231)
could be added as one: failing open is its purpose. `restricted` stays the only
refusing literal, in `aiRefusalFor` and in the desktop updater's `update_route`,
which is why updates keep flowing during grace with no Rust change.

## Enforcement: one decision, at the AI's admission points

The licence (since [#2174](https://github.com/bloknayrb/tandem/pull/2174)) and ADR-040 as amended on
2026-10-11 say the same thing: *after the 14-day trial, Tandem remains a usable editor, but with no
AI features.* So enforcement refuses **the AI**, never the editor, and it does so in one place:

```
aiRefusal()  ->  null                                     (dark build, trial, grace, licensed)
             ->  { error: "LICENSE_REQUIRED",
                   kind: "unlicensed" | "unverifiable",
                   message }                              (restricted)
```

`src/server/license/ai-refusal.ts` returns `null` on its first line when the gate is dark (every pre-1.0 build, and the default vitest run), and
re-reads disk on every call like `resolveLicenseState` does — no memo, because a cache is what caused
the mid-session-expiry bugs. `kind: "unverifiable"` means a licence file is installed but fails to
verify; its message is the fix-or-reissue copy from `unverifiableLicenseMessage()` and **never carries
the purchase URL**, because that reader most likely already paid. The fail-closed catch in
`aiRefusal()` (resolving the state threw, e.g. a corrupt `trial.json`) is also `unverifiable`, but with
licence-neutral copy, `AI_REFUSAL_STATE_UNREADABLE_MESSAGE` ("could not read its license state",
restart, then email support): it cannot know a licence exists, so it never says one is installed, and
it carries no purchase URL either (#2206). `kind: "unlicensed"` carries the URL
in its message. On the wire, the `/api` 403 body is that object, `{ error, kind, message }`
(`res.status(403).json({ ...extra, ...refusal })` in `ai-refusal.ts`). The MCP refusal is a JSON-RPC
`-32003` error whose `message` is the refusal reworded for Claude (`aiRefusalForClaude`) and whose `data` is `{ error, kind, purchaseUrl }`,
with `purchaseUrl` present only for `unlicensed` (`licenseRefusalRpcError` in `src/server/license/ai-refusal.ts`).

Until #1521 enforcement worked the other way round, and that history explains several tests: **Surface
A** marked [Hocuspocus](glossary.md#hocuspocus) document rooms read-only, and **Surface B** (`gatedTool()` on 14 MCP write tools,
`licenseGateMiddleware` on 7 `/api` routes, plus two in-handler `licenseGate()` calls) refused content
writes — while chat, push and Claude's read tools stayed open. All of that is deleted.

### The gated set

There is no longer a per-operation gated set. What is enumerated instead is the set of **admission
points**, each of which asks `aiRefusal()`:

| Admission point | Where | Refused how |
|---|---|---|
| MCP over HTTP | `POST /mcp` (top of the handler, above the `isInit` branch) and `GET /mcp` (before `dispatchToSession`) in `src/server/mcp/server.ts` | `initialize`: HTTP 200 + JSON-RPC error `-32003` with `data: { error, kind, purchaseUrl? }`, no session created. A request on a live session gets the same error and the session is closed. A bare notification: 202, dropped. `GET`: 403 with the envelope. `DELETE` is admitted, so teardown works. |
| Stdio server mode (`TANDEM_TRANSPORT=stdio`, env-only) | `startMcpServerStdio` | Refused at start: every request is answered with the same error. Not re-checked mid-session. |
| Claude's chat writes | `appendClaudeChatMessage()` in `src/server/chat/writes.ts` | Returns `{ ok: false, refusal }`; `tandem_reply` answers with the error, `POST /api/channel-reply` answers 403 before stamping anything read. |
| Push / wake fan-out | `pushEvent` in `src/server/events/queue.ts` | A refused event is not forwarded and **not recorded** as pushed or as an unanswered ask. External subscribers that supplied `onRevoke` are cut off. |
| SSE `/api/events` | `sseHandler`; and `writeOwnershipChangedEvent` (#2358 PR 4a, ownership) | 403 before `writeHead`, so `Last-Event-ID` replays nothing; a live stream is ended by its revoke hook. The `ownership-changed` frame (the same change of owner as the `/api/wake` `ownership` frame) does not enter `pushEvent`, so its writer asks `aiRefusal()` itself at the moment it writes: a refusal ends every open stream exactly as the revocation does and writes nothing. Ownership reaches the writer only through the same sink as the wake frame (`requestOwnershipChangedEvent`) and consults no licence itself. Ownership's narrowing of each stream only ever removes an event, after the licence and Solo gates. |
| WS `/api/wake` | `onUpgrade`, after the pure `verifyWakeUpgrade`; and `writeOwnershipFrame` (#2358 PR 3b-2d, ownership) | 403 with a JSON body; a live socket is closed `4403 LICENSE_REQUIRED`. The `ownership` frame (a change of owner that leaves work waiting for a session other than Tandem's Claude, or for nobody) does not enter `pushEvent`, so its writer asks `aiRefusal()` itself at the moment it writes: a refusal closes every attached socket `4403` exactly as the revocation does and writes nothing. Ownership reaches the writer only through a sink `index.ts` sets (`requestOwnershipFrame`) and consults no licence itself. |
| The launcher's Claude Code | `startInternal` (`run.ts`) and `respawn` (`stop.ts`) in `src/server/launcher/supervisor/` | Boot, the deferred start and crash-respawn refuse by **returning** (`lastError: "unlicensed"`); relaunch and start-fresh refuse by **throwing** before anything is stopped, and the routes answer 403 `LAUNCHER_UNLICENSED`. `POST /api/license/activate` resumes a refused launcher (`resumeAfterLicence`), including one whose chip shows an earlier diagnosis; no other way of becoming licensed does — `tandem activate` reaches it through that route when a server is running (#2205). `requestWake` and start-or-wake (#2358 PR 3b-2a, ownership, dark): `requestWake` is called inside the supervisor by the start-or-wake pass for a live child, and from outside only by ownership's run-start wake (#2358 PR 3b-2b4b: take-back and the self re-owe, which ask `tandemWorkWaiting` first) and its failed-bind wake (#2358 PR 3b-2b5: a live unbound child woken for work its failed bind left unowned, after a stranded-work check that holds a Solo-held item back), both through a second sink `index.ts` sets; `startOrWake` is called by ownership's document forward (#2358 PR 3b-2b1c-a), which a change of a document's owner to Tandem's Claude reaches through a sink `index.ts` sets, by its message forward (3b-2b1c-b), which an admitted change of a chat message's owner reaches through the same sink, and by the Solo-release check (3b-2b4b, `POST /api/mode/release` through the same sink), and its pass asks the waiting decision (`workWaiting: tandemWorkWaiting`) before it wakes or starts anything. The forward consults no licence itself (`src/server/ownership/` imports nothing from `license/`): refusal is the supervisor's, at the call and at its writer and `respawn`. `requestWake` writes a wake turn outside `pushEvent`, so it asks `aiRefusal()` itself, at the spawn's writer, and a refusal there (or a decision that throws) writes and owes nothing; a wake it leaves pending behind a running turn is written after that turn's `result` without a second check, as an event's wake is. `startOrWake` is dropped at the call when refused; a start its pass then makes is refused by `respawn` as a message start is (recorded, the wake kept for activation), and a pass that finds a crash restart pending owes that restart's spawn the wake, which the spawn's own admission refuses or writes. |
| Local-model collaborator | `onEvent` in `src/server/local-model/collaborator.ts` | Per run: no turn, no chat write, one stderr line per refused state. |

**Open, deliberately:** every browser and editor write — the six that remain of the seven routes Surface B gated
(`scratchpad`, `document/reload`, `backups/restore`, `external-conflict/resolve`,
`annotation-reply`, `remove-annotation`; the seventh, `apply-changes`, went with Word support), `POST /api/open` including `force: true`, `POST /api/replay-tutorial`
(Settings → Help & about → Replay tutorial, #2605), save, rename, convert, mode release and `DELETE /api/chat` — plus licence activation itself, `/health`, launcher
status, and the shim's diagnostics (`channel-awareness`, `channel-error`). `tandem_resolveAnnotation`
is **kept**: ADR-040 decision 2 planned to retire it, but with the handshake refusing unlicensed
Claude, retiring it would only take dismissal away from licensed users, so that is split out of #1521.

**Both halves are CI-enforced.** `tests/server/license-gate-api-coverage.test.ts` holds one row per
mutating `/api` route — `refused`, `refused-by-supervisor` or `open`, each with a written reason —
fails closed on a new route with no row, sweeps for a registrar file outside the five it knows, and
fails if `licenseGateMiddleware`, `licenseGate()` or `gatedTool()` reappear anywhere in `src/server`.
`tests/server/license-gate-coverage.test.ts` pins the handshake (armed: refused, and a fresh-trial twin
admitted) and that the check sits above the `isInit` branch. `tests/server/license-module-seam.test.ts`
pins which files import each `src/server/license/` module, and that the bundles built without the
licence `define` — the stdio bridge, the channel shim, the shared SSE consumer —
reach none of them; those key only on the wire payload `error === "LICENSE_REQUIRED"`.
`tests/server/license-armed-restricted.test.ts` is the armed probe of the MCP, push, chat and stdio
admission points, each paired with a fresh-trial twin, and proves the six remaining browser write routes
Surface B used to gate (scratchpad, document/reload, backups/restore,
external-conflict/resolve, annotation-reply, remove-annotation) and `/api/open` with `force` still
succeed armed. `tests/server/license-armed-editing.test.ts` proves the browser's own Hocuspocus
writes still land armed: document edits, accept and dismiss, and the Solo/Tandem mode in `CTRL_ROOM`,
plus the `openDocuments` broadcast reaching it. The launcher's refusal is probed in
`tests/server/launcher/license-refusal.test.ts` and the local model's in
`tests/server/local-model/collaborator.test.ts`.

**What the clients do with a refusal.** The stdio bridge relays the server's error verbatim. If a
replayed handshake is refused mid-session it latches that error, answers every request with it, and
retries every 30 seconds, so activation is picked up without a restart; a non-licence failure clears
the latch. (A host whose *first* `initialize` was refused has already been told by its SDK that the
server failed, and needs a reconnect (`/mcp` in Claude Code) or a restart after activation; a
refused `initialize`, and only that, appends `AI_REFUSAL_RECONNECT_HINT` saying so, and the bridge
logs one stderr line. The bridge's own replayed `initialize` draws the hint too, so it strips it
before latching: that host's session never failed.) The shared SSE consumer treats a
`LICENSE_REQUIRED` 403 as a refusal, not an outage — no retry ladder, no `channel-error` report — and
retries every 5 minutes. The
[plugin wake](glossary.md#plugin-wake) uses none of that code: a 403 makes it let go of the stream
without a word, and the next Tandem tool that works starts it again. The channel shim sends
the model one channel notification (`event_type: license_refused`) per refused stretch. (Its
permission relay, which also logged a refusal, was deleted in #1885.) `/health`'s `delivery.state`
reads `license-refused` while a forward is outstanding and Tandem refuses the AI, instead of
`consumer-detached` or a climbing `awaiting-poll`. Doctor's session reading defers to its licence row
while AI is refused, because a refused client has no session and a surviving one is closed at its
next request. `tandem doctor` reads
`GET /api/license/status` once, adds a licence row (silent when dark, on a 404 from an older server
or when nothing answers; a "License status unreadable" warning on any other non-OK, unparsable or
unrecognised answer). The row records `gateActive`, `status` and `licenseUnverifiable` when the
answer is readable and only the HTTP status when it is not, never the holder's email, and
the push and SSE rows defer to it.

**Accepted residuals** (Bryan, D5): an unlicensed Claude Code with shell access can still reach
Tandem's local endpoints directly, which is equivalent to editing the file on disk; an open session is
cut at its next request or event, not at the instant of expiry; stdio server mode is not re-checked
mid-session; and events buffered while unlicensed — including the user's own chat — replay to the
first consumer admitted after activation.

These are **licence-enforcement residuals, not security findings**, so none of them is owed a row in
[security.md's register](security.md#open-findings). An AI with shell access acts with the user's own
privileges, on the user's own files and the user's own loopback server; nothing in any of them crosses
a trust boundary. What they bound is how completely the licence is enforced, not who can do what.

Two more, of the same kind:

- **A licence file that exists but cannot be read is treated as unverifiable, for that moment.**
  `resolveLicenseState` re-reads `license.json` on every call, and a read error that is not ENOENT (an
  antivirus or sync-client lock: `EBUSY`, `EPERM`), an unparseable body, or a body with no `blob` all
  resolve `unverifiable` — the fix-or-reissue copy, never the purchase link, and never an unlock. A
  transient lock therefore refuses the AI only for as long as it lasts, with one side effect each: an
  SSE consumer refused in that window backs off 5 minutes before retrying, and a launcher refused at
  boot stays down until the restart chip (or an activation) brings it back. The same holds for any
  licence that becomes valid without `POST /api/license/activate` — a `license.json` copied in by
  hand, or one that starts verifying after a transient read error — and for an activation after the
  user pressed Stop (`resumeAfterLicence` leaves a user-stopped launcher alone): none of these
  reaches the launcher, so Restart is the way back. `tandem activate` from the CLI is no longer one
  of them while Tandem is running, because it goes through that route (#2205); with no Tandem
  running it writes the file directly, and the next launch reads it.
- **A local-model run that started while licensed keeps streaming after expiry.** The collaborator is
  checked per run and again at the reply's first chat write, not per token. If the licence lapses
  after that first write, the one in-flight reply finishes. If it lapses before it, the run is aborted
  and writes no chat; until then, a run that is still calling tools can go on adding comments and
  suggestions, because tool calls carry no licence check. Either way the next message is refused.
  `tests/server/local-model/collaborator-armed-licence.test.ts` runs both cases with the real gate on.

## AI surfaces — the #1346 inventory

> **The axis the surface gate is drawn on.** #1346 asked whether every AI surface could share one
> enforcement point; it could not be answered while nothing enumerated the *surfaces* (the old gated
> set was an inventory of **operations**, a different axis). This section is that enumeration, and
> since #1521 every row has its admission point. `tests/docs/ai-surface-inventory-claims.test.ts`
> derives the chat and push rows from source and checks that each choke point calls the licence
> decision, so this list cannot silently go short.

An **AI surface** is any path by which a model reads document state, writes it, or learns that it
changed. Seven exist:

| # | Surface | Admission point | Refused since #1521 |
|---|---|---|---|
| 1 | MCP over HTTP (`:3479`) | the `/mcp` handshake (`POST`/`GET` in `src/server/mcp/server.ts`) | yes — before any tool is reachable |
| 2 | MCP over stdio | `src/cli/mcp-stdio.ts` (bridge) | **inherits row 1**: relays the refusal, latches it mid-session |
| 3 | `/api` mutating twins | Express registrars | **not an AI surface** — see below |
| 4 | Chat | `appendClaudeChatMessage()`, plus `/api/channel-*`; also Tandem's switch-back line (#1123 part B, a Tandem notice, not a model's words) | yes |
| 5 | Event push / wake | `pushEvent` and `subscribe(cb, "external")` (SSE, which the channel shim and the Claude Code plugin's read; wake socket; supervisor); the wake of a Codex the user opened (`codex-wake/`) | yes; the launcher's spawn and each `codex queue` too |
| 6 | Local-model collaborator | `onEvent`, per run | yes |
| 7 | Managed ACP agent (OpenCode; Codex, dark; ADR-060) | `src/server/acp/gates.ts`, wired in `server-wiring.ts`; the `start`, `relaunch` and allow routes in `api-routes.ts` | yes — read before every spawn and every prompt, and removing the licence stops the agent. Its tools reach Tandem through row 1, and it writes chat only through `tandem_reply` (row 4) |

**Row 2 is free.** The bridge registers no handlers and forwards raw messages, so refusing at row 1
also refuses Claude Desktop and Cowork. It only needed to stop calling a licence refusal "session
lost", which is what its latch does.

**Row 3 is the browser, and correcting that removed work rather than adding it.** Every one of the
seven routes Surface B gated was, and the six that remain are, called from `src/client/` and nowhere else — `annotation-reply` and
`remove-annotation` from `panels/annotation-actions.ts` (Archive) and, since #2553, from
`editor/toolbar/highlight-remover.ts` (the highlight toggle-off and eraser), `scratchpad` from `actions/builtin.svelte.ts`, `backups/restore` from `utils/backups.ts` (the Version history),
`document/reload` from `editor/SourceView.svelte`, `external-conflict/resolve` from
`hooks/useExternalConflict.svelte.ts` (the changed-on-disk banner and its Compare window); and `POST /api/open` with `force: true` from
`client/utils/server-paths.ts`. They are the **browser's** write path, twins of an MCP tool only in
that both end at the same Y.Doc. Keyless editing is granted, so #1521 deleted their gates outright.
The genuinely AI-facing `/api` surface is the `/api/channel-*` family plus `/api/events` and
`/api/wake` — rows 4 and 5.

Worth stating plainly, because the opposite reading is available and alarming: *an unlicensed install
serves `POST /api/backups/restore` ungated.* It does, and that is correct — but for a narrower reason
than "the caller owns the document", which these routes do not establish. `annotation-reply` and
`remove-annotation` are two of the **six** routes that call neither `assertLoopbackForMutation` nor
`assertOriginAllowlisted` (the inventory in `src/server/CLAUDE.md`); what stands behind them is the **path-wide
loopback invariant** and nothing else. `backups/restore` holds `assertOriginAllowlisted` as well, to
close a simple-request CSRF. So the accurate claim is *any loopback-local process*, which is the same
trust boundary they had before — the licence gate was never what kept them safe, and removing it takes
nothing away. Their authorization posture is a separate question, tracked in
[security.md](security.md#open-findings).

**Rows 4 and 5 inverted.** Before #1521 they were open on purpose: `CTRL_ROOM` was exempt from
Surface A so chat could survive as the "read-only escape hatch", and `shouldForwardExternally` passed
`chat:message` unconditionally for the same reason. Under the amended policy chat *is* the AI
integration, so the thing once kept alive on purpose is now the thing most clearly refused. The
user's own chat writes over Hocuspocus are untouched; only Claude's side is refused.

**Row 6 lost its private copy.** `src/server/local-model/tools.ts` used to carry a third copy of the
gate on its three mutating tools — the pattern of each new AI surface discovering it was outside the
gate and growing its own check. It now has none: the collaborator refuses per run, before dispatch.

### What is *not* an AI surface

**The human's editor.** Surface A clamped Hocuspocus document rooms to read-only, which was backwards
under the amended policy — it stopped the user editing and resolving their own annotations. It is
deleted, not rewritten. `CTRL_ROOM` writes (Solo/Tandem mode, dwell, `openDocuments`) are the
browser's and stay writable.

### The choke points

The surfaces share no call path (a WebSocket upgrade, JSON-RPC dispatch, Express, and an in-process
function call cannot be routed through one interception), but each has one narrow admission point,
and those are where `aiRefusal()` is consulted:

- The MCP session handshake — rows 1 and 2 together.
- `appendClaudeChatMessage()` — every AI chat write: `tandem_reply`, `POST /api/channel-reply`, the collaborator, and the one line Tandem writes at the user's own switch of who answers chat back to Claude (`src/server/local-period-wiring.ts`, #1123 part B). That line is recorded as a Tandem notice (`chatNotice: "claude-again"`), not a model's words; it is routed through this choke point so it inherits the licence refusal, and under a refusal no line appears.
- `pushEvent` plus `subscribe(cb, "external")` — every push consumer: SSE `/api/events`, WS `/api/wake`, the supervisor's stdin. One `/api/wake` frame does not come from `pushEvent`: the `ownership` frame (#2358 PR 3b-2d, ownership), whose writer asks `aiRefusal()` itself; `tests/docs/ai-surface-inventory-claims.test.ts` derives every send and close on the wake socket from its parsed source and fails on one it does not know. Likewise one `/api/events` frame: `ownership-changed` (#2358 PR 4a, ownership), whose writer asks `aiRefusal()` itself; the same test derives every write and end on an SSE stream. The supervisor's gap and standby watches subscribe `"internal"` and read the push's own verdict (`wasForwardedExternally`), so a refused event neither owes a wake nor starts Claude for a message (#2196).
- The supervisor's spawn — the launcher's own Claude Code — and its `requestWake` and start-or-wake (ownership): `requestWake` writes to the child outside `pushEvent`, so its refusal is an admission point of its own. `tests/docs/ai-surface-inventory-claims.test.ts` derives the supervisor's turn-writing sites from its parsed source (`sendTurn` calls and references, raw `stdin.write` and `serializeUserTurn` sites, the writers of a pending wake and of a wake owed across spawns, and the references to the functions that reach a write) and fails on one it does not know. Since #2358 PR 3b-2b2 the standby watch also hands start-or-wake a user comment or thread reply that its own rule declines; start-or-wake refuses at the call (`decideRefusal()`) before anything is owed or queued, so this adds no admission point.
- The collaborator's per-run check — row 6.

That changed the per-tool cost of a new MCP tool from two licence edits to zero: a new tool is behind
the handshake by construction. The refusal copy says *unlicensed*, never *expired* or *trial ended*
(ADR-040 decision 5), and the old "reading, opening and exporting still work" promise is gone with the
per-tool gate it described — the user keeps opening, reading and exporting in the editor, and the AI
reads nothing.

## Delivery: why the email looks the way it does

The `.license` attachment's `content` is **`btoa(blob)`** — base64 of the
*file's bytes*. The blob is already base64 *text*, so it gets encoded twice.
Passing it through once yields a file containing raw `{"metadata":…}` JSON,
which the verifier rejects.

The inline copy is hard-wrapped at 72 characters and the body is pure 7-bit
ASCII. Both are delivery correctness, not style:

> A long line or a single non-ASCII byte pushes a mail transfer agent to
> re-encode the body as **quoted-printable**, which inserts a soft line break —
> an `=` at end of line. base64 reads that interior `=` as **padding** and
> silently truncates the key. The buyer gets a rejection for a key that left our
> Worker intact.

72, not 76: QP's 76-character limit *includes* the trailing `=`, so wrapping at
exactly 76 still leaves lines an encoder wants to break.

There are three independent defenses against this one failure, because it's
silent: the attachment bypasses the body entirely, the wrap and ASCII keep an
encoder from reaching for QP, and the receiving end repairs soft breaks anyway.

**What is deliberately *not* defended against:** whitespace, hard wrapping,
zero-width characters, non-breaking spaces, smart quotes, and the base64url
alphabet all decode fine — verified, and pinned by tests. Two earlier rounds of
this work proposed "hardening" against them that would have **rejected keys that
activate correctly today**.

> A cautionary note about that last one, because it's a good example of a
> confident wrong answer. An earlier draft of this document asserted that a
> licence blob can *never* contain `+` or `/`, reasoning that base64 emits them
> only from the bytes `>`, `?`, `~` and DEL at one sextet position, and that
> none of those appear in the JSON. The arithmetic is right; the premise isn't.
> The Worker's `EMAIL_SHAPE` check permits them in an address's local part — so
> a buyer at `a??~@example.com` produces a blob containing `+` or `/`. The claim
> was false and the test that "proved" it only ever ran on inputs that happened
> to avoid the issue. It doesn't matter in the end, because Node's
> decoder treats the two alphabets as equivalent regardless — but the fix was to
> assert *that*, not the unsupportable "never".

## Updates, and the endpoint that must not lie

> **Live since v1.0.** `LICENSE_UPDATE_ENDPOINT` (`src-tauri/src/lib.rs`) is
> `https://updates.tandem.ink/latest.json`, the update Worker. Before each check the desktop app
> asks its own local server for the licence state, and `resolve_update_route()` picks one of three:
>
> - **Licensed** (a key that verifies): the Worker, with the license id. That holds even when the
>   device's own copy says the update window has ended, because the Worker decides.
> - **Trial, or the grace period:** the public GitHub manifest, with no license id sent.
> - **Unlicensed** (the trial is over and no key verifies): no manifest at all, never the public one.
>   A manual check says updates are unavailable until you activate a license; the automatic check only
>   logs it. Tandem keeps running. If the local server can't answer, no manifest is used either, and
>   a manual check says that instead.
>
> Before v1.0 the const was `""`, so every build checked the public manifest
> ([#1785](https://github.com/bloknayrb/tandem/issues/1785)).

For a licensed install, the desktop updater sends only an opaque UUID (`X-Tandem-License-Id`) — never
the key or the email, and only with the check: the download comes from GitHub and
carries no id. (Tandem 1.0 to 1.6.1 also sent the id to GitHub with the download, because the
updater plugin repeats the check's headers there.) The Worker looks it up and either proxies the
signed public manifest or returns `204`.

Every rejection returns **byte-identical** bytes, so the endpoint is not an
existence oracle. It logs `{result, reason, ts}` — the reason is a closed enum
describing *our* state (`no-header`, `unknown-id`, `unparseable`, `expired`,
`revoked`, `upstream`), never the license id, so no per-customer update history
exists. `revoked` is the operator's own tombstone — a refund or a hand-run
revocation — and is deliberately the one absence that does *not* raise an alert.

That `reason` field is a handful of lines of code and it is the most important
observability in the system. See Part 3.

---

# Part 3 — The failure modes

## The silent one

```
no LICENSE_KV entry
  -> Worker returns 204
    -> tauri-plugin-updater early-returns Ok(None)
      -> the app tells the user "You're up to date."
        -> forever
```

The trap is that `build_updater()` calls `.endpoints(vec![endpoint])`, which
**replaces** the endpoint list. The public manifest is *not* a fallback. An
earlier version of the runbook stated the opposite — "the updater simply uses
the public GitHub endpoint — no error" — and that sentence is precisely the
mental model that produced the bug.

The state is reachable at least five ways: a failed entitlement write, a refund
(which revokes the entitlement while the blob still verifies forever), the
documented revocation procedure, KV eviction, and a namespace-id mismatch
between the two `wrangler.toml` files. The first two are *deliberate*, and they
now write a revocation tombstone rather than deleting the key, so the Worker can
tell the operator's own action apart from an entitlement that simply vanished.

**Detection:** the Worker POSTs an operator alert on `unknown-id` /
`unparseable`, and `[observability]` retains the log lines behind it. A `reason`
enum on its own was never a detector — nothing kept the lines and nothing
notified anyone. Both halves are live since both Workers' 2026-12-02 deploys, with
`[observability]` and `ALERT_WEBHOOK_URL` set.
**Repair:** re-`PUT` the entitlement from the ledger — it's fully derivable, so
nothing needs re-issuing.

## The one that loses sales without a trace

A failing delivery retries until Paddle gives up on it. So:

```
unverified RESEND_FROM (or a webhook secret that no longer matches,
  or an expired Paddle API key) -> every sale gets a non-2xx
    -> Paddle retries each one, 60 times over ~3 days
      -> then marks the notification "failed"
        -> and the Worker wrote NO ledger record at all
```

This is why reconciliation **enumerates from Paddle's transactions and its
notification log, not the ledger**. A ledger-rooted scan for `emailSent: false`
is structurally blind to it — those sales have no record to find. What the
Worker can do is leave a trace of two kinds:

- **A durable record.** Every event the Worker authenticated but could not
  fulfil (`dropped`), every refund or API-key event that needs a human
  (`noticed`), and every $0 order it ignored for a price it sells (below),
  writes a `notice:` key to `LEDGER_KV` before the Worker answers
  200. The alert that goes with it is best-effort; the record is what the
  operator lists, acts on and clears.
- **A daily check.** A bad signature never alerts, because anyone on the
  internet can send one and an alert per request would drain the email quota
  that delivers licenses. So a webhook secret regenerated in Paddle without the
  matching Worker secret is silent per request; a once-a-day cron in the Worker
  asks the Paddle API for failed or retrying notifications and for its
  destinations, and alerts on a failure nothing records as recovered (a replay
  leaves the original notification `failed` forever, and an operator can
  acknowledge one that will never recover), unless the Worker's own
  destination (pinned by id) is active and subscribed to completed sales, or
  if it cannot ask.

A free (100%-code) transaction for a price the Worker sells, from a buyer not
on the grandfather list (or while the list is empty), mints nothing, but it is
not silent (#2350), because that buyer may be a beta tester who checked out
with another address. It leaves a `free-unlisted` (or `free-list-empty`)
notice with ids only and sends an alert, and the daily check counts the record
until it is resolved or deleted: the Worker clears it itself when a later
replay mints, and the operator deletes it by hand otherwise. Its alerts share
one throttle slot per stage (five minutes after a delivered alert, one minute
after a failed one), so a leaked code cannot fill the operator's inbox with one
email per checkout.

Two silences remain, deliberately. A `rejected` request (no signature, a bad
one, a stale one) leaves nothing, for the reason above. And a free transaction
whose price is not one the Worker sells is `ignored` with no record and no
alert, because nobody paid and a leaked client token must not become a way to
fill the operator's inbox. (A sandbox Worker also silently ignores every buyer
not on its own test list, and every free order while its grandfather list is
empty.) Whether Paddle also deactivates a destination that keeps
failing is unverified (U5); the daily check looks for that too.

## Why alerts don't go through the thing that's broken

Operator alerts fire on `dropped` and `noticed` results, on the ignored-$0
notices, on email-stage and
Paddle-API failures, on a failed notice write, on a corrupt ledger record, on
the config stages, and from
the daily delivery check. The email-stage alert deliberately does **not** route through Resend — Resend is
what just failed — and degrades to a webhook, or is dropped with an
`alert-undeliverable` log line rather than sent down the broken path.

A non-2xx response from the alert webhook counts as a failure, not a delivery: a
retired Slack webhook 404s rather than throwing, and treating that as success
would silently swallow every alert in the one piece of code whose entire purpose
is to not be missed.

## Things that are deliberately soft

Worth stating plainly, because they look like bugs:

- **The trial clock has no anti-rollback.** Deleting `trial.json` restarts it.
  The signed license is the only hard gate; the trial is a courtesy.
- **The grace period is no stronger than the trial clock** (#2231). Deleting
  `license.json` and restoring the same bytes keeps its date; deleting
  `license-grace.json`, swapping in a different broken licence file, a clock
  set behind the recorded date, or an app-data folder Tandem cannot write to
  re-grants it, just as deleting `trial.json` re-grants a trial. #2231 asked
  that deleting Tandem's own state file must not reset the first-failure
  date; that requirement is deliberately not met (ADR-040's 2026-10-28
  amendment says why). A write failure fails open on purpose: it must never
  refuse a paying customer, and neither may a clock running behind, so a
  recorded date ahead of the clock is never overwritten.
- **A refund does not stop the software running.** It can't — activation is
  air-gapped by design. Consumer law obliges returning money, not technical
  revocability. What a full refund or a chargeback stops is updates: the Worker tombstones that
  key's update entitlement. The Worker's revoke reaches a key issued by
  hand for an order only if the operator indexed it under that order (ops
  §2a, #2733);
  one that is not indexed the operator has to tombstone, and the Worker's
  `-unmatched` notice prompts that only when the order has no ledger record of
  its own, or only a refund tombstone. A partial refund changes nothing automatically; the
  buyer keeps the license and the operator gets a notice (decided 2026-10-18).
- **Nothing counts devices or people.** `LICENSE` sets no per-key limit either,
  and customer copy states no device or person count: how a key is used is left
  to good faith (decided 2026-10-15). Checkout copy states its one
  exclusion, until a commercial SKU exists: a shared or hosted deployment (see
  *What is not built yet*).
- **In restricted mode a Claude Code with shell access can still reach Tandem
  out of band** — edit the file on disk (the watcher reloads it) or call
  Tandem's local endpoints directly. Tandem refuses the AI at its own admission
  points; it cannot refuse a process editing the user's files, and does not try
  (accepted residual, #1521).

## What is not built yet

- **A rotation that has actually run.** Since 2026-10-15 every license carries
  a `keyId` and the app trusts a list of keys, so the signing key can be
  replaced without dropping existing customers
  ([licensing-operations.md §0](licensing-operations.md#rotating-the-signing-key)).
  No rotation has been done, and the Workers runtime's id derivation is checked
  only by the sandbox order that procedure calls for.
- **A resend-my-license endpoint.** Deferred past ~25 sales; manual re-signing
  is adequate and safer at that volume, and it doesn't help the case that
  actually prompts it (mail quarantine).
- **A commercial SKU.** `issue()` hardcodes the type to `personal` (or
  `grandfathered`), so a commercial purchase would be **silently issued a
  personal licence** rather than rejected. A personal key already covers an
  employee doing their own work (`LICENSE` defines personal use as one natural
  person's), so what is unsellable today is a shared or hosted deployment, and
  checkout copy must exclude that explicitly until an SKU→type map exists.
- **Atomicity on concurrent deliveries.** Workers KV has no compare-and-swap.
  `issue()` and `revoke()` each re-read immediately before their first commit,
  which narrows the race to one KV round trip but does not close it. Every
  license a transaction mints is indexed, so a later refund revokes a double
  mint too (within the minute or so KV listing takes to catch up). Closing the
  race needs a Durable Object per order.
- **The legal documents.** The Terms of Sale, Refund Policy and Privacy
  Notice are published at [tandem.ink/terms](https://tandem.ink/terms), [/refunds](https://tandem.ink/refunds) and [/privacy](https://tandem.ink/privacy).
  [licensing-terms.md](licensing-terms.md) is the background and decision
  record behind them, and the refund decisions are in ADR-040's 2026-12-03
  amendment. No counsel is being consulted; the licensor approved them.

## Related

- [Security and licensing map](maps/security-and-licensing.md) — the rest of the licence material, and the security model it sits inside.
- [Licensing operations](licensing-operations.md) — the owner's runbook: keys, grandfathering, the Workers and the [v1.0 flag flip](licensing-operations.md#4-the-v10-flag-flip-enabling-enforcement).
- [Licence terms](licensing-terms.md) — the background and decision record behind the published Terms, Refund Policy and Privacy Notice; not legal advice.
- [ADR-040](decisions.md#adr-040-audience-and-monetization-individuals-same-canvas-moat-free-beta-to-one-time-license) — the decision this page implements, as amended.
- [Security: licensing activation](security.md#licensing-activation-v10) — the same system read as a threat surface.
- [The issuance Worker](../infra/license-issuance-worker/README.md) and [the update Worker](../infra/license-update-worker/README.md) — the two Cloudflare Workers in Part 2.
- [Glossary: licensing gate](glossary.md#licensing-gate) and [ships dark](glossary.md#ships-dark) — the short definitions.
