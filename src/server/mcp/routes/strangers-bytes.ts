import type { Response } from "express";

/**
 * For bytes that came with a document, which may be a stranger's: never sniffed
 * into another type, never a page of their own, never embedded by another site.
 */
export function setStrangersBytesHeaders(res: Response): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'");
  res.setHeader("X-Frame-Options", "DENY");
}
