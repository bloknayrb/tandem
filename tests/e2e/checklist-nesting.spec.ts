import { expect, test } from "@playwright/test";
import fs from "fs";
import path from "path";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
} from "./helpers";

// Everything in a checklist item after its first line (nested lists, a second
// paragraph, code) belongs below that line, in line with its text. The item used
// to be a flex row, which drew each of them in its own column to the right.

const SOURCE = `- [ ] Buy paper

  - A4
  - [x] A3

  A second paragraph.

  \`\`\`
  code
  \`\`\`
- [x] Order ink
  1. black
`;

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

test("a checklist item draws its nested content below its first line", async ({ page }) => {
  const filePath = path.join(tmpDir, "checklist.md");
  fs.writeFileSync(filePath, SOURCE);
  await mcp.callTool("tandem_open", { filePath });
  await page.goto("/");
  await expect(page.locator(".tandem-editor li[data-checked]")).toHaveCount(3);

  const items = await page.locator(".tandem-editor li[data-checked]").evaluateAll((lis) =>
    lis.map((li) =>
      [...li.children].map((el) => {
        const { left, top, bottom } = el.getBoundingClientRect();
        return { box: el.matches(".tandem-list-checkbox"), left, top, bottom };
      }),
    ),
  );
  expect(items.map((children) => children.length)).toEqual([5, 2, 3]);
  for (const [box, first, ...rest] of items) {
    expect(box.box).toBe(true);
    // The box sits beside the first line, not above it.
    expect(box.left).toBeLessThan(first.left);
    expect(box.top).toBeLessThan(first.bottom);
    expect(box.bottom).toBeGreaterThan(first.top);
    let above = first;
    for (const child of rest) {
      expect(child.top).toBeGreaterThanOrEqual(above.bottom - 1);
      expect(child.left).toBeCloseTo(first.left, 0);
      above = child;
    }
  }
});
