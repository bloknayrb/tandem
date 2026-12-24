/**
 * How large one document's Yjs state may get. The reasoning, with
 * measurements, is on these constants' re-export in `src/server/yjs/provider.ts`.
 * They live here because the editor enforces them too (#2618).
 */
import { MAX_FILE_SIZE } from "./constants.js";

/** Largest inbound sync frame; a browser re-sends a whole document as one. */
export const MAX_SYNC_PAYLOAD_BYTES = MAX_FILE_SIZE * 4; // 64 MiB

/** Largest whole-document state admitted at open, by a reload or by one large edit. */
export const MAX_DOCUMENT_STATE_BYTES = MAX_SYNC_PAYLOAD_BYTES - MAX_SYNC_PAYLOAD_BYTES / 16; // 60 MiB

/** Where the editor first warns that a document is getting close. */
export const WARN_DOCUMENT_STATE_BYTES = MAX_DOCUMENT_STATE_BYTES * 0.8; // 48 MiB
