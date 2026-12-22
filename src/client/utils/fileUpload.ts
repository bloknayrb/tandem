import { MCP_BASE_URL } from "./backend-ports";

/**
 * Origin of the Tandem server for client-side fetches. Path constants live in
 * `src/shared/api-paths.ts`; clients build URLs as `${API_BASE}${API_FOO}`.
 */
export const API_BASE = MCP_BASE_URL;
