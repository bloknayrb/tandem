/**
 * The body parsers `/api` and `/mcp` routes name. There is no global one: each
 * POST registration names exactly one, after its Host/CORS middleware and after
 * its own-window gate if it has one, so a request those refuse is never read,
 * and a route's limit is the one written beside it (#2304). Checks a handler
 * makes for itself (`assertOriginAllowlisted`, the launcher's own-window test)
 * still come after the parse. Two routes carry a
 * parser of their own: `scratchpadJsonBody` and `windowCopyBody`.
 *
 * **A route that forgets one gets `req.body === undefined`**, not a default
 * limit. `tests/server/api-body-limit.test.ts` walks the running app and fails
 * on a POST with no parser, two parsers, or a parser ahead of its gate.
 *
 * **What a foreign page can make a route read.** An `application/json` POST from
 * another origin needs a CORS preflight, which `mw` answers without granting; a
 * `text/plain` body is not parsed by `express.json` at all. But
 * `LOCALHOST_ORIGIN_RE` admits `http://127.0.0.1` on ANY port, so a local
 * process or a page served from there can make a route buffer up to its limit.
 * That is not a new trust boundary: that origin can already open, save and
 * convert files. The limits count inflated bytes, so a compressed body cannot
 * pass one.
 */
import express from "express";

import type { Handler } from "./routes/_shared.js";

/**
 * `/api/upload` only. The browser sends whole files as JSON, and
 * `MAX_FILE_SIZE` is 16 MB; `openFromUpload` still enforces that.
 * Kept at 70 MB when the file limit fell from 50 MB (#1982): text arrives as a
 * JSON string, and escaping expands it, so a smaller parser would refuse
 * ordinary text uploads with `PAYLOAD_TOO_LARGE` instead of `FILE_TOO_LARGE`.
 * 70 MB covers a 16 MB file at up to ~4.3x: the 2x of newlines and quotes,
 * but not the 6x of a file made mostly of control
 * characters (`\u00XX`, up to 96 MB). Such a file over ~11.6 MB gets the 413
 * `PAYLOAD_TOO_LARGE`; the limit is not raised for it.
 */
export const uploadBody: Handler = express.json({ limit: "70mb" });

/**
 * The source-view commit. Its handler caps markdown at 1,000,000 UTF-8 bytes,
 * and JSON escaping can expand that up to 6x.
 */
export const reloadBody: Handler = express.json({ limit: "8mb" });

/**
 * Licence activate: the same 64 KB `rejectOversizeLicenseBody` refuses by
 * declared length, for a body that declares none.
 */
export const licenseBody: Handler = express.json({ limit: "64kb" });

/** Every other `/api` POST: ids, flags, a path, a config or a secret. */
export const smallBody: Handler = express.json({ limit: "100kb" });

/**
 * `/mcp`, any method. `inflate: false` is the MCP SDK's own setting for this
 * endpoint (`createMcpExpressApp`): a compressed body is refused with a 415.
 */
export const mcpBody: Handler = express.json({ limit: "100kb", inflate: false });
