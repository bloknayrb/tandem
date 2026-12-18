/**
 * PMD comment anchoring (PR 1b): each Fable repro and each reviewer scenario
 * as a named example, plus the final gate on the written bytes. The property
 * test beside it (pmd-fuzz.test.ts) covers the general case.
 */
import type { Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { indexBody, quoteSurvives, uniqueHolder } from "../../src/server/file-io/pmd/anchor.js";
import { bodyText, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { verifyWritten } from "../../src/server/file-io/pmd/gate.js";
import { readBack } from "../../src/server/file-io/pmd/normalize.js";
import { PmdSaveError } from "../../src/server/file-io/pmd/save.js";

function file(body: string, comments = ""): string {
  const section = comments ? `%PMD:comments\n${comments}\n` : "";
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${section}%PMD:end\n`;
}

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

function treeOf(body: string): Root {
  return editorTree(file(body));
}

function commentsOf(text: string): string[] {
  const r = parseContainer(text);
  if (!r.ok) throw new Error("not a container");
  return r.container.sections.find((s) => s.name === "comments")?.lines ?? [];
}

function bodyOf(text: string): string {
  const r = parseContainer(text);
  if (!r.ok) throw new Error("not a container");
  return bodyText(r.container);
}

describe("PMD comment anchoring, Fable's repros", () => {
  it("keeps a comment on its paragraph when another is duplicated and it is moved", () => {
    const text = file(
      "First para about costs.\n\nSecond para about sales.\n\nThird.",
      "::: comment {#c at=3 by=A}\nNote.\n:::",
    );
    const saved = savePmd(
      text,
      treeOf(
        "First para about costs.\n\nFirst para about costs.\n\nThird.\n\nSecond para about sales.",
      ),
    );
    expect(bodyOf(saved.text).split("\n")[6]).toBe("Second para about sales.");
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c at=7 by=A}");
  });

  it("keeps a highlight on the second half of a paragraph split with Enter", () => {
    const text = file("Alpha one here. Beta two there.", ':: comment {#h at=1 quote="Beta two"}');
    const saved = savePmd(text, treeOf("Alpha one here.\n\nBeta two there."));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=3 quote="Beta two"}']);
  });

  it("moves a comment on the second of two merged paragraphs onto the merged one", () => {
    const text = file(
      "Alpha one here.\n\nBeta two there.",
      '::: comment {#c at=3 quote="Beta two" by=A}\nNote.\n:::',
    );
    const saved = savePmd(text, treeOf("Alpha one here. Beta two there."));
    expect(commentsOf(saved.text)[0]).toBe('::: comment {#c at=1 quote="Beta two" by=A}');
  });

  it("does not move a quote onto an edited twin holding the same words", () => {
    const text = file(
      "Costs up 12% this year.\n\nSales up 12% too.",
      '::: comment {#c at=1 quote="up 12%" by=A}\nNote.\n:::',
    );
    const saved = savePmd(text, treeOf("Sales up 12% too, says Sam."));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c by=A}");
  });

  it("keeps a comment on a raw table's inner table when a cell is edited", () => {
    const body = "Intro.\n\n::: table {#t}\n| A | B |\n|---|---|\n| 12% | x |\n:::";
    const text = file(body, "::: comment {#c at=4 by=A}\nNote.\n:::");
    const tree = editorTree(text);
    const raw = tree.children[1] as { value: string };
    raw.value = raw.value.replace("12%", "13%");
    const saved = savePmd(text, tree);
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c at=4 by=A}");
  });
});

describe("PMD comment anchoring, reviewer scenarios", () => {
  it("drops a quote an edit ran into mid-word", () => {
    expect(quoteSurvives("Costs up 12% now.", "Costs up 112% now.", "12%")).toBe(false);
  });

  it("keeps a quote when a sentence is appended after it", () => {
    expect(quoteSurvives("Costs rose.", "Costs rose. Sales fell.", "rose.")).toBe(true);
  });

  it("drops a quote when a copy of its words is typed beside it", () => {
    expect(quoteSurvives("sales sales up", "sales first sales sales up, says Sam", "sales")).toBe(
      false,
    );
  });

  it("drops a quote when the text cannot say which of two copies was deleted", () => {
    expect(quoteSurvives("cat sat. cat ran.", "cat ran.", "cat")).toBe(false);
  });

  it("keeps a quote on the half of a split that holds it, as the paired half has lost it", () => {
    const text = file(
      "Alpha one here. Beta two there.",
      '::: comment {#c at=1 quote="Beta two" by=A}\nNote.\n:::',
    );
    const saved = savePmd(text, treeOf("Alpha one here.\n\nBeta two there."));
    expect(commentsOf(saved.text)[0]).toBe('::: comment {#c at=3 quote="Beta two" by=A}');
  });

  it("keeps a paragraph's comment when an unrelated paragraph sharing words is pasted before it", () => {
    const text = file(
      "Team growth plan for the year.\n\nBudget costs up.",
      "::: comment {#c at=1 by=A}\nNote.\n:::",
    );
    const saved = savePmd(
      text,
      treeOf("Growth plan for the team, next quarter.\n\nTeam growth plan for the year, revised."),
    );
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c at=3 by=A}");
  });
});

describe("PMD comment anchoring, cloud review of PR 1b", () => {
  it("keeps a highlight on an unchanged heading whose text appears twice", () => {
    const body = "## Summary\n\nText a.\n\n## Summary\n\nText b.";
    const text = file(body, ':: comment {#h at=1 quote="Summary"}');
    const saved = savePmd(text, treeOf("## Summary\n\nText a.\n\n## Summary\n\nText b, changed."));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=1 quote="Summary"}']);
  });

  it("keeps a quote whose block is unchanged when another holds the same words", () => {
    expect(quoteSurvives("Costs up 12%.", "Costs up 12%.", "12%")).toBe(true);
  });

  it("does not move a highlight onto another paragraph that has just gained its words", () => {
    const text = file(
      "Costs up 12% this year.\n\nSales were flat.",
      ':: comment {#h at=1 quote="12%"}',
    );
    const saved = savePmd(text, treeOf("Costs up 15% this year.\n\nSales up 12% now."));
    expect(commentsOf(saved.text).some((l) => l.includes("at=3"))).toBe(false);
  });

  it("counts a raw table's caption when judging whether a quote is unique", () => {
    const body =
      "Revenue by region grew.\n\n::: table {#t}\nRevenue by region\n\n| A | B |\n|---|---|\n| 1 | x |\n:::";
    const text = file(body, '::: comment {#c at=4 quote="Revenue by region" by=A}\nNote.\n:::');
    const tree = editorTree(text);
    const raw = tree.children[1] as { value: string };
    raw.value = raw.value.replace("Revenue by region\n", "Sales by region\n");
    const saved = savePmd(text, tree);
    expect(commentsOf(saved.text)[0]).not.toContain("at=1");
  });

  it("drops a quote when a letter joined to its end is deleted", () => {
    expect(quoteSurvives("the cats sat", "the cat sat", "cat")).toBe(false);
  });
});

describe("PMD comment anchoring, second cloud review of PR 1b", () => {
  it("drops a highlight an edit ran into mid-word, even when its quote is unique", () => {
    const text = file("Costs up 12% now.", ':: comment {#h at=1 quote="12%"}');
    const saved = savePmd(text, treeOf("Costs up 112% now."));
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("drops a comment's quote when a letter joined to it is deleted", () => {
    const text = file("The cats sat.", '::: comment {#c at=1 quote="cats" by=A}\nNote.\n:::');
    const saved = savePmd(text, treeOf("The cat sat."));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c at=1 by=A}");
  });

  it("does not move a comment on a deleted image onto a different image", () => {
    const text = file("Intro.\n\n![chart](a.png)", "::: comment {#c at=3 by=A}\nNote.\n:::");
    const saved = savePmd(text, treeOf("![logo](b.png)\n\nIntro."));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c by=A}");
  });

  it("counts a raw table directive's second table when judging whether a quote is unique", () => {
    const body =
      "Q3 total here.\n\n::: table {#t}\n| A |\n|---|\n| x |\n\n| B |\n|---|\n| Q3 total |\n:::";
    expect(uniqueHolder(indexBody(body), "Q3 total")).toBeUndefined();
  });
});

describe("PMD comment anchoring, third cloud review of PR 1b", () => {
  it("keeps a highlight on a whole paragraph merged into the one before it", () => {
    const text = file(
      "Alpha one here.\n\nBeta two there.",
      ':: comment {#h at=3 quote="Beta two there."}',
    );
    const saved = savePmd(text, treeOf("Alpha one here. Beta two there."));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=1 quote="Beta two there."}']);
  });

  it("does not move a caption's comment onto the next caption when it is deleted", () => {
    const body = "::: table {#t}\nFirst caption\n\nSecond caption\n\n| A |\n|---|\n| x |\n:::";
    const text = file(body, "::: comment {#c at=2 by=A}\nNote.\n:::");
    const saved = savePmd(text, treeOf(body.replace("First caption\n\n", "")));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c by=A}");
  });

  it("gives the strongest pair the comments when a new block is most like an old one", () => {
    // b2 holds a's sentence verbatim, so a's comment follows it there; b has
    // no pair left that keeps order, so its comment loses its anchor rather
    // than land on text it was never on (the price of best-first pairing).
    const a = "Rivers carry silt down to the delta every spring.";
    const b = "Mountains hold snow until the summer thaw arrives.";
    const a2 = "Rivers carry gravel and stones to the sea every autumn.";
    const b2 = "Rivers carry silt down to the delta until the summer thaw arrives.";
    const text = file(
      `${a}\n\n${b}`,
      "::: comment {#a at=1 by=A}\nOn a.\n:::\n::: comment {#b at=3 by=A}\nOn b.\n:::",
    );
    const saved = savePmd(text, treeOf(`${a2}\n\n${b2}`));
    expect(commentsOf(saved.text).filter((l) => l.startsWith("::: comment"))).toEqual([
      "::: comment {#a at=3 by=A}",
      "::: comment {#b by=A}",
    ]);
  });

  it("keeps a quoted comment on a raw table's inner table, not its opener", () => {
    // Edits on both sides of the quote (so it is found again by its text),
    // the right one far enough away that the text beside the quote agrees.
    const body =
      "::: table {#t}\n| Item | Sum |\n|---|---|\n| Q3 total | 1200000 |\n| Q4 total | 13 |\n:::";
    const text = file(body, '::: comment {#c at=2 quote="Q3 total" by=A}\nNote.\n:::');
    const edited = body.replace("| Sum |", "| Total |").replace("| 13 |", "| 14 |");
    const saved = savePmd(text, treeOf(edited));
    expect(commentsOf(saved.text)[0]).toBe('::: comment {#c at=2 quote="Q3 total" by=A}');
  });
});

describe("PMD comment anchoring, fourth cloud review of PR 1b", () => {
  it("does not hand a deleted paragraph's comment to its lightly edited neighbour", () => {
    const a = "The budget for the river survey was approved in March.";
    const b = "The river survey budget covers boats, fuel and the March field week.";
    const b2 = "The river survey budget covers boats, fuel and the April field week.";
    const x = "The budget for boats and fuel was approved for the river field week.";
    const text = file(
      `${a}\n\n${b}`,
      "::: comment {#a at=1 by=A}\nOn a.\n:::\n::: comment {#b at=3 by=A}\nOn b.\n:::",
    );
    const saved = savePmd(text, treeOf(`${b2}\n\n${x}`));
    expect(commentsOf(saved.text).filter((l) => l.startsWith("::: comment"))).toEqual([
      "::: comment {#a by=A}",
      "::: comment {#b at=1 by=A}",
    ]);
  });

  it("does not move a whole-heading highlight onto a paragraph that gained its words", () => {
    const text = file(
      "## Next steps\n\nMiddle.\n\nEnd paragraph here.",
      ':: comment {#h at=1 quote="Next steps"}',
    );
    const saved = savePmd(text, treeOf("Middle.\n\nNext steps follow, says the end paragraph."));
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("does not move a highlight onto a new paragraph that starts with its words", () => {
    const text = file(
      "Q3 revenue fell sharply.\n\nMiddle.\n\nEnd.",
      ':: comment {#h at=1 quote="Q3 revenue"}',
    );
    const saved = savePmd(text, treeOf("Middle.\n\nEnd.\n\nQ3 revenue will be reported later."));
    expect(commentsOf(saved.text)).toEqual([]);
  });
});

describe("PMD comment anchoring, fifth cloud review of PR 1b", () => {
  it("does not move a highlight onto a new paragraph typed elsewhere with its words", () => {
    const text = file("Costs: Q3 total\n\nOther.", ':: comment {#h at=1 quote="Q3 total"}');
    const saved = savePmd(text, treeOf("Other.\n\nQ3 total pending."));
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("does not move a caption's comment when a caption is deleted and another added", () => {
    const table = "| A |\n|---|\n| x |";
    const text = file(
      `::: table {#t}\nFirst caption\n\nSecond caption\n\n${table}\n:::`,
      "::: comment {#c at=2 by=A}\nNote.\n:::",
    );
    const saved = savePmd(
      text,
      treeOf(`::: table {#t}\nSecond caption\n\nThird caption\n\n${table}\n:::`),
    );
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c by=A}");
  });

  it("follows a quote into a paragraph moved and edited, when the text beside it is kept", () => {
    const text = file(
      "Intro here.\n\nMiddle text.\n\nThe revenue MK5 team grew.",
      ':: comment {#h at=5 quote="MK5"}',
    );
    const saved = savePmd(
      text,
      treeOf("Plan: the revenue MK5 team grew.\n\nIntro here.\n\nMiddle text."),
    );
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=1 quote="MK5"}']);
  });
});

describe("PMD comment anchoring, sixth cloud review of PR 1b", () => {
  it("keeps a whole-paragraph quote when text is added after it ending in the same letters", () => {
    expect(
      quoteSurvives("Alpha one here.", "Alpha one here. Beta two there.", "Alpha one here."),
    ).toBe(true);
    expect(quoteSurvives("Costs up.", "Costs up. More up.", "Costs up.")).toBe(true);
    expect(quoteSurvives("Sales up.", "Now: Sales up.", "Sales up.")).toBe(true);
  });

  it("keeps a whole-paragraph highlight when the next paragraph is merged into it", () => {
    const text = file(
      "Alpha one here.\n\nBeta two there.",
      ':: comment {#h at=1 quote="Alpha one here."}',
    );
    const saved = savePmd(text, treeOf("Alpha one here. Beta two there."));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=1 quote="Alpha one here."}']);
  });

  it("does not move a highlight onto a new paragraph typed after its edited one", () => {
    const text = file("Costs up 12% now.", ':: comment {#h at=1 quote="12%"}');
    const saved = savePmd(text, treeOf("Costs up 15% now.\n\nSales 12% now."));
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("still follows a quote into the second half of a split paragraph", () => {
    const text = file("Costs up. Sales 12% now.", ':: comment {#h at=1 quote="12%"}');
    const saved = savePmd(text, treeOf("Costs up.\n\nSales 12% now."));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=3 quote="12%"}']);
  });
});

describe("PMD comment anchoring, seventh cloud review of PR 1b", () => {
  it("does not move a highlight onto the next paragraph while its own is still there", () => {
    const text = file(
      "Costs up 12% this year.\n\nSales were flat.",
      ':: comment {#h at=1 quote="12%"}',
    );
    const saved = savePmd(
      text,
      treeOf("Costs up 15% this year.\n\nSales were flat, so up 12% this year too"),
    );
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("keeps a whole-paragraph highlight merged into the start of a longer next paragraph", () => {
    const long = "Beta two there, with a much longer sentence following it.";
    const text = file(`Alpha one here.\n\n${long}`, ':: comment {#h at=1 quote="Alpha one here."}');
    const saved = savePmd(text, treeOf(`Alpha one here. ${long}`));
    expect(commentsOf(saved.text)).toEqual([':: comment {#h at=1 quote="Alpha one here."}']);
  });

  it("does not move an end-of-paragraph highlight onto new text that runs on past it", () => {
    const text = file(
      "Intro.\n\nFinal: the plan is approved.\n\nOutro here.",
      ':: comment {#h at=3 quote="approved."}',
    );
    const saved = savePmd(
      text,
      treeOf("Note: the plan is approved. by Sam\n\nIntro.\n\nOutro here."),
    );
    expect(commentsOf(saved.text)).toEqual([]);
  });

  it("saves a new directive typed above one the file already held open", () => {
    const text = file("Intro.\n\n::: note\nOpen note.");
    const saved = savePmd(text, treeOf("::: tip\nNew.\n\nIntro.\n\n::: note\nOpen note."));
    expect(bodyOf(saved.text)).toMatch(/:::\n\n::: note\nOpen note\.$/);
  });
});

describe("PMD comment anchoring, eighth cloud review of PR 1b", () => {
  it("closes a new directive at the end when the one above has its deleted closer put back", () => {
    const text = file("::: tip\nX\n:::\n\n::: note\nOpen.");
    const saved = savePmd(text, treeOf("::: tip\nX\n\n::: note\nOpen.\n\n::: warn\nY"));
    expect(bodyOf(saved.text)).toMatch(/^::: tip\n[\s\S]*X\n:::\n\n::: note\n/);
  });

  it("does not keep an unquoted comment on a table caption that was retyped", () => {
    const table = "| A |\n|---|\n| x |";
    const text = file(
      `::: table {#t}\nFirst caption\n\n${table}\n:::`,
      "::: comment {#c at=2 by=A}\nNote.\n:::",
    );
    const saved = savePmd(text, treeOf(`::: table {#t}\nTotally unrelated words\n\n${table}\n:::`));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c by=A}");
  });

  it("keeps an unquoted comment on a table caption that was edited", () => {
    const table = "| A |\n|---|\n| x |";
    const text = file(
      `::: table {#t}\nFirst caption here\n\n${table}\n:::`,
      "::: comment {#c at=2 by=A}\nNote.\n:::",
    );
    const saved = savePmd(text, treeOf(`::: table {#t}\nFirst caption there\n\n${table}\n:::`));
    expect(commentsOf(saved.text)[0]).toBe("::: comment {#c at=2 by=A}");
  });
});

describe("PMD save, final gate on the written bytes", () => {
  it("saves a file that already had an open directive on disk", () => {
    const text = file("Intro with a typo teh.\n\n::: note\nOpen note.");
    const saved = savePmd(text, treeOf("Intro with a typo the.\n\n::: note\nOpen note."));
    expect(bodyOf(saved.text)).toBe("Intro with a typo the.\n\n::: note\nOpen note.");
  });

  it("refuses a body whose closer splits a paragraph the edit held whole", () => {
    const body = "a\n:::\nb";
    const container = parseContainer(file(body));
    if (!container.ok) throw new Error("not a container");
    expect(() =>
      verifyWritten(file(body), {
        container: container.container,
        diskBody: "a b",
        lineMap: new Map(),
        verified: readBack("a\nb"),
        reshaped: false,
      }),
    ).toThrow(PmdSaveError);
  });

  it("refuses text that does not read back as the container written", () => {
    const container = parseContainer(file("One."));
    if (!container.ok) throw new Error("not a container");
    expect(() =>
      verifyWritten(file("Two."), {
        container: container.container,
        diskBody: "One.",
        lineMap: new Map([[1, 1]]),
        verified: readBack("One."),
        reshaped: false,
      }),
    ).toThrow(PmdSaveError);
  });

  it("refuses a directive left open to the end that the disk did not hold open", () => {
    const body = "One.\n\n::: note\nTwo.";
    const container = parseContainer(file(body));
    if (!container.ok) throw new Error("not a container");
    expect(() =>
      verifyWritten(file(body), {
        container: container.container,
        diskBody: "One.",
        lineMap: new Map([[1, 1]]),
        verified: readBack(body),
        reshaped: false,
      }),
    ).toThrow(PmdSaveError);
  });
});
