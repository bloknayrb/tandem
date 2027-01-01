import { API_PMD_VIEW } from "../../shared/api-paths.js";
import {
  isNumberRule,
  PMD_ASSET_ID,
  PMD_IMAGE_TYPES,
  type PmdAsset,
  type PmdViewData,
} from "../../shared/pmd/view-data.js";
import { API_BASE } from "./fileUpload.js";

/**
 * What the editor draws from an open `.pmd`'s non-body sections (style
 * breaks and number marks, form values, `lang`, image manifest), or null when the server
 * can't say. The
 * editor then draws the body without them; nothing else depends on it.
 */
export async function fetchPmdView(documentId: string): Promise<PmdViewData | null> {
  try {
    const res = await fetch(
      `${API_BASE}${API_PMD_VIEW}?documentId=${encodeURIComponent(documentId)}`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<PmdViewData>;
    if (!Array.isArray(data.breaks) || typeof data.form !== "object" || data.form === null)
      return null;
    return {
      breaks: data.breaks,
      form: data.form,
      ...(Array.isArray(data.numbers) ? { numbers: data.numbers.filter(isNumberRule) } : {}),
      ...(typeof data.lang === "string" ? { lang: data.lang } : {}),
      ...(Array.isArray(data.kept)
        ? { kept: data.kept.filter((n): n is string => typeof n === "string") }
        : {}),
      ...(data.plainNote === true ? { plainNote: true } : {}),
      assets: Array.isArray(data.assets) ? data.assets.filter(isAsset) : [],
    };
  } catch {
    return null;
  }
}

function isAsset(a: unknown): a is PmdAsset {
  const x = a as Partial<PmdAsset> | null;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.id === "string" &&
    PMD_ASSET_ID.test(x.id) &&
    typeof x.v === "string" &&
    /^[0-9a-f]{16}$/.test(x.v) &&
    (PMD_IMAGE_TYPES as readonly unknown[]).includes(x.type) &&
    Number.isInteger(x.w) &&
    Number.isInteger(x.h) &&
    (x.w as number) > 0 &&
    (x.h as number) > 0
  );
}
