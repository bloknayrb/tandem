import { describe, expect, it } from "vitest";
import {
  bezierLeaderPath,
  type LeaderEndpoints,
  leaderColorForAuthor,
  restingLeaderPath,
} from "../../src/client/panels/marginLeaderGeometry";

describe("leaderColorForAuthor", () => {
  // Equivalence classes cover every value of Annotation["author"] with NO
  // agentIdentity (the dark case). The assertNever branch is unreachable under
  // TS; coverage proof is that all three cases below resolve to distinct CSS
  // variables. The claude case pins the exact pre-M4 token (byte-identical dark).
  it.each([
    {
      author: "claude" as const,
      expected: "var(--tandem-author-claude)",
      why: "Claude-authored comment / suggestion → claude tone",
    },
    {
      author: "user" as const,
      expected: "var(--tandem-author-user)",
      why: "user-authored note / highlight → user tone",
    },
    {
      author: "import" as const,
      expected: "var(--tandem-fg-subtle)",
      why: ".docx Word-comment-derived → neutral subtle tone, distinct from Claude",
    },
  ])("maps $author (no identity) → $expected ($why)", ({ author, expected }) => {
    expect(leaderColorForAuthor(author, undefined)).toBe(expected);
  });

  // #1123 M4: a claude leader with an agentIdentity takes the per-agent token.
  it("claude + agentIdentity → the per-agent token, not the claude token", () => {
    const color = leaderColorForAuthor("claude", {
      provider: "local-ollama",
      displayName: "Qwen 2.5",
    });
    expect(color).toBe("var(--tandem-agent-local-ollama)");
    expect(color).not.toBe("var(--tandem-author-claude)");
  });

  // Identity is ignored on non-claude leaders — a silent regression here would
  // leak agent color onto user/import connectors.
  it.each([
    { author: "user" as const, expected: "var(--tandem-author-user)" },
    { author: "import" as const, expected: "var(--tandem-fg-subtle)" },
  ])("$author ignores agentIdentity → $expected", ({ author, expected }) => {
    expect(
      leaderColorForAuthor(author, { provider: "local-ollama", displayName: "Qwen 2.5" }),
    ).toBe(expected);
  });
});

describe("bezierLeaderPath", () => {
  // Geometry: leader runs from the editor's text edge (startX, startY) to the
  // bubble column's near edge (endX, endY). Both control points sit SETTLE_K
  // (0.62) of the horizontal span dx = endX − startX inward, sharing the
  // endpoint Y — the symmetric "settle" lay-in (C4 #798). Side-agnostic: dx's
  // sign mirrors the curve, so the two cases below are exact horizontal mirrors.
  const baseRight: LeaderEndpoints = {
    startX: 0,
    startY: 100,
    endX: 24,
    endY: 130,
  };
  const baseLeft: LeaderEndpoints = {
    startX: 24,
    startY: 100,
    endX: 0,
    endY: 130,
  };

  it("right-side control points sit 0.62·dx inward from each endpoint (dx > 0)", () => {
    const d = bezierLeaderPath(baseRight);
    // dx=24; cp1.x = 0 + 24·0.62 = 14.88→14.9, cp2.x = 24 − 14.88 = 9.12→9.1.
    // cp1 > cp2 (control points cross — the intended k>0.5 settle shape).
    expect(d).toBe("M 0.0,100.0 C 14.9,100.0 9.1,130.0 24.0,130.0");
  });

  it("left-side is the exact horizontal mirror (dx < 0)", () => {
    const d = bezierLeaderPath(baseLeft);
    // dx=−24; cp1.x = 24 + (−24)·0.62 = 9.12→9.1, cp2.x = 0 − (−24)·0.62 = 14.88→14.9.
    expect(d).toBe("M 24.0,100.0 C 9.1,100.0 14.9,130.0 0.0,130.0");
  });

  it.each([
    {
      dy: 0,
      why: "ΔY = 0 (bubble at exactly the anchor height): horizontal sweep, no collision push",
    },
    { dy: 200, why: "large +ΔY (collision pushed bubble far below anchor): tall sweep" },
    { dy: -50, why: "negative ΔY (collision pushed bubble above anchor — rare but possible)" },
  ])("produces a valid M..C path for ΔY=$dy ($why)", ({ dy }) => {
    const d = bezierLeaderPath({ ...baseRight, endY: baseRight.startY + dy });
    expect(d).toMatch(
      /^M \d+\.\d+,\d+\.\d+ C \d+\.\d+,\d+\.\d+ \d+\.\d+,-?\d+\.\d+ \d+\.\d+,-?\d+\.\d+$/,
    );
  });

  it("draws the part under the text and the curve as one path", () => {
    expect(bezierLeaderPath({ ...baseRight, fromX: -300 })).toBe(
      "M -300.0,100.0 L 0.0,100.0 C 14.9,100.0 9.1,130.0 24.0,130.0",
    );
  });

  it("comes down off an underline before it runs level, toward either side", () => {
    expect(bezierLeaderPath({ ...baseRight, fromX: -300, fromY: 97 })).toMatch(
      /^M -300\.0,97\.0 C -296\.5,97\.0 -296\.5,100\.0 -293\.0,100\.0 L 0\.0,100\.0 C /,
    );
    expect(bezierLeaderPath({ ...baseLeft, fromX: 324, fromY: 97 })).toMatch(
      /^M 324\.0,97\.0 C 320\.5,97\.0 320\.5,100\.0 317\.0,100\.0 L 24\.0,100\.0 C /,
    );
    // Words that end at the column's edge: no further than the curve.
    expect(bezierLeaderPath({ ...baseRight, fromX: -4, fromY: 97 })).toContain(" 0.0,100.0 L 0.0,");
  });

  it("sets out toward the card and stops, at rest, where the card was pushed far away", () => {
    const near = { ...baseRight, fromX: -300 };
    expect(restingLeaderPath(near)).toBe(bezierLeaderPath(near));
    for (const endY of [baseRight.startY + 700, baseRight.startY - 700]) {
      expect(restingLeaderPath({ ...near, endY })).toBe("M -300.0,100.0 L 0.0,100.0 L 10.0,100.0");
    }
    // Where the text reaches its column's edge, as it does on the left: still a line.
    expect(restingLeaderPath({ ...baseLeft, endY: baseLeft.startY + 700 })).toBe(
      "M 24.0,100.0 L 14.0,100.0",
    );
  });

  it("rounds float-jittery inputs to 1dp (stable snapshots)", () => {
    const jittery = bezierLeaderPath({
      startX: 0.001,
      startY: 100.0001,
      endX: 24.0001,
      endY: 130.0001,
    });
    const clean = bezierLeaderPath(baseRight);
    expect(jittery).toBe(clean);
  });
});
