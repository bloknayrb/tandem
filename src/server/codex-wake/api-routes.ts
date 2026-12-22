/**
 * `GET` and `POST /api/codex/wake`: the "wake Codex" setting.
 *
 * Tandem's own window only, for both, as for the local-model settings (#2404,
 * `models/own-window.ts`): turning this on spends the user's OpenAI plan, so a
 * page on another port of this computer must not be able to. Not refused
 * without a licence: it starts nothing, and turning it off must always work.
 */

import type { Express, Request, Response } from "express";

import {
  API_CODEX_WAKE,
  type CodexWakePostResponse,
  type CodexWakeResponse,
  ERROR_CODE_INVALID_CODEX_WAKE,
} from "../../shared/codex/contract.js";
import { isLoopback } from "../auth/middleware.js";
import { assertLoopbackForMutation } from "../integrations/api-routes.js";
import type { Handler } from "../mcp/routes/_shared.js";
import {
  mayReadOwnWindowSetting,
  type OwnWindowPolicy,
  refuseNotOwnWindow,
} from "../models/own-window.js";
import { codexWakeSetting, codexWakeStatus, lookForCodexWork } from "./index.js";

export function registerCodexWakeRoutes(
  app: Express,
  largeBody: Handler,
  mw: Handler,
  ownWindow: OwnWindowPolicy,
): void {
  app.options(API_CODEX_WAKE, mw);
  app.get(API_CODEX_WAKE, mw, (req: Request, res: Response) => {
    if (!isLoopback(req.socket.remoteAddress) || !mayReadOwnWindowSetting(ownWindow, req)) {
      refuseNotOwnWindow(res);
      return;
    }
    res.status(200).json(codexWakeStatus() satisfies CodexWakeResponse);
  });
  app.post(API_CODEX_WAKE, mw, largeBody, async (req: Request, res: Response) => {
    if (ownWindow.classify(req) === null) {
      refuseNotOwnWindow(res);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({
        error: "BAD_REQUEST",
        code: ERROR_CODE_INVALID_CODEX_WAKE,
        message: "Body must be { enabled: <boolean> }.",
      });
      return;
    }
    const persisted = await codexWakeSetting().set(enabled);
    if (codexWakeSetting().enabled()) lookForCodexWork();
    const body: CodexWakePostResponse = { ...codexWakeStatus(), persisted };
    res.status(persisted ? 200 : 500).json(body);
  });
}
