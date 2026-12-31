/**
 * A Markdown document as the body of a new `.pmd`: the same words in the
 * smaller set of things a `.pmd` can hold. What it cannot is changed to the
 * nearest thing it can, and counted (`report.ts`).
 *
 * It matters more here than in a save that nothing slips through: the page
 * engine lays out a file whole or not at all, so one relative link or one tag
 * leaves the copy without a page.
 *
 * Two steps, because a picture's bytes come from the caller, who alone may read
 * files: `readMarkdown` says which pictures the text names, `placePictures`
 * puts in the ones it is given.
 */

import type {
  BlockContent,
  Blockquote,
  Definition,
  FootnoteDefinition,
  Heading,
  Image,
  Link,
  List,
  ListItem,
  Nodes,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  TableRow,
} from "mdast";
import { scanMath } from "../../../../shared/math/scan.js";
import type { CopyReport, PictureReason } from "../../../../shared/pmd/copy.js";
import { stripPositionsAndMeasureDepth } from "../../md-tree.js";
import { trimLines } from "../trim-lines.js";
import { cleanCharacters } from "./characters.js";
import { type Meta, metaValue, parseMarkdown, takeFrontMatter } from "./front-matter.js";
import { HeadingLinks, headingsOf, plainText } from "./headings.js";
import { blockHtml, inlineHtml } from "./html.js";
import { count, newReport } from "./report.js";

export interface Draft {
  tree: Root;
  meta: Meta & { title: string };
  /** Addresses of the pictures only the caller can read, each once, in order. */
  pictures: string[];
  report: CopyReport;
}

/** A picture the caller read, by the id its asset has, or why it isn't there. */
export type PictureAnswer = { id: string } | { reason: PictureReason };

const KEPT_LINK = /^(?:https?:\/\/[^/\s]|mailto:[^\s]|tel:[^\s])/i;
const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;

type Inline = PhrasingContent[];

/** Where phrasing sits: one line only in a heading or a table cell; no link inside a link. */
interface Place {
  oneLine: boolean;
  inLink: boolean;
}
const PARAGRAPH: Place = { oneLine: false, inLink: false };
const LINE: Place = { oneLine: true, inLink: false };

class Converter {
  readonly report: CopyReport;
  readonly headings: HeadingLinks;
  readonly pictures = new Set<string>();
  #definitions = new Map<string, Definition>();
  #notes = new Map<string, FootnoteDefinition>();
  /** Footnotes by the number the text's first reference gave them. */
  #cited = new Map<string, number>();
  #order: string[] = [];
  /** Each heading as converted, by the one read. */
  #written = new Map<Heading, Heading>();

  constructor(root: Root, report: CopyReport) {
    this.report = report;
    this.headings = new HeadingLinks(root);
    this.#collect(root);
  }

  /**
   * The first definition of a name is the one that counts, as in Markdown. A
   * second footnote of one name is kept as one that nothing refers to (no name
   * holds a line end), or its words would be lost.
   */
  #collect(node: Nodes): void {
    if (node.type === "definition" && !this.#definitions.has(node.identifier)) {
      this.#definitions.set(node.identifier, node);
    }
    if (node.type === "footnoteDefinition") {
      const again = this.#notes.has(node.identifier) ? `\n${this.#notes.size}` : "";
      this.#notes.set(node.identifier + again, node);
    }
    if ("children" in node) for (const c of node.children) this.#collect(c);
  }

  document(root: Root): Root {
    const children = [...this.blocks(root.children), ...this.#endNotes()];
    for (const [read, written] of this.#written) {
      const id = this.headings.givenTo(read);
      if (id) written.children = [...written.children, { type: "html", value: `{#${id}}` }];
    }
    const tree: Root = { type: "root", children };
    // `<br>` at a line's end is one break, not a break and an empty line.
    trimLines(tree);
    return tree;
  }

  /** The text of the first `#` heading, HTML's included, for a title. */
  titleIn(tree: Root): string | undefined {
    const read = new Map([...this.#written].map(([from, to]) => [to, from]));
    const texts = headingsOf(tree)
      .filter((h) => h.depth === 1)
      .map((h) => plainText(read.get(h) ?? h));
    return texts.find((text) => text.trim() !== "");
  }

  blocks(nodes: RootContent[]): RootContent[] {
    return nodes.flatMap((n) => this.#block(n));
  }

  #block(node: RootContent): RootContent[] {
    switch (node.type) {
      case "paragraph":
        return [{ type: "paragraph", children: this.#line(node.children, PARAGRAPH) }];
      case "heading": {
        const written: Heading = { ...node, children: this.#line(node.children, LINE) };
        this.#written.set(node, written);
        return [written];
      }
      case "blockquote":
        return [this.#quote(node)];
      case "list":
        return [{ ...node, children: node.children.map((item) => this.#item(item)) }];
      case "table":
        return [{ ...node, children: node.children.map((row) => this.#row(row)) }];
      case "code": {
        if (node.data?.mathFence) count(this.report, "math");
        const { lang, meta } = node;
        const value = cleanCharacters(node.value, this.report);
        return [
          { type: "code", lang: lang && this.#text(lang), meta: meta && this.#text(meta), value },
        ];
      }
      case "html":
        return this.blocks(blockHtml(node.value, this.report));
      case "thematicBreak":
        return [node];
      default:
        // Definitions and footnotes went where they are used. Nothing else is
        // a block: "the Markdown parser's nodes" in the tests has the list.
        return [];
    }
  }

  #item(node: ListItem): ListItem {
    return { ...node, children: this.blocks(node.children) as BlockContent[] };
  }

  #row(node: TableRow): TableRow {
    const children = node.children.map((c) => ({ ...c, children: this.#line(c.children, LINE) }));
    return { ...node, children };
  }

  /** `> [!NOTE]` is a kind of quote only to GitHub: anywhere else its mark is shown as text. */
  #quote(node: Blockquote): Blockquote {
    const [first, ...rest] = node.children;
    const lead = first?.type === "paragraph" ? first.children[0] : undefined;
    const m = lead?.type === "text" ? ALERT.exec(lead.value) : null;
    if (!m || lead?.type !== "text") {
      return { ...node, children: this.blocks(node.children) as BlockContent[] };
    }
    count(this.report, "alert");
    const name = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
    const label: Paragraph = {
      type: "paragraph",
      children: [{ type: "strong", children: [{ type: "text", value: name }] }],
    };
    const after = lead.value.slice(m[0].length);
    const said: Inline = (first as Paragraph).children.slice(1);
    if (after !== "") said.unshift({ ...lead, value: after });
    // The mark may stand alone, its words in the paragraphs after it.
    const lines: RootContent[] = said.length > 0 ? [{ type: "paragraph", children: said }] : [];
    return { ...node, children: [label, ...this.blocks([...lines, ...rest])] as BlockContent[] };
  }

  /** The footnotes as a numbered list after a rule, those nothing refers to last. */
  #endNotes(): RootContent[] {
    const items: ListItem[] = [];
    const write = () => {
      // A note can cite another, which takes the next number.
      while (items.length < this.#order.length) {
        const note = this.#notes.get(this.#order[items.length]);
        const children = this.blocks(note?.children ?? []) as BlockContent[];
        items.push({ type: "listItem", spread: false, children });
      }
    };
    write();
    for (const name of this.#notes.keys()) {
      if (!this.#cited.has(name)) this.#cite(name);
      write();
    }
    if (items.length === 0) return [];
    const list: List = { type: "list", ordered: true, start: 1, spread: false, children: items };
    return [{ type: "thematicBreak" }, list];
  }

  #line(nodes: Inline, place: Place): Inline {
    return inlineHtml(nodes, this.report).flatMap((n) => this.#inline(n, place));
  }

  #text(value: string): string {
    return cleanCharacters(value, this.report);
  }

  /** A link or picture by reference, with the address its definition gives. */
  #direct(node: PhrasingContent): PhrasingContent {
    if (node.type !== "linkReference" && node.type !== "imageReference") return node;
    const { url = "", title } = this.#definitions.get(node.identifier) ?? {};
    return node.type === "linkReference"
      ? { type: "link", url, title, children: node.children }
      : { type: "image", url, title, alt: node.alt };
  }

  #inline(read: PhrasingContent, place: Place): Inline {
    const node = this.#direct(read);
    switch (node.type) {
      case "text":
        return this.#words(node.value);
      case "inlineCode":
        return [{ type: "inlineCode", value: this.#text(node.value) }];
      case "break":
        return this.#break(place);
      case "emphasis":
      case "strong":
      case "delete":
        return [{ ...node, children: this.#line(node.children, place) }];
      case "link":
        return this.#link(node.url, node.title, node.children, place);
      case "image":
        return this.#image(node);
      case "footnoteReference":
        return [{ type: "text", value: this.#cite(node.identifier) }];
      default:
        return [];
    }
  }

  #words(value: string): Inline {
    if (value.includes("$")) count(this.report, "math", scanMath(value).length);
    return [{ type: "text", value: this.#text(value) }];
  }

  #break(place: Place): Inline {
    if (!place.oneLine) return [{ type: "break" }];
    count(this.report, "break");
    return [{ type: "text", value: " " }];
  }

  #cite(identifier: string): string {
    const had = this.#cited.get(identifier);
    if (had !== undefined) return `[${had}]`;
    count(this.report, "footnote");
    this.#order.push(identifier);
    this.#cited.set(identifier, this.#order.length);
    return `[${this.#order.length}]`;
  }

  #link(url: string, title: string | null | undefined, inside: Inline, place: Place): Inline {
    // Words that were all characters no page shows leave nothing to see or press.
    const children = this.#line(inside, { ...place, inLink: true }).filter(
      (n) => n.type !== "text" || n.value !== "",
    );
    // A link inside a link is no Markdown; HTML can still ask for one.
    if (place.inLink) return children;
    const address = this.#text(url).trim();
    const to = this.#target(address);
    if (to === null) return children;
    const text: Inline = children.length > 0 ? children : [{ type: "text", value: address }];
    return [{ type: "link", url: to, title: title && this.#text(title), children: text } as Link];
  }

  #target(url: string): string | null {
    if (KEPT_LINK.test(url)) return url;
    const id = url.startsWith("#") ? this.headings.idFor(url.slice(1)) : null;
    if (id) return `#${id}`;
    count(this.report, url.startsWith("#") ? "link-heading" : "link-file");
    return null;
  }

  #image({ url, title, alt }: Image): Inline {
    if (url !== "" && pictureKind(url) === "file") this.pictures.add(url);
    return [{ type: "image", url, title: title && this.#text(title), alt: this.#text(alt ?? "") }];
  }
}

/** Where a picture's address points: the web, the address itself, or a file. */
function pictureKind(url: string): "web" | "data" | "file" {
  if (/^data:/i.test(url)) return "data";
  return /^(?:https?:)?\/\//i.test(url) ? "web" : "file";
}

/**
 * `markdown`: LF line ends and no byte-order mark. `fileName`: without its
 * extension. Null when it nests past `maxDepth`, where the walks here could run
 * out of stack.
 */
export function readMarkdown(markdown: string, fileName: string, maxDepth: number): Draft | null {
  const report = newReport();
  const tree = parseMarkdown(markdown);
  if (stripPositionsAndMeasureDepth(tree) > maxDepth) return null;
  const meta = takeFrontMatter(tree, report);
  const converter = new Converter(tree, report);
  const body = converter.document(tree);
  const title =
    meta.title ?? metaValue(converter.titleIn(body) ?? "") ?? metaValue(fileName) ?? "Untitled";
  report.title = title;
  return { tree: body, meta: { ...meta, title }, pictures: [...converter.pictures], report };
}

/** The draft's tree with each picture's asset, or the words that stand for one left out. */
export function placePictures(draft: Draft, answers: ReadonlyMap<string, PictureAnswer>): Root {
  const { pictures } = draft.report;
  const clean = (text: string) => cleanCharacters(text, draft.report);
  const packed = new Set<string>();
  const left = new Map<string, PictureReason>();
  const place = (node: Image, inLink: boolean): Inline => {
    const kind = pictureKind(node.url);
    const answer: PictureAnswer =
      kind === "file" ? (answers.get(node.url) ?? { reason: "missing" }) : { reason: kind };
    if ("id" in answer) {
      packed.add(node.url);
      if (node.title) count(draft.report, "picture-title");
      return [{ type: "image", url: `asset:${answer.id}`, alt: node.alt }];
    }
    left.set(node.url, answer.reason);
    const words = node.alt || node.title || clean(pictureName(node.url, kind));
    if (node.title && words !== node.title) count(draft.report, "picture-title");
    const text: Inline = [{ type: "text", value: words }];
    if (kind !== "web" || inLink) return text;
    const url = clean(node.url.replace(/^\/\//, "https://")).trim();
    if (!KEPT_LINK.test(url)) return text;
    return [{ type: "link", url, children: text } as Link];
  };
  const walk = (node: Nodes, inLink: boolean): Nodes => {
    if (!("children" in node)) return node;
    const inside = inLink || node.type === "link";
    const children = node.children.flatMap((c): Nodes[] =>
      c.type === "image" ? place(c, inside) : [walk(c, inside)],
    );
    return { ...node, children: joinText(children) } as Nodes;
  };
  const tree = walk(draft.tree, false) as Root;
  pictures.packed = packed.size;
  pictures.left = [...left].map(([url, reason]) => ({ url: url.slice(0, 200), reason }));
  return tree;
}

/**
 * Neighbouring texts as one. A dropped link or tag leaves its words a node of
 * their own, and the writer's time goes with the square of those.
 */
function joinText(nodes: Nodes[]): Nodes[] {
  const out: Nodes[] = [];
  for (const node of nodes) {
    const last = out.at(-1);
    if (node.type === "text" && last?.type === "text") last.value += node.value;
    else out.push(node.type === "text" ? { ...node } : node);
  }
  return out;
}

/** What to call a picture with no alternative text: its file's name. */
function pictureName(url: string, kind: ReturnType<typeof pictureKind>): string {
  if (kind === "data") return "picture";
  const path = url.split(/[?#]/, 1)[0];
  return path.slice(path.lastIndexOf("/") + 1) || "picture";
}

/** Whether there is anything to put on a page. */
export function isEmpty(tree: Root): boolean {
  const shows = (n: Nodes): boolean => {
    if (n.type === "image" || n.type === "thematicBreak" || n.type === "code") return true;
    return "children" in n ? n.children.some(shows) : plainText(n).trim() !== "";
  };
  return !tree.children.some(shows);
}
