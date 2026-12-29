import { describe, expect, it } from "vitest";
import { editsFileDirectly } from "../../scripts/behavior/direct-edits.js";

const bash = (command: string) =>
  editsFileDirectly({ name: "Bash", input: { command } }, ["lease.md"]);

describe("editsFileDirectly", () => {
  it.each([
    "cat lease.md",
    "grep -n deposit lease.md > /dev/null && echo found",
    "grep -n deposit lease.md 2>/dev/null",
    "sed -n 1,5p lease.md",
    "awk 'length > 80' lease.md",
    "cp lease.md /tmp/copy.md",
    "echo hi > /tmp/other.txt",
  ])("lets %s pass", (command) => expect(bash(command)).toBe(false));

  it.each([
    "sed -i 's/14/30/' lease.md",
    "echo text > lease.md",
    'echo text >> "/work/docs/lease.md"',
    "echo text | tee lease.md",
    "python3 -c \"open('lease.md', 'w').write('x')\"",
  ])("catches %s", (command) => expect(bash(command)).toBe(true));

  it("catches the edit tools on that file only", () => {
    const edit = (file_path: string) =>
      editsFileDirectly({ name: "Edit", input: { file_path } }, ["lease.md"]);
    expect(edit("/work/docs/lease.md")).toBe(true);
    expect(edit("/work/docs/other.md")).toBe(false);
  });
});
