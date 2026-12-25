// Word writes a list as a run of ordinary paragraphs, each with its marker as
// text, and says which level it is on in a `mso-list` style. Word on the web
// writes one list per item. Both become nested lists here, before ProseMirror
// reads the markup, or a pasted list arrives as "·        First".

/** `mso-list:l0 level2 lfo1`. The marker's own span says `mso-list:Ignore`. */
const WORD_ITEM = /mso-list:\s{0,9}\S{1,40}\s{1,9}level(\d+)/i;
/** Word has nine levels. */
const MAX_LEVEL = 9;
const levelOf = (text: string | null | undefined): number =>
  Math.min(Math.max(Number(text) || 1, 1), MAX_LEVEL);
const WORD_MARKER = '[style*="mso-list:Ignore" i], [style*="mso-list: Ignore" i]';
/** `1.`, `2)`, `(3)`, `1.2.`, `a.`, `iv)`: not `o`, which is a bullet. */
const NUMBERED = /^\(?(?:(?:\d+\.)*(\d+)[.)]?|[a-z]{1,5}[.)])$/i;

interface Item {
  level: number;
  ordered: boolean;
  /** The number the item shows, when it is a plain number. */
  number: number | null;
  li: Element;
}

interface OpenList {
  level: number;
  ordered: boolean;
  list: Element;
}

/** Closes the lists that `item` is not part of, and returns the one it goes in, if that is open. */
function listFor({ level, ordered, number }: Item, open: OpenList[]): OpenList | null {
  while (open.length > 0 && open[open.length - 1].level > level) open.pop();
  const top = open[open.length - 1];
  if (top?.level !== level) return null;
  // A list of the other kind, or one that counts from 1 again, is a new list.
  if (top.ordered === ordered && !(ordered && number === 1)) return top;
  open.pop();
  return null;
}

/** Puts `items` into nested lists where `before` stands. */
function buildLists(items: Item[], before: Element): void {
  const doc = before.ownerDocument;
  const open: OpenList[] = [];
  for (const item of items) {
    const { level, ordered, number, li } = item;
    let into = listFor(item, open);
    if (!into) {
      const list = doc.createElement(ordered ? "ol" : "ul");
      if (ordered && number !== null && number > 1) list.setAttribute("start", String(number));
      const parentItem = open[open.length - 1]?.list.lastElementChild;
      if (parentItem) parentItem.append(list);
      else before.before(list);
      into = { level, ordered, list };
      open.push(into);
    }
    into.list.append(li);
  }
}

/** Runs of siblings that `read` turns into list items, however much blank text is between them. */
function groupItems(members: Element[], read: (el: Element) => Item[]): void {
  const inRun = new Set(members);
  const done = new Set<Element>();
  for (const first of members) {
    if (done.has(first)) continue;
    const run: Element[] = [];
    for (let el: Element | null = first; el && inRun.has(el); el = nextBesideBlank(el)) {
      run.push(el);
      done.add(el);
    }
    buildLists(run.flatMap(read), first);
    for (const el of run) el.remove();
  }
}

/** The next element, when only blank text or a comment stands before it. */
function nextBesideBlank(el: Element): Element | null {
  let next = el.nextSibling;
  while (next && (next.nodeType === 8 || (next.nodeType === 3 && !next.textContent?.trim()))) {
    next = next.nextSibling;
  }
  return next?.nodeType === 1 ? (next as Element) : null;
}

/** Takes the marker out of a Word paragraph and returns its text. */
function takeMarker(p: Element): string {
  const span = p.querySelector(WORD_MARKER);
  const text = (span?.textContent ?? "").replace(/[\s\u00a0]+/g, "");
  span?.remove();
  return text;
}

function readWordItem(p: Element): Item[] {
  const level = levelOf(WORD_ITEM.exec(p.getAttribute("style") ?? "")?.[1]);
  const numbered = NUMBERED.exec(takeMarker(p));
  const li = p.ownerDocument.createElement("li");
  const body = p.ownerDocument.createElement("p");
  body.append(...Array.from(p.childNodes));
  li.append(body);
  return [{ level, ordered: !!numbered, number: numbered?.[1] ? Number(numbered[1]) : null, li }];
}

function readOnlineItems(wrapper: Element): Item[] {
  return Array.from(wrapper.querySelectorAll("li"), (li) => {
    const list = li.parentElement;
    const ordered = list?.tagName === "OL";
    const start = list?.querySelector("li") === li ? list.getAttribute("start") : null;
    return {
      level: levelOf(li.getAttribute("data-aria-level")),
      ordered,
      number: ordered && start ? Number(start) : null,
      li,
    };
  });
}

/** Turns the lists of Word and of Word on the web into real ones. */
export function rebuildWordLists(root: Element): void {
  const styled = Array.from(root.querySelectorAll('[style*="mso-list" i]')).filter((el) =>
    WORD_ITEM.test(el.getAttribute("style") ?? ""),
  );
  // A numbered heading stays a heading, with its number as the text it shows.
  for (const heading of styled.filter((el) => /^H[1-6]$/.test(el.tagName))) {
    const marker = takeMarker(heading);
    if (marker) heading.prepend(`${marker} `);
  }
  groupItems(
    styled.filter((el) => el.tagName === "P"),
    readWordItem,
  );

  for (const end of root.querySelectorAll(".EOP")) end.remove();
  groupItems(Array.from(root.querySelectorAll(".ListContainerWrapper")), readOnlineItems);
}
