/**
 * An asset's marker line, `%PMD:asset <id> <type> <encoding>` (SPEC 2.2), read
 * in one place: every check of a stranger's bytes asks what type they are said
 * to be, and two readings of one line would let some bytes past a check.
 */
import { PMD_ASSET_ID } from "../../../shared/pmd/view-data.js";
import type { PmdSection } from "./container.js";

export interface AssetMarker {
  id: string;
  /** In small letters: the case of a media type makes no difference. */
  type: string;
  encoding: string;
  /** Three parts one space apart, and an id of the right shape. */
  wellFormed: boolean;
}

/** What a section's line says of the asset in it, or null for another section. */
export function assetMarker(section: PmdSection): AssetMarker | null {
  if (section.name !== "asset") return null;
  const parts = section.marker.split(" ");
  const [, id = "", type = "", encoding = ""] = parts;
  const wellFormed = parts.length === 4 && PMD_ASSET_ID.test(id);
  return { id, type: type.toLowerCase(), encoding, wellFormed };
}
