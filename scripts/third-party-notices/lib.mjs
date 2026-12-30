/**
 * Pure helpers for scripts/third-party-notices/generate.mjs.
 *
 * Kept free of process/argv/cwd so tests/scripts/third-party-notices.test.ts
 * can drive them against a fixture tree. Every function here must be
 * deterministic: the same inputs produce byte-identical output, because the
 * notices file is regenerated on every build and a diff in it should only ever
 * mean the shipped set changed.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * A file in a package or crate root that carries licence or notice text.
 * Matches LICENSE, LICENCE.md, LICENSE-MIT, license-apache-2.0, COPYING,
 * NOTICE, COPYRIGHT and the like. Case-insensitive because the `windows`
 * crates ship lower-case names.
 */
export const LICENCE_FILE_RE =
  /^(?!.*\.(?:[cm]?[jt]sx?|json|map|d\.ts|rs|py|html?|css)$)(un)?(licen[cs]e|copying|notice|copyright)([.\-_].*)?$/i;
// (The lookahead keeps code out: a package may ship a lib/license_header.js.)

/** Code-unit comparison: `localeCompare` varies with the machine's ICU data. */
export function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** CRLF → LF, strip a BOM and trailing whitespace, so the same text dedups. */
export function normalizeText(text) {
  return text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

/**
 * The package root a bundled module came from: the LAST `node_modules/<name>`
 * (or `node_modules/@scope/<name>`) segment of its path. Not the nearest
 * package.json, because packages ship `{"type":"module"}` marker files in
 * subdirectories that carry no name or licence.
 *
 * Returns `{ root, name }`, or null when the path is not inside node_modules
 * (first-party source).
 */
export function packageRootOf(modulePath) {
  const parts = modulePath.replace(/\\/g, "/").split("/");
  const idx = parts.lastIndexOf("node_modules");
  if (idx === -1 || idx + 1 >= parts.length) return null;
  const first = parts[idx + 1];
  const nameParts = first.startsWith("@") ? parts.slice(idx + 1, idx + 3) : [first];
  if (nameParts.length === 0 || (first.startsWith("@") && nameParts.length < 2)) return null;
  return {
    root: parts.slice(0, idx + 1 + nameParts.length).join("/"),
    name: nameParts.join("/"),
  };
}

/** Licence/notice files directly in `dir`, sorted, as `{ file, text }`. */
export function readLicenceFiles(dir, extraFiles = []) {
  const names = new Set();
  for (const entry of readdirSync(dir)) {
    if (LICENCE_FILE_RE.test(entry) && statSync(join(dir, entry)).isFile()) names.add(entry);
  }
  for (const extra of extraFiles) {
    if (extra && existsSync(join(dir, extra)) && statSync(join(dir, extra)).isFile()) {
      names.add(extra.replace(/\\/g, "/"));
    }
  }
  return [...names].sort(byCodeUnit).map((file) => ({
    file,
    text: normalizeText(readFileSync(join(dir, file), "utf8")),
  }));
}

/**
 * An aggregate notices file a package ships for code it vendored, e.g.
 * @sentry/server-utils' build/THIRD-PARTY-LICENSES.txt.
 */
export const BUNDLED_NOTICES_RE = /^third[-_ ]?party[-_ ]?(licen[cs]es?|notices?)(\.(txt|md))?$/i;

/**
 * Licence files that cover code a package or crate VENDORED rather than its
 * own: an aggregate third-party notices file anywhere, a root file whose name
 * says third-party (LICENSE-THIRD-PARTY), and any licence-shaped file BELOW the
 * root (tracing-core's src/spin/LICENSE, regex-syntax's
 * src/unicode_tables/LICENSE-UNICODE, ring's third_party/fiat/LICENSE). That
 * code ships, so these texts are reproduced; they never count as the
 * component's own licence. Searched four levels deep, never into node_modules.
 */
export function findVendoredLicenceFiles(root, depth = 4, prefix = "") {
  const found = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (depth > 1 && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
        found.push(...findVendoredLicenceFiles(root, depth - 1, rel));
      }
    } else if (
      BUNDLED_NOTICES_RE.test(entry.name) ||
      (prefix === "" && /third[-_ ]?party/i.test(entry.name) && LICENCE_FILE_RE.test(entry.name)) ||
      (prefix !== "" && LICENCE_FILE_RE.test(entry.name))
    ) {
      found.push(rel);
    }
  }
  return found.sort(byCodeUnit);
}

/**
 * A component's licence texts: its root licence files plus `extraFiles`
 * (own), and every vendored licence file, marked `vendored: true`.
 */
export function readComponentTexts(root, extraFiles = []) {
  const vendored = new Set(findVendoredLicenceFiles(root));
  return readLicenceFiles(root, [...extraFiles, ...vendored]).map((t) =>
    vendored.has(t.file) ? { ...t, vendored: true } : t,
  );
}

/** Read an npm package's identity and licence material from its root. */
export function readNpmPackage(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  let license = pkg.license;
  if (license && typeof license === "object") license = license.type;
  if (!license && Array.isArray(pkg.licenses)) {
    license = pkg.licenses
      .map((l) => (typeof l === "string" ? l : l?.type))
      .filter(Boolean)
      .join(" OR ");
  }
  let repository = pkg.repository;
  if (repository && typeof repository === "object") repository = repository.url;
  return {
    name: pkg.name,
    version: pkg.version,
    license: license || "UNKNOWN",
    repository: repository || pkg.homepage || "",
    texts: readComponentTexts(root),
  };
}

// ── SPDX classification ─────────────────────────────────────────────────────

/**
 * Licences that only ask for the notice to be kept. Anything else (copyleft,
 * weak copyleft, unknown, custom) is reported for a human decision.
 */
export const PERMISSIVE = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-1-Clause",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "Python-2.0",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "Unlicense",
  "WTFPL",
  "Zlib",
]);

function tokenize(expr) {
  return expr
    .replace(/\s*\/\s*/g, " OR ") // old crates.io syntax: "MIT/Apache-2.0"
    .replace(/[()]/g, " $& ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Parse an SPDX expression into a tree of { op: "OR"|"AND", args } and
 * { id } leaves. `WITH <exception>` folds into its licence (an exception only
 * grants more), and a trailing `+` is dropped. Throws on malformed input so the
 * caller can classify it as unknown rather than guess.
 */
export function parseSpdx(expr) {
  const tokens = tokenize(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function primary() {
    const tok = next();
    if (tok === undefined) throw new Error(`unexpected end of "${expr}"`);
    if (tok === "(") {
      const inner = orExpr();
      if (next() !== ")") throw new Error(`unbalanced "${expr}"`);
      return inner;
    }
    if (tok === ")" || /^(AND|OR|WITH)$/i.test(tok))
      throw new Error(`unexpected ${tok} in "${expr}"`);
    const id = tok.replace(/\+$/, "");
    // An exception only widens the grant, so classification follows the base licence.
    if (peek() && /^WITH$/i.test(peek())) {
      next();
      if (!next()) throw new Error(`dangling WITH in "${expr}"`);
    }
    return { id };
  }
  function andExpr() {
    const args = [primary()];
    while (peek() && /^AND$/i.test(peek())) {
      next();
      args.push(primary());
    }
    return args.length === 1 ? args[0] : { op: "AND", args };
  }
  function orExpr() {
    const args = [andExpr()];
    while (peek() && /^OR$/i.test(peek())) {
      next();
      args.push(andExpr());
    }
    return args.length === 1 ? args[0] : { op: "OR", args };
  }
  const tree = orExpr();
  if (pos !== tokens.length) throw new Error(`trailing tokens in "${expr}"`);
  return tree;
}

/** True when the licensee can satisfy the expression using permissive terms only. */
function satisfiablePermissively(node) {
  if (node.id) return PERMISSIVE.has(node.id);
  if (node.op === "AND") return node.args.every(satisfiablePermissively);
  return node.args.some(satisfiablePermissively);
}

/** True when every way of satisfying the expression is permissive. */
function whollyPermissive(node) {
  if (node.id) return PERMISSIVE.has(node.id);
  return node.args.every(whollyPermissive);
}

/**
 * - "permissive": every option is permissive.
 * - "permissive-option": a dual/multi licence where a permissive choice exists
 *   (e.g. "MIT OR GPL-3.0-or-later") — still reported, marked as such.
 * - "not-allowlisted": no way to comply using only PERMISSIVE licences. That
 *   includes copyleft (MPL, LGPL, GPL) and also permissive-in-spirit licences
 *   nobody has added to the allowlist yet (CDLA-Permissive-2.0).
 * - "unknown": missing, UNLICENSED, SEE LICENSE IN, or unparseable.
 */
export function classifyLicence(expr) {
  if (!expr || /^(UNKNOWN|UNLICENSED|NONE)$/i.test(expr.trim()) || /^SEE LICEN[CS]E/i.test(expr)) {
    return "unknown";
  }
  let tree;
  try {
    tree = parseSpdx(expr);
  } catch {
    return "unknown";
  }
  if (whollyPermissive(tree)) return "permissive";
  if (satisfiablePermissively(tree)) return "permissive-option";
  return "not-allowlisted";
}

// ── Licence text presence ───────────────────────────────────────────────────

/**
 * Phrases that occur only in the FULL text of a licence, by licence family. A
 * COPYING file that just says "licensed under MIT or Apache-2.0, see
 * LICENSE-MIT" (siphasher), or a package whose only licence-shaped file is the
 * notices of code IT vendored (@sentry/server-utils), carries none of them.
 */
export const LICENCE_FINGERPRINTS = [
  // Not "permission is hereby granted": the Unicode and Boost licences say that too.
  ["mit", /to\s+deal\s+in\s+the\s+software\s+without\s+restriction/i],
  ["apache", /terms and conditions for use,? reproduction,? and distribution/i],
  ["isc", /permission to use,? copy,? modify,? and\/or distribute this software/i],
  ["bsd", /redistribution and use in source and binary forms/i],
  ["mpl", /mozilla public license,? version 2\.0/i],
  ["zlib", /provided ['‘’]as[- ]is['‘’],? without any express or implied/i],
  ["unlicense", /this is free and unencumbered software released into the public domain/i],
  ["cc0", /cc0 1\.0 universal|creative commons legal code/i],
  ["bsl", /boost software license/i],
  ["unicode", /unicode license v3|unicode,? inc\.? license agreement/i],
  ["cdla", /community data license agreement/i],
  ["blueoak", /blue oak model license/i],
  ["wtfpl", /do what the fuck you want to/i],
  ["python", /python software foundation license/i],
  // Its title and a heading of its terms, so that neither a line that names it nor CC BY-SA counts.
  [
    "cc-by",
    /^creative commons attribution 4\.0 international public license$[\s\S]*^section 3 -- license conditions\.?$/im,
  ],
];

/**
 * Which family's text satisfies an SPDX id. For an id not listed here,
 * licenceCovered accepts any full text and licenceFullyCovered accepts none.
 */
const ID_FAMILY = {
  MIT: "mit",
  "MIT-0": "mit",
  "Apache-2.0": "apache",
  ISC: "isc",
  "0BSD": "isc",
  "BSD-1-Clause": "bsd",
  "BSD-2-Clause": "bsd",
  "BSD-3-Clause": "bsd",
  "MPL-2.0": "mpl",
  Zlib: "zlib",
  Unlicense: "unlicense",
  "CC0-1.0": "cc0",
  "BSL-1.0": "bsl",
  "Unicode-3.0": "unicode",
  "Unicode-DFS-2016": "unicode",
  "CDLA-Permissive-2.0": "cdla",
  "BlueOak-1.0.0": "blueoak",
  WTFPL: "wtfpl",
  "Python-2.0": "python",
  "CC-BY-4.0": "cc-by",
};

/** Families whose full text appears in the component's OWN (non-vendored) texts. */
function ownFamilies(texts) {
  const found = new Set();
  for (const t of texts) {
    if (t.vendored) continue;
    for (const [family, re] of LICENCE_FINGERPRINTS) if (re.test(t.text)) found.add(family);
  }
  return found;
}

export function hasFullLicenceText(texts) {
  return ownFamilies(texts).size > 0;
}

/**
 * Like licenceCovered, but every OR option too. Overrides are held to this:
 * reproducing one option of "MIT OR Apache-2.0" would choose a licence on the
 * project's behalf, and that choice is the owner's, not the build's.
 */
export function licenceFullyCovered(expr, texts) {
  const families = ownFamilies(texts);
  let tree;
  try {
    tree = parseSpdx(expr);
  } catch {
    return families.size > 0;
  }
  const walk = (node) => {
    if (node.id) {
      const family = ID_FAMILY[node.id];
      // An id with no known family cannot be shown reproduced, so it fails.
      return family !== undefined && families.has(family);
    }
    return node.args.every(walk);
  };
  return walk(tree);
}

/**
 * True when the component's own texts reproduce a licence for every term the
 * expression requires: each term of an AND, at least one option of an OR.
 * "(MIT AND Zlib)" with only an MIT file is NOT covered. An unparseable or
 * unknown expression needs at least one full text.
 */
export function licenceCovered(expr, texts) {
  const families = ownFamilies(texts);
  if (families.size === 0) return false;
  let tree;
  try {
    tree = parseSpdx(expr);
  } catch {
    return true;
  }
  const walk = (node) => {
    if (node.id) {
      const family = ID_FAMILY[node.id];
      return family === undefined || families.has(family);
    }
    return node.op === "AND" ? node.args.every(walk) : node.args.some(walk);
  };
  return walk(tree);
}

// ── Rendering ───────────────────────────────────────────────────────────────

/**
 * Render one section. `key` prefixes the licence-text labels ("npm text 3"),
 * so the sections of one file never share a label. `components` are
 * `{ name, version, license, includedIn: string[], repository, texts: [{file, text}], textSource?, notes? }`.
 *
 * Licence texts are deduplicated by exact (normalised) content and numbered in
 * first-appearance order over the sorted index, so hundreds of crates carrying
 * the identical Apache-2.0 text print it once.
 */
export function renderSection(key, title, components) {
  const sorted = [...components].sort(
    (a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.version, b.version),
  );
  const textIds = new Map(); // text -> id
  const textUsers = new Map(); // id -> [label]
  const lines = [];
  lines.push("=".repeat(78));
  lines.push(`${title} (${sorted.length})`);
  lines.push("=".repeat(78));
  lines.push("");
  for (const c of sorted) {
    const label = `${c.name}@${c.version}`;
    const refs = [];
    const vendoredRefs = [];
    for (const t of c.texts) {
      if (!textIds.has(t.text)) {
        const id = `${textIds.size + 1}`;
        textIds.set(t.text, id);
        textUsers.set(id, []);
      }
      const id = textIds.get(t.text);
      const bucket = t.vendored ? vendoredRefs : refs;
      if (!refs.includes(id) && !vendoredRefs.includes(id)) {
        bucket.push(id);
        textUsers.get(id).push(label);
      }
    }
    lines.push(`${label}`);
    lines.push(`  Licence: ${c.license}`);
    if (c.includedIn?.length) lines.push(`  Included in: ${c.includedIn.join(", ")}`);
    if (c.repository) lines.push(`  Source: ${c.repository}`);
    if (c.textSource) lines.push(`  Licence text from: ${c.textSource}`);
    for (const note of c.notes ?? []) lines.push(`  Note: ${note}`);
    const fmt = (ids) => ids.map((r) => `[${key} text ${r}]`).join(", ");
    lines.push(`  Licence text: ${fmt(refs)}`);
    if (vendoredRefs.length > 0) {
      lines.push(`  Licence texts of code it vendors or compiles in: ${fmt(vendoredRefs)}`);
    }
    lines.push("");
  }
  lines.push("-".repeat(78));
  lines.push(`Licence texts for: ${title}`);
  lines.push("-".repeat(78));
  for (const [text, id] of textIds) {
    lines.push("");
    lines.push(`[${key} text ${id}] used by: ${textUsers.get(id).join(", ")}`);
    lines.push("");
    lines.push(text);
  }
  lines.push("");
  return lines.join("\n");
}

const familyKey = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The licence texts a font folder may hold, by the start of their name. */
const FONT_LICENCES = {
  OFL: { title: /SIL OPEN FONT LICENSE/i, name: "SIL Open Font License" },
  CC0: { title: /CC0 1\.0 Universal/i, name: "CC0 1.0" },
};

/**
 * What is wrong with the licences of the fonts in one shipped folder, whose
 * files are `files`. Each font needs its family's text beside it:
 * `inter-tight-latin.woff2` needs `OFL-InterTight.txt`, and
 * `NotoSerif-Bold.ttf` needs `OFL-NotoSerif.txt`. Anything but fonts, their
 * texts and `pin.json` is a problem too: nothing else looks at these folders.
 */
export function fontLicenceProblems(files, read) {
  const texts = new Map();
  const fonts = [];
  const problems = [];
  for (const f of files) {
    const text = /^(OFL|CC0)-([^/]+)\.txt$/.exec(f);
    if (text) {
      const { title, name } = FONT_LICENCES[text[1]];
      texts.set(familyKey(text[2]), f);
      if (!title.test(read(f))) problems.push(`${f} is not a ${name} text`);
    } else if (/^[^/]+\.(woff2?|ttf|otf)$/.test(f)) fonts.push(f);
    else if (f !== "pin.json") problems.push(`${f} is neither a font nor a font's licence`);
  }
  if (fonts.length === 0) problems.push("there are no fonts");
  const style = /-(?:latin(?:-ext)?|(?:Regular|Italic|Bold|BoldItalic)(?:-[A-Za-z]+)?)$/;
  for (const f of fonts) {
    const family = familyKey(f.replace(/\.[^.]+$/, "").replace(style, ""));
    if (!texts.has(family)) problems.push(`${f} has no licence text for its family beside it`);
  }
  return problems;
}

/** The licence file that ships beside the reply-sound recordings. */
export const CHIME_LICENCE_PATH = "chimes/LICENSE-VCSL.txt";

/**
 * The reply sounds (`chimes/*.wav`, CC0 recordings from the Versilian
 * Community Sample Library) ship with one licence file, which must be the CC0
 * text and must name every clip, so a WAV from any other source cannot slip
 * in under it. Returns the problems found; empty means fine.
 *
 * @param {string[]} files paths relative to the client folder, `/`-separated
 * @param {(path: string) => string} read reads one of those paths
 * @returns {string[]}
 */
export function chimeLicenceProblems(files, read) {
  const wavs = files.filter((f) => /^chimes\/[^/]+\.wav$/.test(f));
  if (wavs.length === 0) return [];
  if (!files.includes(CHIME_LICENCE_PATH))
    return [`chimes/*.wav ship without ${CHIME_LICENCE_PATH}`];
  const text = read(CHIME_LICENCE_PATH);
  const problems = [];
  if (!text.includes("CC0 1.0 Universal")) {
    problems.push(`${CHIME_LICENCE_PATH} is not a CC0 1.0 Universal text`);
  }
  // A clip is listed when a line starts with its exact file name, so a short
  // name such as `hi.wav` cannot pass as a substring of a listed one.
  const listed = new Set(text.split(/\r?\n/).map((line) => line.split(/\s/)[0]));
  for (const wav of wavs) {
    if (!listed.has(wav.slice("chimes/".length))) {
      problems.push(`${wav} is not listed in ${CHIME_LICENCE_PATH}`);
    }
  }
  return problems;
}

/**
 * Licence text for components whose published package/crate carries no FULL
 * licence text of its own. Each file is `overrides/<ecosystem>/<name>.txt`
 * (`/` in a scoped npm name becomes `+`): header lines, a `---` line, then the
 * text. Headers:
 *   Source:  where the text was copied from (required)
 *   License: the component's declared licence expression, exactly (required).
 *            The override stops applying, loudly, if a new version changes it.
 *   Note:    shown in the notices beside the component (optional; following
 *            lines that are not another header continue it)
 * Applied only when the component has no full text of its own; the override's
 * text is added to whatever partial files it does ship. An override no
 * component uses fails the build, so the set cannot rot.
 */
export function parseOverrideFile(path, label) {
  const raw = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  const sep = raw.indexOf("\n---\n");
  if (sep === -1) throw new Error(`override ${label} has no "---" separator`);
  const headers = {};
  let last = null;
  for (const line of raw.slice(0, sep).split("\n")) {
    const m = /^(Source|License|Note):\s*(.*)$/.exec(line);
    if (m) {
      last = m[1];
      headers[last] = m[2].trim();
    } else if (last === "Note" && line.trim()) {
      headers.Note += ` ${line.trim()}`;
    } else if (line.trim()) {
      throw new Error(`override ${label} has an unknown header line: ${line}`);
    }
  }
  if (!headers.Source) throw new Error(`override ${label} has no Source: line`);
  if (!headers.License) throw new Error(`override ${label} has no License: line`);
  const text = normalizeText(raw.slice(sep + 5));
  if (!hasFullLicenceText([{ text }]))
    throw new Error(`override ${label} does not contain a full licence text`);
  return { source: headers.Source, license: headers.License, note: headers.Note, text };
}

/** Every override in one ecosystem's folder, by component name. */
export function readOverrides(dir) {
  const map = new Map();
  if (!existsSync(dir)) return map;
  for (const file of readdirSync(dir).sort(byCodeUnit)) {
    if (!file.endsWith(".txt")) continue;
    map.set(file.slice(0, -4).replace(/\+/g, "/"), {
      file,
      ...parseOverrideFile(join(dir, file), `${basename(dir)}/${file}`),
      used: false,
    });
  }
  return map;
}

/**
 * `otherTargets` names components some other release target links (a
 * Windows-only crate on a Linux build): their overrides are not "unused" just
 * because this target does not.
 */
export function applyOverrides(components, overrides, ecosystem, otherTargets = new Set()) {
  const missing = [];
  for (const c of components) {
    if (licenceCovered(c.license, c.texts)) continue;
    const o = overrides.get(c.name);
    if (!o) {
      const had = c.texts.length > 0 ? `only ${c.texts.map((t) => t.file).join(", ")}` : "nothing";
      missing.push(`${c.name}@${c.version} (${c.license}) — ships ${had}`);
      continue;
    }
    if (o.license !== c.license) {
      throw new Error(
        `override ${ecosystem}/${o.file} is for licence "${o.license}", but ${c.name}@${c.version} ` +
          `declares "${c.license}". Re-check the upstream text and update the override.`,
      );
    }
    o.used = true;
    c.texts = [...c.texts, { file: `overrides/${ecosystem}/${o.file}`, text: o.text }];
    // With an override in play, EVERY option must end up reproduced: carrying
    // one text of "MIT OR Apache-2.0" would pick a licence on the owner's behalf.
    if (!licenceFullyCovered(c.license, c.texts)) {
      throw new Error(
        `with override ${ecosystem}/${o.file}, ${c.name} still lacks the text of a licence in ` +
          `"${c.license}" — reproduce every option, so the notices make no choice between them`,
      );
    }
    c.textSource = o.source;
    if (o.note) c.notes = [...(c.notes ?? []), o.note];
  }
  if (missing.length > 0) {
    throw new Error(
      `${missing.length} ${ecosystem} component(s) ship no full licence text and have no override in ` +
        `scripts/third-party-notices/overrides/${ecosystem}/:\n  ${missing.join("\n  ")}\n` +
        "Copy the text from the component's upstream repository; the file format is described at parseOverrideFile().",
    );
  }
  const unused = [...overrides.entries()]
    .filter(([name, o]) => !o.used && !otherTargets.has(name))
    .map(([, o]) => o.file);
  if (unused.length > 0) {
    throw new Error(
      `unused ${ecosystem} override(s): ${unused.join(", ")} — the component now ships its own ` +
        "licence text or no release target includes it. Delete the override.",
    );
  }
}
