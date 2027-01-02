import type { Request, Response } from "express";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";

/**
 * The gates a handler for Tandem's own window holds for itself, behind the same
 * ones in front of the body parser; true when it answered. `message` says what
 * only that window may do.
 */
export function refusedToOthers(
  req: Request,
  res: Response,
  policy: OwnWindowPolicy | undefined,
  message: string,
): boolean {
  res.setHeader("Cache-Control", "no-store");
  if (!policy || policy.classify(req) === null) {
    refuseNotOwnWindow(res, message);
    return true;
  }
  return assertLoopbackForMutation(req, res);
}
