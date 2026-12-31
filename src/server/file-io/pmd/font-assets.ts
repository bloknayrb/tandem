/**
 * A `.pmd`'s font assets (SPEC 2.2, LAYOUT §3.5), read for the rebuild that
 * lets Tandem's window draw with them (ADR-063 rule 5). Two steps, so the
 * cheap one can run on the shared pages worker and the costly one in a
 * one-shot worker of its own:
 *
 *  - `fontSource` reads the container's `font/ttf` and `font/otf` assets as
 *    strict base64 and names the set by a hash. Plain JavaScript, no wasm: it
 *    cannot trap, and it never decodes a face.
 *  - `rebuildFonts` decodes them, rebuilds each distinct face once
 *    (`fonts/rebuild.ts`), and names each by its source's sha256, so the same
 *    face has the same family in every layout and document and two different
 *    faces never share one.
 *
 * Every font asset is rebuilt, used or not: the record's `face` lines name
 * asset ids, and the window maps a run's face to its family by that id.
 */
import { createHash } from "node:crypto";
import { PMD_ASSET_ID } from "../../../shared/pmd/view-data.js";
import { strictBase64 } from "./assets.js";
import {
  type PmdContainer,
  type PmdSection,
  parseContainer,
  serializeContainer,
} from "./container.js";
import { FILE_FACES_MAX, FILE_FONTS_MAX_BYTES, rebuildFile } from "./fonts/rebuild.js";
import { pushAll } from "./push-all.js";

const FONT_TYPES = new Set(["font/ttf", "font/otf"]);

/** Whether the file carries any font asset, readable or not. */
export function carriesFonts(c: PmdContainer): boolean {
  return c.sections.some((s) => s.name === "asset" && FONT_TYPES.has(s.marker.split(" ")[2] ?? ""));
}

export interface FontAsset {
  id: string;
  base64: string;
}

export type FontSource =
  | { ok: true; faceSet: string; same: true }
  | { ok: true; faceSet: string; same: false; assets: FontAsset[] }
  | { ok: false; reason: string };

export interface RebuiltFonts {
  /** Each font asset's family, by asset id. */
  families: Record<string, string>;
  /** Each distinct rebuilt face once. */
  faces: { family: string; bytes: Uint8Array }[];
}

export type FontsOutcome =
  | ({ ok: true } & RebuiltFonts)
  | { ok: false; reason: string; id?: string };

/** The decoded size of strict base64 of length `n` with `pad` padding characters. */
function decodedLength(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/** A font asset section's id and base64, null when not a font, "bad" when malformed. */
function readFontAsset(section: PmdSection): FontAsset | null | "bad" {
  const parts = section.marker.split(" ");
  const [, id = "", type = ""] = parts;
  if (!FONT_TYPES.has(type)) return null;
  if (parts.length !== 4 || !PMD_ASSET_ID.test(id) || parts[3] !== "base64") return "bad";
  const base64 = strictBase64(section.lines);
  return base64 === null ? "bad" : { id, base64 };
}

/**
 * Text that changes whenever `fontSourceOf`'s answer can: every asset's marker
 * (ids and types decide which asset of an id counts) and the lines of font
 * assets only, so an image's bytes are never copied for it.
 */
export function fontAssetSignature(container: PmdContainer): string {
  const parts: string[] = [];
  for (const section of container.sections) {
    if (section.name !== "asset") continue;
    parts.push(section.marker);
    if (FONT_TYPES.has(section.marker.split(" ")[2] ?? "")) pushAll(parts, section.lines);
  }
  return parts.join("\n");
}

/**
 * The file's font assets, in file order, and the hash naming them; only the
 * hash when it equals `have` (the window already holds this set).
 */
export function fontSource(text: string, have = ""): FontSource {
  const parsed = parseContainer(text);
  if (!parsed.ok) return { ok: false, reason: "not-pmd" };
  return fontSourceOf(parsed.container, have);
}

/** `fontSource` of a container already parsed (the pages worker's, at layout time). */
export function fontSourceOf(container: PmdContainer, have = ""): FontSource {
  const assets: FontAsset[] = [];
  const seen = new Set<string>();
  const distinct = new Set<string>();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const section of container.sections) {
    if (section.name !== "asset") continue;
    // The first asset of an id is the asset, whatever its type (a repeat makes the file invalid).
    const id = section.marker.split(" ")[1] ?? "";
    if (seen.has(id)) continue;
    seen.add(id);
    const asset = readFontAsset(section);
    if (asset === null) continue;
    if (asset === "bad") return { ok: false, reason: "font-asset" };
    // The caps count distinct faces: ids that share one face are rebuilt once.
    if (!distinct.has(asset.base64)) {
      if (distinct.size === FILE_FACES_MAX) return { ok: false, reason: "file-faces" };
      distinct.add(asset.base64);
      bytes += decodedLength(asset.base64);
      if (bytes > FILE_FONTS_MAX_BYTES) return { ok: false, reason: "file-fonts-too-large" };
    }
    assets.push(asset);
    hash.update(`${asset.id}\n${asset.base64}\n`);
  }
  const faceSet = hash.digest("hex");
  if (have === faceSet) return { ok: true, faceSet, same: true };
  return { ok: true, faceSet, same: false, assets };
}

/** A face's family: `pmd-` and 59 hex digits of its source's sha256 (63 characters). */
export function familyOf(source: Uint8Array): string {
  return `pmd-${createHash("sha256").update(source).digest("hex").slice(0, 59)}`;
}

/** Every asset rebuilt, each distinct face once, or the first refusal. */
export function rebuildFonts(assets: FontAsset[], clock?: () => number): FontsOutcome {
  const families: Record<string, string> = {};
  const unique = new Map<string, Uint8Array>();
  for (const { id, base64 } of assets) {
    const source = new Uint8Array(Buffer.from(base64, "base64"));
    const family = familyOf(source);
    families[id] = family;
    if (!unique.has(family)) unique.set(family, source);
  }
  const names = [...unique.keys()];
  const r = rebuildFile([...unique.values()], names, clock);
  if (!r.ok) {
    const family = names[r.face];
    const id = family ? Object.keys(families).find((k) => families[k] === family) : undefined;
    return { ok: false, reason: r.reason, ...(id ? { id } : {}) };
  }
  return { ok: true, families, faces: names.map((family, i) => ({ family, bytes: r.faces[i] })) };
}

/** An asset's bytes as its section holds them. */
export const base64Lines = (b64: string): string[] => b64.match(/.{1,76}/g) ?? [b64];

/**
 * `text` with each font asset `faces` names replaced by those bytes, for the
 * engine to lay out with the faces the window draws (ADR-063 rule 5). Null
 * when `text` is not a container or names an asset `faces` lacks.
 */
export function withFaces(text: string, faces: Record<string, Uint8Array>): string | null {
  const parsed = parseContainer(text);
  if (!parsed.ok) return null;
  const done = new Set<string>();
  const sections = parsed.container.sections.map((section) => {
    const [, id = "", type = ""] = section.marker.split(" ");
    if (section.name !== "asset" || done.has(id)) return section;
    done.add(id);
    if (!FONT_TYPES.has(type)) return section;
    const bytes = Object.hasOwn(faces, id) ? faces[id] : undefined;
    if (!bytes) return null;
    return { ...section, lines: base64Lines(Buffer.from(bytes).toString("base64")) };
  });
  if (sections.includes(null)) return null;
  return serializeContainer({
    ...parsed.container,
    sections: sections as typeof parsed.container.sections,
  });
}
