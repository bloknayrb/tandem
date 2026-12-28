/**
 * The page-editing suite's guard: the same two checks as the ordinary E2E
 * run's (`scripts/e2e-guard.ts`), on this suite's own ports and app data.
 * Pinned by `tests/scripts/pmd-edit-6b-wiring.test.ts`.
 */
import { makeGuard } from "../../scripts/e2e-guard";
import { PMD_EDIT_APP_DATA_DIR } from "../../scripts/e2e-paths";
import { PMD_EDIT_MCP_PORT, PMD_EDIT_VITE_PORT, PMD_EDIT_WS_PORT } from "../../scripts/test-ports";

export default makeGuard({
  vitePort: PMD_EDIT_VITE_PORT,
  wsPort: PMD_EDIT_WS_PORT,
  mcpPort: PMD_EDIT_MCP_PORT,
  appDataDir: PMD_EDIT_APP_DATA_DIR,
});
