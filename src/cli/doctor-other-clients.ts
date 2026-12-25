import { checkCodexMcpConfigOutcome } from "./doctor-codex.js";
import {
  checkOpencodeCliOutcome,
  checkOpencodeMcpConfigOutcome,
  checkOpencodePluginOutcome,
  type OpencodeDoctorOutcome,
} from "./doctor-opencode.js";

type Check = () => OpencodeDoctorOutcome | null;

/** Doctor's checks for the assistants that are not Claude, run in order. */
export async function checkOtherClients(
  run: (name: string, check: Check) => Promise<unknown>,
  mcpPort: number,
  homeOverride?: string,
): Promise<void> {
  await run("opencode-cli", () => checkOpencodeCliOutcome(homeOverride));
  await run("opencode-mcp-config", () => checkOpencodeMcpConfigOutcome(homeOverride));
  await run("opencode-plugin", () => checkOpencodePluginOutcome(mcpPort, homeOverride));
  await run("codex-mcp-config", () => checkCodexMcpConfigOutcome(mcpPort, { homeOverride }));
}
