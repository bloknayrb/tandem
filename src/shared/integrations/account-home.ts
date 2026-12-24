import { homedir, userInfo } from "node:os";

/**
 * The home folder as Codex finds it: on Windows the account's real profile,
 * whatever USERPROFILE says, elsewhere HOME.
 */
export function accountHome(): string {
  if (process.platform !== "win32") return homedir();
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}
