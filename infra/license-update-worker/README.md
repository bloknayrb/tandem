# Tandem license-update Worker (L3)

License-checked auto-update endpoint. Gates access to the signed release manifest
on a valid, in-window license id. Part of the licensing system (#1116; licensing design spec §7, `docs/superpowers/specs/2026-06-18-licensing-system-design.md`).

- **Source:** `src/worker.ts` (pure `handleUpdateRequest` + default `fetch` export).
- **Tests:** `tests/server/license-update-worker.test.ts` (mock KV + mock fetch — no Cloudflare runtime needed). Run with the normal `npm test`.
- **Deploy:** owner-only. See [`docs/licensing-operations.md`](../../docs/licensing-operations.md) §3.

## How it works

1. The desktop app picks a route (`update_route` in `src-tauri/src/lib.rs`), in this order:
   1. `LICENSE_UPDATE_ENDPOINT` is empty → the public GitHub manifest, with no probe. This was the shipped state before v1.0; from v1.0 the const is `https://updates.tandem.ink/latest.json` (#1785), so this arm is unreachable in a release.
   2. Its probe of the sidecar's `GET /api/license/status` is unreachable or non-2xx → no manifest at all (`status-unavailable`).
   3. The sidecar reports the gate dark → the public manifest.
   4. A license id is present → this Worker, with an `X-Tandem-License-Id` header — whatever the device's own copy of the update window says. The Worker's KV is the authority, so an ended window is refused here, not on the device.
   5. The status is `restricted` → no manifest (`no-entitlement`).
   6. Anything else (a trial device) → the public manifest.

   [`docs/licensing-operations.md`](../../docs/licensing-operations.md) §3c and §8 describe the same routing.
2. The Worker looks the id up in the `LICENSE_KV` namespace (written by the issuance Worker on a real purchase, or out of band by `scripts/sign-license.ts`).
3. Entitled + inside the update window → it proxies `PUBLIC_LATEST_JSON_URL` (the signed manifest; the minisign signature is unchanged and still verified by the Tauri client `pubkey`). Otherwise → **HTTP 204**, byte-identical for every refusal reason — `no-header`, `unknown-id`, `unparseable`, `expired`, `revoked` and `upstream` — so the response is no existence oracle.

It logs `{ result, reason, ts }` — never the license id. `[observability]` in `wrangler.toml` retains those lines (with Cloudflare's per-request invocation record switched off, because it stores every request header, the license id included; that the retained lines carry no request metadata is a post-redeploy check in ops §8), and `sendOperatorAlert` POSTs to `ALERT_WEBHOOK_URL` on `unknown-id` and `unparseable` (#1786): to Slack, Discord (its Slack-compatible `/slack` URL: a plain Discord webhook rejects this shape) or any other host as `{"text": ...}` JSON, to `ntfy.sh` as plain text with a `Title` header (a self-hosted ntfy gets the JSON). Per isolate, a delivered alert holds its key five minutes and a failed, timed-out (5 s) or cancelled one a minute, so a lost alert is retried (#2710). Both are live since the 2026-12-02 deploy, which predates `invocation_logs = false`: until the next deploy Cloudflare also keeps each request's invocation record, header and IP included, and records already kept stay queryable until Workers Logs retention (3 days on Free, 7 on Paid) expires them. Alerting is described in [`docs/licensing-operations.md`](../../docs/licensing-operations.md) §5c and §8.

## Deploy

The tracked `wrangler.toml` holds production's live route, KV id and manifest
URL, so a redeploy is a plain deploy from a clean checkout of `master` (the
opposite of the issuance Worker, whose tracked file keeps placeholders):

```bash
# in infra/license-update-worker, from a clean checkout of master
npx wrangler@4.130.0 deploy --dry-run   # bindings: LICENSE_KV 0c83e42a…, PUBLIC_LATEST_JSON_URL
npx wrangler@4.130.0 deploy --message "<commit>: <why>"
npx wrangler@4.130.0 secret list        # ALERT_WEBHOOK_URL must be listed
```

`ALERT_WEBHOOK_URL` is a secret (`npx wrangler@4.130.0 secret put
ALERT_WEBHOOK_URL`), so a deploy leaves it alone. **Once, on the first deploy
from this file** (the Worker deployed on 2026-12-02 holds the URL as a plain
var, and a secret cannot share a var's name): deploy, which removes the var,
then `secret put ALERT_WEBHOOK_URL` with the same URL, then `secret list`.
Alerts are skipped for the seconds in between. Before that deploy, confirm the
Worker's Domains & Routes page lists `updates.tandem.ink` as a Custom domain,
or the route block conflicts with it. A fork deploying its own copy
creates its own namespace (`npx wrangler@4.130.0 kv namespace create
LICENSE_KV`) and replaces the route, the KV id and the manifest URL first.

The version is pinned deliberately, and **the reason here is not the issuance
Worker's**: this Worker is a single `src/worker.ts` with no multi-file import
graph, so it does not carry that Worker's `./crypto.js` → `crypto.ts` extension
rewrite. What applies here is the other half — the bundle shape is wrangler's,
so two deploys of identical source can differ across wrangler versions, and the
two Workers are pinned together so a deploy pair is reproducible. Do not read
the absence of a `crypto.ts` here as evidence the pin was copy-pasted in error.
To advance it,
re-run `npm view wrangler version` and update **every** pinned `wrangler@` call
together (`grep -rn 'wrangler@' docs infra`), among them `docs/licensing-operations.md`
§3, §3.5b and both §9 quick-reference rows, plus the two Worker READMEs.

The OUT-OF-BAND writer — `scripts/sign-license.ts`, via
`src/server/license/kv-store.ts` — needs `TANDEM_CF_ACCOUNT_ID`,
`TANDEM_CF_KV_NAMESPACE_ID`, and a `TANDEM_CF_KV_API_TOKEN` (scoped *Workers KV
Storage: Edit*) to populate the namespace. The issuance Worker does not: it holds
its own `LICENSE_KV` binding and never touches those vars.

## Related

- [Security and licensing map](../../docs/maps/security-and-licensing.md) — where this Worker sits among the licence and security docs.
- [Licensing operations](../../docs/licensing-operations.md) — the owner's runbook for provisioning, deploying and monitoring it ([§3](../../docs/licensing-operations.md#3-the-l3-update-endpoint-cloudflare--owner-deployed)).
- [How Tandem licensing works](../../docs/licensing-explained.md#updates-and-the-endpoint-that-must-not-lie) — why this endpoint must never answer wrongly, and what the app does with a 204.
- [The issuance Worker](../license-issuance-worker/README.md) — the sibling Worker that writes the entitlements this one reads.
