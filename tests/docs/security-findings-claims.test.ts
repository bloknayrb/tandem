import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeMdFiles } from "./claude-md-files.js";

/**
 * `CLAUDE.md` states a COUNT of open security findings and then enumerates
 * them; `docs/security.md` is their tracked home. Nothing checked that the two
 * agreed, and on 2026-08-28 they drifted in the way that costs the most: both
 * files listed #1420 as open when its tracker issue had been closed a week
 * earlier, so a session reading either one inherited a wrong posture and the
 * count was off by one in the direction that looks more careful, not less.
 *
 * **What this pins, and what it deliberately does not.** It pins the two docs
 * against EACH OTHER: the count word matches the enumeration, every finding
 * CLAUDE.md calls open has an entry in the register, and nothing the register
 * marks as not-counted is being counted. It cannot pin either against GitHub —
 * a unit test has no tracker — so doc-versus-tracker drift, which is exactly
 * what happened with #1420, stays human review. `docs/security.md` records the
 * date of the last reconciliation for that reason, and this file asserts the
 * marker is present so the review has somewhere to land; it cannot tell you
 * whether the date is stale. Do not read a green run here as "the findings list
 * is correct" — only as "the two files still say the same thing."
 */

const REPO_ROOT = join(__dirname, "../..");
const CLAUDE_MD = readFileSync(join(REPO_ROOT, "CLAUDE.md"), "utf-8");
const SECURITY_MD = readFileSync(join(REPO_ROOT, "docs/security.md"), "utf-8");

const NUMBER_WORDS = [
  "Zero",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
  "Twenty",
  "Twenty-one",
  "Twenty-two",
  "Twenty-three",
  "Twenty-four",
  "Twenty-five",
];

/**
 * Issue references at parenthetical depth zero.
 *
 * Depth matters and a bare `/#\d+/` scan is wrong here: every enumerated
 * finding carries a parenthetical that cites OTHER issues as context (#1292
 * cites #1340, #1609 cites #1417). Those are references, not members, and
 * counting them would make the count assertion fail against a correct doc.
 */
function issueRefsAtTopLevel(passage: string): number[] {
  const refs: number[] = [];
  let depth = 0;
  const text = blankCodeSpans(passage);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "#" && depth === 0) {
      const m = /^#(\d+)/.exec(text.slice(i));
      if (m) refs.push(Number(m[1]));
    }
  }
  return [...new Set(refs)];
}

/**
 * Replace the contents of backtick code spans with spaces, preserving length.
 *
 * A single unbalanced paren inside a code span — `stripOwnedFields(extras` —
 * pins the depth counter above zero for the rest of the passage and silently
 * drops every remaining finding. This repo's prose quotes partial calls
 * constantly, so that is a live hazard rather than a theoretical one; it was
 * demonstrated against this parser, not imagined. Blanking rather than deleting
 * keeps every offset intact, so nothing downstream shifts.
 */
function blankCodeSpans(text: string): string {
  return text.replace(/`[^`]*`/g, (span) => " ".repeat(span.length));
}

/** Index of `marker` outside every parenthetical, or -1. Offsets are preserved. */
function indexAtTopLevel(haystack: string, marker: string): number {
  const text = blankCodeSpans(haystack);
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && text.startsWith(marker, i)) return i;
  }
  return -1;
}

/** `docs/security.md`'s "## Open findings" section, up to the next `##`. */
function registerSection(): string {
  const start = SECURITY_MD.indexOf("## Open findings");
  expect(start, "docs/security.md no longer has an `## Open findings` section").toBeGreaterThan(-1);
  const next = SECURITY_MD.indexOf("\n## ", start + 1);
  return SECURITY_MD.slice(start, next === -1 ? undefined : next);
}

/**
 * The opening of each top-level bullet in the register — where an entry
 * announces which finding it is about.
 *
 * The head slice is what separates an entry from a cross-reference: every real
 * entry names its issue in the first clause, while a sibling entry citing
 * another finding does so well into its prose. 240 characters is comfortably
 * past the longest current opening (#1654's, at ~115) and comfortably short of
 * where cross-references appear.
 */
function entryOpenings(): string[] {
  const openings = registerSection()
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(0, 240));
  expect(openings.length, "the register section has no top-level bullets").toBeGreaterThan(0);
  return openings;
}

/**
 * The register's `### Accepted (bounded)` subsection.
 *
 * It is NESTED inside `## Open findings`, which is why the entry-existence spec
 * above cannot stand in for this one: an entry filed under Accepted satisfies
 * "has its own entry in the register" while saying the opposite of open.
 */
function acceptedSubsection(): string {
  const section = registerSection();
  const start = section.indexOf("### Accepted (bounded)");
  if (start === -1) return "";
  const next = section.indexOf("\n### ", start + 1);
  return section.slice(start, next === -1 ? undefined : next);
}

/** The single CLAUDE.md bullet that carries the count and the enumeration. */
function claimBullet(): string {
  // Singular too: "One security finding is open" has happened (2026-10-05,
  // 2026-10-28), and "No security finding is open" is the empty form, so a
  // plural-only anchor would be the wrong price.
  const start = CLAUDE_MD.search(/security findings? (?:are|is) open/);
  expect(start, "CLAUDE.md no longer states an open-findings count").toBeGreaterThan(-1);
  const lineStart = CLAUDE_MD.lastIndexOf("\n", start) + 1;
  const lineEnd = CLAUDE_MD.indexOf("\n", start);
  return CLAUDE_MD.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
}

/** Splits the bullet into its open / fixed-but-unverified / accepted segments. */
function segments(): { open: string; notCounted: string } {
  const bullet = claimBullet();
  const openStart = bullet.indexOf("— open:");
  expect(openStart, "CLAUDE.md's findings bullet no longer opens with `— open:`").toBeGreaterThan(
    -1,
  );

  // Both trailing labels are optional in principle — there may be no accepted
  // or no fixed-but-unverified finding — so take the earliest that is present.
  //
  // Only at paren depth zero, and only outside code spans. A plain `indexOf`
  // was defeated: an aside INSIDE an open finding's own parenthetical that
  // happens to bold the word "Accepted" pre-empted the real label, silently
  // reclassifying the findings after it. They then vanished from the derived
  // open set entirely, so the register and double-count specs stopped checking
  // them while still reporting green. A real label never sits inside a
  // parenthetical, which is what makes depth the discriminator.
  const tailMarkers = ["**Fixed but unverified:**", "**Accepted"];
  const tailAt = tailMarkers
    .map((m) => indexAtTopLevel(bullet, m))
    .filter((i) => i > openStart)
    .sort((a, b) => a - b)[0];
  expect(tailAt, "no trailing label separates the open set from the rest").toBeGreaterThan(
    openStart,
  );

  return { open: bullet.slice(openStart, tailAt), notCounted: bullet.slice(tailAt) };
}

describe("open security-findings claims (CLAUDE.md vs docs/security.md)", () => {
  it("the issue-ref parser finds what it should (positive control)", () => {
    // A parser that returned nothing would satisfy every set assertion in this
    // file by finding no counterexample. This used to be controlled by
    // requiring the open set to be non-empty, which made "no finding is open"
    // unwritable. The control is now on the parser itself, with a fixture,
    // plus the real bullet's not-counted segment, which always cites findings.
    expect(issueRefsAtTopLevel("— open: #1 (cites #2), #3 (`x(`) and #4.")).toEqual([1, 3, 4]);
    expect(
      issueRefsAtTopLevel(segments().notCounted).length,
      "derived no not-counted findings from the real bullet — the parser found nothing",
    ).toBeGreaterThan(0);
  });

  it("CLAUDE.md's count word matches the findings it actually enumerates", () => {
    const { open: openSegment } = segments();
    const open = issueRefsAtTopLevel(openSegment);

    if (open.length === 0) {
      // The empty form must SAY it is empty, so a parser that silently found
      // nothing in a non-empty enumeration still fails here.
      expect(claimBullet()).toContain("**No security finding is open");
      expect(openSegment).toMatch(/^— open: none\b/);
      return;
    }

    const word = NUMBER_WORDS[open.length];
    expect(word, `no number word for ${open.length} findings`).toBeTruthy();
    const phrase = open.length === 1 ? "security finding is open" : "security findings are open";
    expect(claimBullet()).toContain(`**${word} ${phrase}`);
  });

  it("CLAUDE.md's ACCEPTED count word matches the register's Accepted subsection", () => {
    // The sibling of the open-count spec above, and it did not exist until
    // 2026-09-11 — which is how #1488 sat as a fourth accepted finding,
    // decided 2026-09-08, while this bullet said "three" and every spec here
    // stayed green. Demonstrated rather than imagined: reverting the count
    // word from "four" to "three" with four entries filed under Accepted
    // reddened nothing. The open half was pinned; the accepted half was not,
    // and an accepted finding is still a live code condition, so an
    // undercount reads as "there is one fewer bound to respect here".
    //
    // Counts the register's ENTRIES, not CLAUDE.md's own refs, for the same
    // reason the open spec counts CLAUDE.md's: each direction has a spec that
    // treats the other file as the authority, so agreement is checked rather
    // than assumed. `acceptedOpenings`-style top-level bullets are the entry
    // discriminator — indented continuations start with two spaces.
    const openings = acceptedSubsection()
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(
      openings.length,
      "derived no accepted entries — the parser found nothing",
    ).toBeGreaterThan(0);

    const word = NUMBER_WORDS[openings.length];
    expect(word, `no number word for ${openings.length} accepted findings`).toBeTruthy();
    expect(
      claimBullet().toLowerCase(),
      `the register files ${openings.length} entries under \`### Accepted (bounded)\`, so ` +
        `CLAUDE.md's bullet must read "${word} are accepted rather than fixed"`,
    ).toContain(`${word.toLowerCase()} are accepted rather than fixed`);
  });

  it("every finding CLAUDE.md calls open has its OWN entry in the register", () => {
    // "The number appears somewhere in the section" is not the claim, and
    // testing it that way was a real hole: deleting #1609's entry outright
    // left the suite green, because #1609 is also cited in a prose line about
    // unit ownership 39 lines further down. An entry is a top-level bullet
    // that ANNOUNCES the finding, so the ref must fall in the bullet's own
    // opening — not in an indented continuation, not deep inside a sibling
    // entry that merely cross-references it.
    //
    // Both spellings count. Most entries are markdown links, but #1292's is a
    // bare `#1292`, and requiring a link style would be a formatting rule
    // dressed up as a claim check.
    const openings = entryOpenings();
    const missing = issueRefsAtTopLevel(segments().open).filter(
      (n) => !openings.some((o) => o.includes(`issues/${n}`) || new RegExp(`#${n}(?!\\d)`).test(o)),
    );
    expect(missing, "docs/security.md has no entry of its own for these findings").toEqual([]);
  });

  it("nothing labelled fixed-but-unverified or accepted is also counted as open", () => {
    const { open, notCounted } = segments();
    const openSet = new Set(issueRefsAtTopLevel(open));
    const overlap = issueRefsAtTopLevel(notCounted).filter((n) => openSet.has(n));
    expect(overlap, "a finding is listed as both open and not-open").toEqual([]);
  });

  it("the register records when it was last reconciled against the tracker", () => {
    // The half no test can check. Without a date here, a finding closed
    // upstream sits in this file indefinitely and reads as current — which is
    // how #1420 survived nine days after its issue was closed.
    const openSection = SECURITY_MD.slice(SECURITY_MD.indexOf("## Open findings"));
    expect(openSection).toMatch(/reconciled against the tracker \d{4}-\d{2}-\d{2}/);
  });

  it("nothing CLAUDE.md calls open is filed under Accepted in the register", () => {
    // The hole the sibling specs leave, demonstrated rather than imagined.
    // "Every open finding has its own entry in the register" is satisfied by an
    // entry in the `### Accepted (bounded)` SUBSECTION, because that subsection
    // is nested inside `## Open findings` and `registerSection()` swallows it.
    // And the open-vs-not-open overlap spec reads only CLAUDE.md's own bullet,
    // so it cannot see the register disagreeing with it.
    //
    // Measured against the real case that produced this: resolving the #1654
    // merge by taking either side's sentence unchanged leaves the bullet
    // calling #1654 open while the register files it as Accepted, and all four
    // sibling specs stayed green. This is the one that fails.
    const accepted = acceptedSubsection();
    expect(accepted, "the register no longer has an `### Accepted (bounded)` subsection").not.toBe(
      "",
    );

    const acceptedOpenings = accepted
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(0, 240));
    // Positive control: an empty opening list would satisfy the filter below
    // by finding no counterexample, exactly as the parser control above guards.
    expect(acceptedOpenings.length, "derived no accepted entries").toBeGreaterThan(0);

    const contradicted = issueRefsAtTopLevel(segments().open).filter((n) =>
      acceptedOpenings.some((o) => o.includes(`issues/${n}`) || new RegExp(`#${n}(?!\\d)`).test(o)),
    );
    expect(
      contradicted,
      "CLAUDE.md calls these findings open, but docs/security.md files them under Accepted",
    ).toEqual([]);
  });
});

/**
 * The REVERSE direction. Every spec above reads CLAUDE.md and asks the register to agree;
 * nothing asked the register's own entries to be accounted for. That is how a new entry (the
 * `wakeUrl` finding, 2026-09-10) made the real count five while CLAUDE.md still said Four and
 * every spec here stayed green.
 *
 * Keyed on the ISSUE REF, not on a status word. The register has no uniform status token —
 * #1609 and #1292 carry none, and #1420 reads "not open" — so a "contains the word open"
 * predicate is wrong in both directions. It is also why "every entry appears in CLAUDE.md or
 * carries a not-counted marker" is unbuildable here: the `## Open findings` section holds ~27
 * top-level bullets of which only ~10 are entries, the rest being unindented PROSE bullets
 * inside entry bodies. Those prose bullets carry no issue ref, which is exactly what makes
 * "has a top-level ref" a clean entry discriminator.
 *
 * Its bound, stated plainly: a new entry with NO issue number escapes this guard. That is
 * acceptable only because this section's own rule is that an open finding is filed as well as
 * recorded here — the exemption and the rule are the same sentence.
 */
const CLOSED_NOT_IN_CLAUDE_MD = [
  { issue: 1829, why: "tracker for #1745/#1746: FIXED AND VERIFIED by execution; not counted" },
  { issue: 1292, why: "the last HIGH: FIXED and CLOSED 2026-09-08; entry kept for the mechanism" },
  // Not closed: an open tracker that #1654's entry cites. The last test below stops this row from
  // excusing an entry of its own.
  { issue: 1671, why: "the revisit issue of accepted #1654, which the bullet does carry" },
  // Retained under the closed-findings heading because the mechanism is load-bearing for the
  // entry above it; closed findings are deliberately not carried in CLAUDE.md's bullet at all.
  { issue: 1537, why: "hyphenated-scheme render bypass — CLOSED, kept for the mechanism" },
  {
    issue: 2027,
    why: "`allowImageLoss` was removed with `.docx` support (ADR-061); entry kept for its tripwire",
  },
  {
    issue: 2037,
    why: "the code it was found in was removed with `.docx` support (ADR-061); entry kept for the mechanism",
  },
  {
    issue: 2144,
    why: "FIXED for planted reparse points, NARROWED for the swap race and not counted (Bryan, 2026-10-06)",
  },
  {
    issue: 1884,
    why: "FIXED at the source: the shim's permission capability was withdrawn and the relay routes deleted (#1885); entry kept for the mechanism",
  },
  {
    issue: 1952,
    why: "FIXED per request: wakeUrlField() returns the address only to a loopback TCP peer (peerIsLoopback), failing closed; moved out of Accepted 2026-11-05; whether the loopback-arriving forwarder residual needs its own Accepted entry is open for Bryan (#2368)",
  },
  {
    issue: 2422,
    why: "FIXED: loopback requests never use an environment proxy (src/shared/loopback-fetch.ts); resolved-entry only, not counted",
  },
  {
    issue: 2266,
    why: "FIXED on POSIX (save keeps the mode; 0700 app-data dirs, 0600 store files, derived-file ceiling); the Windows DACL / ownership residue is counted as accepted under #2278, and the Windows lock's limits under #2441",
  },
  {
    issue: 3030,
    why: "FIXED 2027-01-01 (perform_install clears the update's headers before the download); pinned by license-id-stays-off-the-download.test.ts",
  },
];

describe("the register does not outgrow CLAUDE.md's enumeration", () => {
  it("every issue the register files an entry for is accounted for in CLAUDE.md", () => {
    const allowed = new Set(CLOSED_NOT_IN_CLAUDE_MD.map((r) => r.issue));
    const bullet = claimBullet();
    const refs = entryOpenings().flatMap(issueRefsAtTopLevel);

    expect(refs.length, "control: derived no register entries at all").toBeGreaterThan(5);

    const unaccounted = [...new Set(refs)].filter(
      (n) => !allowed.has(n) && !new RegExp(`#${n}(?!\\d)`).test(bullet),
    );
    expect(
      unaccounted,
      "register entries whose issue CLAUDE.md's findings bullet never mentions. Add them to " +
        "the enumeration (and move the count word), or add a row to CLOSED_NOT_IN_CLAUDE_MD " +
        "with a written reason if the finding is closed.",
    ).toEqual([]);
  });

  it("the #1671 exemption covers a citation, never an entry of its own", () => {
    const heads = entryOpenings().map((opening) => issueRefsAtTopLevel(opening)[0]);
    expect(heads, "control: read the entries' own issues").toContain(1654);
    expect(heads).not.toContain(1671);
  });
});

/**
 * The root bullet gives each finding one line: its number and what would undo it. The bound
 * itself lives in the register and in the CLAUDE.md of the folder whose code can break it
 * (ADR-058, amended 2026-12-29). That only helps if the right folder file names the finding, so
 * each register entry lists the files that can undo it, and this checks the list both ways.
 */
describe("a finding's bound is in front of whoever edits the code it depends on", () => {
  const MARKER = "**Files to watch:**";

  /** Every not-counted finding in the root bullet, with the paths its register entry lists. */
  function watched(): Map<number, string[]> {
    const out = new Map<number, string[]>();
    // An entry runs from its bullet to the next top-level bullet or heading.
    const entries = registerSection().split(/\n(?=- |#{2,3} )/);
    for (const n of issueRefsAtTopLevel(segments().notCounted)) {
      const paths = entries
        .filter((e) => e.startsWith(`- **[#${n}](`))
        .flatMap((e) => e.split("\n").filter((l) => l.trim().startsWith(MARKER)))
        .flatMap((l) => [...l.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
      out.set(n, paths);
    }
    return out;
  }

  it("every accepted or unverified finding lists files to watch, and they exist", () => {
    const list = [...watched()];
    expect(list.length, "derived no findings at all").toBeGreaterThan(20);
    expect(
      list.filter(([, paths]) => paths.length === 0).map(([n]) => n),
      `these entries in docs/security.md have no "${MARKER}" line`,
    ).toEqual([]);
    const gone = list.flatMap(([n, paths]) =>
      paths.filter((p) => !existsSync(join(REPO_ROOT, p))).map((p) => `#${n}: ${p}`),
    );
    expect(gone, "watched paths that no longer exist; follow the code to its new home").toEqual([]);
  });

  /** A finding with no watched path under any folder file needs a row here, with its reason. */
  const NO_FOLDER_FILE: number[] = [];

  it("a folder CLAUDE.md that loads for each watched file has the finding's own bullet", () => {
    const folders = claudeMdFiles()
      .filter((rel) => rel !== "CLAUDE.md")
      .map((rel) => ({
        dir: rel.slice(0, -"CLAUDE.md".length),
        lines: readFileSync(join(REPO_ROOT, rel), "utf-8").split("\n"),
      }));
    // Its own bullet, not a mention: #2410's text cites #2404, which hid #2404's missing line.
    // The length floor refuses a bare `- #1654.`, which names the finding and says nothing.
    const hasBullet = (lines: string[], n: number) =>
      lines.some(
        (l) => new RegExp(`^- (?:fixed, unverified: )?#${n}(?!\\d)`).test(l) && l.length > 60,
      );
    const missing: string[] = [];
    const unplaced: number[] = [];
    for (const [n, paths] of watched()) {
      let placed = false;
      for (const p of paths) {
        const loading = folders.filter(({ dir }) => p.startsWith(dir));
        // A path outside every folder file (docs/, scripts/, a root config) has only the root's
        // one-line trigger.
        if (loading.length === 0) continue;
        placed = true;
        if (!loading.some(({ lines }) => hasBullet(lines, n))) missing.push(`#${n}: ${p}`);
      }
      if (!placed && !NO_FOLDER_FILE.includes(n)) unplaced.push(n);
    }
    expect(missing, "add the finding's bound to that folder's CLAUDE.md").toEqual([]);
    expect(unplaced, "no watched path of these is under a folder with a CLAUDE.md").toEqual([]);
  });

  it("the root says, for every finding, what would undo it or what is unchecked", () => {
    // `#A (…)`. A few share one parenthesis, named here so a finding that loses its own cannot
    // pass by borrowing its neighbour's.
    const shared = [
      [2245, 2340, 2341],
      [2804, 2015],
      [2811, 2839],
    ];
    const text = segments().notCounted;
    const bare = issueRefsAtTopLevel(text).filter((n) => {
      const last = shared.find((g) => g.includes(n))?.at(-1) ?? n;
      return !new RegExp(`#${last} \\([^)]{8,}`).test(text);
    });
    expect(bare, "these findings carry no trigger in CLAUDE.md").toEqual([]);
  });

  it("the fixed-but-unverified count word matches the enumeration", () => {
    const text = segments().notCounted;
    const label = "**Fixed but unverified:**";
    const start = indexAtTopLevel(text, label);
    if (start === -1) {
      expect(claimBullet()).not.toMatch(/fixed-but-unverified/);
      return;
    }
    const rest = text.slice(start);
    const end = indexAtTopLevel(rest, "**Accepted");
    const n = issueRefsAtTopLevel(end === -1 ? rest : rest.slice(0, end)).length;
    expect(NUMBER_WORDS[n], `no number word for ${n} unverified findings`).toBeTruthy();
    expect(claimBullet().toLowerCase()).toContain(
      `${NUMBER_WORDS[n].toLowerCase()} ${n === 1 ? "is" : "are"} fixed-but-unverified`,
    );
  });
});
