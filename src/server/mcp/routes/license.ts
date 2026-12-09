import type { Request, Response } from "express";
import { API_LICENSE_ACTIVATE, API_LICENSE_DEACTIVATE } from "../../../shared/api-paths.js";
import {
  activationErrorMessage,
  LICENSE_REMOVE_FAILED,
  LICENSE_REMOVE_FAILED_MESSAGE,
  LICENSE_SAVED_STATE_UNREADABLE,
  LICENSE_SAVED_STATE_UNREADABLE_MESSAGE,
  type LicenseUnverifiableCode,
} from "../../../shared/license-copy.js";
import { ERROR_CODE_OWN_WINDOW_ONLY } from "../../../shared/models/contract.js";
import { isLoopback } from "../../auth/middleware.js";
import {
  assertLoopbackForMutation,
  assertOriginAllowlistedIfPresent,
} from "../../integrations/api-routes.js";
import type { Supervisor } from "../../launcher/supervisor.js";
import { LicenseActivationError, LicenseRemovalError } from "../../license/activation.js";
import {
  activateLicense,
  deactivateLicense,
  resolveLicenseState,
  resolveLiveLicenseState,
} from "../../license/license-state.js";
import type { GraceInfo, LicenseState, LicenseStatus } from "../../license/license-types.js";
import { mayUseLicenceRoutes, type OwnWindowPolicy } from "../../models/own-window.js";
import { npmCliSharesAppDataRoot, resolveAppDataDir } from "../../platform.js";

/**
 * Full status wire (Tandem's own callers only, `licenseWireFor`). `LicenseState` is a discriminated union whose
 * dark arm is `{ gateActive: false }` with NO status; the wire keeps emitting the
 * back-compat sentinel (`status:"licensed", updateWindowCurrent:true`) so the
 * Tauri updater + client (which redeclare a flat shape and ignore `status` when
 * `!gateActive`) stay byte-identical to the pre-union build. The active arms
 * serialize exactly as before (full license + licenseId on the licensed arm).
 */
export function toLicenseStatusWire(
  state: LicenseState,
  /**
   * Dark-build only: is a verifiable license already installed, and for whom?
   * Resolved separately (see `darkInstallInfo`) because the dark arm returns
   * before touching disk.
   */
  darkInstall?: DarkInstallInfo,
): Record<string, unknown> {
  if (!state.gateActive) {
    return {
      gateActive: false,
      status: "licensed",
      updateWindowCurrent: true,
      // Additive, and NOT a gate signal — `gateActive` stays false so nothing
      // gate-only renders. Without it a dark build has no way to tell a user
      // their activation worked: the pill reads "Not enforced in this version"
      // and the hint keeps saying "activate it now" whether or not they just
      // did. The README sends every beta tester's free key down exactly that path.
      licenseInstalled: darkInstall?.installed ?? false,
      ...(darkInstall?.licenseeEmail ? { licenseeEmail: darkInstall.licenseeEmail } : {}),
      // Own callers only, like the email: the one caller that can act on it is
      // Settings → License's Remove button, and removal is own-window-only too.
      ...(darkInstall?.licenseFileUnverifiable ? { licenseFileUnverifiable: true } : {}),
    };
  }
  return state;
}

/** What a dark build can say about the licence file on disk. */
export interface DarkInstallInfo {
  /** A licence is installed and would verify once the gate is on. */
  installed: boolean;
  licenseeEmail?: string;
  /**
   * A licence file IS on disk but would NOT verify (#1943 review): a beta
   * tester's key from before the 2026-10-20 key rotation, or a damaged file.
   * Not a gate signal; it lets Settings offer Remove license for it, since a
   * desktop install has no `tandem deactivate`.
   */
  licenseFileUnverifiable?: true;
}

/**
 * Does this device hold a license that WOULD verify once the gate is on?
 *
 * Re-resolves with `gateEnabled: true` — the same thing `tandem license` does
 * so a beta tester can confirm an installed license before the flip. Only
 * called on the dark path, where the client polls once and then rests, so the
 * extra file read + Ed25519 verify is not on any hot path.
 */
export function darkInstallInfo(): DarkInstallInfo {
  // `grace` stays at its default "off": a dark build never reads or writes
  // license-grace.json.
  const full = resolveLicenseState({
    appDataDir: resolveAppDataDir(),
    now: () => Date.now(),
    gateEnabled: true,
  });
  if (full.gateActive && full.status === "licensed") {
    return { installed: true, licenseeEmail: full.license.email };
  }
  if (full.gateActive && full.licenseUnverifiable !== undefined) {
    return { installed: false, licenseFileUnverifiable: true };
  }
  return { installed: false };
}

/**
 * PII-scrubbed status for every caller that is not Tandem's own (a non-loopback
 * caller, or a page on another local origin, `mayUseLicenceRoutes`) — drops
 * the licensee email and licenseId so they never reach the wire, while keeping
 * enough for the client's licence surfaces and `tandem doctor`'s licence row.
 */
export function scrubForNonLoopback(s: LicenseState): {
  gateActive: boolean;
  status: LicenseStatus;
  daysRemaining: number | undefined;
  updateWindowCurrent: boolean;
  licenseUnverifiable?: LicenseUnverifiableCode;
  licenseInstalled?: boolean;
  grace?: GraceInfo;
} {
  if (!s.gateActive) {
    return {
      gateActive: false,
      status: "licensed",
      daysRemaining: undefined,
      updateWindowCurrent: true,
      // Boolean only — the licensee EMAIL stays on the own-callers path.
      licenseInstalled: darkInstallInfo().installed,
    };
  }
  return {
    gateActive: true,
    status: s.status,
    daysRemaining: s.status === "trial" ? s.trial.daysRemaining : undefined,
    updateWindowCurrent: s.updateWindowCurrent,
    // Not PII — a closed enum describing this device's own license file, with no
    // license content, name, id or email in it. The client needs it to avoid
    // telling a license holder that their trial ended.
    licenseUnverifiable: s.status === "licensed" ? undefined : s.licenseUnverifiable,
    // Not PII either (#2231): two dates and a day count about this device's own
    // licence file. The client's grace notice and doctor's row need it.
    ...(s.status === "grace" ? { grace: s.grace } : {}),
  };
}

/**
 * The full payload plus `cliActivateEffective` (#1789, review round 1).
 *
 * Deliberately NOT inside `toLicenseStatusWire`, which stays a pure function of
 * the state it is handed; this reads the environment, so it belongs on the
 * request path. Deliberately NOT on `scrubForNonLoopback` either: a LAN caller
 * runs `tandem activate` on THEIR machine, which can never reach this server's
 * app-data root, a page on another local port is not Tandem's settings screen,
 * and the client reads a missing field as `false` — so absence is already the
 * right answer there, and adding an always-`false` key would only
 * widen the scrubbed wire.
 *
 * The full arm of all three answers goes through here so the GET and the activate response
 * cannot disagree — the client's `set()` replaces `status` wholesale with the
 * activate payload, and a missing flag there would blank the hint on the very
 * screen the user just used.
 */
function loopbackLicenseWire(state: LicenseState): Record<string, unknown> {
  return {
    ...toLicenseStatusWire(state, state.gateActive ? undefined : darkInstallInfo()),
    cliActivateEffective: npmCliSharesAppDataRoot(),
  };
}

/**
 * The licence answer for this request (#1199 dry run, 2026-12-09): the full
 * payload only for a loopback caller that is Tandem's own (`mayUseLicenceRoutes`:
 * its own window, or a caller with no `Origin` such as the desktop updater, the
 * CLI and doctor); every other caller, including a page served from another
 * local port, gets the scrubbed subset. The GET and both POST answers go
 * through here, so none of them can hand the email or the licence id to a
 * page the other two refuse.
 */
function licenseWireFor(
  req: Request,
  state: LicenseState,
  ownWindow: OwnWindowPolicy | undefined,
): Record<string, unknown> {
  if (isLoopback(req.socket.remoteAddress) && mayUseLicenceRoutes(ownWindow, req)) {
    return loopbackLicenseWire(state);
  }
  return scrubForNonLoopback(state);
}

/**
 * GET /api/license/status — current on-device license state, recomputed fresh.
 * Tandem's own callers get the full state (incl. licensee email + licenseId for
 * the updater); everyone else gets the scrubbed subset (`licenseWireFor`). It
 * checks the caller directly rather than going through the mutation-gating
 * helper (`assertLoopbackForMutation`), because it is a GET and changes nothing
 * the caller chose. It is NOT side-effect free on an armed build: the live state
 * resolver runs in `grace: "record"` mode, so the first poll that sees a
 * failing licence file writes `license-grace.json` and starts its grace clock
 * (#2231). A dark build reads and writes nothing here.
 */
export function makeGetLicenseStatusHandler(
  deps: Pick<ActivateLicenseDeps, "ownWindow"> = {},
): (req: Request, res: Response) => void {
  return (req, res) => {
    res.json(licenseWireFor(req, resolveLiveLicenseState(), deps.ownWindow));
  };
}

/**
 * The GET with no own-window policy: any request carrying an `Origin` gets the
 * scrubbed answer. Tests use it; the server registers the factory's handler.
 */
export const handleGetLicenseStatus = makeGetLicenseStatusHandler();

/**
 * The own-window refusal for activate and deactivate (#2707). The caller is on
 * this computer (it passed loopback), so "use the computer running Tandem" would
 * be false; it carries the models routes' `OWN_WINDOW_ONLY` code so a client can
 * tell this refusal from the others.
 */
function refuseLicenceNotOwnWindow(res: Response, verb: "activated" | "removed"): void {
  res.status(403).json({
    error: "FORBIDDEN",
    code: ERROR_CODE_OWN_WINDOW_ONLY,
    message: `A license can only be ${verb} from Tandem's own window (Settings → License)${
      npmCliSharesAppDataRoot()
        ? `, or with \`tandem ${verb === "activated" ? "activate" : "deactivate"}\``
        : ""
    }.`,
  });
}

export interface ActivateLicenseDeps {
  /**
   * The launcher supervisor, late-bound like every launcher route's. Optional:
   * a server without the launcher (tests, stdio) skips the resume and answers
   * exactly as before.
   */
  getSupervisor?: () => Pick<Supervisor, "resumeAfterLicence"> | null;
  /**
   * Which origins are Tandem's own window (`models/own-window.ts`). The licence
   * routes answer the email and licence id, and accept an activate or
   * deactivate, only from those, or from a caller with no `Origin` (the CLI,
   * the updater). Absent, any `Origin` is refused.
   */
  ownWindow?: OwnWindowPolicy;
}

/**
 * POST /api/license/activate — persist a signed license blob and return the
 * freshly-resolved (full) state. Body: `{ license: string }` (the signed blob).
 *
 * Gated on the origin allowlist when an Origin is present (the CLI sends none,
 * #2205), THEN loopback (same order as handleRename, #1121), THEN the
 * own-window test (`mayUseLicenceRoutes`): a license is a credential, so only
 * Tandem's own window or the CLI may install one; the allowlist alone admits a
 * page on any local port. Works
 * regardless of GATE_ENABLED — a beta tester can activate a grandfathered
 * license before the v1.0 flag-flip. `activateLicense` verifies the signature
 * and rejects unknown schema versions; a bad blob yields 400 with a generic
 * message (no signature/parse detail reaches the wire).
 *
 * A factory so the success path can resume a launcher the licence refused
 * (#1521) — the one caller of `Supervisor.resumeAfterLicence`.
 */
export function makeActivateLicenseHandler(
  deps: ActivateLicenseDeps = {},
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    // Origin allowlist when an Origin is present (the CLI sends none, #2205),
    // then loopback — with copy a buyer can act on. The default messages talk about "integration routes" and
    // TANDEM_ALLOW_UNAUTHENTICATED_LAN — internal vocabulary that reaches the
    // activation form verbatim, since the client passes `json.message` straight
    // through.
    //
    // The `tandem activate` clause is conditional on the SAME discriminant the
    // Settings hint uses (review round 2). On a desktop install the sidecar reads
    // the Tauri app-data dir while an npm-installed CLI writes `license.json`
    // under its own env-paths root, so the command prints "✓ License activated"
    // and changes nothing the app can see — the exact wrong-root no-op #1789
    // removed from the hint two functions away. `npmCliSharesAppDataRoot()` is the
    // server saying the two roots coincide; anything else, and we only say "paste
    // the key there".
    const LOCAL_ONLY =
      "A license can only be activated on the computer running Tandem. Open Tandem on that " +
      "computer and paste the key there" +
      (npmCliSharesAppDataRoot() ? ", or run `tandem activate` on it." : ".");
    if (assertOriginAllowlistedIfPresent(req, res, API_LICENSE_ACTIVATE, LOCAL_ONLY)) return;
    if (assertLoopbackForMutation(req, res, LOCAL_ONLY)) return;
    // The allowlist admits a page on ANY local port; a licence is installed
    // only from Tandem's own window or an Origin-less caller (the CLI).
    if (!mayUseLicenceRoutes(deps.ownWindow, req)) {
      refuseLicenceNotOwnWindow(res, "activated");
      return;
    }

    // This check is now the route's preflight proof for an Origin-less caller,
    // as in rotate-token.ts. A simple-request POST (text/plain, form-urlencoded,
    // multipart, no Content-Type) leaves `req.body` undefined — every parser on
    // this path is `express.json` — so it gets this 400 before `activateLicense`
    // writes anything or the launcher is resumed. Keep it ahead of both.
    const { license: rawLicense } = (req.body ?? {}) as Record<string, unknown>;
    if (!rawLicense || typeof rawLicense !== "string") {
      res.status(400).json({ error: "BAD_REQUEST", message: "license is required" });
      return;
    }

    try {
      // No normalization here — `activateLicense` does it, so the persisted bytes
      // are clean and no caller can forget.
      await activateLicense(resolveAppDataDir(), rawLicense);
    } catch (err) {
      sendActivationError(res, err);
      return;
    }

    // Resume a launcher the licence refused (#1521) — success path only, and
    // AWAITED before answering, so the spawn has cleared `lastError` before the
    // client hears "activated" (otherwise a stale "restart" chip could appear
    // whose click would relaunch over the fresh child). Deliberately OUTSIDE the
    // try above: that one maps any throw to 400 `INVALID_LICENSE`, and
    // `license.json` is already written here — `startInternal` can still throw
    // from `buildPlan` on a bad `integrations.json`, which is not the key's fault.
    try {
      await deps.getSupervisor?.()?.resumeAfterLicence();
    } catch (err) {
      console.error("[License] Activated, but resuming the launcher failed:", err);
    }

    // Re-resolve through the LIVE gate flag rather than returning
    // `activateLicense`'s result directly. That function forces
    // `gateEnabled: true` on purpose (so `tandem license` can confirm an
    // installed license while enforcement still ships dark) — but handing that
    // shape to the client poisons its store on a dark build: it would then
    // believe `gateActive` is true and render gate-only chrome, such as the
    // "your update window has ended" warning, on a build that gates nothing.
    // Same shaping as GET /api/license/status, so the two can't disagree.
    //
    // Inside a try of its own: a throw here must still reach the buyer as a
    // coded answer, never as an unhandled rejection (which Express would turn
    // into an HTML 500). Not mapped like the activation's, because license.json
    // is already written: `INVALID_LICENSE` would make the Settings form and
    // `tandem activate` report a failure for a key that was installed. Its own
    // code says "saved, restart", and the CLI reads it as installed.
    try {
      const live = resolveLiveLicenseState();
      res.json(licenseWireFor(req, live, deps.ownWindow));
    } catch (err) {
      console.error("[License] Activated, but re-reading the license state failed:", err);
      res.status(500).json({
        error: LICENSE_SAVED_STATE_UNREADABLE,
        message: LICENSE_SAVED_STATE_UNREADABLE_MESSAGE,
      });
    }
  };
}

/**
 * POST /api/license/deactivate — remove this device's licence (#1943).
 * Body: `{ confirm: true }`.
 *
 * LOCAL ONLY: deletes `license.json` and the grace record, releases no seat and
 * sends nothing anywhere. Reversible by activating the same key again, except
 * for a key that already fails its check on this build — the answer carries
 * `wasUnverifiable` so the caller can say which. Works regardless of
 * GATE_ENABLED, as activate does.
 *
 * Gates, in activate's order and for activate's reasons: the origin allowlist
 * when an Origin is present (the `tandem deactivate` CLI sends none), then
 * loopback, then the own-window test. Then a parsed JSON body with `confirm === true`, which is the
 * preflight proof for an Origin-less caller: a `text/plain` simple request
 * leaves `req.body` undefined (every parser here is `express.json`) and gets a
 * 400 before anything is deleted. That proof does not cover DNS rebinding —
 * `isHostAllowed` and the Origin refusal do (docs/security.md).
 *
 * Does not touch the launcher: a running Claude is left alone, as at trial
 * expiry (ADR-040 D1), and its next admission is decided by the live state.
 */
export function makeDeactivateLicenseHandler(
  deps: Pick<ActivateLicenseDeps, "ownWindow"> = {},
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const LOCAL_ONLY =
      "A license can only be removed on the computer running Tandem. Open Tandem on that " +
      "computer and use Settings → License there" +
      (npmCliSharesAppDataRoot() ? ", or run `tandem deactivate` on it." : ".");
    if (assertOriginAllowlistedIfPresent(req, res, API_LICENSE_DEACTIVATE, LOCAL_ONLY)) return;
    if (assertLoopbackForMutation(req, res, LOCAL_ONLY)) return;
    // As activate: a page on another local port must not remove the licence.
    if (!mayUseLicenceRoutes(deps.ownWindow, req)) {
      refuseLicenceNotOwnWindow(res, "removed");
      return;
    }

    // The preflight proof — keep it ahead of the unlink.
    const { confirm } = (req.body ?? {}) as Record<string, unknown>;
    if (confirm !== true) {
      res.status(400).json({ error: "BAD_REQUEST", message: "confirm: true is required" });
      return;
    }

    let result: Awaited<ReturnType<typeof deactivateLicense>>;
    try {
      result = await deactivateLicense(resolveAppDataDir());
    } catch (err) {
      if (!(err instanceof LicenseRemovalError)) {
        console.error("[License] Removing the license failed unexpectedly:", err);
      }
      res
        .status(500)
        .json({ error: LICENSE_REMOVE_FAILED, message: LICENSE_REMOVE_FAILED_MESSAGE });
      return;
    }

    // Same shaping as GET /api/license/status, so the client can `set()` it.
    // A throw re-reading the state still answers the removal, which happened.
    try {
      res.json({ ...result, ...licenseWireFor(req, resolveLiveLicenseState(), deps.ownWindow) });
    } catch (err) {
      console.error("[License] Removed the license, but re-reading the license state failed:", err);
      res.json(result);
    }
  };
}

/** The activate route's coded failure answer. Static per-code copy; the
 * underlying error message never reaches the wire. */
function sendActivationError(res: Response, err: unknown): void {
  const code = err instanceof LicenseActivationError ? err.code : "UNKNOWN";
  // A write failure is OUR fault, not the caller's — 500, not 400. The
  // status code is the difference between "fix your input" and "retry".
  const status = code === "WRITE_FAILED" ? 500 : 400;
  res.status(status).json({
    error: code === "WRITE_FAILED" ? "LICENSE_WRITE_FAILED" : "INVALID_LICENSE",
    message: activationErrorMessage(code),
  });
}
