/**
 * The gate a `.pmd`'s PDF passes before it leaves the pages worker
 * (`pmd-pages-worker.ts`, job `pdf`): a PDF can carry actions a viewer runs
 * (a script, a launch, a file to open, a form that submits), and the engine
 * copies text from the file into it, so what it wrote is checked, not trusted.
 *
 * The file is read by `pdf-read.ts`, then walked from the trailer by ROLE: each
 * object is checked as what it is where it is reached (a page, an annotation,
 * an outline item, a structure element, a font…), against the keys that role
 * may hold. Rules go by position because the same key means different things
 * in different places: `/F` is an annotation's flags (an integer) but a file
 * specification elsewhere; `/Next` links outline items but chains actions; `/S`
 * names a structure element's role but an action's kind; `/A` is an
 * annotation's action but a structure element's attributes. Any key a role does
 * not list is refused, and every object in the file must be reached by the
 * walk, so nothing the walk did not look at is in the file.
 *
 * Links: an action may only be a `/URI` to `http://`, `https://` or a
 * `mailto:` with no `?` or `%`, written as a literal string of printable ASCII.
 * Any other target is refused and named (`PdfCheck.links`), not rewritten.
 *
 * Content, font and image streams are not parsed: their bytes come from the
 * file's own assets and reach the viewer's font and image parsers (the
 * residual named in the plan and in docs/security.md).
 */
import {
  isDict,
  type PdfDict,
  type PdfFile,
  type PdfObject,
  PdfReadError,
  type PdfValue,
  readPdf,
} from "./pdf-read.js";

export type PdfCheck =
  | { ok: true }
  /** Links to targets a PDF may not carry: up to three, as text. */
  | { ok: false; reason: "links"; links: string[] }
  | { ok: false; reason: "unreadable" };

const latin1 = new TextDecoder("latin1");

class Refuse extends Error {}
function refuse(why: string): never {
  throw new Refuse(why);
}

type Check = (v: PdfValue, w: Walker) => void;

const isName = (v: PdfValue | undefined, want?: string): boolean =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  v.t === "name" &&
  (want === undefined || v.v === want);
const isStr = (v: PdfValue | undefined): boolean =>
  typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "str";
const isRef = (v: PdfValue | undefined): boolean =>
  typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "ref";

// Value checks.
const num: Check = (v) => {
  if (typeof v !== "number") refuse("expected a number");
};
const int: Check = (v) => {
  if (typeof v !== "number" || !Number.isInteger(v)) refuse("expected an integer");
};
const bool: Check = (v) => {
  if (typeof v !== "boolean") refuse("expected a boolean");
};
const name: Check = (v) => {
  if (!isName(v)) refuse("expected a name");
};
const str: Check = (v) => {
  if (!isStr(v)) refuse("expected a string");
};
const nameOrStr: Check = (v) => {
  if (!isName(v) && !isStr(v)) refuse("expected a name or a string");
};
const nums: Check = (v) => {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "number")) refuse("expected numbers");
};
const is =
  (...names: string[]): Check =>
  (v) => {
    if (!names.some((n) => isName(v, n))) refuse(`expected one of ${names.join(", ")}`);
  };
/** Plain data only: numbers, names, strings, booleans, null, and arrays of them. */
const plain: Check = (v) => {
  if (Array.isArray(v)) {
    for (const x of v) plain(x, undefined as never);
    return;
  }
  if (typeof v === "object" && v !== null && (v.t === "dict" || v.t === "ref"))
    refuse("a dictionary or reference where plain data belongs");
};
const arrayOf =
  (each: Check): Check =>
  (v, w) => {
    if (!Array.isArray(v)) refuse("expected an array");
    for (const x of v) each(x, w);
  };
const dictOf =
  (each: Check): Check =>
  (v, w) => {
    const d = w.direct(v);
    for (const x of d.d.values()) each(x, w);
  };
/** A reference to an object checked in `role`. */
const ref =
  (role: Role): Check =>
  (v, w) => {
    if (!isRef(v)) refuse("expected a reference");
    w.visit((v as { n: number }).n, role);
  };
/**
 * A forward link in a tree or chain (page `Kids`, outline `First` and `Next`,
 * form `Fields` and `Kids`): each object may be linked to once, so no tree
 * loops back on itself.
 */
const onceRef =
  (role: Role): Check =>
  (v, w) => {
    if (!isRef(v)) refuse("expected a reference");
    w.once((v as { n: number }).n);
    w.visit((v as { n: number }).n, role);
  };
/** A dictionary given here or by reference, checked in `role`. */
const inlineOrRef =
  (role: Role): Check =>
  (v, w) => {
    if (isRef(v)) w.visit((v as { n: number }).n, role);
    else ROLES[role](v, w, undefined);
  };

type RoleCheck = (v: PdfValue, w: Walker, obj: PdfObject | undefined) => void;
type Keys = Record<string, Check>;

/** Check a dictionary against its allowed keys; `required` must be present. */
function keys(v: PdfValue, w: Walker, allowed: Keys, required: string[] = []): PdfDict {
  const d = w.direct(v);
  for (const [k, x] of d.d) {
    // Own keys only: a name such as /constructor must not reach Object.prototype.
    const check = Object.hasOwn(allowed, k) ? allowed[k] : undefined;
    if (!check) refuse(`an unexpected key /${k}`);
    check(x, w);
  }
  for (const k of required) if (!d.d.has(k)) refuse(`a missing /${k}`);
  return d;
}

function streamKeys(obj: PdfObject | undefined, allowed: Keys): Keys {
  if (!obj?.stream) refuse("expected a stream");
  return { Length: int, Filter: is("FlateDecode"), ...allowed };
}

const destination: Check = (v, w) => {
  if (isStr(v)) return; // A named destination, looked up in /Names /Dests.
  const arr = isDict(v) ? keys(v, w, { D: (x) => x }).d.get("D") : v;
  if (!Array.isArray(arr) || arr.length < 2) refuse("a bad destination");
  ref("page")(arr[0], w);
  is("XYZ", "Fit", "FitH", "FitV", "FitR", "FitB", "FitBH", "FitBV")(arr[1], w);
  for (const x of arr.slice(2))
    if (x !== null && typeof x !== "number") refuse("a bad destination");
};

const LINK_PREFIXES = ["http://", "https://", "mailto:"];

const action: Check = (v, w) => {
  const d = keys(
    v,
    w,
    { Type: is("Action"), S: is("URI", "GoTo"), URI: (x) => x, D: destination, Next: action },
    ["S"],
  );
  if (isName(d.d.get("S"), "URI")) {
    if (d.d.has("D")) refuse("a destination on a URI action");
    w.uri(d.d.get("URI"));
  } else if (d.d.has("URI") || !d.d.has("D")) refuse("a GoTo action without a destination");
};

const numberTree =
  (value: Check): Check =>
  (v, w) => {
    keys(v, w, {
      Nums: (x) => {
        if (!Array.isArray(x) || x.length % 2) refuse("a bad number tree");
        for (let i = 0; i < x.length; i += 2) {
          int(x[i], w);
          value(x[i + 1], w);
        }
      },
      Limits: nums,
    });
  };

const nameTree =
  (value: Check): Check =>
  (v, w) => {
    keys(v, w, {
      Names: (x) => {
        if (!Array.isArray(x) || x.length % 2) refuse("a bad name tree");
        for (let i = 0; i < x.length; i += 2) {
          str(x[i], w);
          value(x[i + 1], w);
        }
      },
      Limits: arrayOf(str),
    });
  };

const structKid: Check = (v, w) => {
  if (typeof v === "number") return int(v, w); // A marked-content id.
  // A child is linked to once, so the tag tree cannot loop back on itself.
  if (isRef(v)) return onceRef("structElem")(v, w);
  const d = w.direct(v);
  if (isName(d.d.get("Type"), "OBJR"))
    keys(v, w, { Type: name, Obj: ref("annot"), Pg: ref("page") }, ["Obj"]);
  else if (isName(d.d.get("Type"), "MCR"))
    keys(v, w, { Type: name, MCID: int, Pg: ref("page") }, ["MCID"]);
  else refuse("a bad structure child");
};

/** A structure element's attributes: the owners and keys the engine writes, plain values only. */
const ATTRIBUTE_KEYS: Record<string, Keys> = {
  Layout: { O: name, BBox: nums },
  Table: { O: name, Scope: is("Row", "Column", "Both"), ColSpan: int, RowSpan: int },
  List: { O: name, ListNumbering: name },
};

const attributes: Check = (v, w) => {
  const one: Check = (x) => {
    const owner = w.direct(x).d.get("O");
    const name = isName(owner) ? (owner as { v: string }).v : "";
    const allowed = Object.hasOwn(ATTRIBUTE_KEYS, name) ? ATTRIBUTE_KEYS[name] : undefined;
    if (!allowed) refuse("attributes of an unexpected owner");
    keys(x, w, allowed);
  };
  if (Array.isArray(v)) {
    for (const x of v) if (typeof x !== "number") one(x, w);
  } else one(v, w);
};

const fontFile: RoleCheck = (v, w, obj) =>
  void keys(
    v,
    w,
    streamKeys(obj, {
      Length1: int,
      Length2: int,
      Length3: int,
      Subtype: is("OpenType", "Type1C", "CIDFontType0C"),
    }),
  );

const appearance: Check = (v, w) => {
  // A form XObject, or one per state (`/Yes`, `/Off`…).
  if (isRef(v)) return ref("xobject")(v, w);
  dictOf(ref("xobject"))(v, w);
};

const ROLES = {
  catalog: (v, w) =>
    void keys(
      v,
      w,
      {
        Type: is("Catalog"),
        Pages: ref("pages"),
        PageLabels: inlineOrRef("numberTree"),
        Names: (x) => void keys(x, w, { Dests: inlineOrRef("destTree") }),
        Outlines: ref("outlines"),
        StructTreeRoot: ref("structRoot"),
        MarkInfo: (x) => void keys(x, w, { Marked: bool }),
        Lang: str,
        AcroForm: inlineOrRef("acroForm"),
        ViewerPreferences: (x) => void keys(x, w, { DisplayDocTitle: bool }),
      },
      ["Type", "Pages"],
    ),
  info: (v, w) => {
    const d = w.direct(v);
    for (const [k, x] of d.d) {
      if (
        ![
          "Title",
          "Author",
          "Subject",
          "Keywords",
          "Creator",
          "Producer",
          "CreationDate",
          "ModDate",
        ].includes(k)
      )
        refuse(`an unexpected info key /${k}`);
      str(x, w);
    }
  },
  pages: (v, w) =>
    void keys(
      v,
      w,
      {
        Type: is("Pages"),
        Count: int,
        Kids: arrayOf((x) => {
          if (!isRef(x)) refuse("a bad page");
          const n = (x as { n: number }).n;
          w.once(n);
          w.visitAny(n, ["pages", "page"]);
        }),
        Parent: ref("pages"),
      },
      ["Kids"],
    ),
  page: (v, w) =>
    void keys(
      v,
      w,
      {
        Type: is("Page"),
        Parent: ref("pages"),
        MediaBox: nums,
        CropBox: nums,
        Resources: inlineOrRef("resources"),
        Contents: (x) => (Array.isArray(x) ? arrayOf(ref("content"))(x, w) : ref("content")(x, w)),
        Annots: arrayOf(ref("annot")),
        StructParents: int,
        Tabs: is("S", "R", "C"),
      },
      ["Type"],
    ),
  resources: (v, w) =>
    void keys(v, w, {
      Font: dictOf(ref("font")),
      XObject: dictOf(ref("xobject")),
      ExtGState: dictOf(inlineOrRef("extGState")),
      ProcSet: arrayOf(name),
      ColorSpace: dictOf(plain),
    }),
  extGState: (v, w) => void keys(v, w, { Type: is("ExtGState"), CA: num, ca: num }),
  content: (v, w, obj) => void keys(v, w, streamKeys(obj, {})),
  plainStream: (v, w, obj) => void keys(v, w, streamKeys(obj, {})),
  font: (v, w) => {
    const d = w.direct(v);
    const sub = d.d.get("Subtype");
    if (isName(sub, "Type0"))
      keys(v, w, {
        Type: is("Font"),
        Subtype: name,
        BaseFont: name,
        Encoding: is("Identity-H", "Identity-V"),
        DescendantFonts: arrayOf(ref("cidFont")),
        ToUnicode: ref("plainStream"),
      });
    else if (isName(sub, "Type1"))
      keys(v, w, {
        Type: is("Font"),
        Subtype: name,
        BaseFont: name,
        Encoding: is("WinAnsiEncoding"),
        Name: name,
      });
    else refuse("an unexpected font type");
  },
  cidFont: (v, w) =>
    void keys(v, w, {
      Type: is("Font"),
      Subtype: is("CIDFontType2", "CIDFontType0"),
      BaseFont: name,
      CIDSystemInfo: (x) => void keys(x, w, { Registry: str, Ordering: str, Supplement: int }),
      FontDescriptor: ref("fontDescriptor"),
      DW: num,
      W: plain,
      CIDToGIDMap: (x) => (isRef(x) ? ref("plainStream")(x, w) : is("Identity")(x, w)),
    }),
  fontDescriptor: (v, w) =>
    void keys(v, w, {
      Type: is("FontDescriptor"),
      FontName: name,
      Flags: int,
      FontBBox: nums,
      ItalicAngle: num,
      Ascent: num,
      Descent: num,
      CapHeight: num,
      XHeight: num,
      StemV: num,
      FontFile2: ref("fontFile"),
      FontFile3: ref("fontFile"),
    }),
  fontFile,
  xobject: (v, w, obj) => {
    const d = w.direct(v);
    if (isName(d.d.get("Subtype"), "Form"))
      keys(
        v,
        w,
        streamKeys(obj, {
          Type: is("XObject"),
          Subtype: name,
          BBox: nums,
          Matrix: nums,
          Resources: inlineOrRef("resources"),
        }),
      );
    else if (isName(d.d.get("Subtype"), "Image")) {
      const filter = d.d.get("Filter");
      keys(v, w, {
        ...streamKeys(obj, {}),
        Type: is("XObject"),
        Subtype: name,
        Width: int,
        Height: int,
        ColorSpace: (x) => {
          if (isName(x)) return is("DeviceRGB", "DeviceGray", "DeviceCMYK")(x, w);
          if (!Array.isArray(x) || !isName(x[0], "Indexed")) refuse("an unexpected colour space");
          is("DeviceRGB", "DeviceGray", "DeviceCMYK")(x[1], w);
          int(x[2], w);
          if (isRef(x[3])) ref("plainStream")(x[3], w);
          else str(x[3], w);
          if (x.length !== 4) refuse("an unexpected colour space");
        },
        BitsPerComponent: int,
        Filter: is("FlateDecode", "DCTDecode"),
        DecodeParms: (x) => {
          if (!isName(filter, "FlateDecode")) refuse("parameters on a filter that takes none");
          keys(x, w, { Predictor: int, Colors: int, BitsPerComponent: int, Columns: int });
        },
        SMask: ref("xobject"),
        // A colour-key mask (one see-through colour), never a stencil reference.
        Mask: (x) => {
          nums(x, w);
          if ((x as number[]).length % 2) refuse("a bad colour-key mask");
        },
        Decode: nums,
      });
    } else refuse("an unexpected XObject");
  },
  annot: (v, w) => {
    const d = w.direct(v);
    const sub = d.d.get("Subtype");
    if (isName(sub, "Link")) {
      keys(v, w, {
        Type: is("Annot"),
        Subtype: name,
        Rect: nums,
        Border: nums,
        F: int,
        Dest: destination,
        A: action,
        Contents: str,
        StructParent: int,
      });
    } else if (isName(sub, "Widget")) {
      keys(v, w, { ...FIELD_KEYS(w), ...WIDGET_KEYS(w) });
    } else if (sub === undefined) {
      // A form field with widgets under it (a set of radio buttons).
      keys(v, w, { ...FIELD_KEYS(w), Kids: arrayOf(onceRef("annot")) });
    } else refuse("an annotation of a kind a PDF from Tandem may not carry");
  },
  acroForm: (v, w) =>
    void keys(v, w, {
      Fields: arrayOf(onceRef("annot")),
      DR: (x) => void keys(x, w, { Font: dictOf(ref("font")) }),
      DA: str,
      NeedAppearances: bool,
    }),
  outlines: (v, w) =>
    void keys(v, w, {
      Type: is("Outlines"),
      First: onceRef("outlineItem"),
      Last: ref("outlineItem"),
      Count: int,
    }),
  outlineItem: (v, w) =>
    void keys(v, w, {
      Title: str,
      Parent: (x) =>
        isRef(x)
          ? w.visitAny((x as { n: number }).n, ["outlines", "outlineItem"])
          : refuse("a bad parent"),
      Dest: destination,
      A: action,
      First: onceRef("outlineItem"),
      Last: ref("outlineItem"),
      Next: onceRef("outlineItem"),
      Prev: ref("outlineItem"),
      Count: int,
    }),
  numberTree: (v, w) => numberTree((x) => w.labelOrParent(x))(v, w),
  destTree: (v, w) => nameTree(destination)(v, w),
  structRoot: (v, w) =>
    void keys(v, w, {
      Type: is("StructTreeRoot"),
      K: (x) => (Array.isArray(x) ? arrayOf(structKid)(x, w) : structKid(x, w)),
      ParentTree: inlineOrRef("parentTree"),
      ParentTreeNextKey: int,
      RoleMap: dictOf(name),
    }),
  parentTree: (v, w) =>
    numberTree((x) => {
      if (x === null) return;
      if (Array.isArray(x)) {
        for (const y of x) if (y !== null) ref("structElem")(y, w);
      } else ref("structElem")(x, w);
    })(v, w),
  structElem: (v, w) =>
    void keys(
      v,
      w,
      {
        Type: is("StructElem"),
        S: name,
        P: (x) =>
          isRef(x)
            ? w.visitAny((x as { n: number }).n, ["structRoot", "structElem"])
            : refuse("a bad parent"),
        Pg: ref("page"),
        K: (x) => (Array.isArray(x) ? arrayOf(structKid)(x, w) : structKid(x, w)),
        A: attributes,
        Alt: str,
        ActualText: str,
        Lang: str,
        T: str,
        ID: str,
        E: str,
      },
      ["S"],
    ),
} satisfies Record<string, RoleCheck>;

type Role = keyof typeof ROLES;

function FIELD_KEYS(_w: Walker): Keys {
  return {
    FT: is("Tx", "Btn", "Ch"),
    T: str,
    TU: str,
    TM: str,
    V: nameOrStr,
    DV: nameOrStr,
    Ff: int,
    DA: str,
    Q: int,
    MaxLen: int,
    Opt: plain,
    Parent: ref("annot"),
    Kids: arrayOf(onceRef("annot")),
  };
}

function WIDGET_KEYS(w: Walker): Keys {
  return {
    Type: is("Annot"),
    Subtype: name,
    Rect: nums,
    F: int,
    P: ref("page"),
    StructParent: int,
    AP: (x) => void keys(x, w, { N: appearance, D: appearance }),
    AS: name,
    MK: (x) => void keys(x, w, { CA: str, BG: nums, BC: nums }),
    Border: nums,
    BS: (x) => void keys(x, w, { W: num, S: name }),
    H: name,
  };
}

class Walker {
  readonly roles = new Map<number, Role>();
  /** The first refused links, as shown to the user, and how many were refused in all. */
  readonly badLinks: string[] = [];
  badLinkCount = 0;
  #pending: [number, Role][] = [];
  readonly #linked = new Set<number>();

  once(n: number): void {
    if (this.#linked.has(n)) refuse(`object ${n} is linked to twice`);
    this.#linked.add(n);
  }

  constructor(readonly file: PdfFile) {}

  /** A value as a dictionary: references are not followed here. */
  direct(v: PdfValue): PdfDict {
    if (!isDict(v)) refuse("expected a dictionary");
    return v;
  }

  visit(n: number, role: Role): void {
    const had = this.roles.get(n);
    if (had === role) return;
    if (had !== undefined) refuse(`object ${n} reached as ${had} and as ${role}`);
    if (!this.file.objects.has(n) || this.file.structural.has(n))
      refuse(`a reference to object ${n}`);
    this.roles.set(n, role);
    this.#pending.push([n, role]);
  }

  /** A reference that may be any one of `roles`, chosen by what it was already reached as. */
  visitAny(n: number, roles: Role[]): void {
    const had = this.roles.get(n);
    if (had !== undefined && roles.includes(had)) return;
    // The object will be reached in its own role elsewhere; check it as the first.
    const obj = this.file.objects.get(n);
    if (!obj) refuse(`a reference to object ${n}`);
    const t = isDict(obj.value) ? obj.value.d.get("Type") : undefined;
    const pick =
      roles.find(
        (r) =>
          (r === "outlines" && isName(t, "Outlines")) ||
          (r === "pages" && isName(t, "Pages")) ||
          (r === "structRoot" && isName(t, "StructTreeRoot")),
      ) ?? roles[roles.length - 1];
    this.visit(n, pick);
  }

  /** In a page-label number tree, each value is a label dictionary. */
  labelOrParent(x: PdfValue): void {
    keys(x, this, { Type: is("PageLabel"), S: is("D", "R", "r", "A", "a"), P: str, St: int });
  }

  uri(v: PdfValue | undefined): void {
    if (!isStr(v)) refuse("a link that is not a string");
    const s = v as { b: Uint8Array; hex: boolean };
    const text = latin1.decode(s.b);
    if (!s.hex && s.b.every((c) => c >= 0x21 && c <= 0x7e) && allowedLink(text)) return;
    if (++this.badLinkCount <= 3) this.badLinks.push(printable(text) || "(empty link)");
  }

  run(): void {
    const root = this.file.trailer.d.get("Root");
    const info = this.file.trailer.d.get("Info");
    ref("catalog")(root as PdfValue, this);
    // The page tree's root is linked to from the catalog, so a Kids entry naming it is a loop.
    const pages = this.file.objects.get((root as { n: number }).n)?.value;
    const top = isDict(pages) ? pages.d.get("Pages") : undefined;
    if (isRef(top)) this.once((top as { n: number }).n);
    if (info !== undefined) ref("info")(info, this);
    // In the order reached, so refused links are named in document order.
    for (let i = 0; i < this.#pending.length; i++) {
      const [n, role] = this.#pending[i];
      const obj = this.file.objects.get(n) as PdfObject;
      (ROLES[role] as RoleCheck)(obj.value, this, obj);
    }
    for (const n of this.file.objects.keys())
      if (!this.roles.has(n) && !this.file.structural.has(n)) refuse(`object ${n} is not reached`);
  }
}

export function allowedLink(text: string): boolean {
  const lower = text.toLowerCase();
  const prefix = LINK_PREFIXES.find((p) => lower.startsWith(p));
  if (!prefix) return false;
  const rest = text.slice(prefix.length);
  if (prefix === "mailto:") return rest.length > 0 && !/[?%]/.test(rest);
  // A host must follow: `https:///x` and `https://` alone are refused.
  return /^[A-Za-z0-9[]/.test(rest);
}

function printable(text: string): string {
  const t = text.replace(/[^\x20-\x7e]/g, "?");
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** Check a PDF from the engine. Never throws. */
export function checkPdf(bytes: Uint8Array): PdfCheck {
  try {
    const walker = new Walker(readPdf(bytes));
    walker.run();
    if (walker.badLinkCount) return { ok: false, reason: "links", links: walker.badLinks };
    return { ok: true };
  } catch (err) {
    if (err instanceof PdfReadError || err instanceof Refuse) {
      checkPdf.lastWhy = err.message;
      return { ok: false, reason: "unreadable" };
    }
    throw err;
  }
}
/** Why the last refusal was given, for tests and the log; never shown to the user. */
checkPdf.lastWhy = "";
