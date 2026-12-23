/**
 * Saving and deleting a local model's API key (#2778).
 *
 * Always through the server, on the desktop too: the server is what sends the
 * key, and it cannot read what the desktop shell puts in the OS keychain. No
 * request here reads a key back; there is no route that would.
 */
import { apiModelsSecretPath } from "../../shared/integrations/contract.js";
import {
  ERROR_CODE_OWN_WINDOW_ONLY,
  OWN_WINDOW_ONLY_MESSAGE,
} from "../../shared/models/contract.js";
import { isTauriRuntime } from "../cowork/cowork-helpers.js";
import { createTauriKeychainBackend } from "../keychain/keychain-backend.js";
import { API_BASE } from "../utils/fileUpload.js";
import { noteModelsWriteRefused } from "./write-refusal.js";

export const KEY_SAVE_FAILED = "Tandem could not save the API key, so nothing was changed.";
export const KEY_DELETE_FAILED =
  "The change was saved, but Tandem could not delete the old API key from this computer.";

/** Save `secret` under `ref`, to be sent to `endpoint`'s server only. Throws an
 *  error whose message can be shown and never holds the key. */
export async function saveLocalModelKey(
  ref: string,
  secret: string,
  endpoint: string | undefined,
): Promise<void> {
  const res = await fetch(`${API_BASE}${apiModelsSecretPath(ref)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, endpoint }),
  }).catch(() => null);
  if (res?.ok) return;
  const body = (await res?.json().catch(() => null)) as { code?: string } | null | undefined;
  if (res?.status === 403 && body?.code === ERROR_CODE_OWN_WINDOW_ONLY) {
    noteModelsWriteRefused();
    throw new Error(OWN_WINDOW_ONLY_MESSAGE);
  }
  throw new Error(KEY_SAVE_FAILED);
}

/** Delete the key under `ref`. False when the server could not. On the desktop
 *  the OS keychain is cleared too: a cloud entry's old key was saved there. */
export async function deleteModelKey(ref: string): Promise<boolean> {
  if (isTauriRuntime()) await createTauriKeychainBackend().delete(ref);
  const res = await fetch(`${API_BASE}${apiModelsSecretPath(ref)}`, { method: "DELETE" }).catch(
    () => null,
  );
  return res?.ok === true;
}
