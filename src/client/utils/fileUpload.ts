import { MCP_BASE_URL } from "./backend-ports";

/**
 * Origin of the Tandem server for client-side fetches. Path constants live in
 * `src/shared/api-paths.ts`; clients build URLs as `${API_BASE}${API_FOO}`.
 */
export const API_BASE = MCP_BASE_URL;

/** Encode an ArrayBuffer as base64 (safe for large files). */
export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
