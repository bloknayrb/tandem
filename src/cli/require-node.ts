/**
 * Stops the process when Node.js is too old, on import. An entry that a user's own
 * Node starts imports this FIRST, before any other Tandem module: npm's `engines`
 * only warns, and a plugin's zip or a generated config entry never passes npm.
 *
 * tsup inlines Tandem's modules in import order, so what follows does not run. The
 * external and built-in imports are hoisted above it; those load on Node 18 and 20.
 */

import { nodeVersionError } from "./node-version.js";

const versionError = nodeVersionError(process.version);
if (versionError) {
  // stderr only: stdout is the MCP wire in two of the entries (Critical Rule 3).
  console.error(versionError);
  process.exit(1);
}
